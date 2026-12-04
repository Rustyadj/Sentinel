// Many organizations on one deployment. The first one is the "home"
// organization: membership there is what shares the deployment's workspaces,
// and src/lib/people/organization.ts keeps managing it exactly as before.
// Every other organization is "independent": belonging to one grants nothing
// outside it. Its members, chart, board and proposals are visible only to its
// own members, and a non-member is told it does not exist.

import { db } from "@/lib/db";
import { writeAuditLog } from "@/lib/workspaces/audit";
import { ensureHomeOrganization, removeOrgMember, setOrgMember } from "./organization";
import { isInvitableOrgRole, type OrgRole } from "./roles";

export class OrganizationError extends Error {
  constructor(message: string, public readonly status: 400 | 403 | 404 | 409) {
    super(message);
    this.name = "OrganizationError";
  }
}

const RANK: Record<OrgRole, number> = { member: 1, operator: 2, admin: 3, owner: 4 };
export const roleAtLeast = (role: OrgRole | null | undefined, min: OrgRole) => Boolean(role) && RANK[role!] >= RANK[min];

export const MAX_ORGANIZATIONS_PER_PERSON = 20;

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string | null;
  description: string | null;
  kind: "home" | "independent";
  role: OrgRole;
  memberCount: number;
  boardSuspended: boolean;
}

/** The caller's role in one organization, or null if they are not in it. */
export async function getMemberRole(organizationId: string, userId: string): Promise<OrgRole | null> {
  const row = await db.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  return (row?.role as OrgRole | undefined) ?? null;
}

/**
 * The organization, if the caller belongs to it with at least `min`. A
 * non-member gets the same 404 as a missing id, so ids cannot be probed.
 */
export async function requireOrgRole(organizationId: string, userId: string, min: OrgRole = "member") {
  const org = typeof organizationId === "string" && organizationId
    ? await db.organization.findUnique({ where: { id: organizationId } })
    : null;
  const role = org ? await getMemberRole(org.id, userId) : null;
  if (!org || !role) throw new OrganizationError("Organization not found.", 404);
  if (!roleAtLeast(role, min)) {
    throw new OrganizationError(min === "owner" ? "Only the organization's owner can do that." : "Only the organization's owners and admins can do that.", 403);
  }
  return { org, role };
}

export async function listOrganizationsFor(userId: string): Promise<OrganizationSummary[]> {
  // The home organization is created on first use; make sure it exists before listing.
  await ensureHomeOrganization();
  const memberships = await db.organizationMember.findMany({
    where: { userId },
    include: { organization: { include: { _count: { select: { members: true } } } } },
    orderBy: { createdAt: "asc" },
  });
  return memberships
    .map((m) => ({
      id: m.organization.id,
      name: m.organization.name,
      slug: m.organization.slug,
      description: m.organization.description,
      kind: (m.organization.kind === "home" ? "home" : "independent") as OrganizationSummary["kind"],
      role: m.role as OrgRole,
      memberCount: m.organization._count.members,
      boardSuspended: Boolean(m.organization.boardSuspendedAt),
    }))
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "home" ? -1 : 1));
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
export const slugify = (name: string) =>
  name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/**
 * A new, independent organization owned by its creator. Only people on the
 * deployment's team may create one: a project guest was let in to one project.
 */
export async function createOrganization(input: { name: unknown; description?: unknown; slug?: unknown }, actor: { id: string; accessScope: string }) {
  if (actor.accessScope !== "member") throw new OrganizationError("Only people on the team can create an organization.", 403);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 2 || name.length > 80) throw new OrganizationError("Give the organization a name between 2 and 80 characters.", 400);
  const description = typeof input.description === "string" ? input.description.trim().slice(0, 500) || null : null;
  const slug = typeof input.slug === "string" && input.slug.trim() ? input.slug.trim().toLowerCase() : slugify(name);
  if (!SLUG.test(slug)) throw new OrganizationError("Use 3–40 lowercase letters, numbers and dashes for the handle.", 400);

  const owned = await db.organizationMember.count({ where: { userId: actor.id, role: "owner" } });
  if (owned >= MAX_ORGANIZATIONS_PER_PERSON) throw new OrganizationError(`You already own ${MAX_ORGANIZATIONS_PER_PERSON} organizations.`, 409);
  await ensureHomeOrganization(); // the first organization on a deployment is always the home one

  try {
    const org = await db.$transaction(async (tx) => {
      const created = await tx.organization.create({ data: { name, description, slug, ownerId: actor.id, kind: "independent" } });
      await tx.organizationMember.create({ data: { organizationId: created.id, userId: actor.id, role: "owner" } });
      await tx.orgChart.create({ data: { organizationId: created.id, name: "Main", nodes: {}, edges: [] } });
      await tx.boardEvent.create({ data: { organizationId: created.id, actorType: "user", actorUserId: actor.id, type: "organization.created", payload: { name, slug } } });
      return created;
    });
    await writeAuditLog({ userId: actor.id, action: "organization.created", entityType: "organization", entityId: org.id, details: { name, slug } });
    return org;
  } catch (error) {
    if (error instanceof Error && /Unique constraint/.test(error.message)) throw new OrganizationError("That handle is taken. Choose another.", 409);
    throw error;
  }
}

export async function updateOrganization(organizationId: string, input: { name?: unknown; description?: unknown }, actorId: string) {
  await requireOrgRole(organizationId, actorId, "admin");
  const data: { name?: string; description?: string | null } = {};
  if (input.name !== undefined) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 2 || name.length > 80) throw new OrganizationError("Give the organization a name between 2 and 80 characters.", 400);
    data.name = name;
  }
  if (input.description !== undefined) data.description = typeof input.description === "string" ? input.description.trim().slice(0, 500) || null : null;
  if (!Object.keys(data).length) throw new OrganizationError("Nothing to change.", 400);
  const org = await db.organization.update({ where: { id: organizationId }, data });
  await recordOrgEvent(organizationId, actorId, "organization.updated", data);
  return org;
}

export async function listMembers(organizationId: string) {
  const members = await db.organizationMember.findMany({
    where: { organizationId },
    include: { user: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: "asc" },
  });
  return members.map((m) => ({ userId: m.user.id, name: m.user.name, email: m.user.email, role: m.role as OrgRole, joinedAt: m.createdAt }));
}

async function recordOrgEvent(organizationId: string, actorUserId: string, type: string, payload: Record<string, unknown>) {
  await db.boardEvent.create({ data: { organizationId, actorType: "user", actorUserId, type, payload: payload as object } });
}

/**
 * Adds someone to an organization, or changes their role. In the home
 * organization this goes through setOrgMember, which also turns the role into
 * workspace permissions. In an independent one it records membership only.
 */
export async function setMemberRole(organizationId: string, input: { userId: string; role: OrgRole; actorId: string }) {
  const org = await db.organization.findUniqueOrThrow({ where: { id: organizationId } });
  if (input.role === "owner") throw new OrganizationError("Ownership cannot be assigned.", 409);
  if (!isInvitableOrgRole(input.role)) throw new OrganizationError("Choose admin, operator or member.", 400);
  if (org.kind === "home") {
    await setOrgMember({ userId: input.userId, role: input.role, actorId: input.actorId });
  } else {
    const current = await getMemberRole(organizationId, input.userId);
    if (current === "owner") throw new OrganizationError("The owner's role cannot be changed.", 409);
    await db.organizationMember.upsert({
      where: { organizationId_userId: { organizationId, userId: input.userId } },
      update: { role: input.role },
      create: { organizationId, userId: input.userId, role: input.role },
    });
  }
  await recordOrgEvent(organizationId, input.actorId, "member.role_set", { userId: input.userId, role: input.role });
}

/**
 * Takes someone out of an organization. Their board seat ends and the agents
 * they shared stop being listed: a person who has left is not represented,
 * and their agents are theirs to take with them.
 */
export async function removeMember(organizationId: string, input: { userId: string; actorId: string; reason?: "removed" | "left" }) {
  const org = await db.organization.findUniqueOrThrow({ where: { id: organizationId } });
  const current = await getMemberRole(organizationId, input.userId);
  if (!current) return;
  if (current === "owner") throw new OrganizationError("The owner cannot be removed.", 409);

  if (org.kind === "home") await removeOrgMember({ userId: input.userId, actorId: input.actorId });
  else await db.organizationMember.delete({ where: { organizationId_userId: { organizationId, userId: input.userId } } });

  const now = new Date();
  await db.$transaction([
    db.boardSeat.updateMany({
      where: { organizationId, memberUserId: input.userId, endedAt: null },
      data: { endedAt: now, endedReason: input.reason ?? "removed", memberKey: null, agentKey: null },
    }),
    db.organizationAgent.updateMany({
      where: { organizationId, ownerUserId: input.userId, revokedAt: null, kind: "personal" },
      data: { revokedAt: now, activeKey: null },
    }),
    db.organizationUnitMember.deleteMany({ where: { organizationId, memberType: "user", memberRef: input.userId } }),
    db.boardCommitment.updateMany({
      where: { memberUserId: input.userId, status: "offered", proposal: { organizationId } },
      data: { status: "withdrawn", decidedAt: now },
    }),
  ]);
  await recordOrgEvent(organizationId, input.actorId, input.reason === "left" ? "member.left" : "member.removed", { userId: input.userId, role: current });
}

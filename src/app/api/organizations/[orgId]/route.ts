import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/current-user";
import { agentsOwnedBy } from "@/lib/board/agents";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { boardRulesOf } from "@/lib/board/proposals";
import { listSeats } from "@/lib/board/seats";
import { listMembers, requireOrgRole, updateOrganization } from "@/lib/people/organizations";
import { canManagePeople } from "@/lib/people/roles";

type Context = { params: Promise<{ orgId: string }> };

/** Everything the organization page needs in one read, scoped to the caller's membership. */
export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const { org, role } = await requireOrgRole(orgId, user.id);
    const manages = canManagePeople(role);
    const [members, seats, myAgents, suspendedBy, listed] = await Promise.all([
      listMembers(org.id), listSeats(org.id, user.id), agentsOwnedBy(user.id),
      org.boardSuspendedBy ? db.user.findUnique({ where: { id: org.boardSuspendedBy }, select: { name: true } }) : null,
      db.organizationAgent.findMany({ where: { organizationId: org.id, revokedAt: null }, select: { agentRef: true } }),
    ]);
    return NextResponse.json({
      organization: {
        id: org.id, name: org.name, slug: org.slug, description: org.description, kind: org.kind,
        boardSuspendedAt: org.boardSuspendedAt?.toISOString() ?? null, boardSuspendedBy: suspendedBy?.name ?? null,
        votingRule: boardRulesOf(org.settings),
      },
      me: { id: user.id, role, canManage: manages, isOwner: role === "owner" },
      // Addresses are for whoever manages the roster, and each person's own.
      members: members.map((m) => ({ ...m, email: manages || m.userId === user.id ? m.email : null })),
      seats,
      myAgents: myAgents.map((a) => ({ ...a, listed: listed.some((l) => l.agentRef === a.ref) })),
    });
  } catch (error) { return orgErrorResponse(error); }
}

export async function PATCH(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    const org = await updateOrganization(orgId, { name: body.name, description: body.description }, user.id);
    return NextResponse.json({ organization: { id: org.id, name: org.name, description: org.description } });
  } catch (error) { return orgErrorResponse(error); }
}

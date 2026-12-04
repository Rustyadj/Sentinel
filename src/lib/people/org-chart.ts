// An organization's chart, read from the database rather than stored as a
// drawing. Who is a member, which agents are listed, which units exist, who
// sits on the board and who works on which board project all come from their
// own tables; the chart row keeps only where each node was placed.
//
// Entities are "user:<id>", "agent:<ref>", "unit:<departmentId>" and
// "project:<id>". Every write checks that both ends of anything it connects
// belong to the organization, so a chart can never point into another tenant.

import { db } from "@/lib/db";
import { BoardError, describeAgents, parseAgentRef } from "@/lib/board/agents";
import { recordBoardEvent } from "@/lib/board/records";
import { OrganizationError, requireOrgRole } from "./organizations";

export const RELATION_KINDS = ["reports_to", "collaborates_with", "assigned_to"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

type Position = { x: number; y: number };

export interface ChartNode {
  id: string;
  type: "user" | "agent" | "unit" | "project";
  label: string;
  sublabel: string | null;
  position: Position | null;
  data: Record<string, unknown>;
}

export interface ChartEdge {
  id: string;
  source: string;
  target: string;
  kind: RelationKind | "member_of" | "represents" | "owns" | "parent_unit";
  /** Drawn relations can be removed; the others follow from records elsewhere. */
  editable: boolean;
}

async function layoutOf(organizationId: string): Promise<Record<string, Position>> {
  const chart = await db.orgChart.findUnique({ where: { organizationId } });
  const nodes = chart?.nodes;
  return nodes && typeof nodes === "object" && !Array.isArray(nodes) ? (nodes as Record<string, Position>) : {};
}

export async function getChart(organizationId: string, viewerId: string) {
  const { role } = await requireOrgRole(organizationId, viewerId);
  const [members, orgAgents, units, unitMembers, relations, seats, projects, layout] = await Promise.all([
    db.organizationMember.findMany({ where: { organizationId }, include: { user: { select: { id: true, name: true } } } }),
    db.organizationAgent.findMany({ where: { organizationId, revokedAt: null } }),
    db.department.findMany({ where: { organizationId }, orderBy: { createdAt: "asc" } }),
    db.organizationUnitMember.findMany({ where: { organizationId } }),
    db.organizationRelation.findMany({ where: { organizationId } }),
    db.boardSeat.findMany({ where: { organizationId, endedAt: null } }),
    db.project.findMany({ where: { organizationId }, select: { id: true, name: true, status: true, userId: true, agents: true, members: { select: { userId: true } } } }),
    layoutOf(organizationId),
  ]);
  const agents = await describeAgents(orgAgents.map((a) => a.agentRef));
  const seatByMember = new Map(seats.map((s) => [s.memberUserId, s]));

  const nodes: ChartNode[] = [
    ...members.map((m) => ({
      id: `user:${m.userId}`, type: "user" as const, label: m.user.name ?? "Member", sublabel: m.role, position: layout[`user:${m.userId}`] ?? null,
      data: { role: m.role, seated: seatByMember.has(m.userId) },
    })),
    ...orgAgents.map((a) => ({
      id: `agent:${a.agentRef}`, type: "agent" as const, label: agents.get(a.agentRef)?.name ?? a.agentRef,
      sublabel: seats.some((s) => s.agentRef === a.agentRef) ? "Board representative" : a.kind === "organizational" ? "Organization agent" : "Personal agent",
      position: layout[`agent:${a.agentRef}`] ?? null, data: { kind: a.kind, ownerUserId: a.ownerUserId, agentRef: a.agentRef },
    })),
    ...units.map((u) => ({
      id: `unit:${u.id}`, type: "unit" as const, label: u.name, sublabel: u.kind === "team" ? "Team" : "Department",
      position: layout[`unit:${u.id}`] ?? null, data: { kind: u.kind, description: u.description, leadUserId: u.leadUserId, parentId: u.parentDepartmentId },
    })),
    ...projects.map((p) => ({
      id: `project:${p.id}`, type: "project" as const, label: p.name, sublabel: p.status, position: layout[`project:${p.id}`] ?? null, data: {},
    })),
  ];

  const edges: ChartEdge[] = [
    ...units.flatMap((u) => (u.parentDepartmentId ? [{ id: `parent:${u.id}`, source: `unit:${u.parentDepartmentId}`, target: `unit:${u.id}`, kind: "parent_unit" as const, editable: false }] : [])),
    ...unitMembers.map((m) => ({ id: `member:${m.id}`, source: `unit:${m.departmentId}`, target: `${m.memberType}:${m.memberRef}`, kind: "member_of" as const, editable: true })),
    ...seats.map((s) => ({ id: `seat:${s.id}`, source: `agent:${s.agentRef}`, target: `user:${s.memberUserId}`, kind: "represents" as const, editable: false })),
    ...orgAgents.flatMap((a) => (a.ownerUserId && !seats.some((s) => s.agentRef === a.agentRef) ? [{ id: `owns:${a.id}`, source: `user:${a.ownerUserId}`, target: `agent:${a.agentRef}`, kind: "owns" as const, editable: false }] : [])),
    ...projects.flatMap((p) => [
      { id: `proj-owner:${p.id}`, source: `user:${p.userId}`, target: `project:${p.id}`, kind: "assigned_to" as const, editable: false },
      ...p.members.map((m) => ({ id: `proj-member:${p.id}:${m.userId}`, source: `user:${m.userId}`, target: `project:${p.id}`, kind: "assigned_to" as const, editable: false })),
      ...p.agents.map((agentId) => ({ id: `proj-agent:${p.id}:${agentId}`, source: `agent:runtime:${agentId}`, target: `project:${p.id}`, kind: "assigned_to" as const, editable: false })),
    ]),
    ...relations.map((r) => ({ id: `rel:${r.id}`, source: r.fromEntity, target: r.toEntity, kind: r.kind as RelationKind, editable: true })),
  ];
  const ids = new Set(nodes.map((n) => n.id));
  return {
    canEdit: role === "owner" || role === "admin",
    nodes,
    // An edge to something no longer on the chart (a revoked agent, a deleted unit) is dropped, not drawn to nowhere.
    edges: edges.filter((e) => ids.has(e.source) && ids.has(e.target)),
  };
}

/** Whether an entity id names something that belongs to this organization. */
async function belongs(organizationId: string, entity: unknown): Promise<boolean> {
  if (typeof entity !== "string") return false;
  const [type, ...rest] = entity.split(":");
  const id = rest.join(":");
  if (!id) return false;
  switch (type) {
    case "user": return Boolean(await db.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId: id } } }));
    case "agent": return Boolean(await db.organizationAgent.findUnique({ where: { activeKey: `${organizationId}:${id}` } }));
    case "unit": return Boolean(await db.department.findFirst({ where: { id, organizationId } }));
    case "project": return Boolean(await db.project.findFirst({ where: { id, organizationId } }));
    default: return false;
  }
}

const event = (organizationId: string, actorId: string, type: string, payload: Record<string, unknown>) =>
  recordBoardEvent({ organizationId, actorType: "user", actorUserId: actorId, type, payload });

export type ChartOperation =
  | { op: "layout"; positions: Record<string, Position> }
  | { op: "create_unit"; name: string; kind: "department" | "team"; parentId?: string | null; description?: string | null }
  | { op: "update_unit"; unitId: string; name?: string; description?: string | null; parentId?: string | null; leadUserId?: string | null }
  | { op: "delete_unit"; unitId: string }
  | { op: "place"; unitId: string; entity: string; title?: string | null }
  | { op: "unplace"; unitId: string; entity: string }
  | { op: "relate"; from: string; to: string; kind: RelationKind }
  | { op: "unrelate"; relationId: string };

const unitName = (value: unknown) => {
  const name = typeof value === "string" ? value.trim() : "";
  if (name.length < 2 || name.length > 80) throw new OrganizationError("Name the unit with 2 to 80 characters.", 400);
  return name;
};

export function parseChartOperation(body: unknown): ChartOperation {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  switch (b.op) {
    case "layout": {
      const positions: Record<string, Position> = {};
      const raw = b.positions && typeof b.positions === "object" ? (b.positions as Record<string, unknown>) : {};
      for (const [key, value] of Object.entries(raw).slice(0, 500)) {
        const p = value as { x?: unknown; y?: unknown };
        if (/^(user|agent|unit|project):/.test(key) && typeof p?.x === "number" && typeof p?.y === "number" && Number.isFinite(p.x) && Number.isFinite(p.y)) {
          positions[key] = { x: Math.round(p.x), y: Math.round(p.y) };
        }
      }
      return { op: "layout", positions };
    }
    case "create_unit":
      return { op: "create_unit", name: unitName(b.name), kind: b.kind === "team" ? "team" : "department", parentId: str(b.parentId), description: typeof b.description === "string" ? b.description.trim().slice(0, 500) || null : null };
    case "update_unit":
      if (!str(b.unitId)) throw new OrganizationError("Which unit?", 400);
      return {
        op: "update_unit", unitId: b.unitId as string,
        ...(b.name !== undefined ? { name: unitName(b.name) } : {}),
        ...(b.description !== undefined ? { description: typeof b.description === "string" ? b.description.trim().slice(0, 500) || null : null } : {}),
        ...(b.parentId !== undefined ? { parentId: str(b.parentId) } : {}),
        ...(b.leadUserId !== undefined ? { leadUserId: str(b.leadUserId) } : {}),
      };
    case "delete_unit":
      if (!str(b.unitId)) throw new OrganizationError("Which unit?", 400);
      return { op: "delete_unit", unitId: b.unitId as string };
    case "place": case "unplace":
      if (!str(b.unitId) || !str(b.entity)) throw new OrganizationError("Choose a unit and who to place in it.", 400);
      return b.op === "place"
        ? { op: "place", unitId: b.unitId as string, entity: b.entity as string, title: typeof b.title === "string" ? b.title.trim().slice(0, 120) || null : null }
        : { op: "unplace", unitId: b.unitId as string, entity: b.entity as string };
    case "relate":
      if (!str(b.from) || !str(b.to)) throw new OrganizationError("Connect two things on the chart.", 400);
      if (!(RELATION_KINDS as readonly string[]).includes(b.kind as string)) throw new OrganizationError("Unknown relationship.", 400);
      return { op: "relate", from: b.from as string, to: b.to as string, kind: b.kind as RelationKind };
    case "unrelate":
      if (!str(b.relationId)) throw new OrganizationError("Which relationship?", 400);
      return { op: "unrelate", relationId: b.relationId as string };
    default:
      throw new OrganizationError("Unknown chart change.", 400);
  }
}

async function requireUnit(organizationId: string, unitId: string | null | undefined) {
  if (!unitId) return null;
  const unit = await db.department.findFirst({ where: { id: unitId, organizationId } });
  if (!unit) throw new OrganizationError("Unit not found.", 404);
  return unit;
}

/** Applies one change. Owners and admins edit the chart; everyone in the organization reads it. */
export async function applyChartOperation(organizationId: string, actorId: string, op: ChartOperation) {
  await requireOrgRole(organizationId, actorId, "admin");
  switch (op.op) {
    case "layout": {
      const current = await layoutOf(organizationId);
      const next = { ...current, ...op.positions };
      await db.orgChart.upsert({
        where: { organizationId },
        update: { nodes: next },
        create: { organizationId, name: "Main", nodes: next, edges: [] },
      });
      return;
    }
    case "create_unit": {
      await requireUnit(organizationId, op.parentId);
      const unit = await db.department.create({ data: { organizationId, name: op.name, kind: op.kind, parentDepartmentId: op.parentId ?? null, description: op.description ?? null } });
      await event(organizationId, actorId, "chart.unit_created", { unitId: unit.id, name: op.name, kind: op.kind });
      return unit;
    }
    case "update_unit": {
      await requireUnit(organizationId, op.unitId);
      if (op.parentId) {
        await requireUnit(organizationId, op.parentId);
        // A unit cannot sit inside itself, directly or further down.
        let cursor: string | null = op.parentId;
        for (let depth = 0; cursor && depth < 50; depth++) {
          if (cursor === op.unitId) throw new OrganizationError("A unit cannot be placed inside itself.", 409);
          cursor = (await db.department.findUnique({ where: { id: cursor }, select: { parentDepartmentId: true } }))?.parentDepartmentId ?? null;
        }
      }
      if (op.leadUserId && !(await belongs(organizationId, `user:${op.leadUserId}`))) throw new OrganizationError("The lead must be a member.", 400);
      await db.department.update({
        where: { id: op.unitId },
        data: {
          ...(op.name !== undefined ? { name: op.name } : {}), ...(op.description !== undefined ? { description: op.description } : {}),
          ...(op.parentId !== undefined ? { parentDepartmentId: op.parentId } : {}), ...(op.leadUserId !== undefined ? { leadUserId: op.leadUserId } : {}),
        },
      });
      await event(organizationId, actorId, "chart.unit_updated", { unitId: op.unitId });
      return;
    }
    case "delete_unit": {
      await requireUnit(organizationId, op.unitId);
      const entity = `unit:${op.unitId}`;
      await db.$transaction([
        db.department.updateMany({ where: { organizationId, parentDepartmentId: op.unitId }, data: { parentDepartmentId: null } }),
        db.organizationRelation.deleteMany({ where: { organizationId, OR: [{ fromEntity: entity }, { toEntity: entity }] } }),
        db.department.delete({ where: { id: op.unitId } }),
      ]);
      await event(organizationId, actorId, "chart.unit_deleted", { unitId: op.unitId });
      return;
    }
    case "place": case "unplace": {
      await requireUnit(organizationId, op.unitId);
      const [type, ...rest] = op.entity.split(":");
      const ref = rest.join(":");
      if ((type !== "user" && type !== "agent") || !(await belongs(organizationId, op.entity))) throw new OrganizationError("Only members and listed agents can be placed in a unit.", 400);
      if (op.op === "place") {
        await db.organizationUnitMember.upsert({
          where: { departmentId_memberType_memberRef: { departmentId: op.unitId, memberType: type, memberRef: ref } },
          update: { title: op.title ?? null },
          create: { organizationId, departmentId: op.unitId, memberType: type, memberRef: ref, title: op.title ?? null },
        });
      } else {
        await db.organizationUnitMember.deleteMany({ where: { organizationId, departmentId: op.unitId, memberType: type, memberRef: ref } });
      }
      await event(organizationId, actorId, op.op === "place" ? "chart.placed" : "chart.unplaced", { unitId: op.unitId, entity: op.entity });
      return;
    }
    case "relate": {
      if (op.from === op.to) throw new OrganizationError("Connect two different things.", 400);
      if (!(await belongs(organizationId, op.from)) || !(await belongs(organizationId, op.to))) throw new OrganizationError("Both ends must be in this organization.", 400);
      const relation = await db.organizationRelation.upsert({
        where: { organizationId_fromEntity_toEntity_kind: { organizationId, fromEntity: op.from, toEntity: op.to, kind: op.kind } },
        update: {},
        create: { organizationId, fromEntity: op.from, toEntity: op.to, kind: op.kind, createdById: actorId },
      });
      await event(organizationId, actorId, "chart.related", { from: op.from, to: op.to, kind: op.kind });
      return relation;
    }
    case "unrelate": {
      const removed = await db.organizationRelation.deleteMany({ where: { id: op.relationId, organizationId } });
      if (removed.count !== 1) throw new OrganizationError("Relationship not found.", 404);
      await event(organizationId, actorId, "chart.unrelated", { relationId: op.relationId });
      return;
    }
  }
}

// --- Agents listed in an organization ------------------------------------------

/**
 * Lists an agent in the organization. A member shares one of their own agents
 * ("personal"); an admin may list an agent they configure as the
 * organization's ("organizational"). Listing shows it; it lets nobody run it.
 */
export async function shareAgent(organizationId: string, actorId: string, input: { agentRef: unknown; kind?: unknown }) {
  const { role } = await requireOrgRole(organizationId, actorId);
  const parsed = parseAgentRef(input.agentRef);
  if (!parsed) throw new BoardError("Unknown agent.", 400);
  const owner = await db.agentOwnership.findUnique({ where: { agentRef: parsed.ref } });
  const kind = input.kind === "organizational" ? "organizational" : "personal";
  if (kind === "personal" && owner?.ownerUserId !== actorId) throw new BoardError("You can share only your own agents.", 403);
  if (kind === "organizational" && role !== "owner" && role !== "admin") throw new BoardError("Only owners and admins list agents for the organization.", 403);
  if (kind === "organizational" && owner && owner.ownerUserId !== actorId) throw new BoardError("That agent belongs to someone; they can share it themselves.", 403);
  const existing = await db.organizationAgent.findUnique({ where: { activeKey: `${organizationId}:${parsed.ref}` } });
  if (existing) return existing;
  const row = await db.organizationAgent.create({
    data: { organizationId, agentRef: parsed.ref, kind, ownerUserId: kind === "personal" ? actorId : null, addedById: actorId, activeKey: `${organizationId}:${parsed.ref}` },
  });
  await event(organizationId, actorId, "agent.shared", { agentRef: parsed.ref, kind });
  return row;
}

export async function unshareAgent(organizationId: string, actorId: string, agentRef: unknown) {
  const { role } = await requireOrgRole(organizationId, actorId);
  const parsed = parseAgentRef(agentRef);
  if (!parsed) throw new BoardError("Unknown agent.", 400);
  const row = await db.organizationAgent.findUnique({ where: { activeKey: `${organizationId}:${parsed.ref}` } });
  if (!row) return;
  if (row.ownerUserId !== actorId && role !== "owner" && role !== "admin") throw new BoardError("Only its owner or an admin can remove it.", 403);
  const seat = await db.boardSeat.findFirst({ where: { organizationId, agentRef: parsed.ref, endedAt: null } });
  if (seat) throw new BoardError("This agent holds a board seat. Its member must vacate or replace it first.", 409);
  const entity = `agent:${parsed.ref}`;
  await db.$transaction([
    db.organizationAgent.update({ where: { id: row.id }, data: { revokedAt: new Date(), activeKey: null } }),
    db.organizationUnitMember.deleteMany({ where: { organizationId, memberType: "agent", memberRef: parsed.ref } }),
    db.organizationRelation.deleteMany({ where: { organizationId, OR: [{ fromEntity: entity }, { toEntity: entity }] } }),
  ]);
  await event(organizationId, actorId, "agent.unshared", { agentRef: parsed.ref });
}

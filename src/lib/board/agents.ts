// Which agent is whose, and whether it may act right now.
//
// An agent reference is "runtime:<agentId>" for a Sentinel runtime agent
// (src/lib/agents/registry.ts) or "bot:<botId>" for a workspace bot. Who an
// agent answers to is recorded in AgentOwnership by someone who controls it;
// it is never inferred from a name. Every board turn re-checks the whole
// chain (membership, ownership, runtime permission) at the moment it runs, so
// a person who leaves, loses a permission or gives an agent away stops being
// represented by it at once.

import { db } from "@/lib/db";
import { getVpsAgent } from "@/lib/agents/registry";
import { RUNTIME_AGENT_MAP } from "@/lib/agents/runtime/chat-routing";
import { RUNTIME_PERMISSIONS } from "@/lib/agents/runtime/authorization";
import { getRuntimeView } from "@/lib/agents/runtime/service";
import type { RuntimeView } from "@/lib/agents/runtime/types";
import { userHasWorkspacePermission } from "@/lib/workspaces/authorization";
import { writeAuditLog } from "@/lib/workspaces/audit";

export class BoardError extends Error {
  constructor(message: string, public readonly status: 400 | 403 | 404 | 409) {
    super(message);
    this.name = "BoardError";
  }
}

export type AgentRef = `runtime:${string}` | `bot:${string}`;

export function parseAgentRef(value: unknown): { kind: "runtime" | "bot"; id: string; ref: AgentRef } | null {
  if (typeof value !== "string") return null;
  const match = /^(runtime|bot):([A-Za-z0-9_-]{1,80})$/.exec(value);
  if (!match) return null;
  return { kind: match[1] as "runtime" | "bot", id: match[2], ref: value as AgentRef };
}

export interface AgentDescription {
  ref: AgentRef;
  kind: "runtime" | "bot";
  name: string;
  /** Whether Sentinel can run this agent in the boardroom. */
  canSpeak: boolean;
  exists: boolean;
}

/** A display name and whether the agent can sit on a board. Never throws. */
export async function describeAgent(ref: string): Promise<AgentDescription> {
  const parsed = parseAgentRef(ref);
  if (!parsed) return { ref: ref as AgentRef, kind: "runtime", name: ref, canSpeak: false, exists: false };
  if (parsed.kind === "runtime") {
    const agent = getVpsAgent(parsed.id);
    return { ref: parsed.ref, kind: "runtime", name: agent?.name ?? parsed.id, canSpeak: Boolean(agent && RUNTIME_AGENT_MAP[parsed.id]), exists: Boolean(agent) };
  }
  const bot = await db.bot.findUnique({ where: { id: parsed.id }, select: { name: true, status: true } }).catch(() => null);
  // Bots run through orchestration, not a conversational runtime session; they
  // can be shown and shared, but do not take a board seat in this phase.
  return { ref: parsed.ref, kind: "bot", name: bot?.name ?? "Removed bot", canSpeak: false, exists: Boolean(bot) };
}

export async function describeAgents(refs: string[]): Promise<Map<string, AgentDescription>> {
  const unique = [...new Set(refs)];
  const rows = await Promise.all(unique.map(describeAgent));
  return new Map(rows.map((row) => [row.ref, row]));
}

/** The workspace whose permissions govern an agent: its runtime's, or its bot's. */
async function governingWorkspace(ref: string): Promise<{ workspaceId: string | null; runtime: RuntimeView | null }> {
  const parsed = parseAgentRef(ref);
  if (!parsed) return { workspaceId: null, runtime: null };
  if (parsed.kind === "runtime") {
    const route = RUNTIME_AGENT_MAP[parsed.id];
    const runtime = route ? await getRuntimeView(route.runtimeId) : null;
    return { workspaceId: runtime?.workspaceId ?? null, runtime };
  }
  const bot = await db.bot.findUnique({ where: { id: parsed.id }, select: { workspaceId: true } });
  return { workspaceId: bot?.workspaceId ?? null, runtime: null };
}

export async function agentOwner(ref: string): Promise<string | null> {
  const row = await db.agentOwnership.findUnique({ where: { agentRef: ref }, select: { ownerUserId: true } });
  return row?.ownerUserId ?? null;
}

/**
 * Records whose agent this is. Only someone who may configure the agent's
 * runtime (or its bot's workspace) can say so, and only for someone who could
 * actually run it: an owner who cannot execute their own agent is no owner.
 */
export async function assignAgentOwner(input: { agentRef: unknown; ownerUserId: unknown; actorId: string }) {
  const parsed = parseAgentRef(input.agentRef);
  if (!parsed) throw new BoardError("Unknown agent.", 400);
  if (typeof input.ownerUserId !== "string" || !input.ownerUserId) throw new BoardError("Choose who the agent belongs to.", 400);
  const { workspaceId } = await governingWorkspace(parsed.ref);
  if (!workspaceId) throw new BoardError("That agent is not assigned to a workspace, so nobody can own it yet.", 409);
  if (!(await userHasWorkspacePermission(input.actorId, workspaceId, RUNTIME_PERMISSIONS.configure))) {
    throw new BoardError("Only someone who configures this agent can say whose it is.", 403);
  }
  const owner = await db.user.findUnique({ where: { id: input.ownerUserId }, select: { id: true } });
  if (!owner) throw new BoardError("That person was not found.", 404);
  if (!(await userHasWorkspacePermission(owner.id, workspaceId, RUNTIME_PERMISSIONS.execute))) {
    throw new BoardError("That person cannot run this agent, so it cannot be theirs. Give them the operator role first.", 409);
  }
  const previous = await agentOwner(parsed.ref);
  await db.agentOwnership.upsert({
    where: { agentRef: parsed.ref },
    update: { ownerUserId: owner.id, assignedById: input.actorId },
    create: { agentRef: parsed.ref, ownerUserId: owner.id, assignedById: input.actorId },
  });
  if (previous && previous !== owner.id) {
    // A changed owner ends every seat and listing the old owner held with this agent.
    const now = new Date();
    await db.$transaction([
      db.boardSeat.updateMany({ where: { agentRef: parsed.ref, endedAt: null }, data: { endedAt: now, endedReason: "ownership_changed", memberKey: null, agentKey: null } }),
      db.organizationAgent.updateMany({ where: { agentRef: parsed.ref, ownerUserId: previous, revokedAt: null }, data: { revokedAt: now, activeKey: null } }),
    ]);
  }
  await writeAuditLog({ userId: input.actorId, workspaceId, action: "agent.ownership_assigned", entityType: "agent", entityId: parsed.ref, details: { ownerUserId: owner.id, previous } });
}

/** Agents this person owns and could run right now. These are the ones they may appoint or share. */
export async function agentsOwnedBy(userId: string): Promise<Array<AgentDescription & { runnable: boolean }>> {
  const owned = await db.agentOwnership.findMany({ where: { ownerUserId: userId }, select: { agentRef: true } });
  const out: Array<AgentDescription & { runnable: boolean }> = [];
  for (const { agentRef } of owned) {
    const description = await describeAgent(agentRef);
    if (!description.exists) continue;
    const { workspaceId } = await governingWorkspace(agentRef);
    const runnable = Boolean(workspaceId) && (await userHasWorkspacePermission(userId, workspaceId!, RUNTIME_PERMISSIONS.execute));
    out.push({ ...description, runnable });
  }
  return out;
}

export interface SpeakingAgent {
  agentId: string;
  name: string;
  runtime: RuntimeView;
}

/**
 * Whether `memberUserId` may have `agentRef` act for them in this
 * organization at this moment, and the runtime to run it on. This is the
 * single gate every board and representative turn passes. It reads no
 * session: the turn runs on the member's authority, checked here, not on
 * whoever's request happened to start the runner.
 */
export async function authorizeAgentFor(input: { organizationId: string; memberUserId: string; agentRef: string }): Promise<SpeakingAgent> {
  const parsed = parseAgentRef(input.agentRef);
  if (!parsed) throw new BoardError("Unknown agent.", 400);
  const membership = await db.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId: input.organizationId, userId: input.memberUserId } },
    select: { id: true },
  });
  if (!membership) throw new BoardError("Its member is no longer in this organization.", 403);
  if ((await agentOwner(parsed.ref)) !== input.memberUserId) throw new BoardError("That agent is not this member's.", 403);
  if (parsed.kind !== "runtime") throw new BoardError("Bots cannot speak in the boardroom yet. Appoint a runtime agent.", 409);
  const agent = getVpsAgent(parsed.id);
  const route = RUNTIME_AGENT_MAP[parsed.id];
  if (!agent || !route) throw new BoardError(`${parsed.id} is not an agent that can take part.`, 409);
  const runtime = await getRuntimeView(route.runtimeId);
  if (!runtime?.workspaceId) throw new BoardError(`${agent.name}'s runtime is not assigned to a workspace.`, 409);
  if (!(await userHasWorkspacePermission(input.memberUserId, runtime.workspaceId, RUNTIME_PERMISSIONS.execute))) {
    throw new BoardError(`Its member can no longer run ${agent.name}.`, 403);
  }
  return { agentId: parsed.id, name: agent.name, runtime };
}

/**
 * Runtime agents this person configures, with who owns each, for the screen
 * where ownership is recorded. People they could assign an agent to are the
 * members of the organizations they belong to.
 */
export async function ownershipBoard(actorId: string) {
  const agents: Array<{ ref: AgentRef; name: string; owner: { id: string; name: string } | null }> = [];
  for (const agentId of Object.keys(RUNTIME_AGENT_MAP)) {
    const ref = `runtime:${agentId}` as AgentRef;
    const description = await describeAgent(ref);
    if (!description.exists) continue;
    const { workspaceId } = await governingWorkspace(ref);
    if (!workspaceId || !(await userHasWorkspacePermission(actorId, workspaceId, RUNTIME_PERMISSIONS.configure))) continue;
    const ownership = await db.agentOwnership.findUnique({ where: { agentRef: ref } });
    const owner = ownership ? await db.user.findUnique({ where: { id: ownership.ownerUserId }, select: { id: true, name: true } }) : null;
    agents.push({ ref, name: description.name, owner: owner ? { id: owner.id, name: owner.name ?? "Member" } : null });
  }
  const orgIds = (await db.organizationMember.findMany({ where: { userId: actorId }, select: { organizationId: true } })).map((m) => m.organizationId);
  const people = await db.organizationMember.findMany({
    where: { organizationId: { in: orgIds } }, distinct: ["userId"], include: { user: { select: { id: true, name: true } } },
  });
  return { agents, people: people.map((p) => ({ id: p.user.id, name: p.user.name ?? "Member" })) };
}

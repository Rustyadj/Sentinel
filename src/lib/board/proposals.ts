// Proposals: requests for help, from draft to decision, and everything people
// may do to one. People never post in the boardroom; what they can do is
// listed here, each with who may do it:
//
//   create / edit draft / submit   the proposer (a member holding a seat)
//   cancel                         the proposer before a decision, or the owner
//   reconsider                     the proposer after a decline, stall or
//                                  cancellation; the owner after anything but
//                                  a conversion to a project
//   continue without answers       the proposer or the owner, while the board
//                                  waits on clarification
//   pause / resume / research /    the organization's owner only
//   override / veto / suspend
//   authorize or decline an offer  the member whose offer it is, only
//   convert to project             the proposer or the owner, once approved
//
// Every one of them is recorded as a BoardEvent.

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { requireOrgRole } from "@/lib/people/organizations";
import { BoardError, describeAgents, parseAgentRef } from "./agents";
import { appendBoardMessage, recordBoardEvent } from "./records";
import { FINAL_STATUSES, recoverIfStalled, RUNNING_STATUSES, startRun } from "./runner";
import { DEFAULT_BUDGET, DEFAULT_VOTING_RULE, isRequestType, parseVotingRule, type VotingRule } from "./voting";

export const MIN_SEATS_TO_DECIDE = 2;

const text = (value: unknown, field: string, min: number, max: number) => {
  const v = typeof value === "string" ? value.trim() : "";
  if (v.length < min) throw new BoardError(`${field} is too short.`, 400);
  if (v.length > max) throw new BoardError(`${field} is longer than ${max} characters.`, 400);
  return v;
};

function parseEvidence(value: unknown): Array<{ label: string; detail: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BoardError("Evidence must be a list.", 400);
  return value.slice(0, 12).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const label = typeof r.label === "string" ? r.label.trim().slice(0, 120) : "";
    const detail = typeof r.detail === "string" ? r.detail.trim().slice(0, 1_000) : "";
    return label || detail ? [{ label: label || "Note", detail }] : [];
  });
}

/** The organization's board rules, from its settings. */
export function boardRulesOf(settings: Prisma.JsonValue): VotingRule {
  const board = settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as Record<string, unknown>).board : null;
  const rule = board && typeof board === "object" ? (board as Record<string, unknown>).votingRule : null;
  return parseVotingRule(rule, DEFAULT_VOTING_RULE);
}

export async function setBoardRules(organizationId: string, actorId: string, input: unknown) {
  const { org } = await requireOrgRole(organizationId, actorId, "owner");
  const rule = parseVotingRule(input, boardRulesOf(org.settings));
  const settings = { ...(org.settings && typeof org.settings === "object" && !Array.isArray(org.settings) ? (org.settings as Record<string, unknown>) : {}), board: { votingRule: rule } };
  await db.organization.update({ where: { id: organizationId }, data: { settings: settings as unknown as Prisma.InputJsonValue } });
  await recordBoardEvent({ organizationId, actorType: "user", actorUserId: actorId, type: "board.rules_changed", payload: { votingRule: rule } });
  return rule;
}

async function loadProposal(organizationId: string, proposalId: string) {
  const proposal = typeof proposalId === "string" ? await db.boardProposal.findUnique({ where: { id: proposalId } }) : null;
  // Another organization's proposal is "not found", never "forbidden".
  if (!proposal || proposal.organizationId !== organizationId) throw new BoardError("Proposal not found.", 404);
  return proposal;
}

export async function createProposal(organizationId: string, actorId: string, input: Record<string, unknown>) {
  await requireOrgRole(organizationId, actorId);
  if (!isRequestType(input.requestType)) throw new BoardError("Choose what kind of help this is.", 400);
  const proposal = await db.boardProposal.create({
    data: {
      organizationId, proposerUserId: actorId, requestType: input.requestType,
      title: text(input.title, "The title", 4, 160),
      summary: text(input.summary, "The summary", 20, 4_000),
      requestedAssistance: text(input.requestedAssistance, "The help requested", 10, 4_000),
      evidence: parseEvidence(input.evidence),
    },
  });
  await recordBoardEvent({ organizationId, proposalId: proposal.id, actorType: "user", actorUserId: actorId, type: "proposal.created", payload: { requestType: proposal.requestType } });
  if (input.submit === true) return submitProposal(organizationId, proposal.id, actorId);
  return proposal;
}

export async function updateDraft(organizationId: string, proposalId: string, actorId: string, input: Record<string, unknown>) {
  await requireOrgRole(organizationId, actorId);
  const proposal = await loadProposal(organizationId, proposalId);
  if (proposal.proposerUserId !== actorId) throw new BoardError("Only the proposer can edit a proposal.", 403);
  if (proposal.status !== "draft") throw new BoardError("Only a draft can be edited.", 409);
  const data: Prisma.BoardProposalUpdateInput = {};
  if (input.title !== undefined) data.title = text(input.title, "The title", 4, 160);
  if (input.summary !== undefined) data.summary = text(input.summary, "The summary", 20, 4_000);
  if (input.requestedAssistance !== undefined) data.requestedAssistance = text(input.requestedAssistance, "The help requested", 10, 4_000);
  if (input.requestType !== undefined) {
    if (!isRequestType(input.requestType)) throw new BoardError("Choose what kind of help this is.", 400);
    data.requestType = input.requestType;
  }
  if (input.evidence !== undefined) data.evidence = parseEvidence(input.evidence);
  return db.boardProposal.update({ where: { id: proposal.id }, data });
}

/**
 * Sends a draft to the board. The voting rule and budget are frozen onto the
 * proposal here, so changing the board's rules later never changes how an
 * open proposal is decided.
 */
export async function submitProposal(organizationId: string, proposalId: string, actorId: string) {
  const { org } = await requireOrgRole(organizationId, actorId);
  const proposal = await loadProposal(organizationId, proposalId);
  if (proposal.proposerUserId !== actorId) throw new BoardError("Only the proposer can submit a proposal.", 403);
  if (proposal.status !== "draft") throw new BoardError("This proposal has already been submitted.", 409);
  if (org.boardSuspendedAt) throw new BoardError("The board is suspended by the owner.", 409);
  const seats = await db.boardSeat.findMany({ where: { organizationId, endedAt: null }, select: { memberUserId: true } });
  if (!seats.some((s) => s.memberUserId === actorId)) {
    throw new BoardError("Appoint your representative first: the board asks the proposer questions through them.", 409);
  }
  if (seats.length < MIN_SEATS_TO_DECIDE) throw new BoardError(`The board needs at least ${MIN_SEATS_TO_DECIDE} seated representatives to decide anything.`, 409);

  const submitted = await db.boardProposal.updateMany({
    where: { id: proposal.id, status: "draft" },
    data: { status: "submitted", submittedAt: new Date(), votingRule: boardRulesOf(org.settings) as object, budget: DEFAULT_BUDGET as object, lastActivityAt: new Date() },
  });
  if (submitted.count !== 1) throw new BoardError("This proposal has already been submitted.", 409);
  await recordBoardEvent({ organizationId, proposalId, actorType: "user", actorUserId: actorId, type: "proposal.submitted" });
  await appendBoardMessage({ organizationId, proposalId, author: { type: "system" }, kind: "intake", content: `New request for help: ${proposal.title}`, meta: { requestType: proposal.requestType } });
  await startRun(proposal.id);
  return db.boardProposal.findUniqueOrThrow({ where: { id: proposal.id } });
}

export type ProposalAction =
  | { action: "cancel"; reason?: string }
  | { action: "reconsider"; reason?: string }
  | { action: "continue" }
  | { action: "pause" }
  | { action: "resume" }
  | { action: "research"; question: string; seatId?: string }
  | { action: "override"; outcome: "approved" | "declined"; reason: string }
  | { action: "veto"; reason: string };

export function parseProposalAction(body: unknown): ProposalAction {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 1_000) : "";
  switch (b.action) {
    case "cancel": case "reconsider": return { action: b.action, reason: reason || undefined };
    case "continue": case "pause": case "resume": return { action: b.action };
    case "research": return { action: "research", question: text(b.question, "The research question", 10, 1_000), seatId: typeof b.seatId === "string" ? b.seatId : undefined };
    case "override":
      if (b.outcome !== "approved" && b.outcome !== "declined") throw new BoardError("Override to approved or declined.", 400);
      return { action: "override", outcome: b.outcome, reason: text(b.reason, "The reason", 4, 1_000) };
    case "veto": return { action: "veto", reason: text(b.reason, "The reason", 4, 1_000) };
    default: throw new BoardError("Unknown action.", 400);
  }
}

const OWNER_ACTIONS = new Set(["pause", "resume", "research", "override", "veto"]);

export async function actOnProposal(organizationId: string, proposalId: string, actorId: string, act: ProposalAction) {
  const { role } = await requireOrgRole(organizationId, actorId);
  const isOwner = role === "owner";
  const proposal = await loadProposal(organizationId, proposalId);
  const isProposer = proposal.proposerUserId === actorId;
  if (OWNER_ACTIONS.has(act.action) && !isOwner) throw new BoardError("Only the organization's owner can do that.", 403);
  const event = (type: string, payload: Record<string, unknown> = {}) =>
    recordBoardEvent({ organizationId, proposalId, actorType: "user", actorUserId: actorId, type, payload });
  const notice = (content: string, kind = "notice") => appendBoardMessage({ organizationId, proposalId, author: { type: "system" }, kind, content });
  const open = !(FINAL_STATUSES as readonly string[]).includes(proposal.status) && proposal.status !== "draft";

  switch (act.action) {
    case "cancel": {
      if (!isOwner && !(isProposer && (open || proposal.status === "draft"))) throw new BoardError("Only the proposer, before a decision, or the owner can cancel this.", 403);
      if (proposal.projectId) throw new BoardError("This proposal is already a project.", 409);
      await db.boardProposal.update({ where: { id: proposalId }, data: { status: "cancelled", outcome: "cancelled", outcomeSummary: act.reason ?? null, decidedAt: new Date(), executionId: randomUUID() } });
      await event("proposal.cancelled", { reason: act.reason ?? null, by: isOwner && !isProposer ? "owner" : "proposer" });
      await notice(`Cancelled by ${isOwner && !isProposer ? "the owner" : "the proposer"}.${act.reason ? ` ${act.reason}` : ""}`, "outcome");
      return;
    }
    case "reconsider": {
      const reconsiderable = isOwner ? ["approved", "declined", "cancelled", "stalled"] : ["declined", "cancelled", "stalled"];
      if (!isOwner && !isProposer) throw new BoardError("Only the proposer or the owner can ask for reconsideration.", 403);
      if (!reconsiderable.includes(proposal.status)) throw new BoardError("Only a decided, cancelled or stalled proposal can be reconsidered.", 409);
      if (proposal.projectId) throw new BoardError("This proposal is already a project.", 409);
      if (!isOwner && proposal.outcome === "vetoed") throw new BoardError("The owner vetoed this. Only the owner can reopen it.", 403);
      await db.$transaction(async (tx) => {
        await tx.boardBallot.updateMany({ where: { proposalId, supersededAt: null }, data: { supersededAt: new Date(), activeKey: null } });
        await tx.boardProposal.update({
          where: { id: proposalId },
          data: { status: "deliberation", round: 0, clarifications: 0, turnsUsed: 0, recoveries: 0, outcome: null, outcomeSummary: null, tally: Prisma.DbNull, decidedAt: null, error: null, pausedAt: null, pausedById: null },
        });
        await recordBoardEvent({ organizationId, proposalId, actorType: "user", actorUserId: actorId, type: "proposal.reconsidered", payload: { reason: act.reason ?? null } }, tx);
      });
      await notice(`Reopened for reconsideration${act.reason ? `: ${act.reason}` : "."} Earlier ballots are set aside; research stands.`);
      await startRun(proposalId);
      return;
    }
    case "continue": {
      if (!isOwner && !isProposer) throw new BoardError("Only the proposer or the owner can move the board on.", 403);
      if (proposal.status !== "clarification") throw new BoardError("The board is not waiting on anyone.", 409);
      await db.boardProposal.update({ where: { id: proposalId }, data: { status: "deliberation" } });
      await event("proposal.clarification_skipped");
      await notice("The board continues without further answers.");
      await startRun(proposalId);
      return;
    }
    case "pause": {
      if (!open) throw new BoardError("Only an open proposal can be paused.", 409);
      if (proposal.pausedAt) return;
      // A new executionId retires the running run for good. Without it, the run would
      // count as live again the moment resume clears pausedAt, before resume's own
      // run takes over, and could act in between.
      await db.boardProposal.update({ where: { id: proposalId }, data: { pausedAt: new Date(), pausedById: actorId, executionId: randomUUID() } });
      await db.boardMessage.updateMany({ where: { proposalId, status: "speaking" }, data: { status: "failed", error: "Paused by the owner", completedAt: new Date() } });
      await event("owner.paused");
      await notice("Paused by the owner.");
      return;
    }
    case "resume": {
      if (!proposal.pausedAt) throw new BoardError("This proposal is not paused.", 409);
      await db.boardProposal.update({ where: { id: proposalId }, data: { pausedAt: null, pausedById: null, lastActivityAt: new Date() } });
      await db.boardResearchTask.updateMany({ where: { proposalId, status: "running" }, data: { status: "pending" } });
      await event("owner.resumed");
      await notice("Resumed by the owner.");
      await startRun(proposalId);
      return;
    }
    case "research": {
      if (!open) throw new BoardError("Research can be requested only while the board is still deciding.", 409);
      const seats = await db.boardSeat.findMany({ where: { organizationId, endedAt: null, ...(act.seatId ? { id: act.seatId } : {}) } });
      if (!seats.length) throw new BoardError(act.seatId ? "That representative is not seated." : "Nobody is seated.", 404);
      await db.$transaction(async (tx) => {
        await tx.boardResearchTask.createMany({ data: seats.map((seat) => ({ proposalId, seatId: seat.id, focus: "owner_request", question: act.question, requestedBy: actorId })) });
        // Ballots cast before new evidence arrived no longer stand.
        await tx.boardBallot.updateMany({ where: { proposalId, supersededAt: null }, data: { supersededAt: new Date(), activeKey: null } });
        // Retire any running run (see "pause") so it cannot move the proposal on from where it was.
        await tx.boardProposal.update({ where: { id: proposalId }, data: { status: "research", round: 0, executionId: randomUUID() } });
        await recordBoardEvent({ organizationId, proposalId, actorType: "user", actorUserId: actorId, type: "owner.research_requested", payload: { question: act.question, seats: seats.map((s) => s.id) } }, tx);
      });
      await notice(`The owner asked for more research: ${act.question}`);
      await startRun(proposalId);
      return;
    }
    case "override": {
      if (proposal.status === "draft") throw new BoardError("A draft has nothing to override.", 409);
      if (proposal.projectId) throw new BoardError("This proposal is already a project. Suspend the board to stop it.", 409);
      await db.boardProposal.update({
        where: { id: proposalId },
        data: { status: act.outcome, outcome: "overridden", outcomeSummary: `Owner override to ${act.outcome}: ${act.reason}`, decidedAt: new Date(), executionId: randomUUID(), pausedAt: null },
      });
      await event("owner.override", { outcome: act.outcome, reason: act.reason, previousStatus: proposal.status, previousOutcome: proposal.outcome });
      await notice(`The owner overrode the board: ${act.outcome}. ${act.reason}`, "outcome");
      return;
    }
    case "veto": {
      if (proposal.projectId) throw new BoardError("This proposal is already a project. Suspend the board to stop it.", 409);
      if (proposal.status === "declined" || proposal.status === "cancelled") throw new BoardError("There is nothing to veto.", 409);
      await db.boardProposal.update({
        where: { id: proposalId },
        data: { status: "declined", outcome: "vetoed", outcomeSummary: `Vetoed by the owner: ${act.reason}`, decidedAt: new Date(), executionId: randomUUID(), pausedAt: null },
      });
      await event("owner.veto", { reason: act.reason, previousStatus: proposal.status, previousOutcome: proposal.outcome });
      await notice(`Vetoed by the owner. ${act.reason}`, "outcome");
      return;
    }
  }
}

/**
 * Suspends or resumes everything the board does in an organization. While
 * suspended, no proposal runs, nothing converts into a project, and the rooms
 * of projects the board created are paused. Resuming unpauses only the rooms
 * the suspension paused.
 */
export async function setBoardSuspended(organizationId: string, actorId: string, suspended: boolean, reason?: string) {
  const { org } = await requireOrgRole(organizationId, actorId, "owner");
  if (Boolean(org.boardSuspendedAt) === suspended) return;
  if (suspended) {
    const rooms = await db.chatRoom.findMany({ where: { paused: false, project: { organizationId, boardProposalId: { not: null } } }, select: { id: true } });
    await db.$transaction([
      db.organization.update({ where: { id: organizationId }, data: { boardSuspendedAt: new Date(), boardSuspendedBy: actorId } }),
      // Retire every running run (see "pause"): resuming the board starts fresh ones.
      db.boardProposal.updateMany({ where: { organizationId, status: { in: [...RUNNING_STATUSES] } }, data: { executionId: randomUUID() } }),
      db.chatRoom.updateMany({ where: { id: { in: rooms.map((r) => r.id) } }, data: { paused: true } }),
      db.boardMessage.updateMany({ where: { organizationId, status: "speaking" }, data: { status: "failed", error: "The board was suspended", completedAt: new Date() } }),
    ]);
    await recordBoardEvent({ organizationId, actorType: "user", actorUserId: actorId, type: "owner.board_suspended", payload: { reason: reason ?? null, pausedRooms: rooms.map((r) => r.id) } });
    await appendBoardMessage({ organizationId, author: { type: "system" }, kind: "notice", content: `The owner suspended the board.${reason ? ` ${reason}` : ""}` });
    return;
  }
  const last = await db.boardEvent.findFirst({ where: { organizationId, type: "owner.board_suspended" }, orderBy: { createdAt: "desc" } });
  const paused = Array.isArray((last?.payload as { pausedRooms?: unknown } | null)?.pausedRooms) ? ((last!.payload as { pausedRooms: string[] }).pausedRooms) : [];
  await db.$transaction([
    db.organization.update({ where: { id: organizationId }, data: { boardSuspendedAt: null, boardSuspendedBy: null } }),
    db.chatRoom.updateMany({ where: { id: { in: paused } }, data: { paused: false } }),
  ]);
  await recordBoardEvent({ organizationId, actorType: "user", actorUserId: actorId, type: "owner.board_resumed", payload: { unpausedRooms: paused } });
  await appendBoardMessage({ organizationId, author: { type: "system" }, kind: "notice", content: "The owner resumed the board." });
  // Pick up whatever was mid-run when the board was suspended.
  const running = await db.boardProposal.findMany({ where: { organizationId, status: { in: [...RUNNING_STATUSES] }, pausedAt: null }, select: { id: true } });
  for (const p of running) await startRun(p.id);
}

// --- Commitments -------------------------------------------------------------

/** Only the member who would give the help can authorize it. Board approval never does. */
export async function decideCommitment(organizationId: string, commitmentId: string, actorId: string, decision: unknown) {
  await requireOrgRole(organizationId, actorId);
  if (decision !== "authorized" && decision !== "declined" && decision !== "withdrawn") throw new BoardError("Authorize, decline or withdraw.", 400);
  const commitment = await db.boardCommitment.findUnique({ where: { id: commitmentId }, include: { proposal: { select: { organizationId: true, projectId: true } } } });
  if (!commitment || commitment.proposal.organizationId !== organizationId) throw new BoardError("Offer not found.", 404);
  if (commitment.memberUserId !== actorId) throw new BoardError("Only the member whose help this is can decide.", 403);
  if (commitment.proposal.projectId && decision === "authorized") throw new BoardError("The project has already been set up. Join it from the project instead.", 409);
  await db.boardCommitment.update({ where: { id: commitmentId }, data: { status: decision, decidedAt: new Date() } });
  await recordBoardEvent({ organizationId, proposalId: commitment.proposalId, actorType: "user", actorUserId: actorId, type: `commitment.${decision}`, payload: { commitmentId, agentRef: commitment.agentRef } });
}

/** A member offers help on their own, without waiting for their representative to suggest it. */
export async function offerCommitment(organizationId: string, proposalId: string, actorId: string, input: { description: unknown; agentRef?: unknown }) {
  await requireOrgRole(organizationId, actorId);
  const proposal = await loadProposal(organizationId, proposalId);
  if (proposal.projectId) throw new BoardError("The project has already been set up.", 409);
  let agentRef: string | null = null;
  if (input.agentRef !== undefined && input.agentRef !== null && input.agentRef !== "") {
    const parsed = parseAgentRef(input.agentRef);
    if (!parsed) throw new BoardError("Unknown agent.", 400);
    const owned = await db.agentOwnership.findUnique({ where: { agentRef: parsed.ref } });
    if (owned?.ownerUserId !== actorId) throw new BoardError("You can only offer your own agents.", 403);
    agentRef = parsed.ref;
  }
  const commitment = await db.boardCommitment.create({
    data: { proposalId, memberUserId: actorId, agentRef, description: text(input.description, "The offer", 4, 400), status: "authorized", decidedAt: new Date() },
  });
  await recordBoardEvent({ organizationId, proposalId, actorType: "user", actorUserId: actorId, type: "commitment.offered_by_member", payload: { commitmentId: commitment.id, agentRef } });
  return commitment;
}

// --- Projects ----------------------------------------------------------------

/**
 * Turns an approved proposal into a shared project, on the same project,
 * membership, agent-grant, room and task records the rest of Sentinel uses.
 * The proposer owns it. Only members who authorized an offer join it, and
 * only agents their own members authorized are granted to it: nobody's
 * personal agent or time is used without their say.
 */
export async function convertToProject(organizationId: string, proposalId: string, actorId: string) {
  const { org, role } = await requireOrgRole(organizationId, actorId);
  const proposal = await loadProposal(organizationId, proposalId);
  if (proposal.proposerUserId !== actorId && role !== "owner") throw new BoardError("Only the proposer or the owner can start the project.", 403);
  if (org.boardSuspendedAt) throw new BoardError("The board is suspended by the owner.", 409);
  if (proposal.status !== "approved") throw new BoardError("Only an approved proposal becomes a project.", 409);
  if (proposal.requestType === "financial") {
    throw new BoardError("Financial support is decided here but not paid out: Sentinel does not move money. Record the approval and handle the transfer outside Sentinel.", 409);
  }
  if (proposal.projectId) return db.project.findUniqueOrThrow({ where: { id: proposal.projectId } });

  const commitments = await db.boardCommitment.findMany({ where: { proposalId, status: "authorized" } });
  const memberIds = [...new Set(commitments.map((c) => c.memberUserId))].filter((id) => id !== proposal.proposerUserId);
  // Members must still be in the organization; agents must still be their committing member's.
  const stillMembers = new Set((await db.organizationMember.findMany({ where: { organizationId, userId: { in: memberIds } }, select: { userId: true } })).map((m) => m.userId));
  const agentGrants: Array<{ agentId: string; ownerUserId: string }> = [];
  for (const c of commitments) {
    const parsed = c.agentRef ? parseAgentRef(c.agentRef) : null;
    if (!parsed || parsed.kind !== "runtime") continue;
    const owner = await db.agentOwnership.findUnique({ where: { agentRef: parsed.ref } });
    if (owner?.ownerUserId === c.memberUserId && (c.memberUserId === proposal.proposerUserId || stillMembers.has(c.memberUserId))) {
      if (!agentGrants.some((g) => g.agentId === parsed.id)) agentGrants.push({ agentId: parsed.id, ownerUserId: c.memberUserId });
    }
  }
  const agentNames = await describeAgents(agentGrants.map((g) => `runtime:${g.agentId}`));

  const project = await db.$transaction(async (tx) => {
    // Claim first: two clicks must not make two projects.
    const claim = await tx.boardProposal.updateMany({ where: { id: proposalId, projectId: null, status: "approved" }, data: { projectId: "pending" } });
    if (claim.count !== 1) throw new BoardError("This proposal is already being turned into a project.", 409);
    const created = await tx.project.create({
      data: {
        name: proposal.title.slice(0, 120), description: `${proposal.summary}\n\nHelp requested: ${proposal.requestedAssistance}`,
        userId: proposal.proposerUserId, organizationId, boardProposalId: proposalId,
        agents: agentGrants.map((g) => g.agentId), tags: ["board", proposal.requestType],
      },
    });
    for (const userId of memberIds.filter((id) => stillMembers.has(id))) {
      await tx.projectMember.create({ data: { projectId: created.id, userId, role: "editor", addedById: actorId } });
    }
    for (const grant of agentGrants) {
      await tx.projectAgent.create({
        data: {
          projectId: created.id, agentId: grant.agentId, ownerUserId: grant.ownerUserId, origin: "sentinel", status: "connected",
          name: agentNames.get(`runtime:${grant.agentId}`)?.name ?? grant.agentId,
          // Granted to work on the project, nothing more by default.
          canReadProjectMemory: true, canWriteProjectMemory: false, canUseComputer: false,
        },
      });
    }
    await tx.chatRoom.create({
      data: { name: proposal.title.slice(0, 80), projectId: created.id, userId: proposal.proposerUserId, agentIds: agentGrants.map((g) => g.agentId), objective: proposal.requestedAssistance.slice(0, 2_000), mode: "collaborative" },
    });
    await tx.task.create({
      data: { projectId: created.id, title: `Plan: ${proposal.title}`.slice(0, 200), description: `Approved by the board.\n\n${proposal.outcomeSummary ?? ""}\n\nScope: ${proposal.requestedAssistance}`, status: "backlog", priority: "high", tags: ["board"] },
    });
    await tx.boardProposal.update({ where: { id: proposalId }, data: { projectId: created.id } });
    await recordBoardEvent({
      organizationId, proposalId, actorType: "user", actorUserId: actorId, type: "proposal.converted",
      payload: { projectId: created.id, members: memberIds.filter((id) => stillMembers.has(id)), agents: agentGrants.map((g) => g.agentId) },
    }, tx);
    return created;
  });
  await appendBoardMessage({ organizationId, proposalId, author: { type: "system" }, kind: "notice", content: `Started as a shared project: ${project.name}.`, meta: { projectId: project.id } });
  return project;
}

// --- Reading -------------------------------------------------------------------

export async function listProposals(organizationId: string, viewerId: string) {
  await requireOrgRole(organizationId, viewerId);
  const rows = await db.boardProposal.findMany({
    where: { organizationId, OR: [{ status: { not: "draft" } }, { proposerUserId: viewerId }] },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  const people = await db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.proposerUserId))] } }, select: { id: true, name: true } });
  const names = new Map(people.map((p) => [p.id, p.name ?? "Member"]));
  return rows.map((r) => ({
    id: r.id, title: r.title, requestType: r.requestType, status: r.status, outcome: r.outcome, paused: Boolean(r.pausedAt),
    proposer: { id: r.proposerUserId, name: names.get(r.proposerUserId) ?? "Member" }, projectId: r.projectId,
    submittedAt: r.submittedAt?.toISOString() ?? null, decidedAt: r.decidedAt?.toISOString() ?? null, updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Everything any member may see about one proposal. A draft is visible to its proposer only. */
export async function getProposalDetail(organizationId: string, proposalId: string, viewerId: string) {
  const { role } = await requireOrgRole(organizationId, viewerId);
  let proposal = await loadProposal(organizationId, proposalId);
  if (proposal.status === "draft" && proposal.proposerUserId !== viewerId) throw new BoardError("Proposal not found.", 404);
  if (await recoverIfStalled(proposalId).catch(() => false)) proposal = await loadProposal(organizationId, proposalId);

  const [messages, research, ballots, commitments, events] = await Promise.all([
    db.boardMessage.findMany({ where: { proposalId }, orderBy: { sequence: "asc" } }),
    db.boardResearchTask.findMany({ where: { proposalId }, orderBy: { createdAt: "asc" } }),
    db.boardBallot.findMany({ where: { proposalId }, orderBy: { castAt: "asc" } }),
    db.boardCommitment.findMany({ where: { proposalId }, orderBy: { createdAt: "asc" } }),
    db.boardEvent.findMany({ where: { proposalId }, orderBy: { createdAt: "asc" } }),
  ]);
  const seatIds = [...new Set([...messages.map((m) => m.seatId), ...research.map((r) => r.seatId), ...ballots.map((b) => b.seatId)].filter(Boolean) as string[])];
  const seats = await db.boardSeat.findMany({ where: { id: { in: seatIds } }, select: { id: true, memberUserId: true, agentRef: true } });
  const userIds = [...new Set([proposal.proposerUserId, ...seats.map((s) => s.memberUserId), ...commitments.map((c) => c.memberUserId), ...events.flatMap((e) => (e.actorUserId ? [e.actorUserId] : []))])];
  const [users, agents] = await Promise.all([
    db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
    describeAgents([...seats.map((s) => s.agentRef), ...commitments.flatMap((c) => (c.agentRef ? [c.agentRef] : []))]),
  ]);
  const name = new Map(users.map((u) => [u.id, u.name ?? "Member"]));
  const seat = new Map(seats.map((s) => [s.id, s]));
  const speaker = (seatId: string | null) => {
    const s = seatId ? seat.get(seatId) : null;
    return s ? { seatId: s.id, agentRef: s.agentRef, agentName: agents.get(s.agentRef)?.name ?? s.agentRef, memberName: name.get(s.memberUserId) ?? "Member", memberUserId: s.memberUserId } : null;
  };

  return {
    viewer: { role, isOwner: role === "owner", isProposer: proposal.proposerUserId === viewerId },
    proposal: {
      id: proposal.id, title: proposal.title, requestType: proposal.requestType, summary: proposal.summary, requestedAssistance: proposal.requestedAssistance,
      evidence: proposal.evidence, status: proposal.status, outcome: proposal.outcome, outcomeSummary: proposal.outcomeSummary, tally: proposal.tally,
      votingRule: proposal.votingRule, budget: proposal.budget, turnsUsed: proposal.turnsUsed, round: proposal.round, clarifications: proposal.clarifications,
      paused: Boolean(proposal.pausedAt), error: proposal.error, projectId: proposal.projectId,
      proposer: { id: proposal.proposerUserId, name: name.get(proposal.proposerUserId) ?? "Member" },
      submittedAt: proposal.submittedAt?.toISOString() ?? null, decidedAt: proposal.decidedAt?.toISOString() ?? null,
    },
    messages: messages.map((m) => ({
      id: m.id, sequence: m.sequence, kind: m.kind, authorType: m.authorType, author: speaker(m.seatId), content: m.content, meta: m.meta,
      status: m.status, error: m.error, createdAt: m.createdAt.toISOString(),
    })),
    research: research.map((r) => ({
      id: r.id, focus: r.focus, question: r.question, status: r.status, findings: r.findings, sources: r.sources, unverified: r.unverified,
      error: r.error, author: speaker(r.seatId), requestedByOwner: Boolean(r.requestedBy),
    })),
    ballots: ballots.map((b) => ({
      id: b.id, choice: b.choice, rationale: b.rationale, evidence: b.evidence, conflictOfInterest: b.conflictOfInterest, conflictNote: b.conflictNote,
      counted: b.counted, votingRound: b.votingRound, castAt: b.castAt.toISOString(), superseded: Boolean(b.supersededAt), author: speaker(b.seatId),
    })),
    commitments: commitments.map((c) => ({
      id: c.id, description: c.description, status: c.status, member: { id: c.memberUserId, name: name.get(c.memberUserId) ?? "Member" },
      agent: c.agentRef ? { ref: c.agentRef, name: agents.get(c.agentRef)?.name ?? c.agentRef } : null, isYours: c.memberUserId === viewerId,
    })),
    events: events.map((e) => ({
      id: e.id, type: e.type, actorType: e.actorType, actor: e.actorUserId ? name.get(e.actorUserId) ?? "Member" : null, payload: e.payload, createdAt: e.createdAt.toISOString(),
    })),
  };
}

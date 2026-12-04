// Runs a proposal through research, deliberation and voting. Every word in
// the boardroom comes from a real turn on the representative's own runtime,
// authorized for the member it represents at the moment it runs
// (authorizeAgentFor). Nothing here writes an agent's words for it: a turn
// that fails, times out or returns an unreadable answer is recorded as
// failed, and a representative who cannot vote simply has no ballot.
//
// The run is resumable. Its position lives in the database (proposal status,
// round, research tasks, ballots), so a pause, a restart or a recovery picks
// up where it stopped. A run claims the proposal by writing a fresh
// executionId; any older runner sees the mismatch and stops.

import { randomUUID } from "node:crypto";
import type { BoardProposal, BoardSeat } from "@prisma/client";
import { db } from "@/lib/db";
import { Speaker } from "@/lib/roundtable/engine";
import { authorizeAgentFor, describeAgents, type SpeakingAgent } from "./agents";
import {
  deliberationPrompt, readBallot, readResearch, readStatement, researchPrompt, ruleSummary, splitBoardBlock, votePrompt,
  type ProposalBrief, type PublicTurn, type RepresentativeContext,
} from "./prompts";
import { appendBoardMessage, recordBoardEvent } from "./records";
import { decide, isRecused, parseBudget, parseVotingRule, type BallotInput, type ExecutionBudget } from "./voting";

/** Statuses in which a runner is working. "clarification" waits for the proposer. */
export const RUNNING_STATUSES = ["submitted", "research", "deliberation", "voting"] as const;
export const FINAL_STATUSES = ["approved", "declined", "cancelled", "stalled"] as const;
const FLUSH_MS = 700;
const MAX_MESSAGE_CHARS = 8_000;

const RESEARCH_FOCI: Array<{ focus: string; question: string }> = [
  { focus: "feasibility", question: "Can this realistically be done as described, with what the organization and its members have? What would block it?" },
  { focus: "cost", question: "What would this cost in money, time and effort, and who would bear it?" },
  { focus: "risk", question: "What could go wrong — legal, financial, technical, reputational — and how likely is it?" },
  { focus: "benefit", question: "Who benefits and how much: the proposer, other members, the organization as a whole?" },
  { focus: "resources", question: "What people, agents, tools or equipment would this need, and does the organization have them?" },
];

const errorText = (error: unknown) => (error instanceof Error ? error.message : "Unknown error").slice(0, 400);

/** Claims a proposal and starts its runner in the background. Returns false if it is not in a runnable state. */
export async function startRun(proposalId: string): Promise<boolean> {
  const executionId = randomUUID();
  const claimed = await db.boardProposal.updateMany({
    where: { id: proposalId, status: { in: [...RUNNING_STATUSES] }, pausedAt: null, organization: { boardSuspendedAt: null } },
    data: { executionId, lastActivityAt: new Date(), error: null },
  });
  if (claimed.count !== 1) return false;
  void runProposal(proposalId, executionId);
  return true;
}

async function isLive(proposalId: string, executionId: string): Promise<boolean> {
  const row = await db.boardProposal.findUnique({
    where: { id: proposalId },
    select: { executionId: true, pausedAt: true, status: true, organization: { select: { boardSuspendedAt: true } } },
  });
  return Boolean(row && row.executionId === executionId && !row.pausedAt && !row.organization.boardSuspendedAt && (RUNNING_STATUSES as readonly string[]).includes(row.status));
}

/** Moves the proposal on, but only if this runner still holds it. */
async function advance(proposalId: string, executionId: string, data: Partial<Pick<BoardProposal, "status" | "round" | "clarifications" | "error">>) {
  const moved = await db.boardProposal.updateMany({ where: { id: proposalId, executionId }, data: { ...data, lastActivityAt: new Date() } });
  return moved.count === 1;
}

/** Takes one turn from the budget. False when the budget is spent. */
async function spendTurn(proposalId: string, executionId: string, budget: ExecutionBudget): Promise<boolean> {
  const spent = await db.boardProposal.updateMany({
    where: { id: proposalId, executionId, turnsUsed: { lt: budget.maxAgentTurns } },
    data: { turnsUsed: { increment: 1 }, lastActivityAt: new Date() },
  });
  return spent.count === 1;
}

class BudgetExhausted extends Error {}

interface RunContext {
  proposal: BoardProposal;
  executionId: string;
  budget: ExecutionBudget;
  organizationName: string;
  organizationPurpose: string | null;
  brief: ProposalBrief;
  memberNames: Map<string, string>;
  agentNames: Map<string, string>;
  speakers: Map<string, { speaker: Speaker; agent: SpeakingAgent }>;
  /** seatId → member, for every seat that has spoken on this proposal, including ended ones. */
  seatMembers: Map<string, string>;
}

async function publicTranscript(ctx: RunContext): Promise<PublicTurn[]> {
  const messages = await db.boardMessage.findMany({
    where: { proposalId: ctx.proposal.id, status: "done", content: { not: "" } },
    orderBy: { sequence: "asc" },
  });
  return messages.map((m) => ({
    kind: m.kind,
    speaker: m.authorType === "system" ? "Sentinel" : `${ctx.agentNames.get(m.agentRef ?? "") ?? m.agentRef} (for ${ctx.memberNames.get(ctx.seatMembers.get(m.seatId ?? "") ?? "") ?? "a member"})`,
    content: m.content,
  }));
}

function representativeContext(ctx: RunContext, seat: BoardSeat, seats: BoardSeat[]): RepresentativeContext {
  return {
    agentName: ctx.agentNames.get(seat.agentRef) ?? seat.agentRef,
    memberName: ctx.memberNames.get(seat.memberUserId) ?? "a member",
    organizationName: ctx.organizationName,
    organizationPurpose: ctx.organizationPurpose,
    mandate: seat.mandate,
    otherRepresentatives: seats.filter((s) => s.id !== seat.id).map((s) => `${ctx.agentNames.get(s.agentRef) ?? s.agentRef} (for ${ctx.memberNames.get(s.memberUserId) ?? "a member"})`),
  };
}

/**
 * One representative's turn: authorize, run, stream into a boardroom message,
 * and return the full reply. Returns null if the turn did not happen or
 * failed; the message (if one was opened) says why.
 */
async function agentTurn(ctx: RunContext, seat: BoardSeat, kind: string, prompt: string): Promise<{ reply: string; messageId: string } | null> {
  const { proposal, executionId } = ctx;
  if (!(await isLive(proposal.id, executionId))) return null;

  let entry = ctx.speakers.get(seat.id);
  try {
    // Re-checked every turn: the member may have left, or lost the right to run this agent, mid-run.
    const agent = await authorizeAgentFor({ organizationId: proposal.organizationId, memberUserId: seat.memberUserId, agentRef: seat.agentRef });
    if (!entry) {
      entry = { agent, speaker: new Speaker({ agentId: agent.agentId, name: agent.name, runtime: agent.runtime }, `board-${proposal.id}`, seat.memberUserId, ctx.budget.turnTimeoutMs) };
      ctx.speakers.set(seat.id, entry);
    }
  } catch (error) {
    await appendBoardMessage({
      organizationId: proposal.organizationId, proposalId: proposal.id, author: { type: "system" }, kind: "notice",
      content: `${ctx.agentNames.get(seat.agentRef) ?? seat.agentRef} could not take part for ${ctx.memberNames.get(seat.memberUserId) ?? "its member"}: ${errorText(error)}`,
    });
    return null;
  }

  if (!(await spendTurn(proposal.id, executionId, ctx.budget))) throw new BudgetExhausted(`The ${ctx.budget.maxAgentTurns}-turn budget for this proposal is spent.`);
  const message = await appendBoardMessage({
    organizationId: proposal.organizationId, proposalId: proposal.id, author: { type: "agent", seatId: seat.id, agentRef: seat.agentRef }, kind, status: "speaking",
  });
  let lastFlush = 0;
  let pending: Promise<unknown> = Promise.resolve();
  try {
    const reply = await entry.speaker.speak(prompt, (soFar) => {
      const now = Date.now();
      if (now - lastFlush < FLUSH_MS) return;
      lastFlush = now;
      // Strip a half-written block so observers read prose, not JSON.
      const visible = soFar.split("```board")[0].slice(0, MAX_MESSAGE_CHARS);
      pending = pending.then(() => db.boardMessage.updateMany({ where: { id: message.id, status: "speaking" }, data: { content: visible } })).catch(() => undefined);
    }, () => isLive(proposal.id, executionId));
    await pending;
    if (!(await isLive(proposal.id, executionId))) throw new Error("Stopped before finishing");
    return { reply, messageId: message.id };
  } catch (error) {
    await pending;
    await db.boardMessage.updateMany({ where: { id: message.id, status: "speaking" }, data: { status: "failed", error: errorText(error), completedAt: new Date() } });
    return null;
  }
}

async function finishMessage(messageId: string, content: string, meta: Record<string, unknown>) {
  await db.boardMessage.updateMany({
    where: { id: messageId, status: "speaking" },
    data: { content: content.slice(0, MAX_MESSAGE_CHARS), meta: meta as object, status: "done", completedAt: new Date() },
  });
}

async function failMessage(messageId: string, content: string, error: string) {
  await db.boardMessage.updateMany({
    where: { id: messageId, status: "speaking" },
    data: { content: content.slice(0, MAX_MESSAGE_CHARS), status: "failed", error, completedAt: new Date() },
  });
}

// --- Phases ----------------------------------------------------------------

async function runResearch(ctx: RunContext, seats: BoardSeat[]) {
  const { proposal } = ctx;
  const existing = await db.boardResearchTask.count({ where: { proposalId: proposal.id } });
  if (existing === 0) {
    // Each seat takes a different angle, so the board hears independent work rather than one opinion repeated.
    await db.boardResearchTask.createMany({
      data: seats.map((seat, i) => ({ proposalId: proposal.id, seatId: seat.id, ...RESEARCH_FOCI[i % RESEARCH_FOCI.length] })),
    });
  }
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const tasks = await db.boardResearchTask.findMany({ where: { proposalId: proposal.id, status: { in: ["pending", "running"] } }, orderBy: { createdAt: "asc" } });
  for (const task of tasks) {
    const seat = seatById.get(task.seatId);
    if (!seat) {
      await db.boardResearchTask.update({ where: { id: task.id }, data: { status: "failed", error: "The representative left the board.", completedAt: new Date() } });
      continue;
    }
    await db.boardResearchTask.update({ where: { id: task.id }, data: { status: "running", attempts: { increment: 1 } } });
    const turn = await agentTurn(ctx, seat, "research", researchPrompt(representativeContext(ctx, seat, seats), ctx.brief, task, await publicTranscript(ctx)));
    if (!(await isLive(proposal.id, ctx.executionId))) {
      await db.boardResearchTask.updateMany({ where: { id: task.id, status: "running" }, data: { status: "pending" } });
      return false;
    }
    if (!turn) {
      await db.boardResearchTask.update({ where: { id: task.id }, data: { status: "failed", error: "The representative's research turn did not complete.", completedAt: new Date() } });
      continue;
    }
    const { prose, block } = splitBoardBlock(turn.reply);
    const { sources, unverified } = readResearch(block);
    await finishMessage(turn.messageId, prose, { focus: task.focus, sources, unverified, taskId: task.id });
    await db.boardResearchTask.update({ where: { id: task.id }, data: { status: "done", findings: prose.slice(0, MAX_MESSAGE_CHARS), sources, unverified, completedAt: new Date() } });
  }
  return true;
}

/** Returns "voting" when deliberation is over, "clarification" when the proposer must answer, or null if stopped. */
async function runDeliberation(ctx: RunContext, seats: BoardSeat[]): Promise<"voting" | "clarification" | null> {
  const { proposal, executionId, budget } = ctx;
  let round = (await db.boardProposal.findUniqueOrThrow({ where: { id: proposal.id }, select: { round: true } })).round;
  // The round counter is saved when a round starts. If the run stopped part-way
  // through it (a pause, a restart), finish that round for the representatives
  // who had not spoken yet, rather than starting the next one and losing them.
  let resume = round > 0 ? await roundProgress(proposal.id, round, seats) : null;
  while (resume || round < budget.maxRounds) {
    const questions: Array<{ seatId: string; question: string }> = resume ? [...resume.questions] : [];
    const spoken = resume?.spoken ?? new Set<string>();
    if (!resume) {
      round++;
      if (!(await advance(proposal.id, executionId, { round }))) return null;
    }
    resume = null;
    for (const seat of seats) {
      if (spoken.has(seat.id)) continue;
      const turn = await agentTurn(ctx, seat, "statement", deliberationPrompt(representativeContext(ctx, seat, seats), ctx.brief, round, await publicTranscript(ctx)));
      if (!(await isLive(proposal.id, executionId))) return null;
      if (!turn) continue;
      const { prose, block } = splitBoardBlock(turn.reply);
      const statement = readStatement(block);
      await finishMessage(turn.messageId, prose, { round, ...statement });
      statement.questions.forEach((question) => questions.push({ seatId: seat.id, question }));
      // An offer is the agent's suggestion. Only its member can make it real.
      for (const offer of statement.offers) {
        await db.boardCommitment.create({
          data: { proposalId: proposal.id, memberUserId: seat.memberUserId, seatId: seat.id, agentRef: offer.offersAgent ? seat.agentRef : null, description: offer.description },
        });
      }
    }
    const current = await db.boardProposal.findUniqueOrThrow({ where: { id: proposal.id }, select: { clarifications: true } });
    if (questions.length && current.clarifications < budget.maxClarifications) {
      await appendBoardMessage({
        organizationId: proposal.organizationId, proposalId: proposal.id, author: { type: "system" }, kind: "question",
        content: `The board has questions for ${ctx.brief.proposerName}. Deliberation resumes when their representative answers.`,
        meta: { questions },
      });
      await advance(proposal.id, executionId, { status: "clarification", clarifications: current.clarifications + 1 });
      await recordBoardEvent({ organizationId: proposal.organizationId, proposalId: proposal.id, actorType: "system", type: "proposal.clarification_requested", payload: { count: questions.length } });
      return "clarification";
    }
  }
  return "voting";
}

/** When the current deliberation cycle began: its submission, reconsideration, or the owner's latest research request. */
async function cycleStart(proposalId: string): Promise<Date | null> {
  const start = await db.boardEvent.findFirst({
    where: { proposalId, type: { in: ["proposal.submitted", "proposal.reconsidered", "owner.research_requested"] } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  });
  return start?.createdAt ?? null;
}

/**
 * Where an interrupted deliberation round stands: null when every seated
 * representative has finished a statement in it (nothing to resume), otherwise
 * who has spoken and the questions they raised that the board has not yet put
 * to the proposer.
 */
async function roundProgress(proposalId: string, round: number, seats: BoardSeat[]) {
  const since = await cycleStart(proposalId);
  const rows = await db.boardMessage.findMany({
    where: { proposalId, kind: "statement", status: "done", ...(since ? { createdAt: { gte: since } } : {}) },
    orderBy: { createdAt: "asc" }, select: { seatId: true, meta: true, createdAt: true },
  });
  const inRound = rows.filter((r) => r.seatId && (r.meta as { round?: unknown } | null)?.round === round);
  const spoken = new Set(inRound.map((r) => r.seatId!));
  if (seats.every((s) => spoken.has(s.id))) return null;
  // Questions already put to the proposer for this round are not asked twice.
  const asked = inRound.length
    ? await db.boardMessage.findFirst({ where: { proposalId, kind: "question", createdAt: { gte: inRound[0].createdAt } }, select: { id: true } })
    : null;
  const questions = asked ? [] : inRound.flatMap((r) => {
    const list = (r.meta as { questions?: unknown } | null)?.questions;
    return Array.isArray(list) ? list.filter((q): q is string => typeof q === "string").map((question) => ({ seatId: r.seatId!, question })) : [];
  });
  return { spoken, questions };
}

/** The representatives seated right now. Seats end when members vacate, are replaced, or leave. */
async function activeSeats(organizationId: string): Promise<BoardSeat[]> {
  return db.boardSeat.findMany({ where: { organizationId, endedAt: null }, orderBy: { appointedAt: "asc" } });
}

/** Which ballot round this deliberation cycle is on: one more than the revotes since it was last (re)submitted. */
async function currentVotingRound(proposalId: string): Promise<number> {
  const start = await db.boardEvent.findFirst({
    where: { proposalId, type: { in: ["proposal.submitted", "proposal.reconsidered"] } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  });
  const revotes = await db.boardEvent.count({ where: { proposalId, type: "vote.revote", ...(start ? { createdAt: { gte: start.createdAt } } : {}) } });
  return revotes + 1;
}

async function runVoting(ctx: RunContext, startingSeats: BoardSeat[]): Promise<boolean> {
  const { proposal, executionId } = ctx;
  const rule = parseVotingRule(proposal.votingRule);
  let seats = startingSeats;
  // Seats asked for a ballot in this voting round, whether or not one came back.
  const asked = new Set<string>();
  let askedInRound = 0;
  for (;;) {
    const votingRound = await currentVotingRound(proposal.id);
    if (votingRound !== askedInRound) { asked.clear(); askedInRound = votingRound; }
    const voted = new Set((await db.boardBallot.findMany({ where: { proposalId: proposal.id, supersededAt: null }, select: { seatId: true } })).map((b) => b.seatId));
    for (const seat of seats) {
      if (voted.has(seat.id) || asked.has(seat.id)) continue;
      asked.add(seat.id);
      // A seat can end while others vote. Its member no longer has a say through it.
      if (!(await db.boardSeat.count({ where: { id: seat.id, endedAt: null } }))) continue;
      const turn = await agentTurn(ctx, seat, "vote", votePrompt(representativeContext(ctx, seat, seats), ctx.brief, votingRound, await publicTranscript(ctx), ruleSummary(rule)));
      if (!(await isLive(proposal.id, executionId))) return false;
      if (!turn) continue;
      const { prose, block } = splitBoardBlock(turn.reply);
      const ballot = readBallot(block);
      if (!ballot.ok) {
        // Not guessed at: an unreadable ballot is no ballot.
        await failMessage(turn.messageId, prose, `No ballot recorded: ${ballot.error}.`);
        continue;
      }
      const recused = isRecused({ memberUserId: seat.memberUserId, conflictOfInterest: ballot.conflict }, rule, proposal.proposerUserId);
      await db.$transaction(async (tx) => {
        await tx.boardBallot.create({
          data: {
            proposalId: proposal.id, seatId: seat.id, memberUserId: seat.memberUserId, agentRef: seat.agentRef,
            choice: ballot.choice, rationale: ballot.rationale, evidence: ballot.evidence,
            conflictOfInterest: ballot.conflict || (rule.proposerRecuses && seat.memberUserId === proposal.proposerUserId),
            conflictNote: ballot.conflict ? ballot.conflictNote : rule.proposerRecuses && seat.memberUserId === proposal.proposerUserId ? "Represents the proposer." : null,
            counted: !recused, votingRound, activeKey: `${proposal.id}:${seat.id}`,
          },
        });
        await recordBoardEvent({ organizationId: proposal.organizationId, proposalId: proposal.id, actorType: "agent", seatId: seat.id, type: "vote.cast", payload: { choice: ballot.choice, counted: !recused, votingRound } }, tx);
      });
      await finishMessage(turn.messageId, prose, { choice: ballot.choice, conflict: ballot.conflict, counted: !recused, votingRound });
    }

    // Decide against the board as it stands now: ballots from seats that have
    // since ended do not count, and a newly seated representative votes first.
    seats = await activeSeats(proposal.organizationId);
    if (seats.some((s) => !asked.has(s.id) && !voted.has(s.id))) continue;
    const ballots = await db.boardBallot.findMany({ where: { proposalId: proposal.id, supersededAt: null } });
    const seatIds = new Set(seats.map((s) => s.id));
    const inputs: BallotInput[] = ballots.filter((b) => seatIds.has(b.seatId)).map((b) => ({
      seatId: b.seatId, memberUserId: b.memberUserId, choice: b.choice as BallotInput["choice"], conflictOfInterest: b.conflictOfInterest,
    }));
    const decision = decide({ ballots: inputs, seatCount: seats.length, rule, proposerUserId: proposal.proposerUserId, votingRound });
    if (decision.outcome === "revote") {
      await db.$transaction(async (tx) => {
        await tx.boardBallot.updateMany({ where: { proposalId: proposal.id, supersededAt: null }, data: { supersededAt: new Date(), activeKey: null } });
        await recordBoardEvent({ organizationId: proposal.organizationId, proposalId: proposal.id, actorType: "system", type: "vote.revote", payload: { tally: decision.tally } }, tx);
      });
      await appendBoardMessage({ organizationId: proposal.organizationId, proposalId: proposal.id, author: { type: "system" }, kind: "notice", content: decision.reason, meta: { tally: decision.tally } });
      continue;
    }

    const status = decision.outcome === "approved" ? "approved" : "declined";
    const done = await db.boardProposal.updateMany({
      where: { id: proposal.id, executionId, status: "voting" },
      data: { status, outcome: decision.outcome, outcomeSummary: decision.reason, tally: decision.tally as object, decidedAt: new Date(), lastActivityAt: new Date() },
    });
    if (done.count !== 1) return false;
    await appendBoardMessage({
      organizationId: proposal.organizationId, proposalId: proposal.id, author: { type: "system" }, kind: "outcome",
      content: `${status === "approved" ? "Approved" : decision.outcome === "no_quorum" ? "Not decided" : "Declined"}. ${decision.reason}`,
      meta: { outcome: decision.outcome, tally: decision.tally },
    });
    await recordBoardEvent({ organizationId: proposal.organizationId, proposalId: proposal.id, actorType: "system", type: "proposal.decided", payload: { outcome: decision.outcome, tally: decision.tally } });
    return true;
  }
}

/** The runner. Called without being awaited; it reads and writes only through the database. */
export async function runProposal(proposalId: string, executionId: string) {
  const initial = await db.boardProposal.findUnique({ where: { id: proposalId }, include: { organization: true } });
  if (!initial) return;
  const speakers = new Map<string, { speaker: Speaker; agent: SpeakingAgent }>();
  try {
    for (;;) {
      if (!(await isLive(proposalId, executionId))) return;
      const proposal = await db.boardProposal.findUniqueOrThrow({ where: { id: proposalId } });
      const seats = await db.boardSeat.findMany({ where: { organizationId: proposal.organizationId, endedAt: null }, orderBy: { appointedAt: "asc" } });
      if (seats.length === 0) throw new Error("Nobody is seated on the board.");
      const pastSeats = await db.boardSeat.findMany({ where: { messages: { some: { proposalId } } }, select: { id: true, memberUserId: true, agentRef: true } });
      const seatMembers = new Map([...pastSeats, ...seats].map((s) => [s.id, s.memberUserId]));
      const members = await db.user.findMany({ where: { id: { in: [...seatMembers.values(), proposal.proposerUserId] } }, select: { id: true, name: true } });
      const memberNames = new Map(members.map((m) => [m.id, m.name ?? "A member"]));
      const agents = await describeAgents([...seats.map((s) => s.agentRef), ...pastSeats.map((s) => s.agentRef)]);
      const ctx: RunContext = {
        proposal, executionId, budget: parseBudget(proposal.budget),
        organizationName: initial.organization.name, organizationPurpose: initial.organization.description,
        brief: {
          title: proposal.title, requestType: proposal.requestType, summary: proposal.summary, requestedAssistance: proposal.requestedAssistance,
          evidence: Array.isArray(proposal.evidence) ? (proposal.evidence as Array<{ label: string; detail: string }>) : [],
          proposerName: memberNames.get(proposal.proposerUserId) ?? "A member",
        },
        memberNames, agentNames: new Map([...agents.values()].map((a) => [a.ref, a.name])), speakers, seatMembers,
      };

      if (proposal.status === "submitted") {
        if (!(await advance(proposalId, executionId, { status: "research" }))) return;
        await recordBoardEvent({ organizationId: proposal.organizationId, proposalId, actorType: "system", type: "proposal.research_started", payload: { seats: seats.length } });
        continue;
      }
      if (proposal.status === "research") {
        if (!(await runResearch(ctx, seats))) return;
        if (!(await advance(proposalId, executionId, { status: "deliberation" }))) return;
        continue;
      }
      if (proposal.status === "deliberation") {
        const next = await runDeliberation(ctx, seats);
        if (next !== "voting") return;
        if (!(await advance(proposalId, executionId, { status: "voting" }))) return;
        await recordBoardEvent({ organizationId: proposal.organizationId, proposalId, actorType: "system", type: "proposal.voting_started" });
        continue;
      }
      if (proposal.status === "voting") {
        await runVoting(ctx, seats);
        return;
      }
      return;
    }
  } catch (error) {
    const reason = error instanceof BudgetExhausted ? error.message : `The run stopped: ${errorText(error)}`;
    const marked = await db.boardProposal.updateMany({
      where: { id: proposalId, executionId, status: { in: [...RUNNING_STATUSES] } },
      data: { status: "stalled", error: reason, lastActivityAt: new Date() },
    }).catch(() => ({ count: 0 }));
    if (marked.count === 1) {
      await recordBoardEvent({ organizationId: initial.organizationId, proposalId, actorType: "system", type: "proposal.stalled", payload: { reason } }).catch(() => undefined);
    }
  }
}

/**
 * A run marked active whose last activity is older than any turn could take
 * was cut off (a restart, a crashed process). It is picked back up, up to the
 * budget's recovery limit; after that it is marked stalled so it does not
 * show "in progress" forever. Returns true if anything changed.
 */
export async function recoverIfStalled(proposalId: string, now = Date.now()): Promise<boolean> {
  const proposal = await db.boardProposal.findUnique({ where: { id: proposalId } });
  if (!proposal || proposal.pausedAt || !(RUNNING_STATUSES as readonly string[]).includes(proposal.status)) return false;
  const budget = parseBudget(proposal.budget);
  if (now - proposal.lastActivityAt.getTime() < budget.turnTimeoutMs + 2 * 60_000) return false;

  await db.boardMessage.updateMany({ where: { proposalId, status: "speaking" }, data: { status: "failed", error: "Interrupted", completedAt: new Date() } });
  await db.boardResearchTask.updateMany({ where: { proposalId, status: "running" }, data: { status: "pending" } });
  if (proposal.recoveries >= budget.maxRecoveries) {
    const marked = await db.boardProposal.updateMany({
      where: { id: proposalId, executionId: proposal.executionId },
      data: { status: "stalled", error: "Interrupted too many times. The owner can reconsider it to try again.", lastActivityAt: new Date() },
    });
    if (marked.count === 1) await recordBoardEvent({ organizationId: proposal.organizationId, proposalId, actorType: "system", type: "proposal.stalled", payload: { reason: "recovery limit" } });
    return marked.count === 1;
  }
  const bumped = await db.boardProposal.updateMany({ where: { id: proposalId, executionId: proposal.executionId }, data: { recoveries: { increment: 1 } } });
  if (bumped.count !== 1) return false;
  await recordBoardEvent({ organizationId: proposal.organizationId, proposalId, actorType: "system", type: "proposal.recovered", payload: { attempt: proposal.recoveries + 1 } });
  return startRun(proposalId);
}

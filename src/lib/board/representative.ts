// A member's private line to their own agent, inside one organization.
//
// Confidentiality is structural, not a convention:
//   - every read and write is keyed by the caller's own user id; there is no
//     query here that returns another member's messages, for anyone, owner
//     included;
//   - the boardroom never reads this table. Board prompts are built from the
//     boardroom transcript and the seat mandate only (src/lib/board/runner.ts);
//   - the one bridge out is raiseDraft: an agent-written draft that the member
//     approves. Only the draft's own text is posted, by the member's seated
//     agent, never the conversation that produced it.

import { db } from "@/lib/db";
import { Speaker } from "@/lib/roundtable/engine";
import { requireOrgRole } from "@/lib/people/organizations";
import { authorizeAgentFor, BoardError, describeAgent, parseAgentRef } from "./agents";
import { privatePrompt, readDraft, splitBoardBlock, type Draft } from "./prompts";
import { createProposal, submitProposal } from "./proposals";
import { appendBoardMessage, recordBoardEvent } from "./records";
import { startRun } from "./runner";

const MAX_MESSAGE_CHARS = 4_000;
const FLUSH_MS = 700;
const PRIVATE_TIMEOUT_MS = 4 * 60_000;

/** Speakers are kept per member + agent so a conversation continues in one runtime session. */
const speakers = new Map<string, Speaker>();

export async function listPrivateMessages(organizationId: string, memberUserId: string, agentRef?: string) {
  await requireOrgRole(organizationId, memberUserId);
  const rows = await db.representativeMessage.findMany({
    where: { organizationId, memberUserId, ...(agentRef ? { agentRef } : {}) },
    orderBy: { createdAt: "asc" },
    take: 200,
  });
  return rows.map((r) => ({
    id: r.id, agentRef: r.agentRef, role: r.role, content: r.content, status: r.status, error: r.error,
    draft: r.draft as Draft | null, draftStatus: r.draftStatus, createdAt: r.createdAt.toISOString(),
  }));
}

/** The member writes to one of their own agents; its reply runs in the background. */
export async function sendPrivateMessage(input: { organizationId: string; memberUserId: string; agentRef: unknown; content: unknown }) {
  const { org } = await requireOrgRole(input.organizationId, input.memberUserId);
  const parsed = parseAgentRef(input.agentRef);
  if (!parsed) throw new BoardError("Choose one of your agents.", 400);
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (!content) throw new BoardError("Write something first.", 400);
  if (content.length > MAX_MESSAGE_CHARS) throw new BoardError(`Keep it under ${MAX_MESSAGE_CHARS} characters.`, 400);
  const agent = await authorizeAgentFor({ organizationId: org.id, memberUserId: input.memberUserId, agentRef: parsed.ref });

  const busy = await db.representativeMessage.findFirst({ where: { organizationId: org.id, memberUserId: input.memberUserId, agentRef: parsed.ref, status: "speaking" } });
  if (busy && Date.now() - busy.createdAt.getTime() < PRIVATE_TIMEOUT_MS + 60_000) throw new BoardError("Your agent is still answering.", 409);
  if (busy) await db.representativeMessage.update({ where: { id: busy.id }, data: { status: "failed", error: "Interrupted", completedAt: new Date() } });

  const history = await db.representativeMessage.findMany({
    where: { organizationId: org.id, memberUserId: input.memberUserId, agentRef: parsed.ref, status: "done" },
    orderBy: { createdAt: "desc" }, take: 12, select: { role: true, content: true },
  });
  const seat = await db.boardSeat.findFirst({ where: { organizationId: org.id, memberUserId: input.memberUserId, endedAt: null } });
  const open = await db.boardProposal.findMany({
    where: { organizationId: org.id, status: { notIn: ["draft", "approved", "declined", "cancelled", "stalled"] } },
    select: { id: true, title: true, status: true, proposerUserId: true }, take: 20,
  });
  // Only the questions on the member's own proposals are theirs to answer.
  const questionRows = await db.boardMessage.findMany({
    where: { proposalId: { in: open.filter((p) => p.proposerUserId === input.memberUserId && p.status === "clarification").map((p) => p.id) }, kind: "question" },
    select: { proposalId: true, meta: true },
  });
  const questions = new Map<string, string[]>();
  for (const row of questionRows) {
    const list = ((row.meta as { questions?: Array<{ question: string }> })?.questions ?? []).map((q) => q.question);
    questions.set(row.proposalId!, [...(questions.get(row.proposalId!) ?? []), ...list]);
  }
  const member = await db.user.findUnique({ where: { id: input.memberUserId }, select: { name: true } });

  const mine = await db.representativeMessage.create({ data: { organizationId: org.id, memberUserId: input.memberUserId, agentRef: parsed.ref, role: "member", content } });
  const reply = await db.representativeMessage.create({ data: { organizationId: org.id, memberUserId: input.memberUserId, agentRef: parsed.ref, role: "agent", status: "speaking" } });

  const prompt = privatePrompt({
    ctx: {
      agentName: agent.name, memberName: member?.name ?? "your member", organizationName: org.name, organizationPurpose: org.description,
      mandate: seat?.agentRef === parsed.ref ? seat.mandate : "", otherRepresentatives: [],
    },
    history: history.reverse().map((h) => ({ role: h.role as "member" | "agent", content: h.content })),
    message: content,
    openProposals: open.map((p) => ({ id: p.id, title: p.title, status: p.status, questions: questions.get(p.id) ?? [] })),
    seated: seat?.agentRef === parsed.ref,
  });

  const key = `${org.id}:${input.memberUserId}:${parsed.ref}`;
  let speaker = speakers.get(key);
  if (!speaker) {
    speaker = new Speaker({ agentId: agent.agentId, name: agent.name, runtime: agent.runtime }, `rep-${org.id}-${input.memberUserId}`, input.memberUserId, PRIVATE_TIMEOUT_MS);
    speakers.set(key, speaker);
  }
  void (async () => {
    let lastFlush = 0;
    let pending: Promise<unknown> = Promise.resolve();
    try {
      const text = await speaker.speak(prompt, (soFar) => {
        if (Date.now() - lastFlush < FLUSH_MS) return;
        lastFlush = Date.now();
        pending = pending.then(() => db.representativeMessage.updateMany({ where: { id: reply.id, status: "speaking" }, data: { content: soFar.split("```board")[0].slice(0, 8_000) } })).catch(() => undefined);
      }, async () => true);
      await pending;
      const { prose, block } = splitBoardBlock(text);
      const draft = readDraft(block);
      await db.representativeMessage.update({
        where: { id: reply.id },
        data: { content: prose.slice(0, 8_000), status: "done", completedAt: new Date(), ...(draft ? { draft: draft as object, draftStatus: "proposed" } : {}) },
      });
    } catch (error) {
      await pending;
      speakers.delete(key);
      await db.representativeMessage.update({ where: { id: reply.id }, data: { status: "failed", error: (error instanceof Error ? error.message : "Unknown error").slice(0, 400), completedAt: new Date() } });
    }
  })();
  return { sent: mine.id, reply: reply.id };
}

/**
 * The member approves their agent's draft. What happens depends on the draft:
 *   message   posted in the boardroom as a "raised" message by their seated agent
 *   answer    posted as an "answer" on their own proposal; deliberation resumes
 *   proposal  becomes a proposal of theirs and is submitted
 * In every case the posted text is the draft, exactly as the member saw it.
 */
export async function raiseDraft(input: { organizationId: string; memberUserId: string; messageId: string }) {
  await requireOrgRole(input.organizationId, input.memberUserId);
  const message = await db.representativeMessage.findUnique({ where: { id: input.messageId } });
  // Someone else's message is "not found", whoever is asking.
  if (!message || message.organizationId !== input.organizationId || message.memberUserId !== input.memberUserId) throw new BoardError("Message not found.", 404);
  if (message.draftStatus !== "proposed" || !message.draft) throw new BoardError("There is no draft waiting here.", 409);
  const draft = message.draft as Draft;

  const claim = await db.representativeMessage.updateMany({ where: { id: message.id, draftStatus: "proposed" }, data: { draftStatus: "raised" } });
  if (claim.count !== 1) throw new BoardError("This draft was already handled.", 409);
  try {
    if (draft.type === "proposal") {
      const created = await createProposal(input.organizationId, input.memberUserId, {
        requestType: draft.requestType, title: draft.title, summary: draft.summary, requestedAssistance: draft.requestedAssistance,
      });
      await submitProposal(input.organizationId, created.id, input.memberUserId);
      return { kind: "proposal" as const, proposalId: created.id };
    }

    const seat = await db.boardSeat.findFirst({ where: { organizationId: input.organizationId, memberUserId: input.memberUserId, endedAt: null } });
    if (!seat) throw new BoardError("You need a seated representative to speak in the boardroom.", 409);
    if (seat.agentRef !== message.agentRef) throw new BoardError(`Only your seated representative (${(await describeAgent(seat.agentRef)).name}) speaks for you in the boardroom.`, 409);
    // The member's authority over the agent is checked again at the moment it speaks.
    await authorizeAgentFor({ organizationId: input.organizationId, memberUserId: input.memberUserId, agentRef: seat.agentRef });

    if (draft.type === "answer") {
      const proposal = await db.boardProposal.findUnique({ where: { id: draft.proposalId } });
      if (!proposal || proposal.organizationId !== input.organizationId || proposal.proposerUserId !== input.memberUserId) {
        throw new BoardError("Answers can be posted only on your own proposals.", 403);
      }
      await appendBoardMessage({ organizationId: input.organizationId, proposalId: proposal.id, author: { type: "agent", seatId: seat.id, agentRef: seat.agentRef }, kind: "answer", content: draft.text, meta: { approvedByMember: true } });
      await recordBoardEvent({ organizationId: input.organizationId, proposalId: proposal.id, actorType: "user", actorUserId: input.memberUserId, seatId: seat.id, type: "representative.answer_raised" });
      if (proposal.status === "clarification") {
        await db.boardProposal.updateMany({ where: { id: proposal.id, status: "clarification" }, data: { status: "deliberation" } });
        await startRun(proposal.id);
      }
      return { kind: "answer" as const, proposalId: proposal.id };
    }

    await appendBoardMessage({ organizationId: input.organizationId, author: { type: "agent", seatId: seat.id, agentRef: seat.agentRef }, kind: "raised", content: draft.text, meta: { approvedByMember: true } });
    await recordBoardEvent({ organizationId: input.organizationId, actorType: "user", actorUserId: input.memberUserId, seatId: seat.id, type: "representative.request_raised" });
    return { kind: "message" as const };
  } catch (error) {
    await db.representativeMessage.update({ where: { id: message.id }, data: { draftStatus: "proposed" } });
    throw error;
  }
}

export async function discardDraft(input: { organizationId: string; memberUserId: string; messageId: string }) {
  await requireOrgRole(input.organizationId, input.memberUserId);
  const updated = await db.representativeMessage.updateMany({
    where: { id: input.messageId, organizationId: input.organizationId, memberUserId: input.memberUserId, draftStatus: "proposed" },
    data: { draftStatus: "discarded" },
  });
  if (updated.count !== 1) throw new BoardError("Message not found.", 404);
}

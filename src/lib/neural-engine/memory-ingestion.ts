// Sentinel — the governed way for something that happened to become memory.
//
// The selective-persistence gate has existed since an earlier commit and was
// reachable from nowhere: `classifyForIngestion` had no callers, so every
// Memory row was written by a direct `db.memory.create` that asked no
// questions. The gate decided nothing because nothing consulted it.
//
// This is the entry point that does, and it composes the pieces that were
// already built but never joined:
//
//   classifyForIngestion   — should this be remembered, as what, and why
//   assertWritableMemoryScope — may this caller write it here at all
//   reconsolidateMemory    — does it contradict something already believed
//
// The order is deliberate. Authorization is checked before the gate runs, so a
// caller cannot learn anything about another tenant's stored memory from a
// duplicate-detection result. The gate runs before the write, so a rejected
// observation never becomes a row. Reconsolidation runs after, so a correction
// is linked to what it corrects at the moment it is stored rather than by a
// sweep that may not run for hours.

import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { notExpired } from "@/lib/learning/memory-governance";
import { classifyForIngestion, type IngestionVerdict, memoryTypeForLane } from "./ingestion-gate";
import { assertWritableMemoryScope } from "@/lib/knowledge/memory-scope";
import { reconsolidateMemory, defaultMode, type ReconsolidationMode } from "./reconsolidation-engine";
import { memoryWriter } from "./memory-write";

export interface RememberInput {
  content: string;
  /** Stable event identity. Within this owner and placement, the first committed result wins. */
  idempotencyKey?: string;
  owner: string;
  speaker?: string;
  source?: string;
  scope?: "session" | "project" | "workspace" | "organization" | "user" | "global" | "bot";
  projectId?: string | null;
  /** Attributes the memory to a Sentinel bot. Required for scope "bot"; recorded at any scope. */
  botId?: string | null;
  /** Retention deadline: the memory stays current and readable until then, and is not retrievable after. Used for bot retention. */
  expiresAt?: Date | null;
  workspaceId?: string | null;
  tags?: string[];
  /** Stored as a tag. When supplied, compare novelty only within this group. */
  duplicateGroupTag?: string;
  /** When the described event happened, for episodic ordering. */
  eventTime?: Date | null;
  /** Sources that can be queried on demand; the gate declines to duplicate them. */
  authoritativeSources?: string[];
  /** Overrides the shadow default for the reconsolidation that follows. */
  reconsolidationMode?: ReconsolidationMode;
  /** Store as observed, without comparing against existing beliefs. */
  skipReconsolidation?: boolean;
}

export interface RememberResult {
  accepted: boolean;
  memoryId: string | null;
  verdict: IngestionVerdict;
  decisionId: string;
}

/** How many in-scope memories to compare against for duplicate detection. */
const DUPLICATE_WINDOW = 200;

/**
 * Offer an observation to memory.
 *
 * Always returns a verdict and always records it, accepted or not. A rejection
 * is a result, not an error: the caller asked whether this should be
 * remembered and got an answer, with the reasons attached.
 */
export function remember(input: RememberInput): Promise<RememberResult>;
/** Compose observed-only ingestion with a caller's Read Committed transaction. */
export function remember(
  input: RememberInput & { skipReconsolidation: true },
  tx: Prisma.TransactionClient,
): Promise<RememberResult>;
export async function remember(input: RememberInput, tx?: Prisma.TransactionClient): Promise<RememberResult> {
  if (tx) return (await persistObservation(input, tx)).result;

  const { result, replayed } = await db.$transaction(
    (client) => persistObservation(input, client),
    { isolationLevel: "ReadCommitted" },
  );

  // Reconsolidation retains its best-effort behavior after the memory commits.
  if (!replayed && result.memoryId && !input.skipReconsolidation) {
    await reconsolidateMemory(result.memoryId, {
      mode: input.reconsolidationMode ?? defaultMode(),
      origin: "ingestion",
    }).catch(() => null);
  }

  return result;
}

async function persistObservation(
  input: RememberInput,
  tx: Prisma.TransactionClient,
): Promise<{ result: RememberResult; replayed: boolean }> {
  const scope = input.scope ?? (input.projectId ? "project" : "user");
  const workspaceId = input.workspaceId ?? null;
  const projectId = input.projectId ?? null;
  const botId = input.botId ?? null;
  if (scope === "bot" && !botId) throw new Error("A bot-scoped memory must name its bot.");

  const idempotencyKey = input.idempotencyKey === undefined ? undefined : createHash("sha256")
    .update(JSON.stringify([input.owner, scope, workspaceId, projectId, botId, input.idempotencyKey]))
    .digest("hex");
  if (idempotencyKey) {
    // The lock and writes share a connection. A disconnect rolls back the
    // memory and decision together before another transaction can take over.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`memory-ingestion:${idempotencyKey}`}, 0))`;
  }

  // Check permission after waiting for the lock and before exposing a saved
  // receipt or consulting the corpus. Replay also requires current access.
  await assertWritableMemoryScope({ userId: input.owner, scope, workspaceId, projectId }, tx);

  if (idempotencyKey) {
    const receipt = await tx.memoryIngestionDecision.findUnique({
      where: { idempotencyKey },
      select: { id: true, accepted: true, memoryId: true, idempotencyVerdict: true },
    });
    if (receipt) {
      return {
        result: {
          accepted: receipt.accepted,
          memoryId: receipt.memoryId,
          verdict: receipt.idempotencyVerdict as unknown as IngestionVerdict,
          decisionId: receipt.id,
        },
        replayed: true,
      };
    }
  }

  const existing = await tx.memory.findMany({
    where: {
      owner: input.owner,
      scope,
      projectId,
      ...(scope === "workspace" ? { workspaceId } : {}),
      ...(scope === "bot" ? { botId } : {}),
      ...(input.duplicateGroupTag ? { tags: { has: input.duplicateGroupTag } } : {}),
      archived: false,
      validTo: null,
      // A memory past its retention deadline is gone: it must not make the same fact look like a duplicate.
      AND: [notExpired()],
    },
    select: { content: true },
    orderBy: { createdAt: "desc" },
    take: DUPLICATE_WINDOW,
  });

  const verdict = classifyForIngestion({
    content: input.content,
    speaker: input.speaker,
    source: input.source,
    projectId,
    existingContents: existing.map((row) => row.content),
    authoritativeSources: input.authoritativeSources,
  });

  const accepted = verdict.decision !== "DISCARD" && verdict.lane !== null;

  let memoryId: string | null = null;
  if (accepted && verdict.lane) {
    const memory = await memoryWriter("ingestion", tx).create({
      data: {
        type: memoryTypeForLane(verdict.lane),
        scope,
        owner: input.owner,
        content: input.content.replace(/\s+/g, " ").trim(),
        tags: input.duplicateGroupTag
          ? [...new Set([...(input.tags ?? []), input.duplicateGroupTag])]
          : input.tags ?? [],
        source: input.source ?? "ingestion",
        projectId,
        workspaceId,
        botId,
        expiresAt: input.expiresAt ?? null,
        importanceScore: verdict.suggestedImportance,
        confidence: verdict.signals.confidence,
        provenanceClass: input.speaker === "user" ? "USER_PROVIDED" : "OBSERVED",
        eventTime: input.eventTime ?? null,
        // A procedure observed once starts in shadow: recorded, scored and
        // linked, but excluded from production retrieval until independent
        // executions justify it. As a row, a workflow that worked once is
        // indistinguishable from one that has worked twenty times, so if the
        // first can reach a prompt as established practice then a single lucky
        // run becomes a universal rule. See procedural-memory.ts.
        //
        // A procedure the user states outright is not an observation and is
        // not held back.
        shadowOnly: verdict.lane === "PROCEDURAL" && input.speaker !== "user",
      },
    });
    memoryId = memory.id;
  }

  const decision = await tx.memoryIngestionDecision.create({
    data: {
      idempotencyKey,
      idempotencyVerdict: idempotencyKey ? { ...verdict, signals: { ...verdict.signals } } : undefined,
      decision: verdict.decision,
      lane: verdict.lane,
      accepted,
      // The gate rejects secret-shaped content before anything is written, so
      // a rejected secret is recorded as a decision without its content: the
      // audit trail must not become the place the secret ends up.
      content: verdict.signals.sensitivity === 1 ? "[redacted: secret-shaped content]" : input.content,
      reasons: verdict.reasons,
      signals: verdict.signals as unknown as object,
      expectedRetrievalValue: verdict.expectedRetrievalValue,
      needsModelReview: verdict.needsModelReview,
      owner: input.owner,
      projectId,
      workspaceId,
      source: input.source ?? null,
      speaker: input.speaker ?? null,
      memoryId,
    },
    select: { id: true },
  });

  return { result: { accepted, memoryId, verdict, decisionId: decision.id }, replayed: false };
}

/**
 * What the gate has been rejecting, and why.
 *
 * The point of recording rejections is to be able to see that the rules are
 * wrong. Without reading this back, selective persistence is an unfalsifiable
 * claim that the right things are being kept.
 */
export async function recentIngestionDecisions(options: {
  owner?: string;
  accepted?: boolean;
  limit?: number;
} = {}) {
  return db.memoryIngestionDecision.findMany({
    where: {
      ...(options.owner ? { owner: options.owner } : {}),
      ...(options.accepted === undefined ? {} : { accepted: options.accepted }),
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(options.limit ?? 50, 500),
  });
}

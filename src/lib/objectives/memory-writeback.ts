import type { ObjectiveStep, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { MemoryScopeError } from "@/lib/knowledge/memory-scope";
import { compileEvalCase } from "@/lib/learning/eval-compiler";
import { containsSecretShapedContent } from "@/lib/neural-engine/ingestion-gate";
import { remember } from "@/lib/neural-engine/memory-ingestion";
import { normalizeDomain } from "./planner";

export const MEMORY_QUEUED = "memory.queued";
const FINISHED = "memory.finished";
const ATTEMPT = "memory.attempt";
export const MEMORY_RETRY_MS = 60_000;
const MAX_ATTEMPTS = 3;

const asRecord = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

const evidenceChecks: Record<string, readonly string[]> = {
  "domain.register": ["registrar confirms the requested domain", "registrar returned an order/registration id"],
  "dns.verify_email": ["MX records resolve", "SPF record published", "DMARC record published", "DKIM record published"],
};

export function hasPassedVerification(step: { status: string; verification: unknown }): boolean {
  const { passed, checks } = asRecord(step.verification);
  return step.status === "completed" && passed === true && Array.isArray(checks)
    && checks.length > 0 && checks.every((check) => asRecord(check).passed === true);
}

function containsSensitiveOutput(value: unknown): boolean {
  if (typeof value === "string") return containsSecretShapedContent(value);
  if (Array.isArray(value)) return value.some(containsSensitiveOutput);
  return Object.entries(asRecord(value)).some(([key, child]) =>
    /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|authorization/i.test(key)
    || containsSensitiveOutput(child));
}

/** Render only facts whose exact meaning is supported by the tool's checks. */
function candidateFor(step: ObjectiveStep): { content: string; duplicateGroupTag: string } | { reason: string } | null {
  if (!Object.hasOwn(evidenceChecks, step.toolKey)) return null;
  const checks = asRecord(step.verification).checks as unknown[];
  const names = new Set(checks.map((check) => asRecord(check).name));
  if (!evidenceChecks[step.toolKey].every((name) => names.has(name))) return { reason: "unsupported_evidence" };
  if (containsSensitiveOutput(step.output)) return { reason: "sensitive_output" };
  const { domain, registrationId, mx, spf, dmarc } = asRecord(step.output);
  if (typeof domain !== "string" || normalizeDomain(domain) !== domain || containsSecretShapedContent(domain)) {
    return { reason: "invalid_domain" };
  }
  const duplicateGroupTag = `objective-fact:${step.toolKey}:${domain}`;
  if (step.toolKey === "domain.register") {
    if (typeof registrationId !== "string" || !registrationId.trim()) return { reason: "unsupported_evidence" };
    return { content: `The registrar confirmed registration of the domain ${domain}.`, duplicateGroupTag };
  }
  if (!Array.isArray(mx) || !mx.length
    || !Array.isArray(spf) || !spf.some((record) => typeof record === "string" && record.startsWith("v=spf1"))
    || !Array.isArray(dmarc) || !dmarc.some((record) => typeof record === "string" && record.startsWith("v=DMARC1"))) {
    return { reason: "unsupported_evidence" };
  }
  return { content: `DNS lookups verified that the domain ${domain} had published MX, SPF, DKIM, and DMARC records.`, duplicateGroupTag };
}

function event(objectiveId: string, type: string, message: string, stepKey?: string, data?: Prisma.InputJsonObject) {
  return { objectiveId, type, message, stepKey, data };
}

function pendingMemory(now: Date): Prisma.ObjectiveWhereInput {
  return {
    status: "completed",
    completedAt: { not: null },
    AND: [
      { events: { some: { type: MEMORY_QUEUED } } },
      { events: { none: { type: FINISHED } } },
      { events: { none: { type: ATTEMPT, createdAt: { gt: new Date(now.getTime() - MEMORY_RETRY_MS) } } } },
    ],
  };
}

export async function processObjectiveMemory(limit: number, now?: Date): Promise<void> {
  const due = await db.objective.findMany({
    where: pendingMemory(now ?? new Date()), orderBy: [{ completedAt: "asc" }, { id: "asc" }], take: limit,
    select: { id: true, userId: true, workspaceId: true },
  });
  for (const { id, userId, workspaceId } of due) {
    const lock = JSON.stringify(["objective-memory", workspaceId, userId]);
    try {
      // Commit the attempt before work so a killed worker consumes its budget.
      const attemptNumber = await db.$transaction(async (tx) => {
        if (!(await tryLock(tx, lock))) return null;
        const startedAt = now ?? new Date();
        const objective = await tx.objective.findFirst({
          where: { id, ...pendingMemory(startedAt) }, select: { id: true },
        });
        if (!objective) return null;
        const attempts = await countAttempts(tx, id);
        if (attempts >= MAX_ATTEMPTS) return MAX_ATTEMPTS + 1;
        await tx.objectiveEvent.create({
          data: { ...event(id, ATTEMPT, "Started objective memory write-back."), createdAt: startedAt },
        });
        return attempts + 1;
      }, { isolationLevel: "ReadCommitted" });
      if (attemptNumber === null) continue;

      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
        const attempts = await countAttempts(tx, id);
        // If the claim went stale before this transaction started, only the
        // newer attempt can run. Expiry cannot displace an active transaction.
        if (attemptNumber <= MAX_ATTEMPTS && attemptNumber !== attempts) return;
        await processQueuedObjective(tx, id, attemptNumber <= MAX_ATTEMPTS);
      }, { isolationLevel: "ReadCommitted" });
    } catch {
      await db.objectiveEvent.create({
        data: event(id, "memory.failed", "Objective memory processing failed."),
      }).catch(() => undefined);
      await reportFailure(id, workspaceId, userId);
    }
  }
}

async function tryLock(tx: Prisma.TransactionClient, lock: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ locked: boolean }[]>
    `SELECT pg_try_advisory_xact_lock(hashtextextended(${lock}, 0)) AS locked`;
  return row?.locked === true;
}

function countAttempts(tx: Prisma.TransactionClient, objectiveId: string) {
  return tx.objectiveEvent.count({ where: { objectiveId, type: ATTEMPT } });
}

async function processQueuedObjective(tx: Prisma.TransactionClient, id: string, canIngest: boolean): Promise<void> {
  const objective = await tx.objective.findFirst({
    where: { id, status: "completed", completedAt: { not: null }, events: { none: { type: FINISHED } } },
    include: { steps: { orderBy: { position: "asc" } } },
  });
  if (!objective) return;
  const finish = (message: string) => tx.objectiveEvent.create({ data: event(id, FINISHED, message) });
  if (!objective.steps.length || !objective.steps.every(hasPassedVerification)) {
    await finish("Memory write-back skipped because objective verification was incomplete.");
    return;
  }

  const history = await tx.objectiveEvent.findMany({
    where: { objectiveId: id, type: { in: ["memory.accepted", "memory.rejected"] } },
    select: { stepKey: true },
  });
  const settled = new Set(history.map((entry) => entry.stepKey));

  for (const step of objective.steps) {
    if (settled.has(step.key)) continue;
    const candidate = candidateFor(step);
    if (!candidate) continue;
    const record = (accepted: boolean, reason: string, decisionId?: string) => tx.objectiveEvent.create({
      data: event(id, accepted ? "memory.accepted" : "memory.rejected",
        accepted ? "Verified memory accepted." : "Verified memory candidate rejected.", step.key,
        decisionId ? { reason, decisionId } : { reason }),
    });
    if ("reason" in candidate) {
      await record(false, candidate.reason);
      continue;
    }
    if (!canIngest) {
      await record(false, "attempts_exhausted");
      continue;
    }

    const source = `objective:${id}:step:${step.id}`;
    try {
      const result = await remember({
        owner: objective.userId, workspaceId: objective.workspaceId, projectId: null,
        source, idempotencyKey: source, scope: "workspace", speaker: "tool", content: candidate.content,
        eventTime: step.completedAt ?? objective.completedAt,
        tags: ["objective-writeback"], duplicateGroupTag: candidate.duplicateGroupTag,
        // Reconsolidation compares owner and scope without workspaceId.
        skipReconsolidation: true,
      }, tx);
      await record(result.accepted, "ingestion_gate", result.decisionId);
    } catch (error) {
      if (!(error instanceof MemoryScopeError)) throw error;
      await record(false, "scope_denied");
    }
  }

  await finish("Objective memory write-back finished.");
}

async function reportFailure(id: string, workspaceId: string, userId: string) {
  await compileEvalCase({
    source: "failed_workflow", sourceId: id, failureType: "objective_memory_writeback",
    rawContext: {}, workspaceId, userId,
    expectedBehavior: "Retry governed memory write-back while preserving verified objective completion.",
  }).catch(() => undefined);
}

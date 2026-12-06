import type { Queue } from "bullmq";
import type { OrchestrationRun } from "@prisma/client";
import { db } from "@/lib/db";
import { redisGet } from "@/lib/redis";
import { getAdapterForRuntime } from "@/lib/agents/runtime/service";
import { writeAuditLog } from "@/lib/workspaces/audit";
import { executionOwnershipKey } from "./execution-ownership";
import { getOrchestrationQueue, ORCHESTRATION_JOB_OPTIONS, type OrchestrationJobPayload } from "./queue";

/**
 * Durable recovery for orchestration runs.
 *
 * Postgres is the source of truth for a run; BullMQ is only the delivery
 * mechanism. Three things can leave the two disagreeing, and each has an
 * owner here:
 *
 * 1. A job attempt fails. `recordRunJobFailure` writes the outcome without
 *    ever moving a run out of a terminal state, and only re-queues a run whose
 *    retry cannot repeat an external side effect.
 * 2. A worker dies mid-run (crash, OOM, SIGKILL at the end of a deploy's stop
 *    grace). BullMQ redelivers the stalled job; the executor then finds the run
 *    `running` under a lease it now holds, and `recoverInterruptedRun` decides
 *    between a safe re-run and a recorded interruption.
 * 3. A run has no job at all (an enqueue that failed after the row was
 *    written, a job removed by retention, Redis data loss). `recoverStrandedRuns`
 *    finds stale in-flight rows with no lease and no live job and re-enqueues
 *    them; the executor's own guards then make that delivery safe.
 */

export const IN_FLIGHT_RUN_STATUSES = ["queued", "running"] as const;
export const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled"] as const;

export function isTerminalRunStatus(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

/**
 * Thrown when another worker holds the run's execution lease. Not a failure of
 * the run: it is either a duplicate delivery while the owner is still working,
 * or a redelivery that arrived before a dead owner's lease expired. The queue
 * layer waits instead of spending one of the run's attempts.
 */
export class OwnershipHeldError extends Error {
  override name = "OwnershipHeldError";
}

/** BullMQ's own rule: an UnrecoverableError is never retried, whatever attempts remain. */
export function isFinalJobFailure(attemptsMade: number, attempts: number, error: Error): boolean {
  return error.name === "UnrecoverableError" || attemptsMade >= attempts;
}

/**
 * Record a failed job attempt on its run.
 *
 * - Final: an in-flight run becomes `failed`. A run the executor already moved
 *   to a terminal state keeps that state and its own, more specific, error;
 *   a `cancelling` run stays with the interruption reconciler.
 * - Retry: the run goes back to `queued` only when no attempt ever started an
 *   external runtime session, so the retry cannot repeat a side effect. An
 *   attempt left `running` by the failed delivery is closed as failed, so the
 *   history never shows two attempts in flight.
 */
export async function recordRunJobFailure(runId: string, error: Error, final: boolean): Promise<void> {
  const now = new Date();
  if (final) {
    await db.$transaction([
      db.executionAttempt.updateMany({ where: { orchestrationRunId: runId, status: "running" }, data: { status: "failed", error: error.message, completedAt: now } }),
      db.orchestrationRun.updateMany({ where: { id: runId, status: { in: [...IN_FLIGHT_RUN_STATUSES] } }, data: { status: "failed", error: error.message, completedAt: now } }),
    ]);
    return;
  }
  await db.$transaction([
    db.executionAttempt.updateMany({ where: { orchestrationRunId: runId, status: "running", runtimeJobId: null }, data: { status: "failed", error: error.message, completedAt: now } }),
    db.orchestrationRun.updateMany({
      where: { id: runId, status: { in: [...IN_FLIGHT_RUN_STATUSES] }, attempts: { none: { runtimeJobId: { not: null } } } },
      data: { status: "queued", error: error.message },
    }),
  ]);
}

export type InterruptedRunOutcome = "requeued" | "failed";

/**
 * The executor found a run `running` while holding its lease: the worker that
 * claimed it is gone. Call only with the lease held.
 *
 * - No attempt reached the runtime: nothing external happened, so the dangling
 *   attempt is closed and the run returns to `queued` to execute normally.
 * - An attempt started a runtime session: that session may have acted. Running
 *   the task again could repeat an irreversible action, so the run is failed as
 *   interrupted (a person can re-dispatch it), and the session is asked to stop
 *   in case the runtime outlived the worker (a remote Hermes session does).
 */
export async function recoverInterruptedRun(run: OrchestrationRun, workerId: string): Promise<InterruptedRunOutcome> {
  const now = new Date();
  const started = await db.executionAttempt.findMany({ where: { orchestrationRunId: run.id, runtimeJobId: { not: null } }, select: { runtimeJobId: true }, orderBy: { attemptNumber: "desc" } });
  if (started.length === 0) {
    const reason = "The worker stopped before the runtime session started; the run was re-queued.";
    await db.$transaction([
      db.executionAttempt.updateMany({ where: { orchestrationRunId: run.id, status: "running" }, data: { status: "failed", error: reason, completedAt: now } }),
      db.orchestrationRun.updateMany({ where: { id: run.id, status: "running" }, data: { status: "queued", error: reason } }),
    ]);
    await audit(run, "orchestration.run.recovered", { outcome: "requeued", workerId });
    return "requeued";
  }

  let cancel: { attempted: boolean; confirmed: boolean; message?: string } = { attempted: false, confirmed: false };
  const sessionId = started[0].runtimeJobId!;
  if (run.resolvedAgentId) {
    try {
      const { adapter } = await getAdapterForRuntime(run.resolvedAgentId);
      const result = await adapter.cancel(sessionId);
      cancel = { attempted: true, confirmed: Boolean(result?.success), message: result && "message" in result ? String(result.message ?? "") : undefined };
    } catch (error) {
      cancel = { attempted: true, confirmed: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  const reason = "Interrupted after the runtime session started: the worker stopped mid-run. Not retried automatically, because the runtime may already have acted; re-dispatch it to run again.";
  await db.$transaction([
    db.executionAttempt.updateMany({ where: { orchestrationRunId: run.id, status: "running" }, data: { status: "failed", error: reason, completedAt: now } }),
    db.orchestrationRun.updateMany({ where: { id: run.id, status: "running" }, data: { status: "failed", error: reason, completedAt: now } }),
  ]);
  await audit(run, "orchestration.run.interrupted", { sessionId, workerId, cancel });
  return "failed";
}

const LIVE_JOB_STATES = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

export interface StrandedRunReport { checked: number; requeued: string[]; errors: number }

/**
 * Re-enqueue in-flight runs that nothing will ever deliver again: stale
 * (`updatedAt` older than `staleMs`), with no execution lease and no live
 * job. A finished job for such a run is replaced. Runs parked for the
 * interruption reconciler are not ours. Each recovered run's `updatedAt` is
 * touched, so a run that keeps landing here is retried once per `staleMs`,
 * not once per sweep.
 */
export async function recoverStrandedRuns(options: { queue?: Queue<OrchestrationJobPayload> | null; staleMs?: number; limit?: number; runIds?: string[] } = {}): Promise<StrandedRunReport> {
  const queue = options.queue ?? getOrchestrationQueue();
  const report: StrandedRunReport = { checked: 0, requeued: [], errors: 0 };
  if (!queue) return report;
  const staleBefore = new Date(Date.now() - (options.staleMs ?? 5 * 60_000));
  const candidates = await db.orchestrationRun.findMany({
    where: { status: { in: [...IN_FLIGHT_RUN_STATUSES] }, updatedAt: { lt: staleBefore }, ...(options.runIds ? { id: { in: options.runIds } } : {}) },
    orderBy: { updatedAt: "asc" },
    take: options.limit ?? 50,
    select: { id: true, workspaceId: true, projectId: true, userId: true, status: true, result: true },
  });
  for (const run of candidates) {
    report.checked += 1;
    try {
      if ((run.result as { interruptUnconfirmed?: unknown } | null)?.interruptUnconfirmed) continue;
      if (await redisGet(executionOwnershipKey(run.id))) continue;
      const existing = await queue.getJob(run.id);
      if (existing) {
        if (LIVE_JOB_STATES.has(await existing.getState())) continue;
        await existing.remove();
      }
      await queue.add("execute-run", { runId: run.id }, { ...ORCHESTRATION_JOB_OPTIONS, jobId: run.id });
      await db.orchestrationRun.update({ where: { id: run.id }, data: { updatedAt: new Date() } });
      await writeAuditLog({ workspaceId: run.workspaceId, projectId: run.projectId, userId: run.userId, action: "orchestration.run.requeued", entityType: "orchestration_run", entityId: run.id, details: { previousStatus: run.status, reason: "stranded: no lease and no live job" } }).catch(() => undefined);
      report.requeued.push(run.id);
    } catch (error) {
      report.errors += 1;
      console.error("[orchestration] stranded-run recovery failed", run.id, error instanceof Error ? error.message : error);
    }
  }
  return report;
}

async function audit(run: OrchestrationRun, action: string, details: Record<string, unknown>) {
  await writeAuditLog({ workspaceId: run.workspaceId, projectId: run.projectId, userId: run.userId, agentId: run.resolvedAgentId, action, entityType: "orchestration_run", entityId: run.id, details }).catch(() => undefined);
}

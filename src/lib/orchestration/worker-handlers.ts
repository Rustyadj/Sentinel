import { DelayedError, type Job } from "bullmq";
import { executeOrchestrationRun } from "./executor";
import { ORCHESTRATION_JOB_OPTIONS, type OrchestrationJobPayload } from "./queue";
import { isFinalJobFailure, OwnershipHeldError, recordRunJobFailure } from "./run-recovery";

/**
 * The orchestration worker's job handlers, kept out of the worker entrypoint
 * (which starts timers and connections on import) so they can be exercised
 * against a real queue in tests.
 */

/** Longer than the execution lease's TTL (90s), so a dead owner's lease has expired by the next look. */
const OWNERSHIP_WAIT_MS_DEFAULT = 100_000;
/** About 15 minutes of waiting. A live owner still holding the lease after that keeps the run; this delivery is dropped. */
const MAX_OWNERSHIP_WAITS = 9;

type Payload = OrchestrationJobPayload & { ownershipWaits?: number };

export async function processOrchestrationJob(job: Job<Payload>, token: string | undefined, workerId: string): Promise<void> {
  try {
    await executeOrchestrationRun(job.data.runId, workerId);
  } catch (error) {
    if (!(error instanceof OwnershipHeldError)) throw error;
    const waits = (job.data.ownershipWaits ?? 0) + 1;
    if (waits > MAX_OWNERSHIP_WAITS) {
      // Not a failure of the run: whoever holds the lease owns its outcome. Writing "failed"
      // here could overwrite a run that is succeeding right now. The stranded-run sweep is the
      // backstop if the holder never finishes.
      console.warn("[orchestration-worker] dropping a duplicate delivery; the run's lease is still held", job.data.runId);
      return;
    }
    await job.updateData({ ...job.data, ownershipWaits: waits });
    await job.moveToDelayed(Date.now() + Number(process.env.SENTINEL_OWNERSHIP_WAIT_MS ?? OWNERSHIP_WAIT_MS_DEFAULT), token);
    // Tells BullMQ the job was rescheduled, not failed: no attempt is spent.
    throw new DelayedError();
  }
}

export async function onOrchestrationJobFailed(job: Job<OrchestrationJobPayload> | undefined, error: Error): Promise<void> {
  if (!job) return;
  const final = isFinalJobFailure(job.attemptsMade, job.opts.attempts ?? ORCHESTRATION_JOB_OPTIONS.attempts ?? 1, error);
  await recordRunJobFailure(job.data.runId, error, final).catch((writeError) => {
    console.error("[orchestration-worker] could not record a job failure", job.data.runId, writeError instanceof Error ? writeError.message : writeError);
  });
}

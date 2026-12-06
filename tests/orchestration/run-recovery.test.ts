import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST, resetScript, script, turn } from "../bots/fake-runtime";

vi.mock("@/lib/agents/runtime/service", async () => (await import("../bots/fake-runtime")).serviceMock);

import { Queue, Worker, type Job } from "bullmq";
import { db } from "@/lib/db";
import { redisDel, redisGet } from "@/lib/redis";
import { QUEUE_PREFIX } from "@/lib/queue-prefix";
import { acquireExecutionOwnership, executionOwnershipKey } from "@/lib/orchestration/execution-ownership";
import { executeOrchestrationRun } from "@/lib/orchestration/executor";
import { ORCHESTRATION_JOB_OPTIONS, type OrchestrationJobPayload } from "@/lib/orchestration/queue";
import { onOrchestrationJobFailed, processOrchestrationJob } from "@/lib/orchestration/worker-handlers";
import { recoverStrandedRuns } from "@/lib/orchestration/run-recovery";
import { RUNTIME_CALL_WORKER_OPTIONS } from "@/lib/agents/runtime/remote-execution";
import { makeWorkspace } from "../bots/fixtures";

// A queue of this file's own: other suites run their own orchestration consumers in parallel.
const QUEUE = `orchestration-recovery-${process.pid}`;
const connection = { url: process.env.REDIS_URL!, maxRetriesPerRequest: null };
const FAST = { ...ORCHESTRATION_JOB_OPTIONS, backoff: { type: "fixed", delay: 20 } } as const;

let owner: { id: string }; let workspace: { id: string };
let queue: Queue<OrchestrationJobPayload>;
let worker: Worker<OrchestrationJobPayload>;

beforeAll(async () => {
  process.env.SENTINEL_OWNERSHIP_WAIT_MS = "150";
  ({ owner, workspace } = await makeWorkspace());
  queue = new Queue<OrchestrationJobPayload>(QUEUE, { connection, prefix: QUEUE_PREFIX });
  worker = new Worker<OrchestrationJobPayload>(QUEUE, (job, token) => processOrchestrationJob(job, token, "recovery-test-worker"), { connection, prefix: QUEUE_PREFIX });
  worker.on("failed", (job, error) => void onOrchestrationJobFailed(job, error));
});
afterAll(async () => { await worker.close(); await queue.obliterate({ force: true }).catch(() => undefined); await queue.close(); });
beforeEach(() => { resetScript(); });

function makeRun(over: Record<string, unknown> = {}) {
  return db.orchestrationRun.create({ data: {
    userId: owner.id, workspaceId: workspace.id, request: { task: "Summarise the release notes." },
    requestedAgentId: HOST.agentId, resolvedAgentId: HOST.agentId, ...over,
  } });
}

async function settled(runId: string, timeoutMs = 10_000): Promise<{ status: string; error: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await queue.getJob(runId);
    const state = job ? await job.getState() : "missing";
    if (state === "completed" || state === "failed") {
      // The failed listener writes after BullMQ has moved the job; give it a moment to land.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return db.orchestrationRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true, error: true } });
    }
    if (Date.now() > deadline) throw new Error(`job ${runId} did not settle (state ${state})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const enqueue = (runId: string) => queue.add("execute-run", { runId }, { ...FAST, jobId: runId });

describe("orchestration job failures end in a truthful terminal state", () => {
  it("a run whose runtime fails after its session started ends FAILED, never back in QUEUED", async () => {
    script.events = turn("partial");
    script.sendErrors = [new Error("runtime socket closed mid-turn")];
    const run = await makeRun();
    await enqueue(run.id);
    const final = await settled(run.id);
    expect(final.status).toBe("failed");
    expect(final.error).toContain("runtime socket closed mid-turn");
    // The external session ran once. Nothing retried it.
    expect(script.startCalls).toHaveLength(1);
  });

  it("an unrecoverable refusal (unverified runtime) on the first attempt ends FAILED", async () => {
    script.verified = false;
    const run = await makeRun();
    await enqueue(run.id);
    const final = await settled(run.id);
    expect(final.status).toBe("failed");
    expect(final.error).toMatch(/no verified execution contract/);
    expect(script.startCalls).toHaveLength(0);
  });

  it("a run that completes with empty output ends FAILED without a futile retry", async () => {
    script.events = turn("");
    const run = await makeRun();
    await enqueue(run.id);
    expect((await settled(run.id)).status).toBe("failed");
    expect(script.startCalls).toHaveLength(1);
  });

  it("a transient pre-session failure is retried and the run succeeds", async () => {
    script.events = turn("done");
    script.startErrors = [new Error("connection refused")];
    const run = await makeRun();
    await enqueue(run.id);
    const final = await settled(run.id);
    expect(final.status).toBe("succeeded");
    const attempts = await db.executionAttempt.findMany({ where: { orchestrationRunId: run.id }, orderBy: { attemptNumber: "asc" } });
    expect(attempts.map((attempt) => attempt.status)).toEqual(["failed", "succeeded"]);
  });
});

describe("a run interrupted by a worker crash is recovered on redelivery", () => {
  it("before its session started: the dangling attempt is closed and the run executes once", async () => {
    script.events = turn("recovered");
    const run = await makeRun({ status: "running", startedAt: new Date() });
    await db.executionAttempt.create({ data: { orchestrationRunId: run.id, attemptNumber: 1, agentId: HOST.agentId, adapterType: "hermes", status: "running", startedAt: new Date() } });
    await executeOrchestrationRun(run.id, "worker-after-restart");
    const after = await db.orchestrationRun.findUniqueOrThrow({ where: { id: run.id }, include: { attempts: { orderBy: { attemptNumber: "asc" } } } });
    expect(after.status).toBe("succeeded");
    expect(after.attempts.map((attempt) => attempt.status)).toEqual(["failed", "succeeded"]);
    expect(after.attempts[0].error).toMatch(/before the runtime session started/);
    expect(script.startCalls).toHaveLength(1);
  });

  it("after its session started: it is failed as interrupted, the session is cancelled, and nothing re-runs", async () => {
    const run = await makeRun({ status: "running", startedAt: new Date() });
    await db.executionAttempt.create({ data: { orchestrationRunId: run.id, attemptNumber: 1, agentId: HOST.agentId, adapterType: "hermes", status: "running", runtimeJobId: "fake-session-orphan", startedAt: new Date() } });
    await executeOrchestrationRun(run.id, "worker-after-restart");
    const after = await db.orchestrationRun.findUniqueOrThrow({ where: { id: run.id }, include: { attempts: true } });
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/interrupted after the runtime session started/i);
    expect(after.attempts.every((attempt) => attempt.status === "failed")).toBe(true);
    expect(script.cancelled).toBe(1);
    expect(script.startCalls).toHaveLength(0);
    expect(await redisGet(executionOwnershipKey(run.id))).toBeNull();
  });

  it("a redelivery that finds the dead worker's lease still held waits for it instead of failing the run", async () => {
    script.events = turn("after the lease expired");
    const run = await makeRun();
    expect(await acquireExecutionOwnership(run.id, "crashed-worker")).toBe(true);
    await enqueue(run.id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const job = await queue.getJob(run.id);
    expect(await job!.getState()).toBe("delayed");
    expect((await db.orchestrationRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("queued");
    await redisDel(executionOwnershipKey(run.id)); // the lease expires
    expect((await settled(run.id)).status).toBe("succeeded");
  });
});

describe("recoverStrandedRuns", () => {
  const old = () => new Date(Date.now() - 10 * 60_000);

  it("re-enqueues a stale QUEUED run that has no job (lost enqueue) and it executes", async () => {
    script.events = turn("finally ran");
    const run = await makeRun();
    await db.orchestrationRun.update({ where: { id: run.id }, data: { updatedAt: old() } });
    const result = await recoverStrandedRuns({ queue, staleMs: 60_000, runIds: [run.id] });
    expect(result.requeued).toEqual([run.id]);
    expect((await settled(run.id)).status).toBe("succeeded");
  });

  it("leaves alone a run whose lease is held, one with a live job, and one the interruption reconciler owns", async () => {
    const leased = await makeRun({ status: "running" });
    await acquireExecutionOwnership(leased.id, "live-worker");
    const parked = await makeRun({ status: "cancelling", result: { interruptUnconfirmed: { sessionId: "s" } } });
    const waiting = await makeRun();
    await queue.add("execute-run", { runId: waiting.id }, { jobId: waiting.id, delay: 60_000 });
    for (const id of [leased.id, parked.id, waiting.id]) await db.orchestrationRun.update({ where: { id }, data: { updatedAt: old() } });
    const result = await recoverStrandedRuns({ queue, staleMs: 60_000, runIds: [leased.id, parked.id, waiting.id] });
    expect(result.requeued).toEqual([]);
    await redisDel(executionOwnershipKey(leased.id));
    await (await queue.getJob(waiting.id))?.remove();
  });

  it("replaces a finished job for a run the database still shows in flight (database restored behind Redis)", async () => {
    script.events = turn("second chance");
    // The job completed while the row was terminal; a restore from backup then brings the row back as queued.
    const run = await makeRun({ status: "cancelled" });
    await queue.add("execute-run", { runId: run.id }, { jobId: run.id });
    const job = (await queue.getJob(run.id)) as Job<OrchestrationJobPayload>;
    await waitForState(job, "completed");
    expect(script.startCalls).toHaveLength(0);
    await db.orchestrationRun.update({ where: { id: run.id }, data: { status: "queued", updatedAt: old() } });
    const result = await recoverStrandedRuns({ queue, staleMs: 60_000, runIds: [run.id] });
    expect(result.requeued).toEqual([run.id]);
    expect((await settled(run.id)).status).toBe("succeeded");
  });
});

describe("runtime calls are at-most-once", () => {
  it("a stalled CLI call is failed, never handed to another worker to run again", () => {
    expect(RUNTIME_CALL_WORKER_OPTIONS.maxStalledCount).toBe(0);
  });
});

async function waitForState(job: Job, state: string) {
  const deadline = Date.now() + 10_000;
  while ((await job.getState()) !== state) {
    if (Date.now() > deadline) throw new Error(`job did not reach ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

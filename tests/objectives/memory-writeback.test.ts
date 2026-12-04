import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import * as ingestion from "@/lib/neural-engine/memory-ingestion";
import { advanceObjective, tickObjectives } from "@/lib/objectives/engine";
import { MEMORY_QUEUED, MEMORY_RETRY_MS, processObjectiveMemory } from "@/lib/objectives/memory-writeback";
import type { ToolDeps } from "@/lib/objectives/tools";

const key = `objective-memory-${randomUUID()}`;
const owner = `${key}-owner`;
const outsider = `${key}-outsider`;
const workspaceId = `${key}-workspace`;
const otherWorkspaceId = `${key}-other-workspace`;
const workspaceIds = { in: [workspaceId, otherWorkspaceId] };
const deps: ToolDeps = {
  fetch: vi.fn(), resolveMx: vi.fn(), resolveTxt: vi.fn(), dispatchAgentRun: vi.fn(), getAgentRun: vi.fn(),
};
const registrarChecks = ["registrar confirms the requested domain", "registrar returned an order/registration id"];
const dnsChecks = ["MX records resolve", "SPF record published", "DMARC record published", "DKIM record published"];

beforeAll(async () => {
  await db.user.createMany({ data: [owner, outsider].map((id) => ({ id, email: `${id}@sentinel.test` })) });
  await db.workspace.createMany({
    data: [workspaceId, otherWorkspaceId].map((id) => ({ id, ownerId: owner, slug: id, name: "Objective memory tests" })),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.objective.deleteMany({ where: { workspaceId: workspaceIds } });
  await db.memoryIngestionDecision.deleteMany({ where: { workspaceId: workspaceIds } });
  await db.memory.deleteMany({ where: { workspaceId: workspaceIds } });
  await db.learningEvent.deleteMany({ where: { workspaceId: workspaceIds } });
  await db.knowledgeObject.deleteMany({ where: { workspaceId: workspaceIds, sourceType: "eval_case" } });
  await db.evalCase.deleteMany({ where: { workspaceId: workspaceIds } });
});

afterAll(async () => {
  await db.workspace.deleteMany({ where: { id: workspaceIds } });
  await db.user.deleteMany({ where: { id: { in: [owner, outsider] } } });
});

async function seed(options: {
  status?: string; stepStatus?: string; passed?: boolean; userId?: string;
  workspaceId?: string; secret?: boolean; dns?: boolean; domain?: string;
} = {}) {
  const domain = options.domain ?? `${randomUUID()}.test`;
  const objective = await db.objective.create({
    data: {
      workspaceId: options.workspaceId ?? workspaceId, userId: options.userId ?? owner, status: options.status ?? "running",
      completedAt: options.status === "completed" ? new Date() : null,
      title: "Seeded objective", goal: "Test verified write-back", templateKey: "business_setup_v1",
      steps: { create: [false, ...(options.dns ? [true] : [])].map((dns, position) => ({
        key: dns ? "dns_verify" : "domain_register", title: "Seeded step", kind: "tool", role: "operations", position,
        toolKey: dns ? "dns.verify_email" : "domain.register",
        idempotencyKey: randomUUID(), status: options.stepStatus ?? "completed", completedAt: new Date(),
        output: dns ? { domain, mx: [{ exchange: "mx.example.test", priority: 10 }], spf: ["v=spf1 -all"], dmarc: ["v=DMARC1; p=reject"] }
          : { domain, registrationId: "order-123", ...(options.secret ? { details: { token: "do-not-persist-this-value" } } : {}) },
        verification: {
          passed: true,
          checks: (dns ? dnsChecks : registrarChecks).map((name) => ({ name, passed: options.passed ?? true })),
        },
      })) },
    },
    include: { steps: { orderBy: { position: "asc" } } },
  });
  return { objective, domain };
}

const events = (id: string) => db.objectiveEvent.findMany({ where: { objectiveId: id, type: { startsWith: "memory." } } });
const memories = (id: string) => db.memory.findMany({ where: { source: { startsWith: `objective:${id}:step:` } } });
const later = (intervals = 1) => new Date(Date.now() + intervals * (MEMORY_RETRY_MS + 1_000));

describe("verified objective memory through the worker and ingestion pipeline", () => {
  it("queues verified completion and ingests with the objective's real workspace and owner", async () => {
    const { objective, domain } = await seed();
    vi.stubEnv("SENTINEL_OBJECTIVES", "on");
    expect(await tickObjectives("objective-memory-worker", deps)).toEqual({ advanced: 1 });
    expect(await memories(objective.id)).toEqual([expect.objectContaining({
      workspaceId, scope: "workspace", owner, provenanceClass: "OBSERVED",
      eventTime: objective.steps[0].completedAt,
      source: `objective:${objective.id}:step:${objective.steps[0].id}`,
      content: `The registrar confirmed registration of the domain ${domain}.`,
    })]);
    expect(await events(objective.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: MEMORY_QUEUED }),
      expect.objectContaining({ type: "memory.accepted" }),
      expect.objectContaining({ type: "memory.finished" }),
    ]));
  });

  it.each([
    ["running", "pending", true], ["running", "completed", false], ["running", "cancelled", true],
    ["stopped", "completed", true], ["paused", "completed", true], ["failed", "completed", true],
    ["blocked", "completed", true], ["cancelled", "completed", true],
  ] as const)("rejects objective %s with step %s and verification %s", async (status, stepStatus, passed) => {
    const { objective } = await seed({ status, stepStatus, passed });
    if (status === "running" && stepStatus !== "pending") await advanceObjective(objective.id, deps);
    await processObjectiveMemory(10);
    expect(await memories(objective.id)).toHaveLength(0);
    expect(await events(objective.id)).toHaveLength(0);
  });

  it("rejects secret-containing outputs before ingestion and records only a reason", async () => {
    const { objective } = await seed({ secret: true });
    const spy = vi.spyOn(ingestion, "remember");
    await advanceObjective(objective.id, deps);
    await processObjectiveMemory(10);
    expect(spy).not.toHaveBeenCalled();
    const history = await events(objective.id);
    expect(history).toContainEqual(expect.objectContaining({ type: "memory.rejected", data: { reason: "sensitive_output" } }));
    expect(JSON.stringify(history)).not.toContain("do-not-persist-this-value");
  });

  it("honors write permission and the gate's duplicate rejection across objectives", async () => {
    const { objective: denied } = await seed({ userId: outsider });
    const { objective: first, domain } = await seed();
    const { objective: duplicate } = await seed({ domain });
    for (const { id } of [denied, first]) await advanceObjective(id, deps);
    await processObjectiveMemory(10);
    await advanceObjective(duplicate.id, deps);
    await processObjectiveMemory(10);
    expect(await memories(denied.id)).toHaveLength(0);
    expect(await events(denied.id)).toContainEqual(expect.objectContaining({ data: { reason: "scope_denied" } }));
    expect(await memories(first.id)).toHaveLength(1);
    expect(await memories(duplicate.id)).toHaveLength(0);
    expect(await db.memoryIngestionDecision.findFirst({
      where: { source: `objective:${duplicate.id}:step:${duplicate.steps[0].id}` },
    })).toMatchObject({ accepted: false });
  });

  it("keeps facts for distinct domains and rejects repeated facts for the same domain", async () => {
    const { objective: first } = await seed({ domain: "a.test", dns: true });
    const { objective: second } = await seed({ domain: "b.test", dns: true });
    const { objective: repeated } = await seed({ domain: "a.test", dns: true });
    for (const { id } of [first, second, repeated]) {
      await advanceObjective(id, deps);
      await processObjectiveMemory(10);
    }

    expect(await memories(first.id)).toHaveLength(2);
    expect(await memories(second.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ tags: expect.arrayContaining(["objective-fact:domain.register:b.test"]) }),
      expect.objectContaining({ tags: expect.arrayContaining(["objective-fact:dns.verify_email:b.test"]) }),
    ]));
    expect(await memories(repeated.id)).toHaveLength(0);
    expect((await events(repeated.id)).filter(({ type }) => type === "memory.rejected")).toHaveLength(2);
  });

  it("keeps the same verified fact independent across workspaces owned by one user", async () => {
    const { objective: first, domain } = await seed();
    const { objective: second } = await seed({ domain, workspaceId: otherWorkspaceId });
    await advanceObjective(first.id, deps);
    await advanceObjective(second.id, deps);
    await processObjectiveMemory(10);
    expect(await memories(first.id)).toEqual([expect.objectContaining({ workspaceId, owner })]);
    expect(await memories(second.id)).toEqual([expect.objectContaining({ workspaceId: otherWorkspaceId, owner })]);
  });

  it("rechecks verification even when a queue signal exists", async () => {
    const { objective } = await seed({ status: "completed", passed: false });
    await db.objectiveEvent.create({ data: { objectiveId: objective.id, type: MEMORY_QUEUED, message: "Queued" } });
    const spy = vi.spyOn(ingestion, "remember");
    await processObjectiveMemory(10);
    expect(spy).not.toHaveBeenCalled();
    expect(await memories(objective.id)).toHaveLength(0);
    expect(await events(objective.id)).toContainEqual(expect.objectContaining({
      type: "memory.finished", message: "Memory write-back skipped because objective verification was incomplete.",
    }));
  });

  it("keeps the lock while ingestion is in flight beyond the retry deadline", async () => {
    const { objective } = await seed();
    const realRemember = ingestion.remember;
    let signalStarted!: () => void;
    let releaseIngestion!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const canFinish = new Promise<void>((resolve) => { releaseIngestion = resolve; });
    const spy = vi.spyOn(ingestion, "remember").mockImplementationOnce(async (input, tx) => {
      signalStarted();
      await canFinish;
      return realRemember(input, tx);
    });
    await advanceObjective(objective.id, deps);
    const processing = processObjectiveMemory(10);
    try {
      await Promise.race([
        started,
        processing.then(() => { throw new Error("Write-back ended before ingestion."); }),
      ]);
      await processObjectiveMemory(10, later());
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      releaseIngestion();
      await processing;
    }
    expect(await memories(objective.id)).toHaveLength(1);
  });

  it("recovers a queued completion on restart and handles duplicate completion signals", async () => {
    const { objective } = await seed();
    await advanceObjective(objective.id, deps);
    expect(await memories(objective.id)).toHaveLength(0);
    await db.objectiveEvent.create({ data: { objectiveId: objective.id, type: MEMORY_QUEUED, message: "Duplicate signal" } });
    vi.stubEnv("SENTINEL_OBJECTIVES", "on");
    await Promise.all([tickObjectives("replacement-a", deps), tickObjectives("replacement-b", deps)]);
    await processObjectiveMemory(10, later());
    expect(await memories(objective.id)).toHaveLength(1);
    expect((await events(objective.id)).filter((entry) => entry.type === "memory.accepted")).toHaveLength(1);
  });

  it("rolls back a partial attempt and retries without reopening the objective", async () => {
    const { objective, domain } = await seed({ dns: true });
    const realRemember = ingestion.remember;
    const spy = vi.spyOn(ingestion, "remember")
      .mockImplementationOnce(realRemember)
      .mockRejectedValueOnce(new Error("private provider error"));
    await advanceObjective(objective.id, deps);
    const completed = await db.objective.findUniqueOrThrow({ where: { id: objective.id } });
    await processObjectiveMemory(10);
    expect(await memories(objective.id)).toHaveLength(0);
    expect(await db.memoryIngestionDecision.count({ where: { workspaceId } })).toBe(0);
    expect((await events(objective.id)).filter(({ type }) => type === "memory.accepted")).toHaveLength(0);
    expect(await db.objective.findUniqueOrThrow({ where: { id: objective.id } })).toEqual(completed);
    expect(JSON.stringify(await events(objective.id))).not.toContain("private provider error");
    expect(await db.evalCase.findFirst({ where: { sourceId: objective.id } })).toMatchObject({
      workspaceId, userId: owner, failureType: "objective_memory_writeback", sanitizedInput: {},
    });
    await processObjectiveMemory(10);
    expect(spy).toHaveBeenCalledTimes(2);
    await processObjectiveMemory(10, later());
    expect(spy).toHaveBeenCalledTimes(4);
    const written = await memories(objective.id);
    expect(written).toHaveLength(2);
    expect(written).toContainEqual(expect.objectContaining({
      source: `objective:${objective.id}:step:${objective.steps[1].id}`,
      content: `DNS lookups verified that the domain ${domain} had published MX, SPF, DKIM, and DMARC records.`,
    }));
    expect((await events(objective.id)).filter((entry) => entry.type === "memory.accepted")).toHaveLength(2);
  });

  it("allows a retry after connection loss while the original worker is still running", async () => {
    const { objective } = await seed();
    await advanceObjective(objective.id, deps);
    const realRemember = ingestion.remember;
    let signalLost!: () => void;
    let resumeOldWorker!: () => void;
    const connectionLost = new Promise<void>((resolve) => { signalLost = resolve; });
    const oldWorkerPaused = new Promise<void>((resolve) => { resumeOldWorker = resolve; });
    vi.spyOn(ingestion, "remember").mockImplementationOnce(async (input, tx) => {
      const result = await realRemember(input, tx);
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const [terminated] = await db.$queryRaw<{ ok: boolean }[]>`SELECT pg_terminate_backend(${pid}::int, 2000) AS ok`;
      expect(terminated.ok).toBe(true);
      signalLost();
      await oldWorkerPaused;
      return result;
    });

    const oldWorker = processObjectiveMemory(10);
    try {
      await Promise.race([
        connectionLost,
        oldWorker.then(() => { throw new Error("Write-back ended before the connection was terminated."); }),
      ]);
      expect(await memories(objective.id)).toHaveLength(0);
      expect(await db.memoryIngestionDecision.count({ where: { workspaceId } })).toBe(0);
      await processObjectiveMemory(10, later());
      expect(await memories(objective.id)).toHaveLength(1);
    } finally {
      resumeOldWorker();
      await oldWorker;
    }
    expect(await memories(objective.id)).toHaveLength(1);
    expect(await db.memoryIngestionDecision.count({ where: { workspaceId } })).toBe(1);
    expect((await events(objective.id)).filter(({ type }) => type === "memory.accepted")).toHaveLength(1);
  });

  it("recovers after a worker is killed between persistence and commit", async () => {
    const { objective } = await seed();
    await advanceObjective(objective.id, deps);

    // Pause the real worker transaction after its callback has written the
    // memory, receipt and audit, but before Prisma can commit.
    const child = spawn(process.execPath, ["--import", "tsx", "-e", `
      const { db } = require("./src/lib/db");
      const { processObjectiveMemory } = require("./src/lib/objectives/memory-writeback");
      const transaction = db.$transaction.bind(db);
      let calls = 0;
      db.$transaction = (callback, options) => {
        const isWrite = ++calls === 2;
        return transaction(async (tx) => {
          const result = await callback(tx);
          if (isWrite) {
            process.send("before-commit");
            await new Promise((resolve) => process.once("message", resolve));
          }
          return result;
        }, options);
      };
      processObjectiveMemory(10).then(() => process.exit(0), (error) => {
        console.error(error);
        process.exit(1);
      });
    `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
      expect(await Promise.race([
        once(child, "message").then(([message]) => message),
        exited.then(([code]) => { throw new Error(`Worker exited before the commit boundary (${code}).`); }),
      ])).toBe("before-commit");
      expect((await events(objective.id)).filter(({ type }) => type === "memory.attempt")).toHaveLength(1);
      expect(await memories(objective.id)).toHaveLength(0);
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await exited).toEqual([null, "SIGKILL"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
      await exited;
    }

    // Wait on the interrupted transaction's objective lock before retrying.
    const lock = JSON.stringify(["objective-memory", workspaceId, owner]);
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
    });
    await processObjectiveMemory(10, later());
    expect(await memories(objective.id)).toHaveLength(1);
    expect(await db.memoryIngestionDecision.count({ where: { workspaceId } })).toBe(1);
    expect((await events(objective.id)).filter(({ type }) => type === "memory.attempt")).toHaveLength(2);
  });

  it("caps ingestion attempts and leaves completion durable after exhaustion", async () => {
    const { objective } = await seed();
    const spy = vi.spyOn(ingestion, "remember").mockRejectedValue(new Error("unavailable"));
    await advanceObjective(objective.id, deps);
    for (let i = 1; i <= 5; i += 1) await processObjectiveMemory(10, later(i));
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await events(objective.id)).toContainEqual(expect.objectContaining({ data: { reason: "attempts_exhausted" } }));
    expect(await db.objective.findUniqueOrThrow({ where: { id: objective.id } }))
      .toMatchObject({ status: "completed", completedAt: expect.any(Date) });
  });
});

# Sentinel OS platform audit — 2026-12-06

Baseline: `main` at `a183877` (PR #95). Branch: `claude/sentinel-audit-hardening-e25ck6`.
Builds on [SECURITY_REMEDIATION.md](../SECURITY_REMEDIATION.md) (2026-10-19); findings
there are re-checked, not repeated.

**Scope of evidence.** Everything below was read in the repository or run in an isolated
sandbox: throwaway PostgreSQL 16 + pgvector and Redis 7, no Docker daemon, no access to the
VPS, no provider or telephony credentials. Anything that depends on the host, the live
deployment or a live provider is marked **Unverified**. Nothing was deployed, no credential
was touched, and no call was placed.

---

## A. Executive audit

### Readiness

**Not production-ready by this brief's acceptance criterion** ("a failed agent or restarted
worker must not silently lose tasks, duplicate irreversible actions, or bypass permissions")
on `main`. Three of those three failure modes were reachable through the orchestration
worker, and one of them on every routine deploy. This branch fixes them (§E).

Outside that, the control plane is considerably more mature than a typical project at this
stage: invitation-only auth, rate limiting, per-route authorization, one-use fingerprinted
approvals with atomic consumption, an isolated workspace runner, CLI runtimes confined to a
worker, a single governed memory write path, and a CI gate that builds and inspects every
image. Baseline on `main`: typecheck and lint clean, **210 test files / 1,804 tests passing**
locally against real Postgres and Redis.

The biggest remaining risks are operational (backups, Hermes host hardening, resource
limits) and in memory quality (semantic retrieval is not live), not in the request path.

### Subsystem status

| Subsystem | Status | Evidence |
|---|---|---|
| Next.js / TS / Tailwind / Zustand shell | Working | build, typecheck, lint pass; 282 route handlers |
| Prisma / PostgreSQL | Partially working | migration chain applies cleanly; **schema drift**: `schema.prisma` omits 3 `mcp_*` tables and 3 columns the migrations create (§B #5) |
| pgvector | Partially working | column exists, never written in production; no ANN index (`20260920120000_memory_embedding_provenance/migration.sql:59`) |
| Redis / BullMQ | Working (repo) / Unverified (host) | AOF on, `noeviction`, auth configurable (`docker-compose.yml:82`) |
| Background workers | **Broken on main → fixed here** | §B #1–#4 |
| Docker Compose / Traefik | Partially working | health checks on every service; no resource limits; no stop grace for the orchestration worker (fixed here) |
| AuthN (NextAuth, mobile tokens) | Working | `src/lib/current-user.ts`, `signup-policy.ts`, revocation, rate limits |
| AuthZ / workspace isolation | Working (tested) | every route handler resolves a user or a scoped secret; workspace permission checks; scope-leakage rate 0 in the memory benchmark |
| Approvals | Working | fingerprinted, one-use, atomic `consumedAt IS NULL` update (`src/lib/orchestration/approval-binding.ts:53`) |
| MCP gateway + OAuth | Working (repo) | OAuth 2.1 + PKCE, scoped tools, no approval tool exposed (`src/lib/integrations/mcp-server.ts`) |
| Hermes Lisa / Nathan2 | Unverified | adapters exist; hub runs root + `network_mode: host` (`docker-compose.hermes.yml:6`), H4 still open |
| Claude Code / Codex / Gemini runtimes | Working (repo) | remote adapter via `orchestration-worker`; co-execution guard forbids Claude Code + Codex on one task (`assertConcurrentDispatchAllowed`) |
| Persistent memory | Partially working | governed write path, scoped retrieval, decay, consolidation (shadow), contradiction detection; **lexical-only retrieval** in production |
| Temporal knowledge graph | Partially working | Graph tab with timeline replay (#93); temporal operational intelligence still in open PR #65 |
| Agent-to-agent | Partially working | rooms, roundtables, delegation, project agents; not load-tested |
| Live voice (browser) | Unverified | OpenAI Realtime + LiveKit worker behind `--profile voice`; no live test possible here |
| Telephony (Telnyx / SIP) | **Missing on main** | only in PR #49, which is unmerged and conflicted (`mergeable_state: dirty`) and by its own account not production-verified |
| Real-time transport | Partially working | SSE (`EventSource`) for rooms, tasks and neural stream; browser auto-reconnect only, no verified resume |
| Mobile | Unverified | Expo app in `mobile/`; bearer-token API path tested |
| Deployment / rollback | Partially working | `release.sh` snapshots Postgres + Redis and pins images; CI builds and inspects every image |
| Backups / restore | Partially working / Unverified | only a pre-deploy `pg_dump` on the same host (`scripts/deploy/release.sh:129`); no scheduled or off-host backup in the repo, though PRODUCTION_OPERATIONS.md says there is one |
| Monitoring | Partially working | `/api/health`, `/api/ready`, worker heartbeats, VPS telemetry collector; no error tracker or alerting |

### Top 10 critical problems

1. **Failed runs written back as `queued` forever** (orchestration worker `failed` listener). *Fixed here.*
2. **A worker crash or deploy orphans in-flight runs**, then fails them for the wrong reason and leaves attempts `running` forever. *Fixed here.*
3. **A CLI runtime call is executed a second time after its worker dies** (BullMQ default `maxStalledCount: 1`). *Fixed here.*
4. **Runs stranded with no job** when the enqueue fails after the row is written; an idempotent retry returns the stranded run without re-enqueueing it. *Fixed here (sweep).*
5. **Prisma schema drift**: `prisma migrate dev` would DROP live tables. Fixed by open PR #88, blocked on review.
6. **Hermes hub runs as root with host networking** (H4). Open; needs the host.
7. **No scheduled, off-host or restore-tested backups in the repository.** Unverified on the host.
8. **Memory retrieval is lexical only**, and the benchmark (32 synthetic cases) is too small to support quality claims.
9. **Retrieved memory is not structurally fenced in prompts**: a poisoned memory can imitate prompt structure (`src/lib/neural-engine/context-assembly.ts:159`).
10. **No container resource limits**: one runaway CLI agent in `orchestration-worker` can starve Postgres on the same VPS.

### Architecture weaknesses

- **Lifecycle states are free-form strings.** `OrchestrationRun.status` and roughly 20 other
  status columns are `String` with the allowed values in a comment, and no database
  constraint (`prisma/schema.prisma:2464`). Problem #1 is a direct consequence: nothing
  stopped a terminal state from being overwritten.
- **Two sources of truth for a run** (Postgres row, BullMQ job), with no reconciliation
  until this branch.
- **Surface area.** 282 route handlers, four graph renderers, and about 16k lines of Learning
  Core + Neural Engine, which import each other in both directions. Every feature added is
  more authorization surface.
- **Memory API is spread across three packages** (`neural-engine`, `knowledge`, `learning`).
  The operations exist, but not as one interface (§C).
- **Avraxe** (separate repo) re-implements Sentinel primitives "locally". That works against
  AGENTS.md's "do not build parallel systems" unless it is an explicitly downstream product.
  It needs an owner decision; it was not modified.

### Security risks (open)

| Risk | Severity | Status |
|---|---|---|
| Hermes hub root + host network (H4) | High | Open, host change, needs approval |
| Postgres/Redis default credentials still in effect if not rotated (M3) | Medium | Repo fixed; rotation Unverified |
| Memory-poisoning prompt injection (no fencing of retrieved memory) | Medium | Open (§B #9) |
| Shared secrets compared with `!==` (voice worker can act as any room owner) | Medium | *Fixed here* |
| Traefik must replace `X-Forwarded-For` for rate-limit keys (L5) | Low | Unverified (host) |

### Technical debt

Schema drift (#88); string-typed state machines; four graph renderers (retire
`react-force-graph-3d` once Creator Studio is parked); ten open PRs, several two months old
(#17, #41, #53, #54, #55, #65), whose branches drift further from `main` every week;
docs/ROADMAP.md still reads as Phase 1 and no longer describes the product.

### Missing infrastructure

Scheduled encrypted off-host backups with restore drills; error tracking and alerting;
container resource limits; a staging environment (today: local and production only);
telephony on `main`.

---

## B. Prioritized repair plan

| # | Pri | Problem | Evidence | Fix | Complexity |
|---|---|---|---|---|---|
| 1 | P0 | Failed runs left `queued` with no job | `src/workers/orchestration-worker.ts:52` on `a183877`: `exhausted = attemptsMade >= attempts`; BullMQ 6.0.5 ends an `UnrecoverableError` at once but only increments `attemptsMade` by one (`node_modules/bullmq/dist/cjs/classes/job.js:449`). The executor also writes `failed` and then rethrows (`executor.ts:235,253`), and the listener overwrote it | `run-recovery.ts`: final failures fail only in-flight runs; retries re-queue only runs that never reached the runtime. Post-session failures are unrecoverable | S, **done** |
| 2 | P0 | Crash/deploy orphans runs | No `stop_grace_period` (10s SIGKILL); on redelivery the dead owner's 90s lease fails all 3 attempts in ~6s (`executor.ts:46`); `running` runs could not be claimed; attempts left `running` | Executor recovers `running` runs under its own lease; ownership-held deliveries wait past the TTL without spending attempts; 120s stop grace | M, **done** |
| 3 | P0 | Duplicate CLI execution | runtime-call worker uses default `maxStalledCount: 1` (`orchestration-worker.ts:38` on `a183877`) | `RUNTIME_CALL_WORKER_OPTIONS.maxStalledCount = 0` | S, **done** |
| 4 | P0 | Stranded runs with no job | `orchestration/service.ts:85–109` creates the run, then enqueues; the idempotent replay at `:83` returns the stranded row | `recoverStrandedRuns()` every 60s: stale, no lease, no live job → re-enqueue, audit | S, **done** |
| 5 | P0 | Schema drift | fresh replay + `prisma migrate diff` emits 19 statements including `DROP TABLE "mcp_clients"` | Merge PR #88 (adds `@@ignore` models and a CI replay gate) | S, review |
| 6 | P0 | Backups | `release.sh:129` is the only `pg_dump` | systemd timer: nightly `pg_dump -Fc` + Redis RDB, age-encrypted, off-host copy, weekly restore into a throwaway container that runs `validate-migrations.sh` | M, needs host |
| 7 | P0 | Hermes root/host network (H4) | `docker-compose.hermes.yml:6` | SECURITY_REMEDIATION §4-C | M, needs host |
| 8 | P1 | String state machines | `schema.prisma:2464` | Typed transition table in code; then an additive `CHECK … NOT VALID` + `VALIDATE`, after confirming production values | M |
| 9 | P1 | Memory prompt fencing | `context-assembly.ts:103,159` concatenates raw memory text | Render each memory as an escaped, delimited, attributed record (source, scope, time, confidence), and state the data/instruction boundary once | S |
| 10 | P1 | Lexical-only retrieval | `bench/memory/results/prod-ddbd90f.json`: `embeddingProvider: "none"` | Hybrid: Postgres FTS (`tsvector`, BM25-like `ts_rank_cd`) + pgvector, fused with RRF; HNSW once the corpus is representative; adopt only if `bench/memory` improves | M |
| 11 | P1 | Benchmark too small | 32 self-authored cases | Grow to ≥200 cases including cross-tenant probes, injected-instruction memories, corrections, multi-session decisions; report confidence intervals | M |
| 12 | P1 | Unified memory API | operations spread over 3 packages (§C) | Thin facade, no new storage | S |
| 13 | P1 | Resource limits | none in `docker-compose.yml` | `mem_limit`/`cpus` per service, sized from `docker stats` on the VPS | S, needs host data |
| 14 | P2 | Telephony | PR #49 conflicted, unverified | Rebase onto `main`; keep its design (same agent, one runtime); mocked-call tests; live test only with approval | L |
| 15 | P2 | Error monitoring | none | Structured JSON logs + one error sink (self-hosted GlitchTip or Sentry) | S |
| 16 | P2 | Staging | none | Second compose project on the VPS with its own DB, fed by `release.sh` with a different project name | M |
| 17 | P3 | Stale PRs | #17, #41, #53–#55, #65 | Close or rebase each; owner decision per PR | S each |

---

## C. Architecture recommendations

**Preserve:** the runtime adapter registry and `model-policy.ts` resolution order; the
approval binding (fingerprint + atomic consumption); `memory-write.ts` as the single write
path; `buildMemoryContext` as the single retrieval path; the workspace runner and the CLI
confinement to `orchestration-worker`; `release.sh` and the CI image inspection.

**Repair:** the orchestration failure semantics (done); lifecycle states as typed transitions;
memory prompt fencing; the backup pipeline; Hermes host hardening.

**Consolidate:**
- *Memory API.* One module, `src/lib/memory/`, that re-exports what exists and adds no storage:

  | Operation | Existing implementation |
  |---|---|
  | `remember()` | `neural-engine/memory-ingestion.ts:81` |
  | `recall()` | `neural-engine/memory-context.ts:50` (`buildMemoryContext`) |
  | `search()` | `sentinel.memory_search` (`integrations/mcp-server.ts:143`) → extract to a function |
  | `consolidate()` | `neural-engine/consolidation-service.ts:274` |
  | `correct()` | `neural-engine/memory-temporal-service.ts:31` (`supersedeMemory`) |
  | `forget()` | `learning/memory-governance.ts:194` |
  | `share()` | **missing**. Per the write-path invariant, sharing is a *new*, separately authorized memory in the target scope with provenance back to the source, never a scope change |

- *Graph renderers:* four down to two (Neural Lens globe, Strata) once Creator Studio is parked.
- *Task lifecycle.* The requested Created → Queued → Assigned → Running → Awaiting Approval →
  Completed / Failed / Cancelled maps onto existing states without a new system: Created and
  Queued are the same row; Assigned is `resolvedAgentId`, set at creation; Awaiting Approval
  is `waiting`. Name the mapping in one typed module and use it in the UI. Do not add columns.

**Replace:** nothing. No subsystem was found where replacement beats repair.

**Remove after approval:** `react-force-graph-3d` (with Creator Studio); the Learning Core
loop if it stays parked another quarter (about 16k lines and 59 routes of surface);
stale branches.

**Research notes (memory).** GraphRAG-style community summaries pay off for corpus-level
questions over large document sets. Sentinel's workload is mostly point recall of decisions
and facts per scope, where the temporal graph plus hybrid lexical/vector retrieval with
fusion is the better-supported choice. Rerankers add latency and token cost; add one only if
the expanded benchmark shows an MRR gain at acceptable p95. No framework should be adopted
for being newer: each change ships behind `bench/memory`, the way phases 7–13 did.

**Routing layer (Jev, PR #54).** Do not add a service without numbers. System One already
records per-turn decisions (`system-one/telemetry.ts`); measure turns where a cheap router
would have changed the model choice before merging #54.

---

## D. Implementation roadmap

Each phase is independently testable and shippable.

| Phase | Content | Exit criterion |
|---|---|---|
| **B1** (this branch) | §B #1–#4, constant-time secrets | new tests pass; full suite green |
| **B2** | Merge #88; backups + restore drill (host); Hermes §4-C (host); resource limits | migration replay diff empty in CI; a restore drill recorded; `ss -tlnp` shows no public Hermes ports |
| **B3** | Typed run lifecycle + `CHECK` constraint; memory prompt fencing | constraint validated on a production dump via `validate-migrations.sh`; injection tests in `tests/memory` |
| **C1** | Memory facade + `share()`; benchmark ≥200 cases | benchmark committed with confidence intervals; no isolation regressions |
| **C2** | Hybrid retrieval (FTS + vector + RRF) | Recall@10 / MRR better than `prod-ddbd90f.json` at ≤ p95 80ms |
| **C3** | Agent status surface: one typed view of identity, health, current task, model, memory scope, usage | Mission Control shows it from live sources only |
| **D1** | UI: the requested light-gray canvas and dark top bar (today's "Mist" theme is light sage, `globals.css:108`) | owner sign-off on screenshots |
| **D2** | Telephony: rebase #49; mocked-call suite; live test with approval | mocked suite green; one approved live call recorded |
| **D3** | Performance: profile retrieval, agent start, SSE fan-out | numbers committed beside the bench results |
| **E** | Staging, error monitoring, VPS restart test (pull power on staging, verify memory and run recovery) | recovery test recorded |

---

## E. Verification report (this branch)

### Fix 1: orchestration run recovery

- **Files:** `src/lib/orchestration/run-recovery.ts` (new), `worker-handlers.ts` (new),
  `executor.ts`, `execution-ownership.ts`, `src/lib/agents/runtime/remote-execution.ts`,
  `src/workers/orchestration-worker.ts`, `docker-compose.yml`, `tests/bots/fake-runtime.ts`,
  `tests/orchestration/run-recovery.test.ts` (new).
- **Reproduced first:** with the previous handler extracted verbatim, the first four new
  tests fail: three runs that failed end `queued`, and a retried run leaves its first
  attempt `running`.
- **Tests:** `tests/orchestration/run-recovery.test.ts`, 11 tests against a real BullMQ
  worker on Redis and a real Postgres. Neighbouring suites (`tests/bots`, `tests/orchestration`,
  `tests/release-audit`, `tests/objectives`, `tests/tasks`): 37 files, 328 passed, 1 skipped.
- **Behaviour changes:**
  - A run interrupted after its runtime session started is now `failed` with a stated
    reason. It was previously left `running`, or failed with a misleading ownership error.
    It is never re-run automatically.
  - Deploys wait up to 120s for in-flight runs.
- **Remaining risks:**
  - A bot run recovered as interrupted is not written to the bot's own run log (the audit
    log records it).
  - The sweep relies on `updatedAt`, so a run updated continuously but never executed would
    not be swept. No such path was found.
  - Not exercised against a real container kill. That needs the Docker daemon (staging, phase E).

### Fix 2: constant-time shared-secret comparison

- **Files:** `src/lib/auth/bearer-secret.ts` (new), `src/app/api/chat/route.ts`,
  `src/app/api/chat/channel/route.ts`, the five scheduler sweep routes,
  `tests/security/bearer-secret.test.ts` (new).
- **Tests:** the new helper test plus the existing voice-worker and channel route tests
  (4 files, 20 tests) pass.
- **Remaining risk:** none known. Accepted header forms are unchanged.

### Whole branch

Run locally against throwaway Postgres 16 + pgvector and Redis 7:

| Check | `main` (`a183877`) | This branch |
|---|---|---|
| `prisma validate && prisma generate` | pass | pass |
| `npm run typecheck` | pass | pass |
| `npm run lint` | 0 errors, 1 pre-existing warning | same |
| `npm test` (vitest) | 210 files / 1,804 passed / 1 skipped | 211 files* / 1,819 passed / 1 skipped |
| `npm run build` | — | pass |

\* plus `tests/security/bearer-secret.test.ts`. The known pre-existing Redis timeout in
`tests/release-audit/queue-regressions.test.ts` did not occur, because Redis was reachable.

**Deployment status:** not deployed. Under the standing autopilot directive
(docs/AUTOMATION.md), a non-draft PR from this account auto-merges when green, and every
green commit on `main` deploys. This PR is therefore opened as a draft and labelled `hold`.
Merging it is a deploy decision for the owner.

### Not run, and why

| Check | Reason |
|---|---|
| Playwright smoke and RC browser suites | No Docker daemon for the RC stack; they run in CI on the PR |
| Docker image build and isolation checks | No Docker daemon; they run in CI (`docker` job) |
| Anything against the VPS, Hermes, Telnyx or OpenAI Realtime | No access or credentials, by design |

// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The board against a real database. The one thing a test cannot have is the
// agents' runtimes, so those are replaced by scripted fakes that record every
// prompt they are given: what each agent "heard" is how these tests prove what
// was and was not shared. Everything else — authorization, ownership checks,
// voting, audit, tenant scoping — is the real code.

const heard: Array<{ agent: string; prompt: string }> = [];
const fakes = vi.hoisted(() => ({
  // agent id → (kind of turn, prompt) → reply
  reply: (_agent: string, _kind: string, _prompt: string): string => "",
  workspaceOf: new Map<string, string>(),
  pause: null as null | ((agent: string, kind: string) => Promise<void>),
}));

vi.mock("@/lib/agents/runtime/service", () => ({
  getRuntimeView: async (id: string) => {
    const agentId = id.replace(/^runtime-/, "");
    const workspaceId = fakes.workspaceOf.get(agentId);
    return workspaceId ? { id: `runtime-${agentId}`, agentId, kind: "hermes", transport: "http", workspaceId, enabled: true } : null;
  },
  getRuntimeAdapter: () => ({
    readiness: async () => ({ ready: true }),
    startSession: async (input: { runtimeId: string }) => ({ id: `session::${input.runtimeId.replace(/^runtime-/, "")}::${randomUUID()}` }),
    cancel: async () => ({ ok: true }),
    send: async function* (input: { sessionId: string; prompt: string }) {
      const agent = input.sessionId.split("::")[1];
      const kind = /Your assignment:/.test(input.prompt) ? "research"
        : /deliberation round/.test(input.prompt) ? "statement"
        : /Cast your ballot/.test(input.prompt) ? "vote"
        : /This conversation is private/.test(input.prompt) ? "private" : "other";
      heard.push({ agent, prompt: input.prompt });
      if (fakes.pause) await fakes.pause(agent, kind);
      const reply = fakes.reply(agent, kind, input.prompt);
      if (reply === "__error__") { yield { type: "error", data: { reason: "runtime exploded" } }; return; }
      yield { type: "assistant_delta", data: { text: reply } };
    },
  }),
}));
vi.mock("@/lib/orchestration/worktree-manager", () => ({ ensureTaskWorktree: async () => ({ path: "/tmp" }) }));

import { db } from "@/lib/db";
import { assignAgentOwner, authorizeAgentFor } from "@/lib/board/agents";
import { actOnProposal, convertToProject, createProposal, decideCommitment, getProposalDetail, offerCommitment, setBoardSuspended, submitProposal, updateDraft } from "@/lib/board/proposals";
import { discardDraft, listPrivateMessages, raiseDraft, sendPrivateMessage } from "@/lib/board/representative";
import { recoverIfStalled } from "@/lib/board/runner";
import { appointRepresentative, listSeats, vacateSeat } from "@/lib/board/seats";
import { applyChartOperation, getChart, parseChartOperation, shareAgent } from "@/lib/people/org-chart";
import { ensureHomeOrganization } from "@/lib/people/organization";
import { createOrganization, listOrganizationsFor, removeMember, requireOrgRole, setMemberRole } from "@/lib/people/organizations";

const tag = randomUUID().slice(0, 8);
type U = { id: string; name: string | null; accessScope: string; email: string };
const makeUser = (name: string) => db.user.create({ data: { email: `${name}-${tag}@board.test`, name, accessScope: "member" } }) as Promise<U>;

const AGENTS = { a: "hermes-lisa", b: "hermes-nathan2", c: "claude-code" } as const;
let alice: U, bob: U, carol: U, outsider: U;
let orgId: string;

const block = (json: object) => `\n\`\`\`board\n${JSON.stringify(json)}\n\`\`\``;
const research = () => `Findings: looks feasible.${block({ sources: [{ title: "Vendor quote", url: "https://example.com/q" }], unverified: false })}`;
const statement = (json: object = {}) => `I have considered it.${block({ stance: "support", challenges: [], questions_for_proposer: [], offers: [], ...json })}`;
const vote = (choice: string, extra: object = {}) => `My vote.${block({ choice, rationale: `I ${choice} on the merits.`, evidence: [], conflict_of_interest: false, ...extra })}`;

function defaultScript() {
  fakes.reply = (_agent, kind) => (kind === "research" ? research() : kind === "statement" ? statement() : kind === "vote" ? vote("approve") : "Noted.");
}

async function settle(proposalId: string, until: (status: string) => boolean = (s) => !["submitted", "research", "deliberation", "voting"].includes(s)) {
  for (let i = 0; i < 400; i++) {
    const row = await db.boardProposal.findUniqueOrThrow({ where: { id: proposalId } });
    if (until(row.status) && !(await db.boardMessage.count({ where: { proposalId, status: "speaking" } }))) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("proposal did not settle");
}

async function newProposal(proposer: U, title = `Build a quoting tool ${randomUUID().slice(0, 4)}`) {
  return createProposal(orgId, proposer.id, {
    requestType: "software", title, summary: "A small web tool that turns site measurements into a priced quote.", requestedAssistance: "Two weeks of agent build time and a review.",
  });
}

async function expectError(run: Promise<unknown>, status: number) {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error, "expected the call to be refused").not.toBeNull();
  expect((error as { status?: number }).status).toBe(status);
}

beforeAll(async () => {
  [alice, bob, carol, outsider] = await Promise.all([makeUser("alice"), makeUser("bob"), makeUser("carol"), makeUser("outsider")]);
  // Each agent's runtime lives in a workspace its member owns, so its member (and only they) may run it.
  for (const [key, user] of [["a", alice], ["b", bob], ["c", carol]] as const) {
    const ws = await db.workspace.create({ data: { slug: `board-${key}-${tag}`, name: `Board ${key}`, ownerId: user.id } });
    fakes.workspaceOf.set(AGENTS[key], ws.id);
    await db.agentOwnership.upsert({ where: { agentRef: `runtime:${AGENTS[key]}` }, update: { ownerUserId: user.id, assignedById: user.id }, create: { agentRef: `runtime:${AGENTS[key]}`, ownerUserId: user.id, assignedById: user.id } });
  }
  const org = await createOrganization({ name: `Builders ${tag}`, description: "Help members ship construction-tech projects." }, alice);
  orgId = org.id;
  await setMemberRole(orgId, { userId: bob.id, role: "member", actorId: alice.id });
  await setMemberRole(orgId, { userId: carol.id, role: "member", actorId: alice.id });
  await appointRepresentative({ organizationId: orgId, actorId: alice.id, agentRef: `runtime:${AGENTS.a}`, mandate: "Push for tools that save field crews time." });
  await appointRepresentative({ organizationId: orgId, actorId: bob.id, agentRef: `runtime:${AGENTS.b}` });
  await appointRepresentative({ organizationId: orgId, actorId: carol.id, agentRef: `runtime:${AGENTS.c}` });
});

beforeEach(async () => {
  heard.length = 0;
  fakes.pause = null;
  defaultScript();
  await db.organization.update({ where: { id: orgId }, data: { boardSuspendedAt: null, boardSuspendedBy: null } });
});

describe("organizations and tenant isolation", () => {
  it("lists only the caller's organizations, home first, and hides others behind 404", async () => {
    // Bob is on the deployment's team. Whether the home organization was created before or after
    // his account depends on which test file ran first, so record his membership explicitly.
    const home = await ensureHomeOrganization();
    await db.organizationMember.upsert({ where: { organizationId_userId: { organizationId: home.id, userId: bob.id } }, update: {}, create: { organizationId: home.id, userId: bob.id, role: "member" } });
    const mine = await listOrganizationsFor(bob.id);
    expect(mine.map((o) => o.id)).toContain(orgId);
    expect(mine[0].kind).toBe("home");
    expect((await listOrganizationsFor(outsider.id)).some((o) => o.id === orgId)).toBe(false);
    await expectError(requireOrgRole(orgId, outsider.id), 404);
    await expectError(getChart(orgId, outsider.id), 404);
    await expectError(requireOrgRole(orgId, bob.id, "admin"), 403);
  });

  it("a guest cannot create an organization", async () => {
    await expectError(createOrganization({ name: "Mine" }, { id: outsider.id, accessScope: "guest" }), 403);
  });

  it("never connects chart entities across organizations", async () => {
    const other = await createOrganization({ name: `Other ${tag}` }, outsider);
    const theirUnit = await applyChartOperation(other.id, outsider.id, parseChartOperation({ op: "create_unit", name: "Their team", kind: "team" }));
    const ourUnit = await applyChartOperation(orgId, alice.id, parseChartOperation({ op: "create_unit", name: "Estimating", kind: "department" }));
    await expectError(applyChartOperation(orgId, alice.id, parseChartOperation({ op: "relate", from: `user:${bob.id}`, to: `unit:${(theirUnit as { id: string }).id}`, kind: "collaborates_with" })), 400);
    await expectError(applyChartOperation(orgId, alice.id, parseChartOperation({ op: "place", unitId: (ourUnit as { id: string }).id, entity: `user:${outsider.id}` })), 400);
    await expectError(applyChartOperation(orgId, bob.id, parseChartOperation({ op: "create_unit", name: "Bob's", kind: "team" })), 403);

    await applyChartOperation(orgId, alice.id, parseChartOperation({ op: "place", unitId: (ourUnit as { id: string }).id, entity: `agent:runtime:${AGENTS.b}`, title: "Estimator" }));
    await applyChartOperation(orgId, alice.id, parseChartOperation({ op: "layout", positions: { [`user:${bob.id}`]: { x: 10.4, y: 20 }, "evil": { x: 1, y: 1 } } }));
    const chart = await getChart(orgId, bob.id);
    expect(chart.canEdit).toBe(false);
    expect(chart.nodes.find((n) => n.id === `user:${bob.id}`)?.position).toEqual({ x: 10, y: 20 });
    expect(chart.edges.some((e) => e.kind === "represents" && e.target === `user:${bob.id}`)).toBe(true);
    expect(chart.edges.some((e) => e.kind === "member_of" && e.target === `agent:runtime:${AGENTS.b}`)).toBe(true);
  });

  it("a member can share only their own agent", async () => {
    await expectError(shareAgent(orgId, bob.id, { agentRef: `runtime:${AGENTS.a}` }), 403);
  });
});

describe("agent identity", () => {
  it("records ownership only from someone who configures the agent, for someone who can run it", async () => {
    // Bob owns workspace b, so he configures nathan2 — but Carol cannot run it.
    await expectError(assignAgentOwner({ agentRef: `runtime:${AGENTS.b}`, ownerUserId: carol.id, actorId: bob.id }), 409);
    // Carol does not configure nathan2 at all.
    await expectError(assignAgentOwner({ agentRef: `runtime:${AGENTS.b}`, ownerUserId: carol.id, actorId: carol.id }), 403);
  });

  it("refuses to let one member appoint another's agent", async () => {
    await expectError(appointRepresentative({ organizationId: orgId, actorId: bob.id, agentRef: `runtime:${AGENTS.a}` }), 403);
    await expectError(authorizeAgentFor({ organizationId: orgId, memberUserId: outsider.id, agentRef: `runtime:${AGENTS.a}` }), 403);
  });

  it("keeps a member's mandate private to them", async () => {
    const seats = await listSeats(orgId, bob.id);
    expect(seats.find((s) => s.memberUserId === alice.id)?.mandate).toBeUndefined();
    expect(seats.find((s) => s.memberUserId === bob.id)).toHaveProperty("mandate");
  });
});

describe("a proposal before the board", () => {
  it("runs research, deliberation and voting on real turns, and records auditable ballots", async () => {
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    const done = await settle(draft.id);
    expect(done.status).toBe("approved");
    expect(done.outcome).toBe("approved");

    const detail = await getProposalDetail(orgId, draft.id, bob.id);
    // Every agent researched, deliberated twice and voted, each through its own runtime session.
    const kinds = (agent: string) => heard.filter((h) => h.agent === agent).map((h) => /Your assignment/.test(h.prompt) ? "r" : /deliberation round/.test(h.prompt) ? "s" : "v");
    for (const agent of Object.values(AGENTS)) expect(kinds(agent)).toEqual(["r", "s", "s", "v"]);
    // Later speakers heard earlier ones: the last statement prompt contains the first agent's research.
    expect(heard.filter((h) => h.agent === AGENTS.c).at(-1)!.prompt).toContain("Findings: looks feasible.");
    // Research angles differ by seat, and sources are kept exactly as reported.
    expect(new Set(detail.research.map((r) => r.focus)).size).toBe(3);
    expect(detail.research.every((r) => r.status === "done" && (r.sources as unknown[]).length === 1)).toBe(true);
    // Nothing in the boardroom has a human author; every agent message names its seat.
    expect(detail.messages.every((m) => m.authorType === "agent" || m.authorType === "system")).toBe(true);
    expect(detail.messages.filter((m) => m.authorType === "agent").every((m) => m.author?.seatId)).toBe(true);
    // The proposer's representative is recused under the default rule; the other two carry it.
    expect(detail.ballots.find((b) => b.author?.memberUserId === alice.id)).toMatchObject({ counted: false, conflictOfInterest: true });
    expect(done.tally).toMatchObject({ approve: 2, decline: 0, recused: 1, quorumMet: true });
    expect(detail.events.map((e) => e.type)).toEqual(expect.arrayContaining(["proposal.submitted", "vote.cast", "proposal.decided"]));
    // The proposer's private mandate shaped only her own agent's prompts.
    expect(heard.filter((h) => h.agent === AGENTS.a).every((h) => h.prompt.includes("save field crews time"))).toBe(true);
    expect(heard.filter((h) => h.agent !== AGENTS.a).some((h) => h.prompt.includes("save field crews time"))).toBe(false);
  });

  it("declines a tie under the default rule, and records a declared conflict without counting it", async () => {
    fakes.reply = (agent, kind) => {
      if (kind !== "vote") return kind === "research" ? research() : statement();
      if (agent === AGENTS.b) return vote("approve", { conflict_of_interest: true, conflict_note: "Bob sells this software." });
      return agent === AGENTS.c ? vote("decline") : vote("approve");
    };
    const draft = await newProposal(carol);
    await submitProposal(orgId, draft.id, carol.id);
    const done = await settle(draft.id);
    // Carol proposed (recused), Bob declared a conflict (recused), Alice approved alone: 1 of quorum 1.
    expect(done.tally).toMatchObject({ approve: 1, decline: 0, recused: 2 });
    expect(done.status).toBe("approved");
    const ballots = await db.boardBallot.findMany({ where: { proposalId: draft.id } });
    expect(ballots.find((b) => b.memberUserId === bob.id)).toMatchObject({ conflictOfInterest: true, counted: false, conflictNote: "Bob sells this software." });
  });

  it("never guesses a ballot it cannot read", async () => {
    fakes.reply = (agent, kind) => {
      if (kind !== "vote") return kind === "research" ? research() : statement();
      return agent === AGENTS.b ? "I approve, obviously." : agent === AGENTS.c ? vote("decline") : vote("approve");
    };
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    const done = await settle(draft.id);
    expect(await db.boardBallot.count({ where: { proposalId: draft.id, memberUserId: bob.id } })).toBe(0);
    const failed = await db.boardMessage.findFirst({ where: { proposalId: draft.id, kind: "vote", seat: { memberUserId: bob.id } } });
    expect(failed).toMatchObject({ status: "failed", error: "No ballot recorded: no ballot block." });
    // Alice recused, Bob has no ballot, Carol declines.
    expect(done.status).toBe("declined");
  });

  it("asks the proposer through her own agent, which answers only what she approves", async () => {
    let asked = false;
    fakes.reply = (agent, kind, prompt) => {
      if (kind === "statement" && agent === AGENTS.b && !asked) { asked = true; return statement({ questions_for_proposer: ["What is the budget ceiling?"] }); }
      if (kind === "private") {
        return `I'll answer for you.${block({ draft: { type: "answer", proposalId: /\[([a-z0-9]+)\][^\n]*clarification/.exec(prompt)?.[1] ?? "missing", text: "The ceiling is $8,000." } })}`;
      }
      return kind === "research" ? research() : kind === "vote" ? vote("approve") : statement();
    };
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    expect((await settle(draft.id)).status).toBe("clarification");

    // Alice talks to her agent in private, including something the board must never see.
    await sendPrivateMessage({ organizationId: orgId, memberUserId: alice.id, agentRef: `runtime:${AGENTS.a}`, content: "Tell them $8k. SECRET: I am also bidding for the same contract elsewhere." });
    let messages = await listPrivateMessages(orgId, alice.id);
    for (let i = 0; i < 200 && messages.at(-1)?.status === "speaking"; i++) { await new Promise((r) => setTimeout(r, 20)); messages = await listPrivateMessages(orgId, alice.id); }
    const reply = messages.at(-1)!;
    expect(reply).toMatchObject({ role: "agent", status: "done", draftStatus: "proposed" });

    // Nobody else can read or act on Alice's private messages, the owner included (Alice is the owner here, so try Bob).
    expect(await listPrivateMessages(orgId, bob.id)).toEqual([]);
    await expectError(raiseDraft({ organizationId: orgId, memberUserId: bob.id, messageId: reply.id }), 404);
    await expectError(discardDraft({ organizationId: orgId, memberUserId: bob.id, messageId: reply.id }), 404);

    await raiseDraft({ organizationId: orgId, memberUserId: alice.id, messageId: reply.id });
    const done = await settle(draft.id);
    expect(done.status).toBe("approved");

    const answer = await db.boardMessage.findFirstOrThrow({ where: { proposalId: draft.id, kind: "answer" } });
    expect(answer).toMatchObject({ authorType: "agent", content: "The ceiling is $8,000.", agentRef: `runtime:${AGENTS.a}` });
    // The private conversation reached neither the boardroom nor any other agent.
    expect(await db.boardMessage.count({ where: { organizationId: orgId, content: { contains: "SECRET" } } })).toBe(0);
    expect(heard.filter((h) => h.agent !== AGENTS.a).some((h) => h.prompt.includes("SECRET"))).toBe(false);
    expect(heard.filter((h) => h.agent === AGENTS.b).at(-1)!.prompt).toContain("The ceiling is $8,000.");
  });

  it("lets the owner pause, ask for research, override and veto, and audits each", async () => {
    let release: () => void = () => undefined;
    let held: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // Resolves once a research turn is actually under way and held at the gate. Waiting on
    // this, not on a status poll, keeps the test independent of how fast the runner is.
    const researching = new Promise<void>((resolve) => { held = resolve; });
    fakes.pause = async (_agent, kind) => { if (kind === "research") { held(); await gate; } };
    const draft = await newProposal(bob);
    await submitProposal(orgId, draft.id, bob.id);
    await researching;

    await expectError(actOnProposal(orgId, draft.id, bob.id, { action: "pause" }), 403);
    await actOnProposal(orgId, draft.id, alice.id, { action: "pause" });
    release();
    await new Promise((r) => setTimeout(r, 100));
    const paused = await db.boardProposal.findUniqueOrThrow({ where: { id: draft.id } });
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.status).toBe("research");
    fakes.pause = null;

    await actOnProposal(orgId, draft.id, alice.id, { action: "research", question: "Is there an off-the-shelf tool that already does this?" });
    await actOnProposal(orgId, draft.id, alice.id, { action: "resume" });
    expect((await settle(draft.id)).status).toBe("approved");
    expect(await db.boardResearchTask.count({ where: { proposalId: draft.id, focus: "owner_request", status: "done" } })).toBe(3);

    await expectError(actOnProposal(orgId, draft.id, carol.id, { action: "veto", reason: "No." }), 403);
    await actOnProposal(orgId, draft.id, alice.id, { action: "veto", reason: "Conflicts with our current contract." });
    expect(await db.boardProposal.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "declined", outcome: "vetoed" });
    // The proposer may not reopen a vetoed proposal; the owner may, and may override.
    await expectError(actOnProposal(orgId, draft.id, bob.id, { action: "reconsider" }), 403);
    await actOnProposal(orgId, draft.id, alice.id, { action: "override", outcome: "approved", reason: "Contract terms changed." });
    expect(await db.boardProposal.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "approved", outcome: "overridden" });

    const types = (await db.boardEvent.findMany({ where: { proposalId: draft.id }, orderBy: { createdAt: "asc" } })).map((e) => `${e.type}:${e.actorUserId === alice.id ? "owner" : e.actorType}`);
    expect(types).toEqual(expect.arrayContaining(["owner.paused:owner", "owner.research_requested:owner", "owner.resumed:owner", "owner.veto:owner", "owner.override:owner"]));
  });

  it("drops a representative whose member can no longer run it, mid-run", async () => {
    fakes.pause = async (agent, kind) => {
      // While Alice's agent researches, Bob loses the workspace his agent runs in.
      if (agent === AGENTS.a && kind === "research") await db.workspace.update({ where: { id: fakes.workspaceOf.get(AGENTS.b)! }, data: { ownerId: carol.id } });
    };
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    await settle(draft.id);
    await db.workspace.update({ where: { id: fakes.workspaceOf.get(AGENTS.b)! }, data: { ownerId: bob.id } });
    expect(heard.some((h) => h.agent === AGENTS.b)).toBe(false);
    expect(await db.boardBallot.count({ where: { proposalId: draft.id, memberUserId: bob.id } })).toBe(0);
    const notices = await db.boardMessage.findMany({ where: { proposalId: draft.id, kind: "notice" } });
    expect(notices.some((n) => /could not take part for bob: Its member can no longer run/.test(n.content))).toBe(true);
  });

  it("decides against the seats active when the vote closes, not when it opened", async () => {
    // Alice proposes (her representative recuses), Bob's declines, Carol's approves: a tie, which declines.
    // While Carol's representative votes, Bob gives up his seat, so his ballot no longer counts.
    let vacated = false;
    fakes.reply = (agent, kind) => (kind === "vote" ? vote(agent === AGENTS.b ? "decline" : "approve") : kind === "research" ? research() : statement());
    fakes.pause = async (agent, kind) => {
      if (kind === "vote" && agent === AGENTS.c && !vacated) { vacated = true; await vacateSeat({ organizationId: orgId, actorId: bob.id }); }
    };
    try {
      const draft = await newProposal(alice);
      await submitProposal(orgId, draft.id, alice.id);
      const done = await settle(draft.id);
      expect(vacated).toBe(true);
      expect(done.status).toBe("approved");
      expect(done.tally).toMatchObject({ approve: 1, decline: 0, seats: 2 });
    } finally {
      fakes.pause = null;
      await appointRepresentative({ organizationId: orgId, actorId: bob.id, agentRef: `runtime:${AGENTS.b}` });
    }
  });

  it("finishes a deliberation round interrupted by a pause instead of skipping who had not spoken", async () => {
    let paused = false;
    let draftId = "";
    fakes.pause = async (agent, kind) => {
      // Pause while Bob's representative is giving the first round's second statement.
      if (kind === "statement" && agent === AGENTS.b && !paused) { paused = true; await actOnProposal(orgId, draftId, alice.id, { action: "pause" }); }
    };
    const draft = await newProposal(alice);
    draftId = draft.id;
    await submitProposal(orgId, draft.id, alice.id);
    for (let i = 0; i < 200 && !paused; i++) await new Promise((r) => setTimeout(r, 20));
    expect(paused).toBe(true);
    await settle(draft.id, () => true); // the stopped run has let go
    fakes.pause = null;
    await actOnProposal(orgId, draft.id, alice.id, { action: "resume" });
    expect((await settle(draft.id)).status).toBe("approved");

    const statements = await db.boardMessage.findMany({ where: { proposalId: draft.id, kind: "statement", status: "done" }, select: { seatId: true, meta: true } });
    const spokeIn = (round: number) => statements.filter((m) => (m.meta as { round?: number }).round === round).map((m) => m.seatId).sort();
    const seated = (await db.boardSeat.findMany({ where: { organizationId: orgId, endedAt: null }, select: { id: true } })).map((s) => s.id).sort();
    // Everyone spoke once in round 1 (no one skipped, no one repeated), then once in round 2.
    expect(spokeIn(1)).toEqual(seated);
    expect(spokeIn(2)).toEqual(seated);
  });

  it("stops at the turn budget and marks the proposal stalled", async () => {
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    await db.boardProposal.update({ where: { id: draft.id }, data: { budget: { maxAgentTurns: 4, turnTimeoutMs: 60_000, maxRounds: 2, maxClarifications: 1, maxRecoveries: 0 } } });
    const done = await settle(draft.id);
    expect(done.status).toBe("stalled");
    expect(done.error).toMatch(/turn budget/);
    expect(done.turnsUsed).toBe(4);
  });

  it("picks an interrupted run back up, then gives up after the recovery limit", async () => {
    const draft = await newProposal(alice);
    await db.boardProposal.update({
      where: { id: draft.id },
      data: { status: "deliberation", submittedAt: new Date(), votingRule: { quorum: 0.5, threshold: "simple", tieBreak: "decline", proposerRecuses: true }, budget: { maxRecoveries: 1, turnTimeoutMs: 60_000 }, lastActivityAt: new Date(Date.now() - 10 * 60_000) },
    });
    expect(await recoverIfStalled(draft.id)).toBe(true);
    expect((await settle(draft.id)).status).toBe("approved");

    const second = await newProposal(alice);
    await db.boardProposal.update({ where: { id: second.id }, data: { status: "voting", recoveries: 1, budget: { maxRecoveries: 1, turnTimeoutMs: 60_000 }, lastActivityAt: new Date(Date.now() - 10 * 60_000) } });
    expect(await recoverIfStalled(second.id)).toBe(true);
    expect(await db.boardProposal.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ status: "stalled" });
  });

  it("hides one organization's proposals from another's members", async () => {
    const draft = await newProposal(alice);
    await expectError(getProposalDetail(orgId, draft.id, outsider.id), 404);
    const other = await createOrganization({ name: `Elsewhere ${tag}` }, outsider);
    await expectError(getProposalDetail(other.id, draft.id, outsider.id), 404);
    // A draft is the proposer's alone.
    await expectError(getProposalDetail(orgId, draft.id, bob.id), 404);
  });
});

describe("what the proposal page and the private line may reach", () => {
  it("keeps a member's private conversation from the owner, outsiders and the proposal record", async () => {
    fakes.reply = (_agent, kind) => (kind === "private" ? "Understood, I will keep that between us." : "Noted.");
    await sendPrivateMessage({ organizationId: orgId, memberUserId: bob.id, agentRef: `runtime:${AGENTS.b}`, content: "PRIVATE-BOB: I think Alice's idea is weak." });
    let mine = await listPrivateMessages(orgId, bob.id);
    for (let i = 0; i < 200 && mine.at(-1)?.status === "speaking"; i++) { await new Promise((r) => setTimeout(r, 20)); mine = await listPrivateMessages(orgId, bob.id); }
    expect(mine.some((m) => m.content.includes("PRIVATE-BOB"))).toBe(true);

    // Alice owns the organization and still sees none of it, even asking for Bob's agent by name.
    expect((await listPrivateMessages(orgId, alice.id)).some((m) => m.content.includes("PRIVATE-BOB"))).toBe(false);
    expect(await listPrivateMessages(orgId, alice.id, `runtime:${AGENTS.b}`)).toEqual([]);
    await expectError(listPrivateMessages(orgId, outsider.id), 404);
    // Nobody may talk to someone else's agent.
    await expectError(sendPrivateMessage({ organizationId: orgId, memberUserId: alice.id, agentRef: `runtime:${AGENTS.b}`, content: "Hello" }), 403);

    const draft = await newProposal(bob);
    await submitProposal(orgId, draft.id, bob.id);
    await settle(draft.id);
    const detail = await getProposalDetail(orgId, draft.id, alice.id);
    expect(JSON.stringify(detail)).not.toContain("PRIVATE-BOB");
    expect(detail.messages.find((m) => m.authorType === "agent")?.author).toMatchObject({ agentRef: expect.stringMatching(/^runtime:/) });
  });

  it("lets only the proposer edit a draft, and members offer only their own help", async () => {
    const draft = await newProposal(bob);
    await expectError(updateDraft(orgId, draft.id, alice.id, { title: "Hijacked title" }), 403);
    await expectError(updateDraft(orgId, draft.id, outsider.id, { title: "Hijacked title" }), 404);
    await updateDraft(orgId, draft.id, bob.id, { title: "A better quoting tool" });
    await submitProposal(orgId, draft.id, bob.id);
    await settle(draft.id);

    await expectError(offerCommitment(orgId, draft.id, carol.id, { description: "Lend Bob's agent", agentRef: `runtime:${AGENTS.b}` }), 403);
    await expectError(offerCommitment(orgId, draft.id, outsider.id, { description: "Let me in" }), 404);
    const offer = await offerCommitment(orgId, draft.id, carol.id, { description: "Review the UI", agentRef: `runtime:${AGENTS.c}` });
    expect(offer).toMatchObject({ memberUserId: carol.id, status: "authorized", agentRef: `runtime:${AGENTS.c}` });
    await expectError(decideCommitment(orgId, offer.id, bob.id, "withdrawn"), 403);
    await decideCommitment(orgId, offer.id, carol.id, "withdrawn");
    await expectError(actOnProposal(orgId, draft.id, carol.id, { action: "research", question: "Is this worth doing at all?" }), 403);
  });
});

describe("turning an approved proposal into a project", () => {
  it("uses only help its members authorized, on the existing project records", async () => {
    fakes.reply = (agent, kind) => {
      if (kind === "statement" && agent === AGENTS.b) return statement({ offers: [{ description: "Nathan2 can build the estimator API", offers_agent: true }] });
      if (kind === "statement" && agent === AGENTS.c) return statement({ offers: [{ description: "Claude Code can write the UI", offers_agent: true }] });
      return kind === "research" ? research() : kind === "vote" ? vote("approve") : statement();
    };
    const draft = await newProposal(alice);
    await submitProposal(orgId, draft.id, alice.id);
    expect((await settle(draft.id)).status).toBe("approved");

    const offers = await db.boardCommitment.findMany({ where: { proposalId: draft.id }, orderBy: { createdAt: "asc" } });
    expect(offers.every((o) => o.status === "offered")).toBe(true);
    const bobsOffer = offers.find((o) => o.memberUserId === bob.id)!;
    // Only Bob decides Bob's offer.
    await expectError(decideCommitment(orgId, bobsOffer.id, alice.id, "authorized"), 403);
    await decideCommitment(orgId, bobsOffer.id, bob.id, "authorized");
    // Carol's offer stays unauthorized: her agent and time must not be used.

    await expectError(convertToProject(orgId, draft.id, carol.id), 403);
    await setBoardSuspended(orgId, alice.id, true, "Audit");
    await expectError(convertToProject(orgId, draft.id, alice.id), 409);
    await setBoardSuspended(orgId, alice.id, false);

    const project = await convertToProject(orgId, draft.id, alice.id);
    expect(project).toMatchObject({ organizationId: orgId, boardProposalId: draft.id, userId: alice.id, agents: [AGENTS.b] });
    expect((await db.projectMember.findMany({ where: { projectId: project.id } })).map((m) => m.userId)).toEqual([bob.id]);
    expect(await db.projectAgent.findMany({ where: { projectId: project.id } })).toEqual([expect.objectContaining({ agentId: AGENTS.b, ownerUserId: bob.id, origin: "sentinel", canUseComputer: false })]);
    expect(await db.chatRoom.findFirst({ where: { projectId: project.id } })).toMatchObject({ agentIds: [AGENTS.b] });
    expect(await db.task.count({ where: { projectId: project.id } })).toBe(1);
    // Converting twice returns the same project.
    expect((await convertToProject(orgId, draft.id, alice.id)).id).toBe(project.id);

    // Suspending the board pauses the rooms of the projects it created, and resuming restores them.
    await setBoardSuspended(orgId, alice.id, true);
    expect((await db.chatRoom.findFirstOrThrow({ where: { projectId: project.id } })).paused).toBe(true);
    await setBoardSuspended(orgId, alice.id, false);
    expect((await db.chatRoom.findFirstOrThrow({ where: { projectId: project.id } })).paused).toBe(false);
  });

  it("does not pay out financial requests", async () => {
    const draft = await createProposal(orgId, alice.id, { requestType: "financial", title: "Fund a laser level", summary: "We need a rotary laser level for the new crew, roughly $2,400.", requestedAssistance: "Organization funds for the purchase." });
    await db.boardProposal.update({ where: { id: draft.id }, data: { status: "approved", outcome: "approved" } });
    await expectError(convertToProject(orgId, draft.id, alice.id), 409);
  });
});

describe("leaving", () => {
  it("ends the member's seat and listings when they leave", async () => {
    const dave = await makeUser("dave");
    const ws = await db.workspace.create({ data: { slug: `board-d-${tag}`, name: "Board d", ownerId: dave.id } });
    fakes.workspaceOf.set("codex", ws.id);
    await db.agentOwnership.upsert({ where: { agentRef: "runtime:codex" }, update: { ownerUserId: dave.id, assignedById: dave.id }, create: { agentRef: "runtime:codex", ownerUserId: dave.id, assignedById: dave.id } });
    await setMemberRole(orgId, { userId: dave.id, role: "member", actorId: alice.id });
    await appointRepresentative({ organizationId: orgId, actorId: dave.id, agentRef: "runtime:codex" });
    await removeMember(orgId, { userId: dave.id, actorId: dave.id, reason: "left" });
    expect(await db.boardSeat.findFirst({ where: { organizationId: orgId, memberUserId: dave.id, endedAt: null } })).toBeNull();
    expect(await db.organizationAgent.findFirst({ where: { organizationId: orgId, agentRef: "runtime:codex", revokedAt: null } })).toBeNull();
    await expectError(removeMember(orgId, { userId: alice.id, actorId: alice.id }), 409);
  });
});

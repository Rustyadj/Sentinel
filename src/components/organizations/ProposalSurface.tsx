"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { AppShell } from "@/components/shell/AppShell";
import { Field, Notice, PrimaryButton, QuietButton, fieldClass } from "@/components/people/ui";
import { cn } from "@/lib/utils";
import { Boardroom, type FeedMessage } from "./Boardroom";
import { ObserverBar } from "./BoardPanel";
import {
  ACTIVE_STATUSES, agentTint, api, OUTCOME_COPY, REQUEST_TYPES, requestTypeLabel, SectionTitle, StatusPill, TextArea, useResource, when, type OrgDetail,
} from "./shared";

// --- What GET /api/organizations/[orgId]/board/proposals/[proposalId] returns ---

interface Speaker { seatId: string; agentRef: string; agentName: string; memberName: string; memberUserId: string }
interface Tally { approve: number; decline: number; abstain: number; recused: number; counted: number; seats: number; quorum: number; quorumMet: boolean }
interface Rule { quorum: number; threshold: "simple" | "two_thirds" | "unanimous"; tieBreak: "decline" | "revote"; proposerRecuses: boolean }
interface ProposalDetail {
  viewer: { role: string; isOwner: boolean; isProposer: boolean };
  proposal: {
    id: string; title: string; requestType: string; summary: string; requestedAssistance: string; evidence: Array<{ label: string; detail: string }> | null;
    status: string; outcome: string | null; outcomeSummary: string | null; tally: Tally | null; votingRule: Partial<Rule> | null;
    budget: { maxAgentTurns?: number; maxRounds?: number } | null; turnsUsed: number; round: number; clarifications: number;
    paused: boolean; error: string | null; projectId: string | null; proposer: { id: string; name: string };
    submittedAt: string | null; decidedAt: string | null;
  };
  messages: Array<{ id: string; sequence: number; kind: string; authorType: string; author: Speaker | null; content: string; meta: unknown; status: string; error: string | null; createdAt: string }>;
  research: Array<{ id: string; focus: string; question: string; status: string; findings: string | null; sources: unknown; unverified: boolean; error: string | null; author: Speaker | null; requestedByOwner: boolean }>;
  ballots: Array<{ id: string; choice: string; rationale: string; conflictOfInterest: boolean; conflictNote: string | null; counted: boolean; votingRound: number; castAt: string; superseded: boolean; author: Speaker | null }>;
  commitments: Array<{ id: string; description: string; status: string; member: { id: string; name: string }; agent: { ref: string; name: string } | null; isYours: boolean }>;
  events: Array<{ id: string; type: string; actorType: string; actor: string | null; payload: unknown; createdAt: string }>;
}

const CHOICE_COPY: Record<string, string> = { approve: "Approve", decline: "Decline", abstain: "Abstain" };
const THRESHOLD_COPY: Record<string, string> = { simple: "more approvals than declines", two_thirds: "two-thirds of approve and decline votes", unanimous: "no declines at all" };
const COMMITMENT_COPY: Record<string, string> = { offered: "Waiting on its member", authorized: "Authorized", declined: "Declined", withdrawn: "Withdrawn" };
const EVENT_COPY: Record<string, string> = {
  "proposal.created": "Created", "proposal.submitted": "Submitted to the board", "proposal.research_started": "Research started",
  "proposal.clarification_requested": "The board asked the proposer questions", "proposal.clarification_skipped": "Continued without answers",
  "proposal.voting_started": "Voting started", "vote.cast": "Ballot cast", "vote.revote": "Tie: one more vote", "proposal.decided": "Decided",
  "proposal.stalled": "Stalled", "proposal.recovered": "Interrupted run picked back up", "proposal.cancelled": "Cancelled",
  "proposal.reconsidered": "Reopened for reconsideration", "proposal.converted": "Started as a project",
  "owner.paused": "Paused by the owner", "owner.resumed": "Resumed by the owner", "owner.research_requested": "The owner asked for more research",
  "owner.override": "Owner override", "owner.veto": "Vetoed by the owner",
  "representative.answer_raised": "The proposer's answer was posted", "commitment.offered_by_member": "A member offered help",
  "commitment.authorized": "Help authorized", "commitment.declined": "Help declined", "commitment.withdrawn": "Help withdrawn",
};

/** One request before the board: what was asked, what the representatives found and said, how they voted, and what anyone may do next. */
export function ProposalSurface({ orgId, proposalId }: { orgId: string; proposalId: string }) {
  const url = `/api/organizations/${orgId}/board/proposals/${proposalId}`;
  const org = useResource<OrgDetail>(`/api/organizations/${orgId}`);
  const [live, setLive] = useState(true);
  const detail = useResource<ProposalDetail>(url, { poll: live, pollMs: 2_500 });
  const d = detail.data;

  // Keep polling only while the board is still working on it or someone is mid-sentence.
  const working = d ? (ACTIVE_STATUSES.includes(d.proposal.status) && !d.proposal.paused) || d.messages.some((m) => m.status === "speaking") || d.research.some((r) => r.status === "running") : true;
  if (d && working !== live) setLive(working);

  return (
    <AppShell title={d?.proposal.title ?? "Proposal"}>
      <div className="h-full overflow-y-auto">
        <div className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-8">
          <Link href={`/organizations/${orgId}`} className="mb-3 inline-flex items-center gap-1 text-[13px] text-(--muted-foreground) hover:text-(--foreground)">
            <ChevronLeft aria-hidden className="h-3.5 w-3.5" /> {org.data?.organization.name ?? "Organization"}
          </Link>
          {detail.error && !d ? <Notice>{detail.error}</Notice> : null}
          {!d && !detail.error ? <LoadingSkeleton /> : null}
          {d ? <Loaded d={d} org={org.data} orgId={orgId} url={url} reload={detail.reload} staleError={detail.error} /> : null}
        </div>
      </div>
    </AppShell>
  );
}

function LoadingSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the proposal" className="space-y-4">
      <div className="h-8 w-2/3 max-w-[520px] rounded-(--radius-md) bg-(--muted) motion-safe:animate-pulse" />
      <div className="h-4 w-1/3 max-w-[260px] rounded-(--radius-md) bg-(--muted) motion-safe:animate-pulse" />
      <div className="grid gap-8 pt-4 xl:grid-cols-2">
        <div className="h-64 rounded-(--radius-lg) bg-(--muted) motion-safe:animate-pulse" />
        <div className="h-64 rounded-(--radius-lg) bg-(--muted) motion-safe:animate-pulse" />
      </div>
    </div>
  );
}

function Loaded({ d, org, orgId, url, reload, staleError }: { d: ProposalDetail; org: OrgDetail | null; orgId: string; url: string; reload: () => Promise<void>; staleError: string }) {
  const p = d.proposal;
  const feed: FeedMessage[] = d.messages.map((m) => ({
    id: m.id, sequence: m.sequence, kind: m.kind, authorType: m.authorType, status: m.status, error: m.error, content: m.content, meta: m.meta,
    agentName: m.author?.agentName ?? null, agentRef: m.author?.agentRef ?? null, memberName: m.author?.memberName ?? null, createdAt: m.createdAt,
  }));

  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="font-display text-[28px] font-semibold leading-tight tracking-tight">{p.title}</h2>
          <p className="mt-1.5 text-[13.5px] text-(--muted-foreground)">
            {requestTypeLabel(p.requestType)} from {d.viewer.isProposer ? "you" : p.proposer.name}
            {p.submittedAt ? `, submitted ${when(p.submittedAt)}` : ", not yet submitted"}
            {p.decidedAt ? `, decided ${when(p.decidedAt)}` : ""}
          </p>
        </div>
        <StatusPill status={p.status} paused={p.paused} />
      </header>
      {staleError ? <div className="mt-4"><Notice>{staleError} Showing what was last loaded.</Notice></div> : null}
      {p.error && p.status === "stalled" ? <div className="mt-4"><Notice>The board stopped: {p.error}</Notice></div> : null}

      <div className="mt-6 grid gap-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="min-w-0 space-y-9">
          {p.status === "draft" && d.viewer.isProposer ? <DraftEditor d={d} url={url} reload={reload} /> : <Request d={d} />}
          {p.status !== "draft" ? <Decision d={d} /> : null}
          <NextSteps d={d} orgId={orgId} url={url} reload={reload} />
          {d.research.length ? <Research d={d} /> : null}
          {p.status !== "draft" ? <Offers d={d} org={org} orgId={orgId} url={url} reload={reload} /> : null}
          {d.viewer.isOwner && p.status !== "draft" ? <OwnerActions d={d} org={org} url={url} reload={reload} /> : null}
          <AuditTrail d={d} />
        </div>
        <section className="min-w-0 xl:sticky xl:top-4 xl:self-start">
          <SectionTitle>Boardroom</SectionTitle>
          <ObserverBar />
          <Boardroom
            className="mt-3 max-h-[75vh] overflow-y-auto rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4"
            messages={feed} orgId={orgId}
            empty={p.status === "draft" ? "Nothing is said about a draft. Submit it and every representative researches, debates and votes." : "The representatives have not spoken on this yet."}
          />
        </section>
      </div>
    </>
  );
}

/** Runs one request at a time and reports a readable error. */
function useAction(reload: () => Promise<void>) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  async function run(request: () => Promise<unknown>, after?: () => void) {
    setWorking(true); setError("");
    try { await request(); await reload(); after?.(); return true; } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); return false; } finally { setWorking(false); }
  }
  return { working, error, run };
}

function Request({ d }: { d: ProposalDetail }) {
  const p = d.proposal;
  const evidence = Array.isArray(p.evidence) ? p.evidence : [];
  return (
    <section>
      <SectionTitle>The request</SectionTitle>
      <div className="space-y-4 text-[14.5px] leading-relaxed">
        <p className="max-w-[70ch] whitespace-pre-wrap text-(--foreground)">{p.summary}</p>
        <div>
          <h4 className="text-[13px] font-semibold text-(--muted-foreground)">Help asked for</h4>
          <p className="mt-1 max-w-[70ch] whitespace-pre-wrap">{p.requestedAssistance}</p>
        </div>
        {evidence.length ? (
          <div>
            <h4 className="text-[13px] font-semibold text-(--muted-foreground)">Evidence</h4>
            <dl className="mt-1 space-y-1">
              {evidence.map((e, i) => <div key={i} className="flex gap-2"><dt className="shrink-0 font-medium">{e.label}:</dt><dd className="text-(--muted-foreground)">{e.detail}</dd></div>)}
            </dl>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function DraftEditor({ d, url, reload }: { d: ProposalDetail; url: string; reload: () => Promise<void> }) {
  const p = d.proposal;
  const [requestType, setRequestType] = useState(p.requestType);
  const [title, setTitle] = useState(p.title);
  const [summary, setSummary] = useState(p.summary);
  const [requestedAssistance, setAssistance] = useState(p.requestedAssistance);
  const [evidence, setEvidence] = useState((Array.isArray(p.evidence) ? p.evidence : []).map((e) => `${e.label}: ${e.detail}`).join("\n"));
  const [saved, setSaved] = useState(false);
  const { working, error, run } = useAction(reload);

  const body = () => ({
    requestType, title, summary, requestedAssistance,
    evidence: evidence.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => {
      const [label, ...rest] = line.split(":");
      return rest.length ? { label: label.trim(), detail: rest.join(":").trim() } : { label: "Note", detail: line };
    }),
  });
  const ready = title.trim().length >= 4 && summary.trim().length >= 20 && requestedAssistance.trim().length >= 10;

  return (
    <section>
      <SectionTitle>Your draft</SectionTitle>
      <form
        className="space-y-3.5 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4"
        onSubmit={(e) => { e.preventDefault(); setSaved(false); void run(() => api(url, { method: "PATCH", json: body() }), () => setSaved(true)); }}
      >
        <p className="text-[13px] text-(--muted-foreground)">Only you can see a draft. Nothing reaches the board until you submit it.</p>
        <Field label="Kind of help">
          <select className={fieldClass} value={requestType} onChange={(e) => setRequestType(e.target.value)}>
            {REQUEST_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}: {t.hint}</option>)}
          </select>
        </Field>
        <Field label="Title"><input className={fieldClass} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} /></Field>
        <Field label="What and why"><TextArea rows={5} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={4000} /></Field>
        <Field label="Help you are asking for"><TextArea rows={3} value={requestedAssistance} onChange={(e) => setAssistance(e.target.value)} maxLength={4000} /></Field>
        <Field label="Evidence (optional)" hint="One per line, as label: detail."><TextArea rows={2} value={evidence} onChange={(e) => setEvidence(e.target.value)} /></Field>
        {error ? <Notice>{error}</Notice> : null}
        {saved && !error ? <p role="status" className="text-[12.5px] text-(--status-online)">Draft saved.</p> : null}
        <div className="flex flex-wrap gap-2">
          <PrimaryButton
            type="button" disabled={working || !ready}
            onClick={() => void run(async () => { await api(url, { method: "PATCH", json: body() }); await api(url, { method: "POST", json: { action: "submit" } }); })}
          >
            {working ? "Working…" : "Submit to the board"}
          </PrimaryButton>
          <QuietButton type="submit" disabled={working || !ready}>Save draft</QuietButton>
          <QuietButton type="button" danger disabled={working} onClick={() => void run(() => api(url, { method: "POST", json: { action: "cancel" } }))}>Discard draft</QuietButton>
        </div>
      </form>
    </section>
  );
}

/** The one place the outcome is read at a glance: votes against the quorum line, then every ballot with its reason. */
function Decision({ d }: { d: ProposalDetail }) {
  const p = d.proposal;
  const rule = p.votingRule ?? {};
  const t = p.tally;
  const current = d.ballots.filter((b) => !b.superseded);
  const earlier = d.ballots.filter((b) => b.superseded);

  return (
    <section>
      <SectionTitle>Decision</SectionTitle>
      <div className="rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        {p.outcome ? (
          <p className="text-[15px] font-semibold text-(--foreground)">{OUTCOME_COPY[p.outcome] ?? p.outcome}</p>
        ) : (
          <p className="text-[14px] text-(--muted-foreground)">
            {p.status === "voting" ? "The representatives are voting." : p.status === "clarification" ? "The board is waiting for the proposer's answers." : "No decision yet."}
          </p>
        )}
        {p.outcomeSummary ? <p className="mt-1 max-w-[70ch] text-[13.5px] leading-relaxed text-(--muted-foreground)">{p.outcomeSummary}</p> : null}
        {t ? <TallyBar t={t} /> : null}
        <p className="mt-3 text-[12.5px] text-(--text-faint)">
          Decided under the rule frozen at submission: quorum {Math.round((rule.quorum ?? 0.5) * 100)}% of seats, approval needs {THRESHOLD_COPY[rule.threshold ?? "simple"]}, a tie {rule.tieBreak === "revote" ? "gets one more vote" : "declines"}
          {rule.proposerRecuses === false ? "" : ", the proposer's representative sits out"}.
          {p.budget?.maxAgentTurns ? ` ${p.turnsUsed} of ${p.budget.maxAgentTurns} agent turns used.` : ""}
        </p>
      </div>

      {current.length ? (
        <ul className="mt-4 space-y-3">
          {current.map((b) => <Ballot key={b.id} b={b} />)}
        </ul>
      ) : null}
      {earlier.length ? (
        <details className="mt-3 text-[13px]">
          <summary className="cursor-pointer text-(--muted-foreground) hover:text-(--foreground)">{earlier.length} earlier {earlier.length === 1 ? "ballot" : "ballots"}, set aside by a revote, new research or reconsideration</summary>
          <ul className="mt-3 space-y-3 opacity-80">{earlier.map((b) => <Ballot key={b.id} b={b} />)}</ul>
        </details>
      ) : null}
    </section>
  );
}

function TallyBar({ t }: { t: Tally }) {
  const total = Math.max(t.seats, 1);
  const segments = [
    { key: "approve", n: t.approve, label: "approve", color: "var(--status-online)" },
    { key: "decline", n: t.decline, label: "decline", color: "var(--destructive)" },
    { key: "abstain", n: t.abstain, label: "abstain", color: "var(--muted-foreground)" },
    { key: "recused", n: t.recused, label: "recused", color: "var(--border-strong)" },
  ];
  const quorumAt = Math.min(100, (t.quorum / total) * 100);
  return (
    <div className="mt-4">
      <div
        role="img"
        aria-label={`${t.approve} approve, ${t.decline} decline, ${t.abstain} abstain, ${t.recused} recused, of ${t.seats} seats. Quorum ${t.quorum}, ${t.quorumMet ? "met" : "not met"}.`}
        className="relative h-3 w-full overflow-visible rounded-full bg-(--muted)"
      >
        <div className="flex h-full overflow-hidden rounded-full">
          {segments.map((s) => (s.n ? <span key={s.key} style={{ width: `${(s.n / total) * 100}%`, background: s.color }} /> : null))}
        </div>
        <span aria-hidden className="absolute -top-1 h-5 w-0.5 rounded bg-(--foreground)" style={{ left: `calc(${quorumAt}% - 1px)` }} />
      </div>
      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-(--muted-foreground)">
        {segments.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5"><span aria-hidden className="h-2 w-2 rounded-full" style={{ background: s.color }} />{s.n} {s.label}</span>
        ))}
        <span className="text-(--foreground)">Quorum {t.quorum} of {t.seats}: {t.quorumMet ? "met" : "not met"}</span>
      </p>
    </div>
  );
}

function Ballot({ b }: { b: ProposalDetail["ballots"][number] }) {
  const tint = agentTint(b.author?.agentRef ?? b.author?.agentName);
  return (
    <li className="rounded-(--radius-md) border-l-[3px] bg-(--background) px-3.5 py-2.5" style={{ borderLeftColor: tint }}>
      <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
        <span className="font-semibold">{b.author?.agentName ?? "A representative"}</span>
        <span className="text-(--muted-foreground)">for {b.author?.memberName ?? "a member"}</span>
        <span className="rounded-full bg-(--muted) px-2 py-0.5 text-[12px] font-medium">{CHOICE_COPY[b.choice] ?? b.choice}</span>
        {!b.counted ? <span className="text-[12px] text-(--text-faint)">not counted{b.conflictOfInterest ? ": declared a conflict" : ": recused"}</span> : null}
        {b.votingRound > 1 ? <span className="text-[12px] text-(--text-faint)">revote</span> : null}
      </p>
      <p className="mt-1 text-[13.5px] leading-relaxed text-(--foreground)">{b.rationale}</p>
      {b.conflictNote ? <p className="mt-1 text-[12.5px] text-(--muted-foreground)">Conflict: {b.conflictNote}</p> : null}
    </li>
  );
}

/** What the viewer, as proposer or owner, can do next. Each button is one service action; the server decides again whether they may. */
function NextSteps({ d, orgId, url, reload }: { d: ProposalDetail; orgId: string; url: string; reload: () => Promise<void> }) {
  const router = useRouter();
  const p = d.proposal;
  const { isOwner, isProposer } = d.viewer;
  const { working, error, run } = useAction(reload);
  const [reason, setReason] = useState("");
  const open = p.status !== "draft" && !["approved", "declined", "cancelled", "stalled"].includes(p.status);
  const reconsiderable = !p.projectId && (isOwner ? ["approved", "declined", "cancelled", "stalled"] : ["declined", "cancelled", "stalled"]).includes(p.status) && (isOwner || (isProposer && p.outcome !== "vetoed"));

  const canCancel = open && (isProposer || isOwner) && !p.projectId;
  const canContinue = p.status === "clarification" && (isProposer || isOwner);
  const canConvert = p.status === "approved" && !p.projectId && (isProposer || isOwner);

  if (p.status === "draft") return null;
  if (!canCancel && !canContinue && !canConvert && !reconsiderable && !p.projectId && !(isProposer && p.status === "clarification")) return null;

  return (
    <section>
      <SectionTitle>Next</SectionTitle>
      <div className="space-y-3 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        {p.projectId ? (
          <p className="text-[14px]">This is now a shared project. <Link href={`/projects/${p.projectId}`} className="font-medium text-(--primary) underline">Open the project</Link></p>
        ) : null}
        {isProposer && p.status === "clarification" ? (
          <p className="text-[13.5px] text-(--muted-foreground)">
            The board has questions for you. Answer them through your agent on the <Link href={`/organizations/${orgId}`} className="text-(--primary) underline">Your agent tab</Link>: it drafts the answer and nothing is posted until you approve it.
          </p>
        ) : null}
        {canConvert && p.requestType === "financial" ? (
          <Notice tone="info">Approved. Sentinel does not move money: handle the transfer outside Sentinel. The approval and its vote stay on record here.</Notice>
        ) : canConvert ? (
          <p className="text-[13.5px] text-(--muted-foreground)">Starting the project creates a shared room, a planning task, and adds only the members and agents whose help was authorized below.</p>
        ) : null}
        {(canCancel || reconsiderable) ? (
          <Field label="Reason (optional)"><input className={fieldClass} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
        ) : null}
        {error ? <Notice>{error}</Notice> : null}
        <div className="flex flex-wrap gap-2">
          {canConvert && p.requestType !== "financial" ? (
            <PrimaryButton disabled={working} onClick={() => void run(async () => {
              const { projectId } = await api<{ projectId: string }>(url, { method: "POST", json: { action: "convert" } });
              router.push(`/projects/${projectId}`);
            })}>{working ? "Starting…" : "Start the project"}</PrimaryButton>
          ) : null}
          {canContinue ? <QuietButton disabled={working} onClick={() => void run(() => api(url, { method: "POST", json: { action: "continue" } }))}>Continue without answers</QuietButton> : null}
          {reconsiderable ? <QuietButton disabled={working} onClick={() => void run(() => api(url, { method: "POST", json: { action: "reconsider", reason } }), () => setReason(""))}>Reopen for reconsideration</QuietButton> : null}
          {canCancel ? <QuietButton danger disabled={working} onClick={() => void run(() => api(url, { method: "POST", json: { action: "cancel", reason } }), () => setReason(""))}>Cancel the request</QuietButton> : null}
        </div>
      </div>
    </section>
  );
}

function Research({ d }: { d: ProposalDetail }) {
  return (
    <section>
      <SectionTitle>Research</SectionTitle>
      <ul className="space-y-3">
        {d.research.map((r) => {
          const sources = Array.isArray(r.sources) ? (r.sources as Array<{ title: string; url: string | null }>) : [];
          return (
            <li key={r.id} className="rounded-(--radius-md) border border-(--border) bg-(--background) px-3.5 py-3">
              <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
                <span className="font-semibold">{r.author?.agentName ?? "A representative"}</span>
                <span className="text-(--muted-foreground)">{r.requestedByOwner ? "on the owner's question" : r.focus}</span>
                <span className={cn("text-[12px]", r.status === "failed" ? "text-(--destructive)" : "text-(--text-faint)")}>
                  {r.status === "done" ? (r.unverified ? "unverified: no checked sources" : "") : r.status === "running" ? "researching…" : r.status === "pending" ? "waiting" : r.status}
                </span>
              </p>
              <p className="mt-1 text-[13px] text-(--muted-foreground)">{r.question}</p>
              {r.findings ? <p className="mt-2 whitespace-pre-wrap text-[13.5px] leading-relaxed">{r.findings}</p> : null}
              {r.error ? <p className="mt-1 text-[12.5px] text-(--destructive)">{r.error}</p> : null}
              {sources.length ? (
                <ul className="mt-2 space-y-0.5 text-[12.5px]">
                  {sources.map((s, i) => <li key={i}>{s.url ? <a href={s.url} target="_blank" rel="noreferrer noopener" className="text-(--primary) underline">{s.title}</a> : s.title}</li>)}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Help offered by representatives or members. Only the member whose help it is can authorize it; board approval never does. */
function Offers({ d, org, orgId, url, reload }: { d: ProposalDetail; org: OrgDetail | null; orgId: string; url: string; reload: () => Promise<void> }) {
  const p = d.proposal;
  const { working, error, run } = useAction(reload);
  const [description, setDescription] = useState("");
  const [agentRef, setAgentRef] = useState("");
  const decide = (id: string, decision: string) => run(() => api(`/api/organizations/${orgId}/board/commitments/${id}`, { method: "POST", json: { decision } }));
  const canOffer = !p.projectId && !["cancelled", "draft"].includes(p.status);

  return (
    <section>
      <SectionTitle>Offers of help</SectionTitle>
      {d.commitments.length === 0 ? <p className="text-[14px] text-(--muted-foreground)">No one has offered help yet. Representatives suggest offers while they deliberate; you can also offer your own below.</p> : (
        <ul className="divide-y divide-(--border) border-y border-(--border)">
          {d.commitments.map((c) => (
            <li key={c.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] text-(--foreground)">{c.description}</p>
                <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">
                  {c.isYours ? "Your help" : `${c.member.name}'s help`}{c.agent ? `, with ${c.agent.name}` : ""}: {COMMITMENT_COPY[c.status] ?? c.status}
                </p>
              </div>
              {c.isYours && !p.projectId ? (
                <div className="flex gap-2">
                  {c.status === "offered" ? (
                    <>
                      <PrimaryButton disabled={working} onClick={() => void decide(c.id, "authorized")}>Authorize</PrimaryButton>
                      <QuietButton disabled={working} onClick={() => void decide(c.id, "declined")}>Decline</QuietButton>
                    </>
                  ) : c.status === "authorized" ? <QuietButton danger disabled={working} onClick={() => void decide(c.id, "withdrawn")}>Withdraw</QuietButton> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canOffer ? (
        <form
          className="mt-4 space-y-3 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4"
          onSubmit={(e) => { e.preventDefault(); void run(() => api(url, { method: "POST", json: { action: "offer", description, agentRef: agentRef || undefined } }), () => { setDescription(""); setAgentRef(""); }); }}
        >
          <h4 className="text-[14px] font-semibold">Offer your own help</h4>
          <Field label="What you will do"><input className={fieldClass} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400} placeholder="Test it on my next two bids." /></Field>
          {org && org.myAgents.length ? (
            <Field label="Bring one of your agents (optional)" hint="It joins the project only if this becomes one, and only with read access to project memory.">
              <select className={fieldClass} value={agentRef} onChange={(e) => setAgentRef(e.target.value)}>
                <option value="">No agent, just me</option>
                {org.myAgents.map((a) => <option key={a.ref} value={a.ref}>{a.name}</option>)}
              </select>
            </Field>
          ) : null}
          <PrimaryButton type="submit" disabled={working || description.trim().length < 4}>Offer help</PrimaryButton>
        </form>
      ) : null}
      {error ? <div className="mt-3"><Notice>{error}</Notice></div> : null}
    </section>
  );
}

function OwnerActions({ d, org, url, reload }: { d: ProposalDetail; org: OrgDetail | null; url: string; reload: () => Promise<void> }) {
  const p = d.proposal;
  const { working, error, run } = useAction(reload);
  const [question, setQuestion] = useState("");
  const [seatId, setSeatId] = useState("");
  const [reason, setReason] = useState("");
  const open = !["approved", "declined", "cancelled", "stalled"].includes(p.status);
  const post = (json: unknown, after?: () => void) => void run(() => api(url, { method: "POST", json }), after);
  const reasonReady = reason.trim().length >= 4;

  return (
    <section>
      <SectionTitle>Owner controls</SectionTitle>
      <div className="space-y-5 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        {open ? (
          <div>
            <h4 className="text-[14px] font-semibold">{p.paused ? "Paused" : "Pause"}</h4>
            <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">Stops this request mid-turn. Nothing else on the board is affected.</p>
            <div className="mt-2">
              {p.paused ? <PrimaryButton disabled={working} onClick={() => post({ action: "resume" })}>Resume</PrimaryButton> : <QuietButton disabled={working} onClick={() => post({ action: "pause" })}>Pause</QuietButton>}
            </div>
          </div>
        ) : null}
        {open ? (
          <div className="border-t border-(--border) pt-4">
            <h4 className="text-[14px] font-semibold">Ask for more research</h4>
            <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">Ballots already cast are set aside so the vote reflects what is found.</p>
            <div className="mt-2 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <input className={fieldClass} value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={1000} placeholder="Is there an off-the-shelf tool that already does this?" aria-label="Research question" />
              <select className={fieldClass} value={seatId} onChange={(e) => setSeatId(e.target.value)} aria-label="Who researches it">
                <option value="">Every representative</option>
                {org?.seats.map((s) => <option key={s.id} value={s.id}>{s.agentName} for {s.memberName}</option>)}
              </select>
            </div>
            <QuietButton className="mt-2" disabled={working || question.trim().length < 10} onClick={() => post({ action: "research", question, seatId: seatId || undefined }, () => setQuestion(""))}>Ask</QuietButton>
          </div>
        ) : null}
        {!p.projectId ? (
          <div className="border-t border-(--border) pt-4">
            <h4 className="text-[14px] font-semibold">Override or veto</h4>
            <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">Sets the outcome regardless of the vote. The reason is shown in the boardroom and kept in the audit trail.</p>
            <input className={cn(fieldClass, "mt-2")} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} placeholder="Reason" aria-label="Reason for override or veto" />
            <div className="mt-2 flex flex-wrap gap-2">
              {p.status !== "approved" ? <QuietButton disabled={working || !reasonReady} onClick={() => post({ action: "override", outcome: "approved", reason }, () => setReason(""))}>Override to approved</QuietButton> : null}
              {p.status !== "declined" ? <QuietButton disabled={working || !reasonReady} onClick={() => post({ action: "override", outcome: "declined", reason }, () => setReason(""))}>Override to declined</QuietButton> : null}
              {p.status !== "declined" && p.status !== "cancelled" ? <QuietButton danger disabled={working || !reasonReady} onClick={() => post({ action: "veto", reason }, () => setReason(""))}>Veto</QuietButton> : null}
            </div>
          </div>
        ) : null}
        {error ? <Notice>{error}</Notice> : null}
      </div>
    </section>
  );
}

function AuditTrail({ d }: { d: ProposalDetail }) {
  if (!d.events.length) return null;
  return (
    <section>
      <details>
        <summary className="cursor-pointer font-display text-[17px] font-semibold tracking-tight text-(--foreground)">Audit trail <span className="text-[13px] font-normal text-(--muted-foreground)">({d.events.length})</span></summary>
        <ol className="mt-3 space-y-1.5 border-l border-(--border) pl-4 text-[13px]">
          {d.events.map((e) => {
            const reason = (e.payload as { reason?: string } | null)?.reason;
            return (
              <li key={e.id}>
                <span className="text-(--foreground)">{EVENT_COPY[e.type] ?? e.type}</span>
                <span className="text-(--muted-foreground)">{e.actor ? `, by ${e.actor}` : e.actorType === "agent" ? ", by a representative" : ""}{reason ? `: ${reason}` : ""}</span>
                <span className="ml-1.5 text-(--text-faint)">{when(e.createdAt)}</span>
              </li>
            );
          })}
        </ol>
      </details>
    </section>
  );
}

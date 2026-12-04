"use client";

import { useState } from "react";
import Link from "next/link";
import { Eye } from "lucide-react";
import { Field, Notice, PrimaryButton, QuietButton, fieldClass } from "@/components/people/ui";
import { cn } from "@/lib/utils";
import { Boardroom, type FeedMessage } from "./Boardroom";
import { api, REQUEST_TYPES, requestTypeLabel, SectionTitle, StatusPill, TextArea, useResource, when, type OrgDetail } from "./shared";

interface ProposalRow {
  id: string; title: string; requestType: string; status: string; outcome: string | null; paused: boolean;
  proposer: { id: string; name: string }; projectId: string | null; submittedAt: string | null; updatedAt: string;
}

export function BoardPanel({ org, reloadOrg }: { org: OrgDetail; reloadOrg: () => Promise<void> }) {
  const base = `/api/organizations/${org.organization.id}`;
  const proposals = useResource<{ proposals: ProposalRow[] }>(`${base}/board/proposals`, { poll: true, pollMs: 4_000 });
  const feed = useResource<{ messages: FeedMessage[] }>(`${base}/board/messages`, { poll: true, pollMs: 2_000 });
  const mySeat = org.seats.find((s) => s.isYours);

  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <div className="min-w-0 space-y-9">
        <SeatsSection org={org} reloadOrg={reloadOrg} />
        <section>
          <SectionTitle>Requests before the board</SectionTitle>
          {proposals.error ? <Notice>{proposals.error}</Notice> : null}
          {proposals.data && proposals.data.proposals.length === 0 ? (
            <p className="text-[14px] text-(--muted-foreground)">Nothing yet. Ask for help below and every representative will research it, debate it and vote.</p>
          ) : null}
          <ul className="divide-y divide-(--border) border-y border-(--border) empty:hidden">
            {proposals.data?.proposals.map((p) => (
              <li key={p.id}>
                <Link href={`/organizations/${org.organization.id}/proposals/${p.id}`} className="group flex items-start gap-3 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14.5px] font-semibold text-(--foreground) group-hover:underline">{p.title}</span>
                    <span className="mt-0.5 block text-[12.5px] text-(--muted-foreground)">
                      {requestTypeLabel(p.requestType)} from {p.proposer.name}, {when(p.submittedAt ?? p.updatedAt)}{p.projectId ? ", now a project" : ""}
                    </span>
                  </span>
                  <StatusPill status={p.status} paused={p.paused} />
                </Link>
              </li>
            ))}
          </ul>
        </section>
        <RequestForm org={org} seated={Boolean(mySeat)} onCreated={proposals.reload} />
        {org.me.isOwner ? <OwnerControls org={org} reloadOrg={reloadOrg} /> : null}
      </div>

      <section className="min-w-0 xl:sticky xl:top-4 xl:self-start">
        <SectionTitle>Boardroom</SectionTitle>
        <ObserverBar />
        {feed.error ? <Notice>{feed.error}</Notice> : null}
        <Boardroom
          className="mt-3 max-h-[70vh] overflow-y-auto rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4"
          messages={feed.data?.messages ?? []} orgId={org.organization.id} showProposal
          empty="The representatives have not said anything yet. They speak when a request is submitted."
        />
      </section>
    </div>
  );
}

export function ObserverBar() {
  return (
    <p className="flex items-start gap-2 rounded-(--radius-md) border border-dashed border-(--border-strong) px-3 py-2 text-[12.5px] leading-snug text-(--muted-foreground)">
      <Eye aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      Only representatives speak here. To say something, tell your agent in private on the Your agent tab; it drafts a message and nothing is posted until you approve it.
    </p>
  );
}

function SeatsSection({ org, reloadOrg }: { org: OrgDetail; reloadOrg: () => Promise<void> }) {
  const mine = org.seats.find((s) => s.isYours);
  const eligible = org.myAgents.filter((a) => a.canSpeak && a.runnable);
  const [agentRef, setAgentRef] = useState(mine?.agentRef ?? eligible[0]?.ref ?? "");
  const [mandate, setMandate] = useState(mine?.mandate ?? "");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const seatsUrl = `/api/organizations/${org.organization.id}/board/seats`;

  async function run(request: () => Promise<unknown>) {
    setWorking(true); setError("");
    try { await request(); await reloadOrg(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setWorking(false); }
  }

  return (
    <section>
      <SectionTitle>Seats</SectionTitle>
      <ul className="flex flex-wrap gap-2">
        {org.seats.map((seat) => (
          <li key={seat.id} className={cn("flex items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-[13px]", seat.isYours ? "border-(--primary)/60 bg-(--primary-wash)" : "border-(--border) bg-(--background)")}>
            <span aria-hidden className="flex h-6 w-6 items-center justify-center rounded-full bg-(--entity-agent) text-[11px] font-semibold text-white">{seat.agentName.slice(0, 1)}</span>
            <span><span className="font-medium text-(--foreground)">{seat.agentName}</span><span className="text-(--muted-foreground)"> for {seat.isYours ? "you" : seat.memberName}</span></span>
          </li>
        ))}
        {org.members.filter((m) => !org.seats.some((s) => s.memberUserId === m.userId)).map((m) => (
          <li key={m.userId} className="rounded-full border border-dashed border-(--border-strong) px-3 py-1 text-[13px] text-(--text-faint)">{m.name ?? "Member"}: no representative</li>
        ))}
      </ul>

      <div className="mt-4 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        <h4 className="text-[14px] font-semibold">{mine ? `${mine.agentName} represents you` : "Appoint your representative"}</h4>
        {eligible.length === 0 ? (
          <p className="mt-1.5 text-[13px] leading-snug text-(--muted-foreground)">
            You have no agent you can run. Someone who configures an agent records it as yours on the People tab; then you can seat it here.
          </p>
        ) : (
          <div className="mt-3 space-y-3">
            <Field label="Agent">
              <select className={fieldClass} value={agentRef} onChange={(e) => setAgentRef(e.target.value)}>
                {eligible.map((a) => <option key={a.ref} value={a.ref}>{a.name}</option>)}
              </select>
            </Field>
            <Field label="Private guidance" hint="Only your agent sees this. It shapes how it argues for you; it is never posted.">
              <TextArea rows={3} value={mandate} onChange={(e) => setMandate(e.target.value)} maxLength={2000} placeholder="Back anything that keeps crews off ladders. Be skeptical of spending over $5k without a quote." />
            </Field>
            {error ? <Notice>{error}</Notice> : null}
            <div className="flex flex-wrap gap-2">
              <PrimaryButton disabled={working || !agentRef} onClick={() => void run(() => api(seatsUrl, { method: "POST", json: { agentRef, mandate } }))}>
                {mine && mine.agentRef === agentRef ? "Save guidance" : mine ? "Replace representative" : "Appoint"}
              </PrimaryButton>
              {mine ? <QuietButton danger disabled={working} onClick={() => void run(() => api(seatsUrl, { method: "DELETE" }))}>Give up seat</QuietButton> : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function RequestForm({ org, seated, onCreated }: { org: OrgDetail; seated: boolean; onCreated: () => Promise<void> }) {
  const [requestType, setRequestType] = useState("software");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [requestedAssistance, setAssistance] = useState("");
  const [evidence, setEvidence] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<string | null>(null);

  async function submit(event: React.FormEvent, now: boolean) {
    event.preventDefault();
    setWorking(true); setError(""); setSent(null);
    try {
      const lines = evidence.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => {
        const [label, ...rest] = line.split(":");
        return rest.length ? { label: label.trim(), detail: rest.join(":").trim() } : { label: "Note", detail: line };
      });
      const { proposal } = await api<{ proposal: { id: string; status: string } }>(`/api/organizations/${org.organization.id}/board/proposals`, {
        method: "POST", json: { requestType, title, summary, requestedAssistance, evidence: lines, submit: now },
      }, "The request could not be saved.");
      setTitle(""); setSummary(""); setAssistance(""); setEvidence("");
      setSent(proposal.id);
      await onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The request could not be saved.");
    } finally {
      setWorking(false);
    }
  }

  const ready = title.trim().length >= 4 && summary.trim().length >= 20 && requestedAssistance.trim().length >= 10;
  return (
    <section>
      <SectionTitle>Ask the board for help</SectionTitle>
      <form onSubmit={(e) => void submit(e, true)} className="space-y-3.5 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        {!seated ? <Notice tone="info">Appoint your representative first. The board asks you questions through it.</Notice> : null}
        <Field label="Kind of help">
          <select className={fieldClass} value={requestType} onChange={(e) => setRequestType(e.target.value)}>
            {REQUEST_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}: {t.hint}</option>)}
          </select>
        </Field>
        <Field label="Title"><input className={fieldClass} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} placeholder="Takeoff tool for ICF wall quotes" /></Field>
        <Field label="What and why" hint="At least a couple of sentences. Representatives research exactly what you write here.">
          <TextArea rows={4} value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={4000} />
        </Field>
        <Field label="Help you are asking for"><TextArea rows={2} value={requestedAssistance} onChange={(e) => setAssistance(e.target.value)} maxLength={4000} placeholder="Two weeks of agent build time and one member to test it on a live bid." /></Field>
        <Field label="Evidence (optional)" hint="One per line, as label: detail.">
          <TextArea rows={2} value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder={"Lost bids: 3 of the last 5 went to faster quotes"} />
        </Field>
        {error ? <Notice>{error}</Notice> : null}
        {sent ? <Notice tone="info">Saved. <Link className="underline" href={`/organizations/${org.organization.id}/proposals/${sent}`}>Follow it in the boardroom</Link>.</Notice> : null}
        <div className="flex flex-wrap gap-2">
          <PrimaryButton type="submit" disabled={working || !ready || !seated || Boolean(org.organization.boardSuspendedAt)}>{working ? "Sending…" : "Submit to the board"}</PrimaryButton>
          <QuietButton disabled={working || !ready} onClick={(e) => void submit(e as unknown as React.FormEvent, false)}>Save as draft</QuietButton>
        </div>
      </form>
    </section>
  );
}

function OwnerControls({ org, reloadOrg }: { org: OrgDetail; reloadOrg: () => Promise<void> }) {
  const rule = org.organization.votingRule;
  const [quorum, setQuorum] = useState(Math.round(rule.quorum * 100));
  const [threshold, setThreshold] = useState(rule.threshold);
  const [tieBreak, setTieBreak] = useState(rule.tieBreak);
  const [proposerRecuses, setRecuses] = useState(rule.proposerRecuses);
  const [reason, setReason] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const url = `/api/organizations/${org.organization.id}/board`;
  const suspended = Boolean(org.organization.boardSuspendedAt);

  async function run(json: unknown) {
    setWorking(true); setError(""); setSaved(false);
    try { await api(url, { method: "POST", json }); await reloadOrg(); setSaved(true); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setWorking(false); }
  }

  return (
    <section>
      <SectionTitle>Owner controls</SectionTitle>
      <div className="space-y-5 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        <div>
          <h4 className="text-[14px] font-semibold">Voting rule</h4>
          <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">Applies to requests submitted from now on. Each request keeps the rule it was submitted under.</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Field label={`Quorum: ${quorum}% of seats`}>
              <input type="range" min={10} max={100} step={5} value={quorum} onChange={(e) => setQuorum(Number(e.target.value))} className="w-full accent-(--primary)" />
            </Field>
            <Field label="Approval needs">
              <select className={fieldClass} value={threshold} onChange={(e) => setThreshold(e.target.value as typeof threshold)}>
                <option value="simple">More approvals than declines</option>
                <option value="two_thirds">Two-thirds of approve and decline votes</option>
                <option value="unanimous">No declines at all</option>
              </select>
            </Field>
            <Field label="A tie">
              <select className={fieldClass} value={tieBreak} onChange={(e) => setTieBreak(e.target.value as typeof tieBreak)}>
                <option value="decline">Declines</option>
                <option value="revote">Gets one more vote</option>
              </select>
            </Field>
            <label className="flex items-center gap-2 self-end pb-2 text-[13.5px]">
              <input type="checkbox" checked={proposerRecuses} onChange={(e) => setRecuses(e.target.checked)} className="h-4 w-4 accent-(--primary)" />
              The proposer&apos;s representative sits out the vote
            </label>
          </div>
          <QuietButton className="mt-3" disabled={working} onClick={() => void run({ action: "rules", votingRule: { quorum: quorum / 100, threshold, tieBreak, proposerRecuses } })}>Save rule</QuietButton>
        </div>
        <div className="border-t border-(--border) pt-4">
          <h4 className="text-[14px] font-semibold">{suspended ? "The board is suspended" : "Suspend the board"}</h4>
          <p className="mt-0.5 text-[12.5px] text-(--muted-foreground)">Stops every deliberation and pauses the rooms of projects the board started. Recorded in the audit trail.</p>
          {!suspended ? <input className={cn(fieldClass, "mt-3")} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (shown in the boardroom)" maxLength={500} /> : null}
          <div className="mt-3">
            {suspended
              ? <PrimaryButton disabled={working} onClick={() => void run({ action: "resume" })}>Resume the board</PrimaryButton>
              : <QuietButton danger disabled={working} onClick={() => void run({ action: "suspend", reason })}>Suspend the board</QuietButton>}
          </div>
        </div>
        {error ? <Notice>{error}</Notice> : null}
        {saved && !error ? <p role="status" className="text-[12.5px] text-(--status-online)">Saved.</p> : null}
      </div>
    </section>
  );
}

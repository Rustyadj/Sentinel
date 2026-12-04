"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { agentTint, when } from "./shared";

export interface FeedMessage {
  id: string;
  sequence: number;
  kind: string;
  authorType: "agent" | "system" | string;
  status: "speaking" | "done" | "failed" | string;
  error: string | null;
  content: string;
  meta: unknown;
  agentName: string | null;
  agentRef?: string | null;
  memberName: string | null;
  proposal?: { id: string; title: string } | null;
  createdAt: string;
}

const KIND_COPY: Record<string, string> = {
  research: "Research", statement: "Position", question: "Questions for the proposer", answer: "Answer from the proposer's representative",
  vote: "Ballot", raised: "Raised for its member", challenge: "Challenge", alternative: "Alternative",
};
const STANCE_COPY: Record<string, string> = { support: "Supports", oppose: "Opposes", undecided: "Undecided" };
const CHOICE_COPY: Record<string, string> = { approve: "Approve", decline: "Decline", abstain: "Abstain" };

type Meta = {
  stance?: string; questions?: string[] | Array<{ question: string }>; challenges?: string[]; alternatives?: string[];
  sources?: Array<{ title: string; url: string | null }>; unverified?: boolean; focus?: string;
  choice?: string; counted?: boolean; conflict?: boolean;
};

/**
 * The boardroom transcript. Agent turns carry their agent's colour and say
 * whom they speak for; Sentinel's own notices sit between them, smaller.
 * Text that is still being written is shown as it arrives.
 */
export function Boardroom({ messages, orgId, showProposal, empty, className }: { messages: FeedMessage[]; orgId: string; showProposal?: boolean; empty: string; className?: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  // Follows new words only while the reader is at the bottom; scrolling up to read stops it.
  const pinned = useRef(true);
  const last = messages.at(-1);
  useEffect(() => {
    if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [last?.id, last?.content.length, messages.length]);

  return (
    <div
      ref={box}
      className={className}
      onScroll={(e) => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
    >
      {messages.length === 0 ? <p className="py-6 text-center text-[13.5px] text-(--muted-foreground)">{empty}</p> : (
        <ol className="space-y-4" aria-live="polite" aria-relevant="additions">
          {messages.map((m) => (m.authorType === "system" ? <SystemLine key={m.id} m={m} /> : <AgentTurn key={m.id} m={m} orgId={orgId} showProposal={showProposal} />))}
        </ol>
      )}
    </div>
  );
}

function SystemLine({ m }: { m: FeedMessage }) {
  const meta = (m.meta ?? {}) as Meta;
  const questions = Array.isArray(meta.questions) ? meta.questions.map((q) => (typeof q === "string" ? q : q.question)) : [];
  return (
    <li className={cn("mx-auto max-w-[56ch] text-center text-[12.5px] leading-snug", m.kind === "outcome" ? "font-semibold text-(--foreground)" : "text-(--muted-foreground)")}>
      <span>{m.content}</span>
      {questions.length ? (
        <ul className="mt-2 space-y-1 rounded-(--radius-md) border border-(--status-busy)/50 bg-(--background) px-3 py-2 text-left font-normal text-(--foreground)">
          {questions.map((q, i) => <li key={i}>{q}</li>)}
        </ul>
      ) : null}
      <span className="ml-1.5 text-(--text-faint)">{when(m.createdAt)}</span>
    </li>
  );
}

function AgentTurn({ m, orgId, showProposal }: { m: FeedMessage; orgId: string; showProposal?: boolean }) {
  const meta = (m.meta ?? {}) as Meta;
  const tint = agentTint(m.agentRef ?? m.agentName);
  const speaking = m.status === "speaking";
  return (
    <li className="flex gap-3">
      <span aria-hidden className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold text-white" style={{ background: tint }}>
        {(m.agentName ?? "?").slice(0, 1)}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
          <span className="font-semibold text-(--foreground)">{m.agentName}</span>
          <span className="text-(--muted-foreground)">for {m.memberName}</span>
          <span className="text-(--text-faint)">{KIND_COPY[m.kind] ?? m.kind}{meta.focus && meta.focus !== "owner_request" ? `: ${meta.focus}` : meta.focus === "owner_request" ? ": owner's question" : ""}</span>
          {showProposal && m.proposal ? <Link href={`/organizations/${orgId}/proposals/${m.proposal.id}`} className="truncate text-(--primary) hover:underline">{m.proposal.title}</Link> : null}
        </p>
        <div
          className={cn("mt-1 rounded-(--radius-md) border-l-[3px] bg-(--background) px-3.5 py-2.5", m.status === "failed" && "opacity-75")}
          style={{ borderLeftColor: tint }}
        >
          {m.content ? (
            <div className="prose-sm max-w-none text-[14px] leading-relaxed text-(--foreground) [&_a]:text-(--primary) [&_a]:underline [&_li]:ml-4 [&_ol]:list-decimal [&_p+p]:mt-2 [&_ul]:list-disc">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
            </div>
          ) : speaking ? <p className="text-[13.5px] text-(--muted-foreground)">Thinking…</p> : null}
          {speaking && m.content ? <span aria-hidden className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 bg-(--entity-agent) motion-safe:animate-pulse" /> : null}
          {m.status === "failed" ? <p className="mt-1.5 text-[12.5px] text-(--destructive)">{m.error ?? "This turn did not finish."}</p> : null}
          <MetaLine m={m} meta={meta} />
        </div>
      </div>
    </li>
  );
}

function MetaLine({ m, meta }: { m: FeedMessage; meta: Meta }) {
  const chips: string[] = [];
  if (m.kind === "statement" && meta.stance) chips.push(STANCE_COPY[meta.stance] ?? meta.stance);
  if (m.kind === "vote" && meta.choice) chips.push(`${CHOICE_COPY[meta.choice] ?? meta.choice}${meta.counted === false ? ", not counted (recused)" : ""}`);
  if (m.kind === "research" && meta.unverified) chips.push("Unverified: no checked sources");
  const questions = m.kind === "statement" && Array.isArray(meta.questions) ? (meta.questions as string[]) : [];
  const sources = m.kind === "research" && Array.isArray(meta.sources) ? meta.sources : [];
  if (!chips.length && !questions.length && !sources.length) return null;
  return (
    <div className="mt-2 space-y-1.5 border-t border-(--border) pt-2 text-[12.5px]">
      {chips.length ? <p className="flex flex-wrap gap-1.5">{chips.map((c) => <span key={c} className="rounded-full bg-(--muted) px-2 py-0.5 font-medium text-(--foreground)">{c}</span>)}</p> : null}
      {questions.length ? <p className="text-(--muted-foreground)">Asks the proposer: {questions.join(" ")}</p> : null}
      {sources.length ? (
        <ul className="space-y-0.5 text-(--muted-foreground)">
          {sources.map((s, i) => (
            <li key={i}>{s.url ? <a href={s.url} target="_blank" rel="noreferrer noopener" className="text-(--primary) underline">{s.title}</a> : s.title}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

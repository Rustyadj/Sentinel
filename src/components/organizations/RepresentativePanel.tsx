"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUp, Lock } from "lucide-react";
import { Notice, PrimaryButton, QuietButton, fieldClass } from "@/components/people/ui";
import { cn } from "@/lib/utils";
import { api, requestTypeLabel, TextArea, useResource, when, type OrgDetail } from "./shared";

type Draft =
  | { type: "message"; text: string }
  | { type: "answer"; text: string; proposalId: string }
  | { type: "proposal"; title: string; requestType: string; summary: string; requestedAssistance: string };
interface Message {
  id: string; agentRef: string; role: "member" | "agent"; content: string; status: string; error: string | null;
  draft: Draft | null; draftStatus: "proposed" | "raised" | "discarded" | null; createdAt: string;
}

const DRAFT_COPY: Record<Draft["type"], string> = {
  message: "Raise in the boardroom",
  answer: "Post as your answer to the board",
  proposal: "Submit as a new request",
};

/** A member's private conversation with one of their own agents. Nothing here is visible to anyone else. */
export function RepresentativePanel({ org }: { org: OrgDetail }) {
  const agents = org.myAgents.filter((a) => a.canSpeak && a.runnable);
  const seat = org.seats.find((s) => s.isYours);
  const [agentRef, setAgentRef] = useState(seat?.agentRef ?? agents[0]?.ref ?? "");
  const base = `/api/organizations/${org.organization.id}/representative`;
  const [speaking, setSpeaking] = useState(false);
  const thread = useResource<{ messages: Message[] }>(agentRef ? `${base}?agentRef=${encodeURIComponent(agentRef)}` : null, { poll: speaking, pollMs: 1_200 });
  const [text, setText] = useState("");
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");
  const end = useRef<HTMLDivElement | null>(null);
  const messages = thread.data?.messages ?? [];
  const busy = messages.some((m) => m.status === "speaking");
  const lastLength = messages.at(-1)?.content.length;

  useEffect(() => {
    // Keep polling only while the agent is answering.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSpeaking(busy);
    end.current?.scrollIntoView({ block: "nearest" });
  }, [busy, messages.length, lastLength]);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    setWorking("send"); setError("");
    try {
      await api(base, { method: "POST", json: { agentRef, content: text } }, "Your message was not sent.");
      setText("");
      setSpeaking(true);
      await thread.reload();
    } catch (e) { setError(e instanceof Error ? e.message : "Your message was not sent."); } finally { setWorking(null); }
  }

  async function decide(id: string, action: "raise" | "discard") {
    setWorking(id); setError("");
    try { await api(`${base}/${id}`, { method: "POST", json: { action } }); await thread.reload(); } catch (e) { setError(e instanceof Error ? e.message : "That did not work."); } finally { setWorking(null); }
  }

  if (!agents.length) {
    return <Notice tone="info">You have no agent you can run here yet. Once someone who configures an agent records it as yours (People tab), you can talk to it privately and appoint it to the board.</Notice>;
  }

  return (
    <div className="mx-auto max-w-[820px]">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <p className="flex flex-1 items-center gap-2 text-[13px] text-(--muted-foreground)">
          <Lock aria-hidden className="h-3.5 w-3.5" />
          Private to you. The board never sees this conversation; only drafts you approve are posted.
        </p>
        {agents.length > 1 ? (
          <select aria-label="Agent" className={`${fieldClass} h-9 w-auto`} value={agentRef} onChange={(e) => setAgentRef(e.target.value)}>
            {agents.map((a) => <option key={a.ref} value={a.ref}>{a.name}{seat?.agentRef === a.ref ? " (your representative)" : ""}</option>)}
          </select>
        ) : null}
      </div>

      <div className="min-h-[320px] space-y-4 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
        {messages.length === 0 ? (
          <p className="py-10 text-center text-[13.5px] text-(--muted-foreground)">
            Tell your agent what you want from the organization: a request for help, an answer to the board&apos;s questions, or something to raise. It will draft it for you to approve.
          </p>
        ) : null}
        {messages.map((m) => (
          <div key={m.id} className={cn("flex", m.role === "member" ? "justify-end" : "justify-start")}>
            <div className={cn("max-w-[85%] rounded-(--radius-md) px-3.5 py-2.5 text-[14px] leading-relaxed", m.role === "member" ? "bg-(--primary) text-(--primary-foreground)" : "border border-(--border) bg-(--background) text-(--foreground)")}>
              {m.content ? <div className="[&_li]:ml-4 [&_p+p]:mt-2 [&_ul]:list-disc"><ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown></div> : m.status === "speaking" ? <span className="text-(--muted-foreground)">Thinking…</span> : null}
              {m.status === "failed" ? <p className="mt-1 text-[12.5px] text-(--destructive)">{m.error ?? "No answer."}</p> : null}
              {m.draft ? <DraftCard draft={m.draft} status={m.draftStatus} working={working === m.id} onRaise={() => void decide(m.id, "raise")} onDiscard={() => void decide(m.id, "discard")} /> : null}
              <p className={cn("mt-1 text-[11.5px]", m.role === "member" ? "text-(--primary-foreground)/75" : "text-(--text-faint)")}>{when(m.createdAt)}</p>
            </div>
          </div>
        ))}
        <div ref={end} />
      </div>

      {error || thread.error ? <div className="mt-3"><Notice>{error || thread.error}</Notice></div> : null}
      <form onSubmit={send} className="mt-3 flex items-end gap-2">
        <TextArea
          rows={2} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} aria-label="Message your agent"
          placeholder={busy ? "Your agent is answering…" : "Ask the board to fund a shared laser level; I can lend mine on weekends."}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(e); } }}
        />
        <PrimaryButton type="submit" aria-label="Send" disabled={busy || working === "send" || !text.trim()} className="h-11 w-11 shrink-0 px-0"><ArrowUp className="h-4 w-4" /></PrimaryButton>
      </form>
    </div>
  );
}

function DraftCard({ draft, status, working, onRaise, onDiscard }: { draft: Draft; status: Message["draftStatus"]; working: boolean; onRaise: () => void; onDiscard: () => void }) {
  return (
    <div className="mt-3 rounded-(--radius-md) border border-dashed border-(--entity-agent)/60 bg-(--panel) p-3 text-(--foreground)">
      <p className="text-[12.5px] font-semibold text-(--entity-agent)">Draft: {DRAFT_COPY[draft.type].toLowerCase()}</p>
      {draft.type === "proposal" ? (
        <div className="mt-1.5 space-y-1 text-[13.5px]">
          <p className="font-semibold">{draft.title} <span className="font-normal text-(--muted-foreground)">({requestTypeLabel(draft.requestType)})</span></p>
          <p>{draft.summary}</p>
          <p className="text-(--muted-foreground)">Help requested: {draft.requestedAssistance}</p>
        </div>
      ) : <p className="mt-1.5 whitespace-pre-wrap text-[13.5px]">{draft.text}</p>}
      {status === "proposed" ? (
        <div className="mt-2.5 flex flex-wrap gap-2">
          <PrimaryButton className="h-8 px-3.5 text-[12.5px]" disabled={working} onClick={onRaise}>{DRAFT_COPY[draft.type]}</PrimaryButton>
          <QuietButton className="h-8 text-[12.5px]" disabled={working} onClick={onDiscard}>Discard</QuietButton>
        </div>
      ) : <p className="mt-2 text-[12px] text-(--muted-foreground)">{status === "raised" ? "Posted exactly as shown." : "Discarded."}</p>}
    </div>
  );
}

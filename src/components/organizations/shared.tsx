"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { readError } from "@/components/people/ui";

// Client-side types and helpers shared by the organization screens. Imports
// only client-safe modules: never src/lib/board or src/lib/people services.

export type OrgRole = "owner" | "admin" | "operator" | "member";

export interface OwnedAgent { ref: string; kind: "runtime" | "bot"; name: string; canSpeak: boolean; runnable: boolean; listed: boolean }
export interface SeatView { id: string; memberUserId: string; memberName: string; agentRef: string; agentName: string; appointedAt: string; mandate?: string; isYours: boolean }
export interface OrgDetail {
  organization: {
    id: string; name: string; slug: string | null; description: string | null; kind: "home" | "independent";
    boardSuspendedAt: string | null; boardSuspendedBy: string | null;
    votingRule: { quorum: number; threshold: "simple" | "two_thirds" | "unanimous"; tieBreak: "decline" | "revote"; proposerRecuses: boolean };
  };
  me: { id: string; role: OrgRole; canManage: boolean; isOwner: boolean };
  members: Array<{ userId: string; name: string | null; email: string | null; role: OrgRole; joinedAt: string }>;
  seats: SeatView[];
  myAgents: OwnedAgent[];
}

export const REQUEST_TYPES: Array<{ value: string; label: string; hint: string }> = [
  { value: "software", label: "Software build", hint: "An app, tool, integration or site." },
  { value: "construction", label: "Construction project", hint: "A job, bid, design or site problem." },
  { value: "business", label: "Business idea", hint: "Something to start, test or grow." },
  { value: "marketing", label: "Marketing", hint: "Reach, content, campaigns, brand." },
  { value: "research", label: "Research", hint: "A question that needs digging into." },
  { value: "expertise", label: "Expertise", hint: "Someone who knows how." },
  { value: "agent_collaboration", label: "Agent collaboration", hint: "Several members' agents working together." },
  { value: "equipment", label: "Equipment or resources", hint: "Tools, machines, space, accounts." },
  { value: "financial", label: "Financial support", hint: "Decided here; paid outside Sentinel." },
  { value: "other", label: "Other", hint: "Anything else." },
];
export const requestTypeLabel = (value: string) => REQUEST_TYPES.find((t) => t.value === value)?.label ?? value;

export const STATUS_COPY: Record<string, string> = {
  draft: "Draft", submitted: "Submitted", research: "Researching", clarification: "Waiting on the proposer", deliberation: "Deliberating",
  voting: "Voting", approved: "Approved", declined: "Declined", cancelled: "Cancelled", stalled: "Stalled",
};
export const OUTCOME_COPY: Record<string, string> = {
  approved: "Approved by vote", declined: "Declined by vote", no_quorum: "No quorum", vetoed: "Vetoed by the owner", overridden: "Owner override", cancelled: "Cancelled",
};
export const ACTIVE_STATUSES = ["submitted", "research", "deliberation", "voting"];

export function StatusPill({ status, paused }: { status: string; paused?: boolean }) {
  const tone = paused ? "busy" : status === "approved" ? "online" : status === "declined" || status === "stalled" ? "error" : ACTIVE_STATUSES.includes(status) ? "agent" : status === "clarification" ? "busy" : "idle";
  const color = tone === "agent" ? "var(--entity-agent)" : `var(--status-${tone})`;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-(--border) bg-(--background) px-2.5 py-0.5 text-[12px] font-medium text-(--foreground)">
      <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full", ACTIVE_STATUSES.includes(status) && !paused && "motion-safe:animate-pulse")} style={{ background: color }} />
      {paused ? "Paused" : STATUS_COPY[status] ?? status}
    </span>
  );
}

/** Fetches JSON and reports a readable error. */
export async function api<T>(url: string, init?: RequestInit & { json?: unknown }, failure = "That did not work."): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    ...init,
    ...(init?.json !== undefined ? { body: JSON.stringify(init.json), headers: { "content-type": "application/json" } } : {}),
  });
  if (!res.ok) throw new Error(await readError(res, failure));
  return (await res.json()) as T;
}

/** Loads a resource, and re-loads it every `pollMs` while `poll` is true and the tab is visible. */
export function useResource<T>(url: string | null, opts: { pollMs?: number; poll?: boolean } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const load = useCallback(async () => {
    if (!url) return;
    try {
      const next = await api<T>(url, undefined, "This could not be loaded.");
      if (alive.current) { setData(next); setError(""); }
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : "This could not be loaded.");
    }
  }, [url]);
  useEffect(() => {
    alive.current = true;
    // Loading on mount: every setState runs after an await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => { alive.current = false; };
  }, [load]);
  useEffect(() => {
    if (!opts.poll || !opts.pollMs) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, opts.pollMs);
    return () => clearInterval(timer);
  }, [load, opts.poll, opts.pollMs]);
  return { data, error, reload: load, setError };
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
export function when(value: string) {
  const d = new Date(value);
  return d.toDateString() === new Date().toDateString() ? TIME.format(d) : `${DAY.format(d)}, ${TIME.format(d)}`;
}

/** A stable hue per agent, from the agent token, so the same agent reads the same everywhere. */
export function agentTint(ref: string | null | undefined): string {
  if (!ref) return "var(--entity-agent)";
  let hash = 0;
  for (const ch of ref) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const hues = [215, 190, 255, 160, 285];
  return `hsl(${hues[Math.abs(hash) % hues.length]} 48% 42%)`;
}

export function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3">
      <h3 className="font-display text-[17px] font-semibold tracking-tight text-(--foreground)">{children}</h3>
      {action}
    </div>
  );
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={cn(
        "w-full rounded-(--radius-md) border border-(--border) bg-(--background) px-3 py-2.5 text-[14px] leading-relaxed text-(--foreground) placeholder:text-(--text-faint) transition-colors hover:border-(--border-strong) focus-visible:border-(--ring) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)/40 disabled:opacity-60",
        props.className,
      )}
    />
  );
}

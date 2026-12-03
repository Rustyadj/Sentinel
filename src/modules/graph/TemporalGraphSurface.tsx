"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AppShell } from "@/components/shell/AppShell";
import { EmptyState } from "@/components/shell/primitives";
import { TimelineDock, type DockMarker } from "@/components/timeline/TimelineDock";
import { TimelinePanel } from "@/components/timeline/TimelinePanel";
import { TimelineStage } from "@/components/timeline/TimelineStage";
import { useTimelineGraph } from "@/components/timeline/useTimelineGraph";
import {
  chainOf,
  changeEvents,
  histogram,
  layoutTimeline,
  neighbourhood,
  snapshot,
  startOf,
  type Point,
  type TimeAxis,
  type TimelineGraph,
} from "@/lib/graph/timeline-model";
import { cn } from "@/lib/utils";

const WINDOW_DAYS = 90;
const DAY = 86_400_000;
/** A full replay of the window takes this long. */
const REPLAY_MS = 14_000;
const MAX_LENSES = 6;

const chip = (on: boolean) =>
  cn(
    "h-7 rounded-(--radius-sm) border px-2.5 text-[12.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)",
    on ? "border-(--border) bg-(--panel) font-semibold text-(--foreground)" : "border-transparent text-(--muted-foreground) hover:text-(--foreground)",
  );

/**
 * The Graph tab: the knowledge graph through time. Every fact keeps its
 * validity window, so the screen can show the graph at any moment in the
 * window, replay how it got here, and show what replaced what and why.
 */
export function TemporalGraphSurface() {
  const { load, retry } = useTimelineGraph(WINDOW_DAYS);

  return (
    <AppShell title="Knowledge graph">
      {load.status === "ready" ? (
        load.graph.nodes.length === 0 ? (
          <Frame>
            <EmptyState
              title="No knowledge recorded in the last 90 days"
              hint="Facts, decisions and memories appear here, with their history, as agents and people write them."
              action={<Link href="/memory" className="mt-2 text-[13px] text-(--primary) underline-offset-2 hover:underline">Open Memory</Link>}
            />
          </Frame>
        ) : (
          <TimelineView graph={load.graph} />
        )
      ) : (
        <Frame>
          {load.status === "loading" ? (
            <p className="text-[13px] text-(--muted-foreground)" role="status">Loading the graph&apos;s history…</p>
          ) : (
            <div role="alert" className="flex flex-col items-center gap-3 text-center">
              <p className="text-[13.5px] text-(--foreground)">{load.message}</p>
              <button type="button" onClick={retry} className="rounded-(--radius-md) border border-(--border) bg-(--field) px-3 py-1.5 text-[13px] hover:border-(--border-strong) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)">
                Try again
              </button>
            </div>
          )}
        </Frame>
      )}
    </AppShell>
  );
}

/** Keeps the canvas's footprint while there is nothing to draw yet. */
function Frame({ children }: { children: React.ReactNode }) {
  return <div className="watch-ground flex h-full items-center justify-center p-6">{children}</div>;
}

function TimelineView({ graph }: { graph: TimelineGraph }) {
  const from = useMemo(() => new Date(graph.from).getTime(), [graph.from]);
  const to = useMemo(() => new Date(graph.to).getTime(), [graph.to]);

  const [t, setT] = useState(to);
  const [axis, setAxis] = useState<TimeAxis>("valid");
  const [history, setHistory] = useState(true);
  const [fresh, setFresh] = useState(true);
  const [lens, setLens] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [moved, setMoved] = useState<Record<string, Point>>({});

  const layout = useMemo(() => layoutTimeline(graph), [graph]);
  const points = useMemo(() => {
    const merged = new Map(layout);
    for (const [id, p] of Object.entries(moved)) merged.set(id, p);
    return merged;
  }, [layout, moved]);
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const snap = useMemo(() => snapshot(graph, t, { axis, history }), [graph, t, axis, history]);
  const events = useMemo(() => changeEvents(graph, axis), [graph, axis]);
  const buckets = useMemo(() => histogram(events, from, to, Math.ceil((to - from) / (7 * DAY))), [events, from, to]);

  const agents = useMemo(() => {
    const seen = new Set<string>();
    return graph.nodes
      .filter((n) => n.type === "Agent" && !n.validTo && !seen.has(n.title) && seen.add(n.title))
      .slice(0, MAX_LENSES);
  }, [graph]);
  const markers: DockMarker[] = useMemo(
    () => graph.nodes
      .filter((n) => n.type === "Decision" && new Date(n.validFrom).getTime() >= from)
      .map((n) => ({ id: n.id, at: new Date(n.validFrom).getTime(), label: n.title })),
    [graph, from],
  );

  const focus = useMemo(() => {
    if (lens && snap.state.get(lens) === "live") return neighbourhood(snap.links, lens);
    if (selectedId && snap.visible.some((n) => n.id === selectedId)) return neighbourhood(snap.links, selectedId);
    return null;
  }, [lens, selectedId, snap]);

  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  const chain = useMemo(() => (selectedId ? chainOf(graph, selectedId) : []), [graph, selectedId]);

  // The replay reads where the scrubber is when it starts, then owns t.
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    let current = tRef.current;
    const step = (now: number) => {
      current = Math.min(to, current + ((now - last) / REPLAY_MS) * (to - from));
      last = now;
      setT(current);
      if (current >= to) setPlaying(false);
      else frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, from, to]);

  const togglePlay = () => {
    if (playing) { setPlaying(false); return; }
    if (to - t < DAY) {
      tRef.current = from;
      setT(from);
    }
    setPlaying(true);
  };
  // Only moments inside the loaded window can be shown faithfully.
  const scrubTo = (next: number) => { setPlaying(false); setT(Math.min(to, Math.max(from, next))); };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-(--border) px-4 py-2.5">
        <div role="group" aria-label="Time axis" className="flex gap-0.5 rounded-(--radius-md) bg-(--canvas) p-0.5">
          {(["valid", "recorded"] as const).map((a) => (
            <button key={a} type="button" aria-pressed={axis === a} onClick={() => setAxis(a)} className={chip(axis === a)}>
              {a === "valid" ? "Valid time" : "Recorded time"}
            </button>
          ))}
        </div>
        {agents.length > 0 ? (
          <div role="group" aria-label="Agent lens" className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[12.5px] text-(--muted-foreground)">Lens</span>
            <button type="button" aria-pressed={lens === null} onClick={() => setLens(null)} className={chip(lens === null)}>All</button>
            {agents.map((agent) => (
              <button key={agent.id} type="button" aria-pressed={lens === agent.id} onClick={() => setLens(lens === agent.id ? null : agent.id)} className={chip(lens === agent.id)}>
                {agent.title}
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex-1" />
        <label className="flex cursor-pointer items-center gap-1.5 text-[12.5px] text-(--muted-foreground)">
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} className="accent-(--primary)" />
          Show superseded
        </label>
        <label className="flex cursor-pointer items-center gap-1.5 text-[12.5px] text-(--muted-foreground)">
          <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} className="accent-(--primary)" />
          Mark new (7 days)
        </label>
      </div>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="watch-ground relative min-h-[360px] flex-1">
            <div className="pointer-events-none absolute left-4 top-3 z-10 flex flex-wrap items-baseline gap-2">
              <span className="rounded-(--radius-sm) border border-(--border) bg-(--panel) px-2 py-0.5 font-mono text-[12px]">
                {to - t < 60_000 ? "Live" : `As of ${new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`}
              </span>
              <span className="text-[12px] text-(--muted-foreground)">
                {snap.counts.live} facts valid · {snap.counts.links} links · {snap.counts.past} superseded
                {snap.counts.contradictions ? ` · ${snap.counts.contradictions} contradiction${snap.counts.contradictions === 1 ? "" : "s"}` : ""}
                {graph.truncated ? " · showing the most recent 600" : ""}
              </span>
            </div>
            <div className="absolute inset-0 px-2 pb-10 pt-9">
              <TimelineStage
                snap={snap}
                points={points}
                selectedId={selectedId}
                focus={focus}
                freshSince={fresh ? t - 7 * DAY : null}
                startOf={(node) => startOf(node, axis)}
                onSelect={setSelectedId}
                onMove={(id, p) => setMoved((prev) => ({ ...prev, [id]: p }))}
              />
            </div>
            <Legend />
          </div>
          <TimelineDock
            from={from}
            to={to}
            t={t}
            playing={playing}
            buckets={buckets}
            markers={markers}
            onScrub={scrubTo}
            onTogglePlay={togglePlay}
            onNow={() => scrubTo(to)}
            onMarker={(marker) => { scrubTo(marker.at); setSelectedId(marker.id); }}
          />
        </div>
        <TimelinePanel
          t={t}
          snap={snap}
          events={events}
          selected={selected}
          chain={chain}
          byId={byId}
          onSelect={setSelectedId}
          onJump={scrubTo}
        />
      </div>
    </div>
  );
}

const LEGEND: Array<{ label: string; swatch: string }> = [
  { label: "Agent", swatch: "rounded-full bg-(--entity-agent)" },
  { label: "Project", swatch: "rounded-full border-2 border-(--entity-project) bg-(--panel)" },
  { label: "Person", swatch: "rounded-full bg-(--foreground)" },
  { label: "Decision", swatch: "rotate-45 rounded-[1px] bg-(--entity-knowledge)" },
  { label: "Task", swatch: "rounded-[2px] bg-(--entity-tool)" },
  { label: "Memory", swatch: "rounded-full bg-(--entity-memory)" },
];

function Legend() {
  return (
    <div className="pointer-events-none absolute bottom-3 left-4 z-10 hidden flex-wrap items-center gap-3 rounded-(--radius-md) border border-(--border) bg-(--panel) px-2.5 py-1.5 text-[11.5px] text-(--muted-foreground) md:flex">
      {LEGEND.map((item) => (
        <span key={item.label} className="flex items-center gap-1.5">
          <span aria-hidden className={cn("h-2.5 w-2.5 shrink-0", item.swatch)} />
          {item.label}
        </span>
      ))}
      <span className="flex items-center gap-1.5"><span aria-hidden className="w-4 border-t border-dashed border-(--muted-foreground)" />Superseded</span>
      <span className="flex items-center gap-1.5"><span aria-hidden className="w-4 border-t-[1.5px] border-dashed border-(--status-error)" />Contradicts</span>
    </div>
  );
}

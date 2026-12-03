"use client";

import { format } from "date-fns";
import { X } from "lucide-react";
import type { ChangeEvent, NodeState, Snapshot, TimelineNode } from "@/lib/graph/timeline-model";
import { cn } from "@/lib/utils";
import { nodeColor } from "./TimelineStage";

const DAY = 86_400_000;

const GLYPH: Record<ChangeEvent["kind"], { glyph: string; className: string }> = {
  added: { glyph: "+", className: "text-(--entity-project)" },
  superseded: { glyph: "↻", className: "text-(--muted-foreground)" },
  closed: { glyph: "×", className: "text-(--muted-foreground)" },
  contradiction: { glyph: "!", className: "text-(--status-error)" },
};

function Dot({ node }: { node: Pick<TimelineNode, "type"> }) {
  return <span aria-hidden className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: nodeColor(node) }} />;
}

/** The right-hand column: what changed recently, or one fact's full history. */
export function TimelinePanel(props: {
  t: number;
  snap: Snapshot;
  events: ChangeEvent[];
  selected: TimelineNode | null;
  chain: TimelineNode[];
  byId: Map<string, TimelineNode>;
  onSelect: (id: string | null) => void;
  onJump: (t: number) => void;
}) {
  return (
    <aside aria-label="Inspector" className="flex min-h-0 w-full flex-col overflow-y-auto border-(--border) bg-(--panel) lg:w-[340px] lg:shrink-0 lg:border-l">
      {props.selected ? <FactDetail {...props} node={props.selected} /> : <ChangeFeed {...props} />}
    </aside>
  );
}

function ChangeFeed({ t, snap, events, onSelect }: Parameters<typeof TimelinePanel>[0]) {
  const recent = events.filter((e) => e.at <= t && e.at > t - 21 * DAY).slice(0, 8);
  const tiles = [
    { label: "Valid facts", value: snap.counts.live, tone: "" },
    { label: "Superseded", value: snap.counts.past, tone: "text-(--muted-foreground)" },
    { label: "Conflicts", value: snap.counts.contradictions, tone: snap.counts.contradictions ? "text-(--status-error)" : "" },
  ];
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-0.5">
        <h2 className="font-display text-[18px] font-semibold tracking-tight">What changed</h2>
        <p className="text-[12.5px] text-(--muted-foreground)">{format(t - 20 * DAY, "MMM d")} – {format(t, "MMM d")}</p>
      </div>
      <dl className="grid grid-cols-3 gap-2">
        {tiles.map((tile) => (
          <div key={tile.label} className="flex flex-col-reverse gap-0.5 rounded-(--radius-md) border border-(--border) bg-(--field) p-2.5">
            <dt className="text-[11.5px] text-(--muted-foreground)">{tile.label}</dt>
            <dd className={cn("font-mono text-[18px] font-medium", tile.tone)}>{tile.value}</dd>
          </div>
        ))}
      </dl>
      {recent.length === 0 ? (
        <p className="px-1 text-[13px] text-(--muted-foreground)">Nothing changed in these three weeks. Scrub or replay to see facts land.</p>
      ) : (
        <ul className="flex flex-col">
          {recent.map((event) => (
            <li key={`${event.kind}:${event.nodeId}:${event.at}`}>
              <button
                type="button"
                onClick={() => onSelect(event.nodeId)}
                className="flex w-full items-start gap-2.5 rounded-(--radius-md) px-2 py-2 text-left transition-colors hover:bg-(--muted) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)"
              >
                <span aria-hidden className={cn("flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-(--radius-sm) border border-(--border) bg-(--field) font-mono text-[12px] font-semibold", GLYPH[event.kind].className)}>
                  {GLYPH[event.kind].glyph}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[13px] leading-snug text-(--foreground)">{event.title}</span>
                  {event.detail ? <span className="text-[11.5px] text-(--muted-foreground)">{event.detail}</span> : null}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-(--muted-foreground)">{format(event.at, "MMM d")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function statusOf(state: NodeState | undefined, node: TimelineNode, contradicted: boolean, t: number) {
  if (state === "future") return { text: `Not yet known on ${format(t, "MMM d")}`, tone: "text-(--muted-foreground) border-(--border-strong)" };
  if (state === "past") return { text: `${node.supersededById ? "Superseded" : "Closed"} ${format(new Date(node.validTo!), "MMM d")}`, tone: "text-(--muted-foreground) border-(--border-strong)" };
  if (contradicted) return { text: "Current · contradicted", tone: "text-(--status-error) border-(--status-error)" };
  return { text: "Current", tone: "text-(--status-online) border-(--status-online)" };
}

function FactDetail({ node, t, snap, chain, byId, onSelect, onJump }: Parameters<typeof TimelinePanel>[0] & { node: TimelineNode }) {
  const status = statusOf(snap.state.get(node.id), node, snap.contradicted.has(node.id), t);
  const validFrom = new Date(node.validFrom);
  const recorded = new Date(node.recordedAt);
  const lagDays = Math.round((recorded.getTime() - validFrom.getTime()) / DAY);
  const connections = snap.links.filter((l) => l.from === node.id || l.to === node.id);
  const rows: Array<[string, string, boolean]> = [
    ["Valid from", format(validFrom, "MMM d, yyyy"), true],
    ["Valid to", node.validTo ? format(new Date(node.validTo), "MMM d, yyyy") : "open", true],
    ["Recorded", `${format(recorded, "MMM d, yyyy")}${lagDays >= 1 ? ` (+${lagDays}d)` : ""}`, true],
    ["Scope", node.scope, true],
    ["Version", `v${node.version}`, true],
    ...(node.changedBy ? [["Changed by", node.changedBy, false] as [string, string, boolean]] : []),
  ];

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-2.5">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center gap-1.5 text-[12px] text-(--muted-foreground)"><Dot node={node} />{node.type}</span>
          <h2 className="font-display text-[19px] font-semibold leading-snug tracking-tight [overflow-wrap:anywhere]">{node.title}</h2>
        </div>
        <button
          type="button"
          onClick={() => onSelect(null)}
          aria-label="Close details"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-(--radius-md) border border-(--border) bg-(--field) text-(--muted-foreground) hover:text-(--foreground) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <span className={cn("self-start rounded-full border bg-(--field) px-2.5 py-0.5 text-[12px] font-semibold", status.tone)}>{status.text}</span>
      {node.summary ? <p className="text-[13.5px] leading-relaxed text-(--foreground)">{node.summary}</p> : null}

      <dl className="grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-2 text-[12.5px]">
        {rows.map(([label, value, mono]) => (
          <div key={label} className="contents">
            <dt className="text-(--muted-foreground)">{label}</dt>
            <dd className={cn("[overflow-wrap:anywhere]", mono && "font-mono text-[12px]")}>{value}</dd>
          </div>
        ))}
      </dl>

      {node.changeReason ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-[12px] font-normal text-(--muted-foreground)">Change reason</h3>
          <p className="text-[13.5px] leading-relaxed">{node.changeReason}</p>
        </div>
      ) : null}

      {chain.length > 1 ? (
        <div className="flex flex-col gap-1.5">
          <h3 className="text-[12px] font-normal text-(--muted-foreground)">Version history</h3>
          {chain.map((version, i) => (
            <button
              key={version.id}
              type="button"
              onClick={() => onSelect(version.id)}
              aria-current={version.id === node.id}
              className={cn(
                "flex items-center gap-2.5 rounded-(--radius-md) border border-(--border) px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-(--muted) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)",
                version.id === node.id && "border-(--border-strong) bg-(--field)",
              )}
            >
              <span className="w-6 font-mono text-[11px] text-(--muted-foreground)">v{i + 1}</span>
              <span className="min-w-0 flex-1 truncate">{version.title}</span>
              <span className="shrink-0 font-mono text-[11px] text-(--muted-foreground)">
                {format(new Date(version.validFrom), "MMM d")} → {version.validTo ? format(new Date(version.validTo), "MMM d") : "now"}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-0.5">
        <h3 className="mb-1 text-[12px] font-normal text-(--muted-foreground)">
          {connections.length ? `Connections on ${format(t, "MMM d")}` : `No connections on ${format(t, "MMM d")}`}
        </h3>
        {connections.map((link) => {
          const other = byId.get(link.from === node.id ? link.to : link.from);
          if (!other) return null;
          return (
            <button
              key={link.id}
              type="button"
              onClick={() => onSelect(other.id)}
              className="flex items-center gap-2 rounded-(--radius-sm) px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-(--muted) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)"
            >
              <span className={cn("w-[92px] shrink-0 font-mono text-[11px]", link.type === "contradicts" ? "text-(--status-error)" : "text-(--muted-foreground)")}>
                {link.type.replace(/_/g, " ")}
              </span>
              <Dot node={other} />
              <span className={cn("min-w-0 flex-1 truncate", !link.live && "text-(--muted-foreground)")}>{other.title}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => onJump(new Date(node.validFrom).getTime())}
        className="self-start rounded-(--radius-md) border border-(--border) bg-(--field) px-3 py-2 text-[12.5px] text-(--foreground) transition-colors hover:border-(--border-strong) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)"
      >
        Jump to valid from
      </button>
    </div>
  );
}

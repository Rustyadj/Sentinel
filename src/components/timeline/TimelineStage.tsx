"use client";

import { useRef } from "react";
import { clusterOf } from "@/lib/graph/semantics";
import {
  LAYOUT_SIZE,
  type Point,
  type Snapshot,
  type TimelineNode,
} from "@/lib/graph/timeline-model";
import { cn } from "@/lib/utils";

const RADIUS: Partial<Record<TimelineNode["type"], number>> = {
  Agent: 15,
  Project: 11,
  Workspace: 11,
  Person: 10,
  Organization: 10,
};
const radiusOf = (node: TimelineNode) => RADIUS[node.type] ?? 6.5;
const ALWAYS_LABELLED = new Set<TimelineNode["type"]>(["Agent", "Project", "Workspace", "Person"]);

export function nodeColor(node: Pick<TimelineNode, "type">) {
  return node.type === "Person" ? "var(--foreground)" : `var(--entity-${clusterOf(node.type)})`;
}

function initials(title: string) {
  return title.split(/[\s·-]+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
}

/**
 * The graph at one moment. Layout is fixed over the whole window (computed
 * once by layoutTimeline), so scrubbing only changes what is lit, dimmed,
 * ghosted or hidden — nothing moves unless the operator drags it.
 */
export function TimelineStage({
  snap,
  points,
  selectedId,
  focus,
  freshSince,
  startOf,
  onSelect,
  onMove,
}: {
  snap: Snapshot;
  points: Map<string, Point>;
  selectedId: string | null;
  /** Ids to keep lit; everything else dims. Null lights everything. */
  focus: Set<string> | null;
  /** Live nodes whose start is after this are marked new; null turns marking off. */
  freshSince: number | null;
  startOf: (node: TimelineNode) => number;
  onSelect: (id: string | null) => void;
  onMove: (id: string, point: Point) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: string; moved: boolean } | null>(null);

  const toSvg = (clientX: number, clientY: number): Point | null => {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (!svg || !matrix) return null;
    const p = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
    return {
      x: Math.min(LAYOUT_SIZE.width - 12, Math.max(12, p.x)),
      y: Math.min(LAYOUT_SIZE.height - 12, Math.max(12, p.y)),
    };
  };

  const dim = (ids: string[]) => focus !== null && !ids.every((id) => focus.has(id));
  const labelAll = snap.visible.length <= 40;

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${LAYOUT_SIZE.width} ${LAYOUT_SIZE.height}`}
      preserveAspectRatio="xMidYMid meet"
      className="h-full w-full touch-none select-none"
      role="group"
      aria-label={`Knowledge graph: ${snap.counts.live} facts valid, ${snap.counts.past} superseded or closed, ${snap.counts.links} links`}
      onPointerDown={(event) => { if (event.target === event.currentTarget) onSelect(null); }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        const point = toSvg(event.clientX, event.clientY);
        if (point) {
          drag.current.moved = true;
          onMove(drag.current.id, point);
        }
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
    >
      <g aria-hidden>
        {snap.links.map((link) => {
          const a = points.get(link.from);
          const b = points.get(link.to);
          if (!a || !b) return null;
          const hot = selectedId !== null && (link.from === selectedId || link.to === selectedId);
          const contradiction = link.type === "contradicts";
          const supersession = link.type === "supersedes";
          return (
            <line
              key={link.id}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              stroke={contradiction ? "var(--status-error)" : supersession ? "var(--muted-foreground)" : hot ? "var(--primary)" : "var(--border-strong)"}
              strokeWidth={contradiction || hot ? 1.75 : 1}
              strokeDasharray={contradiction ? "5 4" : supersession ? "4 4" : link.live ? undefined : "1.5 3"}
              opacity={(link.live || supersession ? 1 : 0.55) * (dim([link.from, link.to]) ? 0.15 : 1)}
              className="motion-safe:transition-opacity motion-safe:duration-200"
            />
          );
        })}
      </g>

      {snap.visible.map((node) => {
        const p = points.get(node.id);
        if (!p) return null;
        const r = radiusOf(node);
        const past = snap.state.get(node.id) === "past";
        const selected = node.id === selectedId;
        const contradicted = snap.contradicted.has(node.id);
        const fresh = freshSince !== null && !past && startOf(node) >= freshSince;
        const color = nodeColor(node);
        const hollow = past || node.type === "Project" || node.type === "Workspace";
        const showLabel = labelAll || selected || ALWAYS_LABELLED.has(node.type) || (focus?.has(node.id) ?? false);
        const ring = selected ? "var(--primary)" : contradicted ? "var(--status-error)" : fresh ? "var(--primary)" : null;
        const shapeProps = {
          fill: hollow ? "var(--panel)" : color,
          stroke: color,
          strokeWidth: hollow ? 2.25 : 0,
          strokeDasharray: past ? "3 2.5" : undefined,
        };

        return (
          <g
            key={node.id}
            transform={`translate(${p.x} ${p.y})`}
            opacity={(past ? 0.55 : 1) * (dim([node.id]) ? 0.22 : 1)}
            className="cursor-grab outline-none motion-safe:transition-opacity motion-safe:duration-200 active:cursor-grabbing [&:focus-visible>.focus]:opacity-100"
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            aria-label={`${node.type}: ${node.title}${past ? ", no longer valid" : ""}${contradicted ? ", contradicted" : ""}`}
            onPointerDown={(event) => {
              event.stopPropagation();
              (event.currentTarget.ownerSVGElement ?? event.currentTarget).setPointerCapture?.(event.pointerId);
              drag.current = { id: node.id, moved: false };
              onSelect(node.id);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelect(selected ? null : node.id);
              }
            }}
          >
            <circle className="focus opacity-0" r={r + 7} fill="none" stroke="var(--ring)" strokeWidth={2} />
            {ring ? <circle r={r + (selected ? 5.5 : 4)} fill="none" stroke={ring} strokeWidth={selected ? 2.5 : 1.5} /> : null}
            {node.type === "Decision" ? (
              <rect x={-r} y={-r} width={r * 2} height={r * 2} rx={1.5} transform="rotate(45)" {...shapeProps} />
            ) : node.type === "Task" ? (
              <rect x={-r} y={-r} width={r * 2} height={r * 2} rx={2.5} {...shapeProps} />
            ) : (
              <circle r={r} {...shapeProps} />
            )}
            {(node.type === "Agent" || node.type === "Person") && !past ? (
              <text textAnchor="middle" dy="0.35em" className="pointer-events-none fill-(--primary-foreground) font-mono text-[9.5px] font-medium">
                {initials(node.title)}
              </text>
            ) : null}
            {showLabel ? (
              <text
                y={r + 15}
                textAnchor="middle"
                className={cn(
                  "pointer-events-none fill-(--foreground) text-[11.5px] [paint-order:stroke] [stroke:var(--canvas)] [stroke-width:4px] [stroke-linejoin:round]",
                  (selected || node.type === "Agent") && "font-semibold",
                  past && "fill-(--muted-foreground) line-through",
                )}
              >
                {node.title.length > 34 ? `${node.title.slice(0, 32)}…` : node.title}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

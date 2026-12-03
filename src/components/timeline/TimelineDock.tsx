"use client";

import { format, formatDistanceStrict } from "date-fns";
import { Pause, Play } from "lucide-react";
import { cn } from "@/lib/utils";

export interface DockMarker {
  id: string;
  at: number;
  label: string;
}

const SCRUB_STEPS = 1000;

/**
 * The time ruler: replay, the moment being shown, weekly change density, and
 * decision markers that jump straight to the day a decision landed.
 */
export function TimelineDock({
  from,
  to,
  t,
  playing,
  buckets,
  markers,
  onScrub,
  onTogglePlay,
  onNow,
  onMarker,
}: {
  from: number;
  to: number;
  t: number;
  playing: boolean;
  buckets: number[];
  markers: DockMarker[];
  onScrub: (t: number) => void;
  onTogglePlay: () => void;
  onNow: () => void;
  onMarker: (marker: DockMarker) => void;
}) {
  const span = Math.max(1, to - from);
  const frac = (at: number) => Math.min(1, Math.max(0, (at - from) / span));
  const peak = Math.max(1, ...buckets);
  const live = to - t < 60_000;
  const months = monthTicks(from, to);

  return (
    <div className="flex shrink-0 flex-wrap items-end gap-x-5 gap-y-3 border-t border-(--border) bg-(--panel) px-4 pb-3.5 pt-3">
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={playing ? "Pause replay" : "Replay history"}
          className="inline-flex h-10 w-10 items-center justify-center rounded-(--radius-md) bg-(--primary) text-(--primary-foreground) transition-colors hover:bg-(--primary-soft) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring) focus-visible:ring-offset-2 focus-visible:ring-offset-(--panel)"
        >
          {playing ? <Pause className="h-4 w-4" fill="currentColor" /> : <Play className="h-4 w-4" fill="currentColor" />}
        </button>
        <div className="flex min-w-[132px] flex-col gap-0.5" aria-live="polite">
          <span className="font-mono text-[13.5px] font-medium text-(--foreground)">{format(t, "MMM d, yyyy")}</span>
          <span className="text-[11.5px] text-(--muted-foreground)">{live ? "Now" : `${formatDistanceStrict(t, to)} ago`}</span>
        </div>
        <button
          type="button"
          onClick={onNow}
          disabled={live}
          className="h-8 rounded-(--radius-md) border border-(--border) bg-(--field) px-3 text-[12.5px] text-(--foreground) transition-colors hover:border-(--border-strong) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring) disabled:cursor-default disabled:opacity-50"
        >
          Now
        </button>
      </div>

      <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-1">
        <div className="relative mx-[7px] h-4">
          {markers.map((marker) => (
            <button
              key={marker.id}
              type="button"
              onClick={() => onMarker(marker)}
              title={`${format(marker.at, "MMM d")} · ${marker.label}`}
              aria-label={`Jump to ${format(marker.at, "MMM d")}: ${marker.label}`}
              style={{ left: `${frac(marker.at) * 100}%` }}
              className={cn(
                "absolute top-1 h-2.5 w-2.5 -translate-x-1/2 rotate-45 rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--ring)",
                marker.at <= t ? "bg-(--entity-knowledge)" : "bg-(--border-strong)",
              )}
            />
          ))}
        </div>
        <div className="mx-[7px] flex h-8 items-end gap-[3px]" aria-hidden>
          {buckets.map((count, i) => {
            const bucketFrom = from + (i / buckets.length) * span;
            const bucketTo = from + ((i + 1) / buckets.length) * span;
            const current = t >= bucketFrom && t < bucketTo;
            return (
              <div
                key={i}
                title={`${count} change${count === 1 ? "" : "s"}`}
                style={{ height: `${count === 0 ? 2 : 4 + (count / peak) * 28}px` }}
                className={cn(
                  "flex-1 rounded-[2px]",
                  current ? "bg-(--primary)" : bucketFrom <= t ? "bg-(--primary)/40" : "bg-(--border)",
                )}
              />
            );
          })}
        </div>
        <input
          type="range"
          min={0}
          max={SCRUB_STEPS}
          step={1}
          value={Math.round(frac(t) * SCRUB_STEPS)}
          onChange={(event) => onScrub(from + (Number(event.target.value) / SCRUB_STEPS) * span)}
          aria-label="Point in time"
          aria-valuetext={format(t, "MMMM d, yyyy")}
          className="w-full accent-(--primary)"
        />
        <div className="relative mx-[7px] h-4 font-mono text-[11px] text-(--text-faint)" aria-hidden>
          {months.map((m) => (
            <span key={m.at} style={{ left: `${frac(m.at) * 100}%` }} className="absolute -translate-x-1/2">{m.label}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

function monthTicks(from: number, to: number) {
  const ticks: Array<{ at: number; label: string }> = [];
  const d = new Date(from);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() + 1);
  while (d.getTime() <= to) {
    ticks.push({ at: d.getTime(), label: format(d, "MMM") });
    d.setMonth(d.getMonth() + 1);
  }
  return ticks;
}

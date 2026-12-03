"use client";

import { useCallback, useEffect, useState } from "react";
import type { TimelineGraph } from "@/lib/graph/timeline-model";

export type TimelineLoad =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; graph: TimelineGraph };

/** The graph's history over the last `days`, fetched once per window. */
export function useTimelineGraph(days: number) {
  const [load, setLoad] = useState<TimelineLoad>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/graph/timeline?days=${days}`, { signal: controller.signal, cache: "no-store" });
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(body?.error ?? `The graph's history did not load (HTTP ${res.status}).`);
        setLoad({ status: "ready", graph: body as TimelineGraph });
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoad({ status: "error", message: error instanceof Error ? error.message : "The graph's history did not load." });
      }
    })();
    return () => controller.abort();
  }, [days, attempt]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  return { load, retry };
}

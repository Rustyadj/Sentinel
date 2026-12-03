import { describe, expect, it } from "vitest";
import {
  chainOf,
  changeEvents,
  histogram,
  layoutTimeline,
  LAYOUT_SIZE,
  neighbourhood,
  nodeState,
  snapshot,
  type TimelineEdge,
  type TimelineGraph,
  type TimelineNode,
} from "./timeline-model";

const D = (day: number) => new Date(Date.UTC(2026, 8, 1 + day)).toISOString();
const at = (day: number) => Date.UTC(2026, 8, 1 + day);

function node(id: string, type: TimelineNode["type"], from: number, extra: Partial<TimelineNode> = {}): TimelineNode {
  return {
    id, type, title: id, summary: null, scope: "project", projectId: null, workspaceId: null,
    version: 1, validFrom: D(from), validTo: null, recordedAt: D(from), supersededById: null,
    changeReason: null, changedBy: null, ...extra,
  };
}
function edge(id: string, from: string, to: string, type: string, start: number, end?: number): TimelineEdge {
  return { id, from, to, type, validFrom: D(start), validTo: end === undefined ? null : D(end), changeReason: null };
}

const graph: TimelineGraph = {
  from: D(0),
  to: D(90),
  truncated: false,
  nodes: [
    node("lisa", "Agent", 0),
    node("nathan", "Agent", 5),
    node("titan", "Project", 0),
    node("price-v1", "Memory", 0, { validTo: D(60), supersededById: "price-v2" }),
    node("price-v2", "Memory", 60, { version: 2, recordedAt: D(62), changeReason: "Supplier sheet changed" }),
    node("lead-3", "Memory", 50),
    node("lead-5", "Memory", 55, { recordedAt: D(59) }),
    node("walls", "Task", 40, { validTo: D(80), changeReason: "Completed" }),
  ],
  edges: [
    edge("e1", "lisa", "titan", "related_to", 0),
    edge("e2", "nathan", "titan", "related_to", 5),
    edge("e3", "price-v1", "titan", "references", 0, 60),
    edge("e4", "price-v2", "titan", "references", 60),
    edge("e5", "lead-3", "lead-5", "contradicts", 55),
    edge("e6", "walls", "nathan", "assigned_to", 40, 80),
  ],
};

describe("node state", () => {
  it("separates valid time from recorded time", () => {
    const lead5 = graph.nodes.find((n) => n.id === "lead-5")!;
    expect(nodeState(lead5, at(57), "valid")).toBe("live");
    expect(nodeState(lead5, at(57), "recorded")).toBe("future");
    expect(nodeState(lead5, at(59), "recorded")).toBe("live");
  });

  it("on the recorded axis, keeps a superseded fact until its successor was recorded", () => {
    const v1 = graph.nodes.find((n) => n.id === "price-v1")!;
    const lookup = (id: string) => graph.nodes.find((n) => n.id === id);
    expect(nodeState(v1, at(61), "recorded", lookup)).toBe("live");
    expect(nodeState(v1, at(62), "recorded", lookup)).toBe("past");
    const s61 = snapshot(graph, at(61), { axis: "recorded", history: false });
    expect(s61.visible.map((n) => n.id)).toContain("price-v1");
    expect(s61.visible.map((n) => n.id)).not.toContain("price-v2");
    const recorded = changeEvents(graph, "recorded").find((e) => e.kind === "superseded")!;
    expect(recorded.at).toBe(at(62));
  });

  it("closes a fact at validTo, exclusive", () => {
    const v1 = graph.nodes.find((n) => n.id === "price-v1")!;
    expect(nodeState(v1, at(59), "valid")).toBe("live");
    expect(nodeState(v1, at(60), "valid")).toBe("past");
  });
});

describe("snapshot", () => {
  it("hides superseded facts unless history is on, and links them to their successor", () => {
    const without = snapshot(graph, at(70), { axis: "valid", history: false });
    expect(without.visible.map((n) => n.id)).not.toContain("price-v1");
    expect(without.links.some((l) => l.type === "supersedes")).toBe(false);

    const withHistory = snapshot(graph, at(70), { axis: "valid", history: true });
    expect(withHistory.visible.map((n) => n.id)).toContain("price-v1");
    expect(withHistory.links).toContainEqual(expect.objectContaining({ from: "price-v1", to: "price-v2", type: "supersedes", live: false }));
    expect(withHistory.links.find((l) => l.id === "e3")?.live).toBe(false);
  });

  it("flags contradictions only while both sides hold", () => {
    expect(snapshot(graph, at(54), { axis: "valid", history: true }).contradicted.size).toBe(0);
    const s = snapshot(graph, at(56), { axis: "valid", history: true });
    expect([...s.contradicted].sort()).toEqual(["lead-3", "lead-5"]);
    expect(s.counts.contradictions).toBe(1);
  });

  it("counts what is live and what has passed", () => {
    const s = snapshot(graph, at(85), { axis: "valid", history: false });
    expect(s.counts.past).toBe(2);
    expect(s.counts.live).toBe(6);
    expect(s.links.every((l) => l.live)).toBe(true);
  });

  it("finds a node's neighbourhood at that moment", () => {
    const s = snapshot(graph, at(45), { axis: "valid", history: false });
    expect([...neighbourhood(s.links, "nathan")].sort()).toEqual(["nathan", "titan", "walls"]);
  });
});

describe("supersession chain", () => {
  it("returns the whole chain oldest first from any member", () => {
    expect(chainOf(graph, "price-v2").map((n) => n.id)).toEqual(["price-v1", "price-v2"]);
    expect(chainOf(graph, "price-v1").map((n) => n.id)).toEqual(["price-v1", "price-v2"]);
    expect(chainOf(graph, "lisa").map((n) => n.id)).toEqual(["lisa"]);
  });

  it("survives a cycle in bad data", () => {
    const loop: TimelineGraph = { ...graph, nodes: [node("a", "Memory", 0, { supersededById: "b" }), node("b", "Memory", 1, { supersededById: "a" })], edges: [] };
    expect(chainOf(loop, "a").length).toBeLessThanOrEqual(2);
  });
});

describe("layout", () => {
  const points = layoutTimeline(graph);
  const center = { x: LAYOUT_SIZE.width / 2, y: LAYOUT_SIZE.height / 2 };
  const dist = (id: string) => Math.hypot(points.get(id)!.x - center.x, (points.get(id)!.y - center.y) * 1.4);

  it("is deterministic and places every node inside the stage", () => {
    expect(layoutTimeline(graph)).toEqual(points);
    for (const p of points.values()) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(LAYOUT_SIZE.width);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(LAYOUT_SIZE.height);
    }
  });

  it("puts agents nearest the centre and knowledge furthest out", () => {
    expect(dist("lisa")).toBeLessThan(dist("titan"));
    expect(dist("titan")).toBeLessThan(dist("lead-3"));
  });

  it("seats a successor beside its predecessor", () => {
    const a = points.get("price-v1")!;
    const b = points.get("price-v2")!;
    const angle = (p: { x: number; y: number }) => Math.atan2(p.y - center.y, p.x - center.x);
    expect(Math.abs(angle(a) - angle(b))).toBeLessThan(0.01);
  });
});

describe("long supersession chains", () => {
  it("gives every version its own seat", () => {
    const versions = Array.from({ length: 6 }, (_, i) =>
      node(`note-v${i + 1}`, "Note", i * 10, i < 5 ? { validTo: D(i * 10 + 10), supersededById: `note-v${i + 2}` } : {}));
    const points = layoutTimeline({ ...graph, nodes: versions, edges: [] });
    const seats = new Set([...points.values()].map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`));
    expect(seats.size).toBe(6);
  });
});

describe("change events", () => {
  const events = changeEvents(graph, "valid");

  it("reports a supersession once, on the successor", () => {
    expect(events.filter((e) => e.nodeId === "price-v2").map((e) => e.kind)).toEqual(["superseded"]);
    expect(events.find((e) => e.kind === "superseded")?.detail).toBe("Supplier sheet changed");
  });

  it("includes closures and contradictions, newest first", () => {
    expect(events.some((e) => e.kind === "closed" && e.nodeId === "walls")).toBe(true);
    expect(events.some((e) => e.kind === "contradiction")).toBe(true);
    for (let i = 1; i < events.length; i += 1) expect(events[i - 1].at).toBeGreaterThanOrEqual(events[i].at);
  });

  it("buckets events across the window", () => {
    const counts = histogram(events, at(0), at(90), 9);
    expect(counts).toHaveLength(9);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(events.length);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TimelineGraph, TimelineNode } from "@/lib/graph/timeline-model";
import { TemporalGraphSurface } from "./TemporalGraphSurface";

vi.mock("@/components/shell/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const DAY = 86_400_000;
const to = Date.UTC(2026, 11, 2);
const from = to - 90 * DAY;
const iso = (daysAgo: number) => new Date(to - daysAgo * DAY).toISOString();
const node = (id: string, title: string, type: TimelineNode["type"], daysAgo: number, extra: Partial<TimelineNode> = {}): TimelineNode => ({
  id, title, type, summary: null, scope: "project", projectId: null, workspaceId: null, version: 1,
  validFrom: iso(daysAgo), validTo: null, recordedAt: iso(daysAgo), supersededById: null, changeReason: null, changedBy: null, ...extra,
});

const graph: TimelineGraph = {
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
  truncated: false,
  nodes: [
    node("lisa", "Hermes Lisa", "Agent", 85),
    node("titan", "Titan ICF", "Project", 85),
    node("v1", "Block pricing v1", "Memory", 85, { validTo: iso(30), supersededById: "v2" }),
    node("v2", "Block pricing v2", "Memory", 30, { version: 2, changeReason: "Supplier sheet changed" }),
    node("lead3", "Lead time 3 weeks", "Memory", 20),
    node("lead5", "Lead time 5 weeks", "Memory", 15),
  ],
  edges: [
    { id: "e1", from: "lisa", to: "titan", type: "related_to", validFrom: iso(85), validTo: null, changeReason: null },
    { id: "e2", from: "lead3", to: "lead5", type: "contradicts", validFrom: iso(15), validTo: null, changeReason: null },
  ],
};

afterEach(() => vi.unstubAllGlobals());

function serve(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("TemporalGraphSurface", () => {
  it("draws the graph now, with the contradiction counted", async () => {
    serve(graph);
    render(<TemporalGraphSurface />);
    expect(await screen.findByText(/5 facts valid/)).toBeInTheDocument();
    expect(screen.getByText(/1 contradiction/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Memory: Lead time 5 weeks, contradicted/ })).toBeInTheDocument();
  });

  it("opens a fact's history and walks its supersession chain", async () => {
    serve(graph);
    render(<TemporalGraphSurface />);
    const v2 = await screen.findByRole("button", { name: /^Memory: Block pricing v2$/ });
    fireEvent.pointerDown(v2);
    expect(screen.getByRole("heading", { name: "Block pricing v2" })).toBeInTheDocument();
    expect(screen.getByText("Supplier sheet changed")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /v1\s*Block pricing v1/ }));
    expect(screen.getByRole("heading", { name: "Block pricing v1" })).toBeInTheDocument();
    expect(screen.getByText(/^Superseded [A-Z][a-z]{2} \d+$/)).toBeInTheDocument();
  });

  it("scrubbing back hides facts that did not exist yet", async () => {
    serve(graph);
    render(<TemporalGraphSurface />);
    await screen.findByText(/5 facts valid/);
    fireEvent.change(screen.getByRole("slider", { name: "Point in time" }), { target: { value: "500" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Lead time 5 weeks/ })).not.toBeInTheDocument());
    expect(screen.getByText(/3 facts valid/)).toBeInTheDocument();
  });

  it("keeps a jump to an older fact inside the loaded window", async () => {
    serve({ ...graph, nodes: [...graph.nodes, node("old", "Founding decision", "Decision", 400)] });
    render(<TemporalGraphSurface />);
    fireEvent.pointerDown(await screen.findByRole("button", { name: /^Decision: Founding decision$/ }));
    await userEvent.click(screen.getByRole("button", { name: "Jump to valid from" }));
    expect(screen.getByRole("slider", { name: "Point in time" })).toHaveValue("0");
    expect(screen.getByRole("slider", { name: "Point in time" })).toHaveAttribute("aria-valuetext", expect.stringContaining("2026"));
  });

  it("says what failed and retries in place", async () => {
    const fetchMock = serve({ error: "Unauthorized" }, 401);
    render(<TemporalGraphSurface />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unauthorized");
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(graph), { status: 200 }));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/5 facts valid/)).toBeInTheDocument();
  });

  it("shows an honest empty state", async () => {
    serve({ ...graph, nodes: [], edges: [] });
    render(<TemporalGraphSurface />);
    expect(await screen.findByText("No knowledge recorded in the last 90 days")).toBeInTheDocument();
  });
});

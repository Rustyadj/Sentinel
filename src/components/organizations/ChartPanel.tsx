"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Background, BackgroundVariant, Controls, Handle, MarkerType, Position, ReactFlow, useEdgesState, useNodesState,
  type Connection, type Edge, type Node, type NodeProps, type NodeTypes,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Bot, FolderKanban, Users, UserRound } from "lucide-react";
import { Field, Notice, PrimaryButton, QuietButton, fieldClass } from "@/components/people/ui";
import { cn } from "@/lib/utils";
import { api, useResource } from "./shared";

interface ChartNodeDto { id: string; type: "user" | "agent" | "unit" | "project"; label: string; sublabel: string | null; position: { x: number; y: number } | null; data: Record<string, unknown> }
interface ChartEdgeDto { id: string; source: string; target: string; kind: string; editable: boolean }
interface ChartDto { canEdit: boolean; nodes: ChartNodeDto[]; edges: ChartEdgeDto[] }
type NodeData = { label: string; sublabel: string | null; kind: ChartNodeDto["type"]; editable: boolean };
type FlowNode = Node<NodeData>;

const LOOK: Record<ChartNodeDto["type"], { color: string; icon: typeof Bot; row: number; noun: string }> = {
  unit: { color: "var(--foreground)", icon: Users, row: 0, noun: "Unit" },
  user: { color: "var(--primary)", icon: UserRound, row: 1, noun: "Member" },
  agent: { color: "var(--entity-agent)", icon: Bot, row: 2, noun: "Agent" },
  project: { color: "var(--status-busy)", icon: FolderKanban, row: 3, noun: "Project" },
};
const EDGE_COPY: Record<string, string> = {
  reports_to: "reports to", collaborates_with: "collaborates with", assigned_to: "assigned to", member_of: "", represents: "represents", owns: "", parent_unit: "",
};
const RELATIONS = [
  { value: "reports_to", label: "Reports to" },
  { value: "collaborates_with", label: "Collaborates with" },
  { value: "assigned_to", label: "Assigned to" },
];

function ChartNode({ data, selected }: NodeProps<FlowNode>) {
  const look = LOOK[data.kind];
  const Icon = look.icon;
  return (
    <div
      className={cn(
        "min-w-[168px] max-w-[220px] border bg-(--panel) px-3 py-2 text-(--foreground)",
        data.kind === "unit" ? "rounded-(--radius-lg) border-2" : "rounded-(--radius-md)",
        selected ? "ring-2 ring-(--ring)" : "",
      )}
      style={{ borderColor: data.kind === "unit" ? "var(--border-strong)" : look.color }}
    >
      <Handle type="target" position={Position.Top} className="!h-2 !w-2 !border-0" style={{ background: look.color }} isConnectable={data.editable} />
      <div className="flex items-center gap-2">
        <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full" style={{ background: `color-mix(in srgb, ${look.color} 14%, transparent)`, color: look.color }}>
          <Icon className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-semibold">{data.label}</span>
          {data.sublabel ? <span className="block truncate text-[11.5px] capitalize text-(--muted-foreground)">{data.sublabel}</span> : null}
        </span>
      </div>
      <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !border-0" style={{ background: look.color }} isConnectable={data.editable} />
    </div>
  );
}
const nodeTypes: NodeTypes = { chart: ChartNode };

function toFlow(chart: ChartDto): { nodes: FlowNode[]; edges: Edge[] } {
  const counters = [0, 0, 0, 0];
  const nodes = chart.nodes.map((n): FlowNode => {
    const row = LOOK[n.type].row;
    const fallback = { x: counters[row]++ * 230, y: row * 170 };
    return { id: n.id, type: "chart", position: n.position ?? fallback, data: { label: n.label, sublabel: n.sublabel, kind: n.type, editable: chart.canEdit }, draggable: chart.canEdit };
  });
  const edges = chart.edges.map((e): Edge => ({
    id: e.id, source: e.source, target: e.target, label: EDGE_COPY[e.kind] || undefined, deletable: chart.canEdit && e.editable,
    type: "smoothstep", markerEnd: e.kind === "member_of" || e.kind === "parent_unit" ? undefined : { type: MarkerType.ArrowClosed },
    style: { stroke: e.kind === "represents" ? "var(--entity-agent)" : "var(--border-strong)", strokeWidth: e.kind === "represents" ? 2 : 1.25, strokeDasharray: e.kind === "owns" || e.kind === "assigned_to" ? "4 4" : undefined },
    labelStyle: { fontSize: 11, fill: "var(--muted-foreground)" }, labelBgStyle: { fill: "var(--panel)" },
  }));
  return { nodes, edges };
}

/**
 * The organization chart. Members, agents, board seats and board projects
 * come from the database; owners and admins arrange it, add departments and
 * teams, place people and agents in them, and draw relationships.
 */
export function ChartPanel({ orgId }: { orgId: string }) {
  const url = `/api/organizations/${orgId}/chart`;
  const chart = useResource<ChartDto>(url);
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [relation, setRelation] = useState("reports_to");
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const canEdit = Boolean(chart.data?.canEdit);

  useEffect(() => {
    if (!chart.data) return;
    const flow = toFlow(chart.data);
    setNodes(flow.nodes);
    setEdges(flow.edges);
  }, [chart.data, setNodes, setEdges]);

  const change = useCallback(async (body: unknown) => {
    setError("");
    try {
      const next = await api<ChartDto>(url, { method: "POST", json: body }, "The chart was not changed.");
      const flow = toFlow(next);
      setNodes(flow.nodes);
      setEdges(flow.edges);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The chart was not changed.");
      void chart.reload();
    }
  }, [url, setNodes, setEdges, chart]);

  const connect = useCallback((c: Connection) => {
    if (!c.source || !c.target) return;
    // From a unit onto a person or agent places them in it; anything else draws the chosen relationship.
    if (c.source.startsWith("unit:") && /^(user|agent):/.test(c.target)) void change({ op: "place", unitId: c.source.slice(5), entity: c.target });
    else void change({ op: "relate", from: c.source, to: c.target, kind: relation });
  }, [change, relation]);

  const removeEdges = useCallback((removed: Edge[]) => {
    for (const edge of removed) {
      if (edge.id.startsWith("rel:")) void change({ op: "unrelate", relationId: edge.id.slice(4) });
      else if (edge.id.startsWith("member:")) void change({ op: "unplace", unitId: edge.source.slice(5), entity: edge.target });
    }
  }, [change]);

  const selectedUnit = useMemo(() => chart.data?.nodes.find((n) => n.id === selected && n.type === "unit") ?? null, [chart.data, selected]);

  return (
    <div className="space-y-4">
      {canEdit ? <UnitForm units={chart.data?.nodes.filter((n) => n.type === "unit") ?? []} onCreate={(body) => change({ op: "create_unit", ...body })} /> : null}
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3 text-[13px] text-(--muted-foreground)">
          <label className="flex items-center gap-2">
            Connecting two things means
            <select className={`${fieldClass} h-8 w-auto`} value={relation} onChange={(e) => setRelation(e.target.value)}>
              {RELATIONS.map((r) => <option key={r.value} value={r.value}>{r.label.toLowerCase()}</option>)}
            </select>
          </label>
          <span>Drag from a unit onto a person or agent to place them in it. Select a drawn line and press Delete to remove it.</span>
        </div>
      ) : <p className="text-[13px] text-(--muted-foreground)">Owners and admins arrange the chart. Board seats and projects appear on their own.</p>}
      {error || chart.error ? <Notice>{error || chart.error}</Notice> : null}

      <div className="relative h-[620px] overflow-hidden rounded-(--radius-lg) border border-(--border) bg-(--canvas)">
        <ReactFlow
          nodes={nodes} edges={edges} nodeTypes={nodeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={connect} onEdgesDelete={removeEdges}
          onNodeDragStop={(_, node, dragged) => {
            const moved = Object.fromEntries((dragged.length ? dragged : [node]).map((n) => [n.id, n.position]));
            void change({ op: "layout", positions: moved });
          }}
          onNodeClick={(_, node) => setSelected(node.id)} onPaneClick={() => setSelected(null)}
          nodesConnectable={canEdit} nodesDraggable={canEdit} elementsSelectable
          deleteKeyCode={canEdit ? ["Backspace", "Delete"] : null}
          fitView fitViewOptions={{ padding: 0.2 }} minZoom={0.25} maxZoom={1.6} snapToGrid snapGrid={[10, 10]}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--border-strong)" />
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
        {chart.data && chart.data.nodes.length === 0 ? <p className="absolute inset-0 flex items-center justify-center text-[13.5px] text-(--muted-foreground)">Nothing on the chart yet.</p> : null}
        {canEdit && selectedUnit ? <UnitInspector key={selectedUnit.id} unit={selectedUnit} onChange={change} onClose={() => setSelected(null)} /> : null}
      </div>
      <Legend />
    </div>
  );
}

function Legend() {
  return (
    <ul className="flex flex-wrap gap-4 text-[12.5px] text-(--muted-foreground)">
      {(Object.keys(LOOK) as Array<keyof typeof LOOK>).map((k) => (
        <li key={k} className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-2.5 rounded-full" style={{ background: LOOK[k].color }} />{LOOK[k].noun}</li>
      ))}
      <li className="flex items-center gap-1.5"><span aria-hidden className="h-0.5 w-5 bg-(--entity-agent)" />Board representative</li>
    </ul>
  );
}

function UnitForm({ units, onCreate }: { units: ChartNodeDto[]; onCreate: (body: { name: string; kind: string; parentId: string | null }) => Promise<void> }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("department");
  const [parentId, setParentId] = useState("");
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void onCreate({ name, kind, parentId: parentId || null }).then(() => setName("")); }}
      className="flex flex-wrap items-end gap-3 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-3"
    >
      <Field label="New unit" className="min-w-[200px] flex-1"><input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Estimating" /></Field>
      <Field label="Kind">
        <select className={fieldClass} value={kind} onChange={(e) => setKind(e.target.value)}><option value="department">Department</option><option value="team">Team</option></select>
      </Field>
      <Field label="Inside">
        <select className={fieldClass} value={parentId} onChange={(e) => setParentId(e.target.value)}>
          <option value="">Top level</option>
          {units.map((u) => <option key={u.id} value={u.id.slice(5)}>{u.label}</option>)}
        </select>
      </Field>
      <PrimaryButton type="submit" disabled={name.trim().length < 2}>Add unit</PrimaryButton>
    </form>
  );
}

function UnitInspector({ unit, onChange, onClose }: { unit: ChartNodeDto; onChange: (body: unknown) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(unit.label);
  const [description, setDescription] = useState(String(unit.data.description ?? ""));
  const unitId = unit.id.slice(5);
  return (
    <div className="absolute right-3 top-3 z-10 w-[280px] space-y-3 rounded-(--radius-lg) border border-(--border) bg-(--panel) p-4">
      <h4 className="text-[14px] font-semibold">{unit.sublabel}: {unit.label}</h4>
      <Field label="Name"><input className={fieldClass} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></Field>
      <Field label="Responsibilities"><input className={fieldClass} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="Takeoffs, quotes, bid reviews" /></Field>
      <div className="flex flex-wrap gap-2">
        <PrimaryButton className="h-9 px-4" onClick={() => void onChange({ op: "update_unit", unitId, name, description })}>Save</PrimaryButton>
        <QuietButton danger onClick={() => void onChange({ op: "delete_unit", unitId }).then(onClose)}>Delete unit</QuietButton>
        <QuietButton onClick={onClose}>Close</QuietButton>
      </div>
    </div>
  );
}

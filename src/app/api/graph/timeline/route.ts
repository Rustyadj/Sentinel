import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { getReadableProjectIds } from "@/lib/knowledge/access";
import {
  listKnowledgeEdgesInWindow,
  listKnowledgeObjectsInWindow,
} from "@/lib/neural-engine/temporal-service";
import type { TimelineGraph } from "@/lib/graph/timeline-model";

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const OBJECT_LIMIT = 600;

/**
 * GET /api/graph/timeline?days=90&projectId=&workspaceId=
 *
 * The knowledge graph's full history over a window: every object and edge
 * whose [validFrom, validTo) overlaps it, superseded rows included, with the
 * bitemporal fields the timeline needs. One response serves every point on
 * the scrubber, so scrubbing never round-trips.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const daysParam = Number(searchParams.get("days") ?? DEFAULT_DAYS);
  if (!Number.isFinite(daysParam) || daysParam < 1) {
    return NextResponse.json({ error: "`days` must be a positive number" }, { status: 400 });
  }
  const days = Math.min(MAX_DAYS, Math.floor(daysParam));
  const projectId = searchParams.get("projectId") ?? undefined;
  const workspaceId = searchParams.get("workspaceId") ?? undefined;

  const to = new Date();
  const from = new Date(to.getTime() - days * DAY_MS);

  try {
    const user = await requireUser();
    const readableProjectIds = await getReadableProjectIds(user.id);
    if (projectId && !readableProjectIds.includes(projectId)) {
      throw new Error("Project not found");
    }

    const objects = await listKnowledgeObjectsInWindow(
      from,
      to,
      { userId: user.id, readableProjectIds },
      { projectId, workspaceId },
      OBJECT_LIMIT,
    );
    const edges = await listKnowledgeEdgesInWindow(from, to, objects.map((o) => o.id));

    const body: TimelineGraph = {
      from: from.toISOString(),
      to: to.toISOString(),
      truncated: objects.length >= OBJECT_LIMIT,
      nodes: objects.map((o) => ({
        id: o.id,
        type: o.type as TimelineGraph["nodes"][number]["type"],
        title: o.title,
        summary: o.summary,
        scope: o.scope,
        projectId: o.projectId,
        workspaceId: o.workspaceId,
        version: o.version,
        validFrom: o.validFrom.toISOString(),
        validTo: o.validTo?.toISOString() ?? null,
        recordedAt: o.createdAt.toISOString(),
        supersededById: o.supersededByObjectId,
        changeReason: o.changeReason,
        changedBy: o.changedBy,
      })),
      edges: edges.map((e) => ({
        id: e.id,
        from: e.fromObjectId,
        to: e.toObjectId,
        type: e.type,
        validFrom: e.validFrom.toISOString(),
        validTo: e.validTo?.toISOString() ?? null,
        changeReason: e.changeReason,
      })),
    };
    return NextResponse.json(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Timeline query failed";
    const status = message === "Unauthorized" ? 401 : message.includes("not found") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}

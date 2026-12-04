// Knowledge Engine — canonical entity → graph sync
//
// Task and Workflow rows are canonical, single-owner-at-creation-time
// entities: exactly one KnowledgeObject node should represent a given task
// or workflow, no matter who edits it afterward. createKnowledgeObject()'s
// upsert key deliberately includes userId (src/lib/knowledge/objects.ts) —
// right for user-owned bridge rows like extracted memories, where the same
// source can legitimately produce a distinct node per viewer, but wrong here:
// keying on userId would mint a second graph node the first time a different
// teammate edits the same task. This looks the row up by (sourceType,
// sourceId) alone instead — same idempotent lookup
// getOrCreateKnowledgeObjectForSource (neural-engine/knowledge-bridge.ts)
// uses — but also updates the existing row on every call, so status/title
// changes stay reflected instead of only being captured once at creation.

import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import type { KnowledgeObjectType, KnowledgeScope } from "./types";

function toJson(value: Record<string, unknown>): Prisma.InputJsonValue {
  return value as unknown as Prisma.InputJsonValue;
}

interface EntitySyncParams {
  type: KnowledgeObjectType;
  title: string;
  summary?: string | null;
  sourceType: string;
  sourceId: string;
  scope: KnowledgeScope;
  workspaceId?: string | null;
  projectId?: string | null;
  metadata?: Record<string, unknown>;
  /** Only applied when creating a new node — an existing node's owner never changes on update. */
  ownerUserId?: string | null;
}

export async function syncEntityToGraph(params: EntitySyncParams): Promise<string> {
  return db.$transaction(async (tx) => {
    // Global nodes have no userId, so the compound unique index permits
    // multiple rows. Serialize lookup and creation for the canonical source.
    const source = JSON.stringify(["graph-entity", params.sourceType, params.sourceId]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${source}, 0))`;

    const existing = await tx.knowledgeObject.findFirst({
      where: { sourceType: params.sourceType, sourceId: params.sourceId },
      select: { id: true },
    });

    if (existing) {
      const updated = await tx.knowledgeObject.update({
        where: { id: existing.id },
        data: {
          title: params.title,
          summary: params.summary ?? null,
          scope: params.scope,
          workspaceId: params.workspaceId ?? null,
          projectId: params.projectId ?? null,
          metadata: toJson(params.metadata ?? {}),
        },
      });
      return updated.id;
    }

    const created = await tx.knowledgeObject.create({
      data: {
        type: params.type,
        title: params.title,
        summary: params.summary ?? null,
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        scope: params.scope,
        workspaceId: params.workspaceId ?? null,
        projectId: params.projectId ?? null,
        userId: params.ownerUserId ?? null,
        metadata: toJson(params.metadata ?? {}),
      },
    });
    return created.id;
  }, { isolationLevel: "ReadCommitted" });
}

/** Delete-cascades to any edges this entity's node participated in (KnowledgeEdge is onDelete: Cascade). */
export async function removeEntityFromGraph(sourceType: string, sourceId: string): Promise<void> {
  await db.knowledgeObject.deleteMany({ where: { sourceType, sourceId } });
}

export interface TaskGraphInput {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  workspaceId: string | null;
  projectId: string | null;
  tags: string[];
}

export async function syncTaskToGraph(task: TaskGraphInput, actingUserId: string): Promise<string> {
  return syncEntityToGraph({
    type: "Task" as KnowledgeObjectType,
    title: task.title,
    summary: task.description,
    sourceType: "task",
    sourceId: task.id,
    scope: task.projectId ? "project" : task.workspaceId ? "workspace" : "global",
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    ownerUserId: actingUserId,
    metadata: { status: task.status, priority: task.priority, tags: task.tags },
  });
}

export interface MemoryGraphInput {
  id: string;
  content: string;
  scope: string;
  owner: string;
  source: string;
  tags: string[];
  projectId: string | null;
  archived?: boolean;
}

/**
 * Bridges a plain Memory row (the pgvector-backed one behind /memory and
 * /api/memories — not a Learning Core entity) into the same canonical
 * graph Task/Decision/Agent already land in. Without this, durable memory
 * was invisible to the graph: creating a memory left no trace an operator
 * or agent could navigate to from anywhere else in Sentinel.
 *
 * The node belongs to the memory's OWNER, not to whoever happens to be editing:
 * a project member patching a teammate's memory must not mint a node that the
 * teammate's user-scoped graph can no longer see, or that the editor now owns.
 * Returns the node id, or null when the memory is archived and has no node.
 */
export async function syncMemoryToGraph(memory: MemoryGraphInput): Promise<string | null> {
  // An archived memory is out of circulation everywhere else; it must not stay navigable from the graph.
  if (memory.archived) {
    await removeEntityFromGraph("memory", memory.id);
    return null;
  }
  return syncEntityToGraph({
    type: "Memory" as KnowledgeObjectType,
    title: memory.content.length > 140 ? `${memory.content.slice(0, 137)}...` : memory.content,
    sourceType: "memory",
    sourceId: memory.id,
    scope: (memory.scope === "project" && memory.projectId ? "project" : "user") as KnowledgeScope,
    projectId: memory.scope === "project" ? memory.projectId : null,
    ownerUserId: memory.owner,
    metadata: { source: memory.source, tags: memory.tags },
  });
}

export interface WorkflowGraphInput {
  id: string;
  name: string;
  description: string | null;
  status: string;
  projectId: string | null;
  userId: string | null;
}

export async function syncWorkflowToGraph(workflow: WorkflowGraphInput): Promise<string> {
  return syncEntityToGraph({
    type: "Workflow" as KnowledgeObjectType,
    title: workflow.name,
    summary: workflow.description,
    sourceType: "workflow",
    sourceId: workflow.id,
    scope: workflow.projectId ? "project" : "global",
    projectId: workflow.projectId,
    ownerUserId: workflow.userId,
    metadata: { status: workflow.status },
  });
}

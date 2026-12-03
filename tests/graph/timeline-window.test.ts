// The Graph timeline reads /api/graph/timeline. Unlike the Orrery's current
// view, it must include history — superseded objects and closed edges whose
// window overlaps the range — while keeping the same scope: the caller's own
// objects plus readable projects, nothing else.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  listKnowledgeEdgesInWindow,
  listKnowledgeObjectsInWindow,
} from "@/lib/neural-engine/temporal-service";

const P = `tw-${Date.now().toString(36)}`;
const DAY = 86_400_000;
const now = Date.now();
const ago = (days: number) => new Date(now - days * DAY);
const u = { me: `${P}-me`, other: `${P}-other`, owner: `${P}-owner` };
const project = `${P}-project`;
const obj = (id: string, over: Record<string, unknown> = {}) => ({
  id: `${P}-${id}`, type: "Memory", title: id, sourceType: "test", sourceId: `${P}-${id}`,
  scope: "user", userId: u.me, validFrom: ago(20), ...over,
});

beforeAll(async () => {
  for (const id of Object.values(u)) await db.user.create({ data: { id, email: `${id}@sentinel.test`, name: id } });
  await db.project.create({ data: { id: project, name: "TW", userId: u.owner } });
  await db.knowledgeObject.createMany({ data: [
    obj("current"),
    obj("superseded-in-window", { validFrom: ago(40), validTo: ago(10), supersededByObjectId: `${P}-current` }),
    obj("closed-before-window", { validFrom: ago(200), validTo: ago(120) }),
    obj("theirs", { userId: u.other }),
    obj("readable-project", { userId: u.owner, scope: "project", projectId: project }),
  ] as never });
  await db.knowledgeEdge.createMany({ data: [
    { id: `${P}-e-live`, fromObjectId: `${P}-current`, toObjectId: `${P}-superseded-in-window`, type: "related_to", validFrom: ago(15) },
    { id: `${P}-e-closed`, fromObjectId: `${P}-superseded-in-window`, toObjectId: `${P}-current`, type: "references", validFrom: ago(30), validTo: ago(10) },
    { id: `${P}-e-foreign`, fromObjectId: `${P}-current`, toObjectId: `${P}-theirs`, type: "related_to", validFrom: ago(15) },
  ] });
});
afterAll(async () => {
  await db.knowledgeObject.deleteMany({ where: { id: { startsWith: P } } });
  await db.project.deleteMany({ where: { id: project } });
  await db.user.deleteMany({ where: { id: { in: Object.values(u) } } });
});

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).filter((id) => id.startsWith(P)).sort();

describe("timeline window", () => {
  it("includes superseded rows that overlap the window and drops ones that ended before it", async () => {
    const rows = await listKnowledgeObjectsInWindow(ago(90), new Date(now), { userId: u.me, readableProjectIds: [] });
    expect(ids(rows)).toEqual([`${P}-current`, `${P}-superseded-in-window`]);
  });

  it("adds readable projects and never another user's objects", async () => {
    const rows = await listKnowledgeObjectsInWindow(ago(90), new Date(now), { userId: u.me, readableProjectIds: [project] });
    expect(ids(rows)).toContain(`${P}-readable-project`);
    expect(ids(rows)).not.toContain(`${P}-theirs`);
  });

  it("returns closed edges inside the node set, and no edge into a foreign object", async () => {
    const rows = await listKnowledgeObjectsInWindow(ago(90), new Date(now), { userId: u.me, readableProjectIds: [] });
    const edges = await listKnowledgeEdgesInWindow(ago(90), new Date(now), rows.map((r) => r.id));
    expect(ids(edges)).toEqual([`${P}-e-closed`, `${P}-e-live`]);
  });
});

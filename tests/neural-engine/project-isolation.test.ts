import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { appendSessionMemory, retrieveContext } from "@/lib/knowledge/retrieval";
import { makeProject, makeUser } from "./db-setup";

afterAll(async () => {
  await db.$disconnect();
});

describe("project isolation (existing src/lib/knowledge/retrieval.ts, verified under Phase A)", () => {
  it("never returns another project's project-scoped memories, notes, or decisions", async () => {
    const user = await makeUser();
    const projectA = await makeProject(user.id, "Project A");
    const projectB = await makeProject(user.id, "Project B");

    await db.memory.create({
      data: {
        type: "fact",
        scope: "project",
        owner: user.id,
        content: "Project A secret",
        source: "test",
        projectId: projectA.id,
      },
    });
    await db.memory.create({
      data: {
        type: "fact",
        scope: "project",
        owner: user.id,
        content: "Project B secret",
        source: "test",
        projectId: projectB.id,
      },
    });
    await db.obsidianNote.create({
      data: { title: "A note", content: "A content", projectId: projectA.id },
    });
    await db.obsidianNote.create({
      data: { title: "B note", content: "B content", projectId: projectB.id },
    });
    await db.decision.create({
      data: {
        title: "A decision",
        summary: "A summary",
        status: "approved",
        createdBy: user.id,
        projectId: projectA.id,
      },
    });
    await db.decision.create({
      data: {
        title: "B decision",
        summary: "B summary",
        status: "approved",
        createdBy: user.id,
        projectId: projectB.id,
      },
    });

    const resultForA = await retrieveContext({ userId: user.id, projectId: projectA.id, maxItems: 100 });

    expect(resultForA.memories.some((m) => m.content === "Project A secret")).toBe(true);
    expect(resultForA.memories.some((m) => m.content === "Project B secret")).toBe(false);

    expect(resultForA.notes.some((n) => n.title === "A note")).toBe(true);
    expect(resultForA.notes.some((n) => n.title === "B note")).toBe(false);

    expect(resultForA.decisions.some((d) => d.title === "A decision")).toBe(true);
    expect(resultForA.decisions.some((d) => d.title === "B decision")).toBe(false);
  });
  it("checks project and session access when retrieving context for a user", async () => {
    const owner = await makeUser();
    const reader = await makeUser();
    const project = await makeProject(owner.id, "Shared context");
    const room = await db.chatRoom.create({
      data: { name: "Project room", userId: owner.id, projectId: project.id, agentIds: [] },
    });
    await db.obsidianNote.create({
      data: { title: "Project note", content: "Shared project context", projectId: project.id },
    });
    await db.decision.create({
      data: { title: "Project decision", summary: "An approved decision", status: "approved", createdBy: owner.id, projectId: project.id },
    });
    await appendSessionMemory(room.id, [{ role: "assistant", content: "Project room history" }]);

    const projectContext = { userId: reader.id, projectId: project.id };
    const roomContext = { userId: reader.id, roomId: room.id };
    const empty = { memories: [], notes: [], decisions: [], totalItems: 0 };
    expect(await retrieveContext(projectContext)).toEqual(empty);
    expect(await retrieveContext(roomContext)).toEqual(empty);

    const membership = await db.projectMember.create({
      data: { userId: reader.id, projectId: project.id, role: "viewer" },
    });
    expect(await retrieveContext({ ...projectContext, ...roomContext })).toMatchObject({
      notes: [expect.objectContaining({ title: "Project note" })],
      decisions: [expect.objectContaining({ title: "Project decision" })],
      memories: [expect.objectContaining({ content: "assistant: Project room history" })],
    });

    await db.projectMember.delete({ where: { id: membership.id } });
    expect(await retrieveContext({ ...projectContext, ...roomContext })).toEqual(empty);
  });

});

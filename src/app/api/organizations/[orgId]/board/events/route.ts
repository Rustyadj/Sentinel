import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse } from "@/lib/board/http";
import { requireOrgRole } from "@/lib/people/organizations";

type Context = { params: Promise<{ orgId: string }> };

/** The organization's audit trail: every board action and owner intervention. */
export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await requireOrgRole(orgId, user.id);
    const events = await db.boardEvent.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: "desc" }, take: 200 });
    const actors = await db.user.findMany({ where: { id: { in: events.flatMap((e) => (e.actorUserId ? [e.actorUserId] : [])) } }, select: { id: true, name: true } });
    const names = new Map(actors.map((a) => [a.id, a.name ?? "Member"]));
    return NextResponse.json({
      events: events.map((e) => ({
        id: e.id, type: e.type, actorType: e.actorType, actor: e.actorUserId ? names.get(e.actorUserId) ?? "Member" : null,
        proposalId: e.proposalId, payload: e.payload, createdAt: e.createdAt.toISOString(),
      })),
    });
  } catch (error) { return orgErrorResponse(error); }
}

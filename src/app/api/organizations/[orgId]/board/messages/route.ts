import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/current-user";
import { describeAgents } from "@/lib/board/agents";
import { orgErrorResponse } from "@/lib/board/http";
import { requireOrgRole } from "@/lib/people/organizations";

type Context = { params: Promise<{ orgId: string }> };

/**
 * The boardroom, for observers. Read-only: there is no POST, and no route
 * anywhere writes a boardroom message on a person's behalf. ?after=<sequence>
 * returns only newer messages plus any still being written.
 */
export async function GET(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await requireOrgRole(orgId, user.id);
    const after = Number(new URL(req.url).searchParams.get("after") ?? 0) || 0;
    const rows = await db.boardMessage.findMany({
      where: { organizationId: orgId, OR: [{ sequence: { gt: after } }, { status: "speaking" }] },
      orderBy: { sequence: "desc" }, take: 150,
      include: { seat: { select: { memberUserId: true } }, proposal: { select: { id: true, title: true } } },
    });
    rows.reverse();
    const [agents, users] = await Promise.all([
      describeAgents(rows.flatMap((r) => (r.agentRef ? [r.agentRef] : []))),
      db.user.findMany({ where: { id: { in: rows.flatMap((r) => (r.seat ? [r.seat.memberUserId] : [])) } }, select: { id: true, name: true } }),
    ]);
    const names = new Map(users.map((u) => [u.id, u.name ?? "Member"]));
    return NextResponse.json({
      messages: rows.map((r) => ({
        id: r.id, sequence: r.sequence, kind: r.kind, authorType: r.authorType, status: r.status, error: r.error, content: r.content, meta: r.meta,
        agentRef: r.agentRef, agentName: r.agentRef ? agents.get(r.agentRef)?.name ?? r.agentRef : null, memberName: r.seat ? names.get(r.seat.memberUserId) ?? "Member" : null,
        proposal: r.proposal, createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (error) { return orgErrorResponse(error); }
}

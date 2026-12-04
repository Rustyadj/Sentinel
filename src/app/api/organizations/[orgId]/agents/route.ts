import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { shareAgent, unshareAgent } from "@/lib/people/org-chart";

type Context = { params: Promise<{ orgId: string }> };

export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    await shareAgent(orgId, user.id, { agentRef: body.agentRef, kind: body.kind });
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) { return orgErrorResponse(error); }
}

export async function DELETE(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await unshareAgent(orgId, user.id, new URL(req.url).searchParams.get("agentRef"));
    return NextResponse.json({ ok: true });
  } catch (error) { return orgErrorResponse(error); }
}

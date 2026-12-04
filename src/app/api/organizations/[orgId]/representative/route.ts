import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { listPrivateMessages, sendPrivateMessage } from "@/lib/board/representative";

type Context = { params: Promise<{ orgId: string }> };

/** The caller's own private conversation with their agent. Never anyone else's. */
export async function GET(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const agentRef = new URL(req.url).searchParams.get("agentRef") ?? undefined;
    return NextResponse.json({ messages: await listPrivateMessages(orgId, user.id, agentRef) });
  } catch (error) { return orgErrorResponse(error); }
}

export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    return NextResponse.json(await sendPrivateMessage({ organizationId: orgId, memberUserId: user.id, agentRef: body.agentRef, content: body.content }), { status: 201 });
  } catch (error) { return orgErrorResponse(error); }
}

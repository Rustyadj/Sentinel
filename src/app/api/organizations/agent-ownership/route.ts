import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { assignAgentOwner, ownershipBoard } from "@/lib/board/agents";
import { orgErrorResponse, readBody } from "@/lib/board/http";

/** Runtime agents the caller configures, and who each belongs to. */
export async function GET() {
  try {
    const user = await requireUser();
    return NextResponse.json(await ownershipBoard(user.id));
  } catch (error) { return orgErrorResponse(error); }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const body = await readBody(req);
    await assignAgentOwner({ agentRef: body.agentRef, ownerUserId: body.ownerUserId, actorId: user.id });
    return NextResponse.json(await ownershipBoard(user.id));
  } catch (error) { return orgErrorResponse(error); }
}

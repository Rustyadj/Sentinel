import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { BoardError } from "@/lib/board/agents";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { setBoardRules, setBoardSuspended } from "@/lib/board/proposals";

type Context = { params: Promise<{ orgId: string }> };

/** Owner controls for the whole board: { action: "suspend" | "resume", reason? } or { action: "rules", votingRule }. */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) || undefined : undefined;
    if (body.action === "suspend") await setBoardSuspended(orgId, user.id, true, reason);
    else if (body.action === "resume") await setBoardSuspended(orgId, user.id, false);
    else if (body.action === "rules") return NextResponse.json({ votingRule: await setBoardRules(orgId, user.id, body.votingRule) });
    else throw new BoardError("Unknown action.", 400);
    return NextResponse.json({ ok: true });
  } catch (error) { return orgErrorResponse(error); }
}

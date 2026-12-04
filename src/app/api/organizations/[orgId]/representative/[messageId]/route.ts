import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { BoardError } from "@/lib/board/agents";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { discardDraft, raiseDraft } from "@/lib/board/representative";

type Context = { params: Promise<{ orgId: string; messageId: string }> };

/** { action: "raise" | "discard" } on a draft the caller's own agent wrote. */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, messageId } = await params;
    const body = await readBody(req);
    if (body.action === "raise") return NextResponse.json(await raiseDraft({ organizationId: orgId, memberUserId: user.id, messageId }));
    if (body.action === "discard") { await discardDraft({ organizationId: orgId, memberUserId: user.id, messageId }); return NextResponse.json({ ok: true }); }
    throw new BoardError("Raise or discard.", 400);
  } catch (error) { return orgErrorResponse(error); }
}

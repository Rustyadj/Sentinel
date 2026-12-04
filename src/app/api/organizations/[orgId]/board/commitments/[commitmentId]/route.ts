import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { decideCommitment } from "@/lib/board/proposals";

type Context = { params: Promise<{ orgId: string; commitmentId: string }> };

/** { decision: "authorized" | "declined" | "withdrawn" }, by the member whose help it is. */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, commitmentId } = await params;
    const body = await readBody(req);
    await decideCommitment(orgId, commitmentId, user.id, body.decision);
    return NextResponse.json({ ok: true });
  } catch (error) { return orgErrorResponse(error); }
}

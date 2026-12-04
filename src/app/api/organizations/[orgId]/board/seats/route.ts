import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { appointRepresentative, listSeats, setMandate, vacateSeat } from "@/lib/board/seats";

type Context = { params: Promise<{ orgId: string }> };

/** The caller appoints (or replaces) their own representative. Nobody appoints for someone else. */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    await appointRepresentative({ organizationId: orgId, actorId: user.id, agentRef: body.agentRef, mandate: body.mandate });
    return NextResponse.json({ seats: await listSeats(orgId, user.id) });
  } catch (error) { return orgErrorResponse(error); }
}

/** The caller's private guidance to their representative. */
export async function PATCH(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    await setMandate({ organizationId: orgId, actorId: user.id, mandate: body.mandate });
    return NextResponse.json({ seats: await listSeats(orgId, user.id) });
  } catch (error) { return orgErrorResponse(error); }
}

export async function DELETE(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await vacateSeat({ organizationId: orgId, actorId: user.id });
    return NextResponse.json({ seats: await listSeats(orgId, user.id) });
  } catch (error) { return orgErrorResponse(error); }
}

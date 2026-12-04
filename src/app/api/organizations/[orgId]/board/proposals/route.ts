import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { createProposal, listProposals } from "@/lib/board/proposals";

type Context = { params: Promise<{ orgId: string }> };

export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    return NextResponse.json({ proposals: await listProposals(orgId, user.id) });
  } catch (error) { return orgErrorResponse(error); }
}

export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    const body = await readBody(req);
    const proposal = await createProposal(orgId, user.id, {
      requestType: body.requestType, title: body.title, summary: body.summary, requestedAssistance: body.requestedAssistance,
      evidence: body.evidence, submit: body.submit === true,
    });
    return NextResponse.json({ proposal: { id: proposal.id, status: proposal.status } }, { status: 201 });
  } catch (error) { return orgErrorResponse(error); }
}

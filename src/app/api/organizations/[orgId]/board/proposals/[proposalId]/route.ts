import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import {
  actOnProposal, convertToProject, getProposalDetail, offerCommitment, parseProposalAction, submitProposal, updateDraft,
} from "@/lib/board/proposals";

type Context = { params: Promise<{ orgId: string; proposalId: string }> };

export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, proposalId } = await params;
    return NextResponse.json(await getProposalDetail(orgId, proposalId, user.id));
  } catch (error) { return orgErrorResponse(error); }
}

export async function PATCH(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, proposalId } = await params;
    const body = await readBody(req);
    await updateDraft(orgId, proposalId, user.id, {
      title: body.title, summary: body.summary, requestedAssistance: body.requestedAssistance, requestType: body.requestType, evidence: body.evidence,
    });
    return NextResponse.json(await getProposalDetail(orgId, proposalId, user.id));
  } catch (error) { return orgErrorResponse(error); }
}

/**
 * Something a person does to a proposal. { action: "submit" | "convert" | "offer" } or
 * any of the actions in parseProposalAction. The service decides who may.
 */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, proposalId } = await params;
    const body = await readBody(req);
    if (body.action === "submit") await submitProposal(orgId, proposalId, user.id);
    else if (body.action === "convert") {
      const project = await convertToProject(orgId, proposalId, user.id);
      return NextResponse.json({ projectId: project.id });
    } else if (body.action === "offer") await offerCommitment(orgId, proposalId, user.id, { description: body.description, agentRef: body.agentRef });
    else await actOnProposal(orgId, proposalId, user.id, parseProposalAction(body));
    return NextResponse.json(await getProposalDetail(orgId, proposalId, user.id));
  } catch (error) { return orgErrorResponse(error); }
}

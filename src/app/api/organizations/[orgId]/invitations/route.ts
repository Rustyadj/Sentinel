import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { invitationUrl } from "@/lib/people/http";
import { createInvitation, listInvitations } from "@/lib/people/invitations";
import { requireOrgRole } from "@/lib/people/organizations";

type Context = { params: Promise<{ orgId: string }> };

export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await requireOrgRole(orgId, user.id);
    return NextResponse.json({ invitations: await listInvitations(user.id, orgId) });
  } catch (error) { return orgErrorResponse(error); }
}

export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await requireOrgRole(orgId, user.id, "admin");
    const body = await readBody(req);
    const { invitation, token } = await createInvitation({
      scope: "organization", organizationId: orgId, role: typeof body.role === "string" ? body.role : "",
      email: typeof body.email === "string" ? body.email : null, note: typeof body.note === "string" ? body.note : null,
      expiresInDays: typeof body.expiresInDays === "number" ? body.expiresInDays : undefined,
    }, user.id);
    // The link is shown once; only its hash is stored.
    return NextResponse.json({ id: invitation.id, url: invitationUrl(req, token), expiresAt: invitation.expiresAt }, { status: 201 });
  } catch (error) { return orgErrorResponse(error); }
}

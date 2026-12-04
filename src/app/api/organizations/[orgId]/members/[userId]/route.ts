import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { getMemberRole, OrganizationError, removeMember, requireOrgRole, setMemberRole } from "@/lib/people/organizations";
import { isInvitableOrgRole } from "@/lib/people/roles";

type Context = { params: Promise<{ orgId: string; userId: string }> };

export async function PATCH(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, userId } = await params;
    await requireOrgRole(orgId, user.id, "admin");
    const body = await readBody(req);
    if (!isInvitableOrgRole(body.role)) throw new OrganizationError("Choose admin, operator or member.", 400);
    if (userId === user.id) throw new OrganizationError("You cannot change your own role.", 409);
    // Only someone already in the organization can be given another role; anyone else joins by invitation.
    if (!(await getMemberRole(orgId, userId))) throw new OrganizationError("That person is not in this organization.", 404);
    await setMemberRole(orgId, { userId, role: body.role, actorId: user.id });
    return NextResponse.json({ ok: true });
  } catch (error) { return orgErrorResponse(error); }
}

/** An admin removes someone, or a member leaves (removing themselves). */
export async function DELETE(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId, userId } = await params;
    const leaving = userId === user.id;
    await requireOrgRole(orgId, user.id, leaving ? "member" : "admin");
    await removeMember(orgId, { userId, actorId: user.id, reason: leaving ? "left" : "removed" });
    return NextResponse.json({ ok: true });
  } catch (error) { return orgErrorResponse(error); }
}

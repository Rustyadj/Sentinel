import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { createOrganization, listOrganizationsFor } from "@/lib/people/organizations";
import { orgErrorResponse, readBody } from "@/lib/board/http";

export async function GET() {
  try {
    const user = await requireUser();
    return NextResponse.json({ organizations: await listOrganizationsFor(user.id), canCreate: user.accessScope === "member" });
  } catch (error) { return orgErrorResponse(error); }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser();
    const body = await readBody(req);
    const org = await createOrganization({ name: body.name, description: body.description, slug: body.slug }, user);
    return NextResponse.json({ organization: { id: org.id, name: org.name, slug: org.slug } }, { status: 201 });
  } catch (error) { return orgErrorResponse(error); }
}

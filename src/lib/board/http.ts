import { NextResponse } from "next/server";
import { InvitationError } from "@/lib/people/invitations";
import { OrganizationError } from "@/lib/people/organizations";
import { WorkspaceAccessError } from "@/lib/workspaces/authorization";
import { BoardError } from "./agents";

/** One error shape for every organization and board route. */
export function orgErrorResponse(error: unknown): Response {
  if (error instanceof OrganizationError || error instanceof BoardError || error instanceof InvitationError || error instanceof WorkspaceAccessError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof Error && error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  console.error("[organizations api]", error);
  return NextResponse.json({ error: "Something went wrong on our side." }, { status: 500 });
}

/** A JSON object body, or an empty one. Fields are read by the service's own allowlist, never spread into a query. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

import { NextResponse } from "next/server";
import { requireUser } from "@/lib/current-user";
import { orgErrorResponse, readBody } from "@/lib/board/http";
import { applyChartOperation, getChart, parseChartOperation } from "@/lib/people/org-chart";

type Context = { params: Promise<{ orgId: string }> };

export async function GET(_req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    return NextResponse.json(await getChart(orgId, user.id));
  } catch (error) { return orgErrorResponse(error); }
}

/** One change per request: { op: "layout" | "create_unit" | "update_unit" | "delete_unit" | "place" | "unplace" | "relate" | "unrelate", ... }. */
export async function POST(req: Request, { params }: Context) {
  try {
    const user = await requireUser();
    const { orgId } = await params;
    await applyChartOperation(orgId, user.id, parseChartOperation(await readBody(req)));
    return NextResponse.json(await getChart(orgId, user.id));
  } catch (error) { return orgErrorResponse(error); }
}

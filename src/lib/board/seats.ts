// Board seats: one appointed representative per member, appointed by that
// member alone. A member's representative is one of their own agents, and
// they can replace it, re-brief it or vacate the seat at any time. History is
// kept: a replaced seat is ended, not deleted, so past ballots still name who
// cast them and for whom.

import { db } from "@/lib/db";
import { requireOrgRole } from "@/lib/people/organizations";
import { authorizeAgentFor, BoardError, describeAgents, parseAgentRef } from "./agents";
import { recordBoardEvent } from "./records";

export const MAX_MANDATE_CHARS = 2_000;

export interface SeatView {
  id: string;
  memberUserId: string;
  memberName: string;
  agentRef: string;
  agentName: string;
  appointedAt: string;
  /** Present only for the member's own seat: guidance is private to them. */
  mandate?: string;
  isYours: boolean;
}

export async function activeSeats(organizationId: string) {
  return db.boardSeat.findMany({ where: { organizationId, endedAt: null }, orderBy: { appointedAt: "asc" } });
}

export async function listSeats(organizationId: string, viewerId: string): Promise<SeatView[]> {
  const seats = await activeSeats(organizationId);
  const [users, agents] = await Promise.all([
    db.user.findMany({ where: { id: { in: seats.map((s) => s.memberUserId) } }, select: { id: true, name: true } }),
    describeAgents(seats.map((s) => s.agentRef)),
  ]);
  const names = new Map(users.map((u) => [u.id, u.name ?? "Member"]));
  return seats.map((seat) => ({
    id: seat.id,
    memberUserId: seat.memberUserId,
    memberName: names.get(seat.memberUserId) ?? "Member",
    agentRef: seat.agentRef,
    agentName: agents.get(seat.agentRef)?.name ?? seat.agentRef,
    appointedAt: seat.appointedAt.toISOString(),
    ...(seat.memberUserId === viewerId ? { mandate: seat.mandate } : {}),
    isYours: seat.memberUserId === viewerId,
  }));
}

/**
 * The caller appoints one of their own agents to represent them. Checked the
 * same way every turn is checked (authorizeAgentFor), so an agent that could
 * not speak for them is refused here rather than failing later.
 */
export async function appointRepresentative(input: { organizationId: string; actorId: string; agentRef: unknown; mandate?: unknown }) {
  await requireOrgRole(input.organizationId, input.actorId);
  const parsed = parseAgentRef(input.agentRef);
  if (!parsed) throw new BoardError("Choose one of your agents.", 400);
  await authorizeAgentFor({ organizationId: input.organizationId, memberUserId: input.actorId, agentRef: parsed.ref });
  const mandate = typeof input.mandate === "string" ? input.mandate.trim().slice(0, MAX_MANDATE_CHARS) : undefined;

  const seat = await db.$transaction(async (tx) => {
    const current = await tx.boardSeat.findFirst({ where: { organizationId: input.organizationId, memberUserId: input.actorId, endedAt: null } });
    if (current?.agentRef === parsed.ref) {
      return mandate === undefined ? current : tx.boardSeat.update({ where: { id: current.id }, data: { mandate } });
    }
    if (current) {
      await tx.boardSeat.update({ where: { id: current.id }, data: { endedAt: new Date(), endedReason: "replaced", memberKey: null, agentKey: null } });
    }
    const created = await tx.boardSeat.create({
      data: {
        organizationId: input.organizationId, memberUserId: input.actorId, agentRef: parsed.ref, appointedById: input.actorId,
        mandate: mandate ?? current?.mandate ?? "",
        memberKey: `${input.organizationId}:${input.actorId}`, agentKey: `${input.organizationId}:${parsed.ref}`,
      },
    });
    // A representative is on the chart: list the agent in the organization if it is not already.
    const listed = await tx.organizationAgent.findUnique({ where: { activeKey: `${input.organizationId}:${parsed.ref}` } });
    if (!listed) {
      await tx.organizationAgent.create({
        data: { organizationId: input.organizationId, agentRef: parsed.ref, kind: "personal", ownerUserId: input.actorId, addedById: input.actorId, activeKey: `${input.organizationId}:${parsed.ref}` },
      });
    }
    await recordBoardEvent({
      organizationId: input.organizationId, actorType: "user", actorUserId: input.actorId, seatId: created.id,
      type: current ? "seat.replaced" : "seat.appointed", payload: { agentRef: parsed.ref, previous: current?.agentRef ?? null },
    }, tx);
    return created;
  }).catch((error: unknown) => {
    if (error instanceof Error && /Unique constraint/.test(error.message)) throw new BoardError("That agent already represents someone on this board.", 409);
    throw error;
  });
  return seat;
}

/** Private guidance from the member to their representative. Never shown to anyone else. */
export async function setMandate(input: { organizationId: string; actorId: string; mandate: unknown }) {
  await requireOrgRole(input.organizationId, input.actorId);
  if (typeof input.mandate !== "string") throw new BoardError("Write the guidance as text.", 400);
  const seat = await db.boardSeat.findFirst({ where: { organizationId: input.organizationId, memberUserId: input.actorId, endedAt: null } });
  if (!seat) throw new BoardError("Appoint a representative first.", 409);
  await db.boardSeat.update({ where: { id: seat.id }, data: { mandate: input.mandate.trim().slice(0, MAX_MANDATE_CHARS) } });
  // The event says the guidance changed, never what it says.
  await recordBoardEvent({ organizationId: input.organizationId, actorType: "user", actorUserId: input.actorId, seatId: seat.id, type: "seat.mandate_updated" });
}

export async function vacateSeat(input: { organizationId: string; actorId: string }) {
  await requireOrgRole(input.organizationId, input.actorId);
  const seat = await db.boardSeat.findFirst({ where: { organizationId: input.organizationId, memberUserId: input.actorId, endedAt: null } });
  if (!seat) return;
  await db.boardSeat.update({ where: { id: seat.id }, data: { endedAt: new Date(), endedReason: "vacated", memberKey: null, agentKey: null } });
  await recordBoardEvent({ organizationId: input.organizationId, actorType: "user", actorUserId: input.actorId, seatId: seat.id, type: "seat.vacated", payload: { agentRef: seat.agentRef } });
}

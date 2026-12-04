// Durable writes every part of the board shares: the audit trail and the
// boardroom transcript. Nothing outside src/lib/board writes either table.

import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

type Client = Prisma.TransactionClient | typeof db;

export async function recordBoardEvent(
  input: { organizationId: string; proposalId?: string | null; actorType: "user" | "agent" | "system"; actorUserId?: string | null; seatId?: string | null; type: string; payload?: Record<string, unknown> },
  client: Client = db,
) {
  return client.boardEvent.create({
    data: {
      organizationId: input.organizationId,
      proposalId: input.proposalId ?? null,
      actorType: input.actorType,
      actorUserId: input.actorUserId ?? null,
      seatId: input.seatId ?? null,
      type: input.type,
      payload: (input.payload ?? {}) as Prisma.InputJsonValue,
    },
  });
}

/**
 * Appends a boardroom message. Authors are an agent holding a seat (seatId +
 * agentRef), or the system. There is deliberately no way to pass a human
 * author: people observe the boardroom, they do not post in it.
 */
export async function appendBoardMessage(input: {
  organizationId: string;
  proposalId?: string | null;
  author: { type: "agent"; seatId: string; agentRef: string } | { type: "system" };
  kind: string;
  content?: string;
  meta?: Record<string, unknown>;
  status?: "speaking" | "done" | "failed";
  error?: string | null;
}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const last = await db.boardMessage.aggregate({ where: { organizationId: input.organizationId }, _max: { sequence: true } });
      const status = input.status ?? "done";
      return await db.boardMessage.create({
        data: {
          organizationId: input.organizationId,
          proposalId: input.proposalId ?? null,
          sequence: (last._max.sequence ?? 0) + 1,
          authorType: input.author.type,
          seatId: input.author.type === "agent" ? input.author.seatId : null,
          agentRef: input.author.type === "agent" ? input.author.agentRef : null,
          kind: input.kind,
          content: input.content ?? "",
          meta: (input.meta ?? {}) as Prisma.InputJsonValue,
          status,
          error: input.error ?? null,
          completedAt: status === "speaking" ? null : new Date(),
        },
      });
    } catch (error) {
      // Two writers took the same sequence number; take the next one.
      if (attempt >= 6 || !(error instanceof Error) || !/Unique constraint/.test(error.message)) throw error;
    }
  }
}

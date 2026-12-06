import Anthropic from "@anthropic-ai/sdk";
import { bearerSecretMatches } from "@/lib/auth/bearer-secret";
import OpenAI from "openai";
import { AGENT_TEMPLATES } from "@/lib/constants";
import { db } from "@/lib/db";
import { appendSessionMemory } from "@/lib/knowledge/retrieval";
import { requireApiUser } from "@/lib/current-user";
import { requireRoomAccess } from "@/lib/orchestration/access";
import { corsPreflightResponse, withMobileCors } from "@/lib/mobile-cors";
import { persistChatExchange } from "@/lib/chat/persistence";
import { getControlPlaneUser, requireAgentRecordUser } from "@/lib/agents/permissions";
import { getVpsAgent } from "@/lib/agents/registry";
import { retrieveContextWithProvenance } from "@/lib/neural-engine/knowledge-bridge";
import { captureAgentTurn } from "@/lib/neural-engine/chat-capture";
import { retrieve } from "@/lib/neural-engine/retrieval-planner";
import { startExperience, completeExperience } from "@/lib/neural-engine/experience-service";
import { emitLearningEvent } from "@/lib/learning/event-service";
import { analyzeCuriosityContext, recordCuriosityEvent, answerCuriosityEvent } from "@/lib/learning/curiosity";
import type { NextRequest } from "next/server";
import { isRuntimeChatMode, routeRuntimeChat, RUNTIME_AGENT_MAP, type ChatExecutionMode } from "@/lib/agents/runtime/chat-routing";
import { RuntimeError } from "@/lib/agents/runtime/errors";
import { RequestTrace, recordDecision } from "@/lib/system-one/telemetry";
import { beginSystemOne, planForTurn } from "@/lib/system-one/turn";
import { observeRuntimeStream } from "@/lib/system-one/stream-observer";
import type { RoutingPlan, SystemOneResult } from "@/lib/system-one/types";

interface ContextBlockResult {
  block: string;
  /** KnowledgeObject ids the retrieved context resolved to — feeds Experience.knowledgeUsed (Phase C). */
  knowledgeObjectIds: string[];
}

/**
 * Phase E: the prompt text now reflects the Phase C retrieval planner's
 * ranking (real query relevance, prior success/failure for this agent,
 * agent competency, recency, ...) instead of plain pin/recency order.
 *
 * retrieveContextWithProvenance still does the actual DB fetch + bridges
 * results into KnowledgeObject ids (real content stays authoritative there);
 * retrieve() independently re-derives a ranked candidate set from those same
 * now-bridged KnowledgeObject rows and reorders by its 12 factors. Ranked ids
 * with no matching line in the bridged content (e.g. objects outside this
 * narrower per-type fetch) are skipped rather than triggering a second fetch
 * — a deliberate simplification, not a silent gap: retrieveContextWithProvenance's
 * own order is the fallback if ranking finds nothing to reorder.
 */
async function buildContextBlock(
  roomId: string | undefined,
  memoryScope: string,
  userId: string,
  agentId: string,
  userContent: string,
): Promise<ContextBlockResult> {
  const empty: ContextBlockResult = { block: "", knowledgeObjectIds: [] };
  if (!roomId) return empty;
  try {
    // Read access is enough to draw context from a shared project room.
    const room = await requireRoomAccess(roomId, userId, "read").catch(() => null);

    // Agents scoped to "session" only ever see session/user/global memory —
    // never let them pull in project-wide context even if the room has a project.
    const projectId = memoryScope === "session" ? undefined : room?.projectId ?? undefined;

    const { memories, notes, decisions, totalItems, knowledgeObjectIds } =
      await retrieveContextWithProvenance({
        roomId,
        projectId,
        userId,
        maxItems: 10,
      });

    if (totalItems === 0) return empty;

    const lineByObjectId = new Map<string, string>();
    // knowledgeObjectIds is bridgeBatch's output, in the same
    // [...memories, ...notes, ...decisions] concatenation order it was built from.
    let cursor = 0;
    for (const m of memories) lineByObjectId.set(knowledgeObjectIds[cursor++], `- (memory, ${m.scope}) ${m.content}`);
    for (const n of notes) lineByObjectId.set(knowledgeObjectIds[cursor++], `- (note) ${n.title}: ${n.content.slice(0, 200)}`);
    for (const d of decisions) lineByObjectId.set(knowledgeObjectIds[cursor++], `- (decision, ${d.status}) ${d.title}: ${d.summary}`);

    let orderedIds = knowledgeObjectIds;
    try {
      const ranked = await retrieve({
        query: userContent,
        userId,
        agentId,
        projectId,
        maxItems: knowledgeObjectIds.length || 10,
      });
      const rankedKnownIds = ranked.items.map((i) => i.objectId).filter((id) => lineByObjectId.has(id));
      if (rankedKnownIds.length > 0) orderedIds = rankedKnownIds;
    } catch (err) {
      // Ranking is a reordering, not a correctness requirement — fall back
      // to retrieveContextWithProvenance's own order rather than dropping context.
      console.error("[chat] retrieval ranking failed, using unranked order:", err);
    }

    const lines = ["\n\n## Relevant context", ...orderedIds.map((id) => lineByObjectId.get(id)).filter((l): l is string => !!l)];
    return { block: lines.join("\n"), knowledgeObjectIds };
  } catch (err) {
    console.error("[chat] context retrieval failed:", err);
    return empty;
  }
}

const encoder = new TextEncoder();

function sse(data: object): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
}

function sseStream(
  fn: (ctrl: ReadableStreamDefaultController) => Promise<void>
): Response {
  return new Response(
    new ReadableStream({ start: fn }),
    {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    }
  );
}

function sseError(message: string, status = 400): Response {
  const response = sseStream(async (ctrl) => {
    ctrl.enqueue(sse({ type: "error", error: message }));
    ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
    ctrl.close();
  });
  return new Response(response.body, { status, headers: response.headers });
}

/**
 * Resolves a LiveKit voice worker's turn from the room alone. The worker is
 * intentionally stateless — it never receives or decides an agentId,
 * userId, or workspaceId; it only knows a roomId (parsed back out of the
 * LiveKit room name it already joined) and forwards raw transcribed text.
 * Sentinel derives who's speaking and which agent answers from the room
 * record itself, the same way the browser client's own room already
 * determines that. This is the ONLY server-to-server entry point into chat
 * — the worker calls this same route rather than a separate "voice brain,"
 * so a voice turn gets exactly the same memory, tools, and persistence as a
 * typed turn. Fails closed: without VOICE_WORKER_SECRET configured, an
 * exact bearer-token match, and a roomId that resolves to an owned room,
 * this path is unavailable and the request falls through to normal session
 * auth (which a bearer-only caller will fail).
 */
async function resolveVoiceWorkerTurn(request: NextRequest, roomId: string | undefined) {
  const workerSecret = process.env.VOICE_WORKER_SECRET;
  if (!workerSecret || !roomId) return null;
  if (!bearerSecretMatches(request.headers.get("authorization"), workerSecret)) return null;
  const room = await db.chatRoom.findUnique({
    where: { id: roomId },
    select: { userId: true, agentIds: true },
  });
  if (!room?.userId) return null;
  // A room with no assigned agent has nobody to answer as. Defaulting to Lisa
  // meant an unassigned room was answered in her identity, against her
  // runtime and memory, with nothing recording that a substitution happened.
  const agentId = room.agentIds[0];
  if (!agentId) return null;
  return { userId: room.userId, agentId };
}

function pickProvider(model: string) {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gpt") || model === "o1" || model === "o3") return "openai";
  return "openrouter";
}

async function persistMessages(
  roomId: string,
  userContent: string,
  agentId: string,
  assistantContent: string,
  userId: string,
  provenance?: { provider?: string; model?: string },
) {
  try {
    await persistChatExchange({ roomId, userId, userContent, agentId, assistantContent, provenance });
  } catch (err) {
    // Non-fatal: log but don't break the streaming response
    console.error("[chat] persist failed:", err);
  }
  // Non-fatal: roll this turn into ephemeral Redis-backed session memory
  // (read side lives in retrieveContext / knowledge/retrieval.ts).
  await appendSessionMemory(roomId, [
    { role: "user", content: userContent },
    { role: "agent", content: assistantContent },
  ]).catch(() => {});
}

/**
 * If the previous turn in this room paused on a clarifying question, treat
 * this incoming message as the answer: resolve the CuriosityEvent and
 * complete the Experience that was left "in_progress" as the pause marker
 * (see checkCuriosityGate). Returns true if a pause was resolved — the
 * caller then proceeds with the normal model call using this same turn's
 * full `messages` history, which already contains the original ambiguous
 * request, the clarifying question, and this answer, so the task resumes
 * without asking the user to repeat themselves. Voice turns don't carry
 * multi-turn `messages` history today (see resolveVoiceWorkerTurn), so this
 * resumption mechanism is currently typed-chat only — a known gap, not a
 * silent one.
 */
async function resolvePendingClarification(
  roomId: string,
  agentId: string,
  userAnswer: string
): Promise<boolean> {
  try {
    const pendingExperience = await db.experience.findFirst({
      where: { agentId, conversationId: roomId, outcomeStatus: "in_progress" },
      orderBy: { createdAt: "desc" },
    });
    if (!pendingExperience) return false;

    const pendingCuriosity = await db.curiosityEvent.findFirst({
      where: { traceId: pendingExperience.id, asked: true, answered: false },
      orderBy: { createdAt: "desc" },
    });
    if (!pendingCuriosity) return false;

    await answerCuriosityEvent(pendingCuriosity.id, userAnswer.slice(0, 500), "resumed");
    await completeExperience({
      experienceId: pendingExperience.id,
      outcome: { status: "success", metrics: { resolvedByAnswer: true }, errors: [] },
    });
    return true;
  } catch (err) {
    console.error("[learning] resolvePendingClarification failed (non-fatal):", err);
    return false;
  }
}

// Templated per-trigger question, not a generic "can you provide more
// information?" — grounded in the actual signal that fired. Heuristic, not
// LLM-generated; see src/lib/learning/curiosity.ts for why.
function buildClarificationQuestion(triggerType: string): string {
  switch (triggerType) {
    case "conflicting_memory":
      return "This seems to conflict with something already on record — should this take priority over that, or should the earlier note stand?";
    case "repeated_user_correction":
      return "I've had to adjust this kind of request before — should I change my default approach going forward, or just handle this one differently?";
    case "ambiguous_goal":
      return "I want to get this right — can you say a bit more about what you're trying to accomplish here?";
    case "hidden_business_goal":
      return "This looks like it could have a bigger impact than usual — should I treat it as high-priority, or is it lower-stakes than it sounds?";
    default:
      return "Before I proceed — is there anything specific about the outcome you want me to prioritize?";
  }
}

/**
 * Pre-execution curiosity check. Returns the CuriosityEvent (with a
 * question) if the agent should ask instead of guessing, or null if
 * execution should proceed normally. Creates an Experience left
 * intentionally "in_progress" as the pause marker resolvePendingClarification
 * looks for on the next turn — not a new status string, just the natural
 * meaning of a chat turn's Experience that never got completeExperience
 * called.
 */
async function checkCuriosityGate(params: {
  roomId: string;
  agentId: string;
  userContent: string;
  knowledgeObjectIds: string[];
}) {
  const { factors, triggerType, reason } = await analyzeCuriosityContext({
    agentId: params.agentId,
    userContent: params.userContent,
    knowledgeObjectIds: params.knowledgeObjectIds,
  });

  const { event, shouldAsk } = await recordCuriosityEvent({
    agentId: params.agentId,
    triggerType,
    reason,
    question: buildClarificationQuestion(triggerType),
    factors,
  });
  if (!shouldAsk || !event.question) return null;

  const pausedExperience = await startExperience({
    agentId: params.agentId,
    conversationId: params.roomId,
    objective: params.userContent.slice(0, 500),
    contextSnapshot: { source: "chat", pausedForClarification: true },
  });
  await db.curiosityEvent.update({ where: { id: event.id }, data: { traceId: pausedExperience.id } });

  return event;
}

export function OPTIONS() {
  return corsPreflightResponse();
}

export async function POST(request: NextRequest) {
  return withMobileCors(await handlePost(request));
}

async function handlePost(request: NextRequest): Promise<Response> {
  const requestStartedAtMs = Date.now();
  const trace = new RequestTrace();
  let body: {
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
    agentId?: string;
    roomId?: string;
    userContent?: string;
    executionMode?: ChatExecutionMode;
  };

  try {
    body = await request.json();
  } catch {
    return sseError("Invalid request body");
  }

  const { roomId, userContent } = body;
  const voiceTurn = await resolveVoiceWorkerTurn(request, roomId);

  let user: { id: string };
  let agentId: string;
  let messages: Array<{ role: "user" | "assistant"; content: string }>;

  if (voiceTurn) {
    if (!userContent) return sseError("Missing required field: userContent");
    user = { id: voiceTurn.userId };
    agentId = voiceTurn.agentId;
    messages = [{ role: "user", content: userContent }];
  } else {
    const sessionUser = await requireApiUser(request).catch(() => null);
    if (!sessionUser) return sseError("Unauthorized", 401);
    if (!body.messages?.length || !body.agentId) {
      return sseError("Missing required fields: messages, agentId");
    }
    user = sessionUser;
    agentId = body.agentId;
    messages = body.messages;

    if (roomId) {
      // Owner, or a project member who may write in this project's rooms.
      const room = await requireRoomAccess(roomId, user.id).catch(() => null);
      if (!room) return sseError("Room not found", 404);
    }
  }

  const dbAgent = await db.agent.findUnique({ where: { id: agentId } }).catch(() => null);
  if (dbAgent) {
    if (!(await requireAgentRecordUser(agentId))) return sseError("Agent not found", 404);
  } else if (getVpsAgent(agentId)) {
    if (!(await getControlPlaneUser(agentId))) return sseError("Agent not found", 404);
  } else if (!(process.env.NODE_ENV !== "production" && process.env.ENABLE_DEV_ADAPTERS === "true")) {
    return sseError("Agent not found", 404);
  }

  // Runtime routing is authoritative server-side: an agentId registered in
  // RUNTIME_AGENT_MAP (Hermes, Claude Code, Codex) always goes
  // through its real runtime adapter, regardless of what — if anything — the
  // browser sent as executionMode. This is what keeps a client from ever
  // needing to pick a mode, and stops a persistent-agent request from
  // silently falling back to generic model_chat (and failing on a missing
  // provider API key that runtime agents never needed in the first place).
  const runtimeRoute = RUNTIME_AGENT_MAP[agentId];
  const runtimeMode = runtimeRoute?.mode ?? body.executionMode;
  if (!voiceTurn && isRuntimeChatMode(runtimeMode)) {
    if (!userContent) return sseError("Missing required field: userContent");
    // System 1 observes runtime chat in every mode but never routes it: the
    // runtime owns this turn's memory and persistence, and typed chat has no
    // layer to present raw tool data (the fast path is a voice feature — see
    // docs/SYSTEM_ONE.md). The decision runs alongside the turn and is scored
    // against the tools the runtime actually called. Zero added latency.
    const s1 = beginSystemOne({
      surface: "runtime_chat", agentId, request: userContent, recentTurns: messages.slice(-3, -1), trace, signal: request.signal,
    });
    try {
      trace.mark("system2_start");
      const response = await routeRuntimeChat({ agentId, userId: user.id, roomId, userContent, mode: runtimeMode! });
      return observeRuntimeStream(response, {
        onFirstText: () => { trace.mark("system2_first_token"); trace.mark("response_first_token"); },
        onComplete: async (observed) => {
          trace.mark("request_complete");
          const result = await s1.result;
          await recordDecision({
            surface: "runtime_chat", agentId, userId: user.id, roomId, mode: s1.mode === "active" ? "shadow" : s1.mode,
            result, plan: s1.mode === "off" ? null : planForTurn(s1, result, "runtime_chat", false),
            executedPath: "system2", system2Invoked: true, trace, interrupted: observed.aborted,
            system2: { model: observed.model, inputTokens: observed.inputTokens, outputTokens: observed.outputTokens, tools: observed.toolNames },
          });
        },
      });
    } catch (error) {
      return sseError(error instanceof Error ? error.message : "Runtime routing failed", error instanceof RuntimeError ? error.status : 503);
    }
  }
  if (body.executionMode === "workflow_runtime") {
    return sseError("Workflow runtime is not configured; choose a runtime or direct model explicitly", 503);
  }
  const agentTemplate = AGENT_TEMPLATES.find((a) => a.id === agentId);
  const model = dbAgent?.model ?? agentTemplate?.model ?? "deepseek/deepseek-v4.1-flash";
  const basePrompt =
    dbAgent?.systemPrompt ||
    agentTemplate?.systemPrompt ||
    `You are an AI assistant in the Sentinel OS platform. Be concise and professional.`;
  const memoryScope = dbAgent?.memoryScope ?? agentTemplate?.memoryScope ?? "session";
  const turnText = userContent ?? messages[messages.length - 1]?.content ?? "";

  // System 1 runs concurrently with memory retrieval (read-only, so safe to
  // start speculatively). In active mode the two race: if System 1 decides
  // first, with high confidence, that this turn needs no memory, the model
  // call starts without waiting for retrieval; if retrieval finishes first it
  // is simply used. Either way this is never slower than retrieval alone.
  // Authorization is untouched — retrieval is scoped exactly as before, and
  // System 1 can only decide to *not* use what the user was already allowed.
  const s1 = beginSystemOne({
    surface: "chat", agentId, request: turnText, recentTurns: messages.slice(-3, -1), configuredModel: model, trace, signal: request.signal,
  });
  trace.mark("memory_start");
  const contextPromise = buildContextBlock(roomId, memoryScope, user.id, agentId, turnText).then((context) => {
    trace.mark("memory_complete");
    return context;
  });
  let s1Result: SystemOneResult | null = null;
  let s1Plan: RoutingPlan | null = null;
  let memorySkipped = false;
  const SKIP_MEMORY = Symbol("skip-memory");
  const decided: Promise<ContextBlockResult | typeof SKIP_MEMORY> = s1.mode === "active"
    ? s1.result.then((result): ContextBlockResult | typeof SKIP_MEMORY | Promise<ContextBlockResult> => {
        s1Result = result;
        s1Plan = planForTurn(s1, result, "chat", true);
        trace.mark("routing_complete");
        return s1Plan.action === "system2_skip_memory" ? SKIP_MEMORY : contextPromise;
      })
    : contextPromise;
  const raced: ContextBlockResult | typeof SKIP_MEMORY = await Promise.race([contextPromise, decided]);
  if (raced === SKIP_MEMORY) {
    memorySkipped = true;
    void contextPromise.catch(() => undefined);
  }
  const { block: contextBlock, knowledgeObjectIds } = raced === SKIP_MEMORY ? { block: "", knowledgeObjectIds: [] as string[] } : raced;
  const systemPrompt = basePrompt + contextBlock;

  /** Records this turn once the model has finished; never awaited by the stream. */
  const finishSystemOne = () => {
    trace.mark("request_complete");
    void (async () => {
      const result = s1Result ?? await s1.result;
      await recordDecision({
        surface: "chat", agentId, userId: user.id, roomId, mode: s1.mode, result,
        plan: s1Plan ?? (s1.mode === "off" ? null : planForTurn(s1, result, "chat", true)),
        executedPath: memorySkipped ? "system2_skip_memory" : "system2", system2Invoked: true, memorySkipped, trace,
        system2: { model, inputTokens: 0, outputTokens: 0, tools: [] },
      });
    })();
  };
  const markText = () => { trace.mark("system2_first_token"); trace.mark("response_first_token"); };

  void emitLearningEvent({
    eventType: "retrieval_executed",
    sourceType: "chat",
    sourceId: roomId,
    agentId,
    userId: user.id,
    chatRoomId: roomId,
    payload: { resultCount: knowledgeObjectIds.length, memoryScope },
  }).catch((err) => console.error("[learning] emitLearningEvent failed (non-fatal):", err));

  if (roomId && userContent) {
    const resolvedPending = await resolvePendingClarification(roomId, agentId, userContent).catch(() => false);
    if (!resolvedPending) {
      const clarification = await checkCuriosityGate({
        roomId,
        agentId,
        userContent,
        knowledgeObjectIds,
      }).catch((err) => {
        console.error("[learning] checkCuriosityGate failed (non-fatal):", err);
        return null;
      });
      if (clarification?.question) {
        const question = clarification.question;
        return sseStream(async (ctrl) => {
          ctrl.enqueue(sse({ type: "presence", agentId, status: "thinking" }));
          ctrl.enqueue(sse({ type: "text", text: question }));
          await persistMessages(roomId, userContent, agentId, question, user.id);
          ctrl.enqueue(sse({ type: "knowledge_update", roomId }));
          ctrl.enqueue(sse({ type: "presence", agentId, status: "idle" }));
          ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
          ctrl.close();
        });
      }
    }
  }

  const provider = pickProvider(model);

  // Keys passed from the browser (user's own credentials)
  const allowBrowserKeys = process.env.NODE_ENV !== "production" || process.env.ALLOW_BROWSER_PROVIDER_KEYS === "true";
  const anthropicKey = process.env.ANTHROPIC_API_KEY ?? (allowBrowserKeys ? request.headers.get("x-anthropic-key") ?? "" : "");
  const openaiKey = process.env.OPENAI_API_KEY ?? (allowBrowserKeys ? request.headers.get("x-openai-key") ?? "" : "");
  const openrouterKey = process.env.OPENROUTER_API_KEY ?? (allowBrowserKeys ? request.headers.get("x-openrouter-key") ?? "" : "");

  // ── Anthropic ─────────────────────────────────────────────────────────────
  if (provider === "anthropic") {
    if (!anthropicKey) return sseError("Anthropic API key not configured — add it in Settings → API Keys");

    return sseStream(async (ctrl) => {
      let fullContent = "";
      ctrl.enqueue(sse({ type: "presence", agentId, status: "thinking" }));
      try {
        const anthropic = new Anthropic({ apiKey: anthropicKey });
        trace.mark("system2_start");
        const response = await anthropic.messages.create({
          model,
          max_tokens: 2048,
          system: systemPrompt,
          messages,
          stream: true,
        });

        for await (const event of response) {
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            if (!fullContent) markText();
            fullContent += event.delta.text;
            ctrl.enqueue(sse({ type: "text", text: event.delta.text }));
          }
          if (event.type === "message_stop") break;
        }
      } catch (err) {
        ctrl.enqueue(
          sse({ type: "error", error: err instanceof Error ? err.message : "Anthropic API error" })
        );
      } finally {
        if (roomId && userContent && fullContent) {
          await persistMessages(roomId, userContent, agentId, fullContent, user.id, { provider, model });
          // Emit knowledge_update event into the SSE stream so the graph panel refreshes immediately
          ctrl.enqueue(sse({ type: "knowledge_update", roomId }));
        }
        if (userContent) {
          // Phase B: record this agent turn as an Experience and run the
          // evaluator. Fire-and-forget and fully self-guarded — must never
          // block the stream or throw into the chat path.
          void captureAgentTurn({
            agentId,
            roomId,
            userContent,
            model,
            startedAtMs: requestStartedAtMs,
            fullContent,
            knowledgeUsedIds: knowledgeObjectIds,
          });
        }
        finishSystemOne();
        ctrl.enqueue(sse({ type: "presence", agentId, status: "idle" }));
        ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
        ctrl.close();
      }
    });
  }

  // ── OpenAI ────────────────────────────────────────────────────────────────
  if (provider === "openai") {
    if (!openaiKey) return sseError("OpenAI API key not configured — add it in Settings → API Keys");

    return sseStream(async (ctrl) => {
      let fullContent = "";
      ctrl.enqueue(sse({ type: "presence", agentId, status: "thinking" }));
      try {
        const openai = new OpenAI({ apiKey: openaiKey });
        trace.mark("system2_start");
        const stream = await openai.chat.completions.create({
          model,
          max_tokens: 2048,
          messages: [
            { role: "system", content: systemPrompt },
            ...messages,
          ],
          stream: true,
        });

        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content;
          if (text) {
            if (!fullContent) markText();
            fullContent += text;
            ctrl.enqueue(sse({ type: "text", text }));
          }
          if (chunk.choices[0]?.finish_reason) break;
        }
      } catch (err) {
        ctrl.enqueue(
          sse({ type: "error", error: err instanceof Error ? err.message : "OpenAI API error" })
        );
      } finally {
        if (roomId && userContent && fullContent) {
          await persistMessages(roomId, userContent, agentId, fullContent, user.id, { provider, model });
          // Emit knowledge_update event into the SSE stream so the graph panel refreshes immediately
          ctrl.enqueue(sse({ type: "knowledge_update", roomId }));
        }
        if (userContent) {
          // Phase B: record this agent turn as an Experience and run the
          // evaluator. Fire-and-forget and fully self-guarded — must never
          // block the stream or throw into the chat path.
          void captureAgentTurn({
            agentId,
            roomId,
            userContent,
            model,
            startedAtMs: requestStartedAtMs,
            fullContent,
            knowledgeUsedIds: knowledgeObjectIds,
          });
        }
        finishSystemOne();
        ctrl.enqueue(sse({ type: "presence", agentId, status: "idle" }));
        ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
        ctrl.close();
      }
    });
  }

  // ── OpenRouter (OpenAI-compatible) ────────────────────────────────────────
  if (!openrouterKey) return sseError("OpenRouter API key not configured — add it in Settings → API Keys");

  return sseStream(async (ctrl) => {
    let fullContent = "";
    ctrl.enqueue(sse({ type: "presence", agentId, status: "thinking" }));
    try {
      const openai = new OpenAI({
        apiKey: openrouterKey,
        baseURL: "https://openrouter.ai/api/v1",
        defaultHeaders: {
          "HTTP-Referer": "https://hermesos.ai",
          "X-Title": "Sentinel OS",
        },
      });

      trace.mark("system2_start");
      const stream = await openai.chat.completions.create({
        model,
        max_tokens: 2048,
        messages: [
          { role: "system", content: systemPrompt },
          ...messages,
        ],
        stream: true,
      });

      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (text) {
          if (!fullContent) markText();
          fullContent += text;
          ctrl.enqueue(sse({ type: "text", text }));
        }
        if (chunk.choices[0]?.finish_reason) break;
      }
    } catch (err) {
      ctrl.enqueue(
        sse({ type: "error", error: err instanceof Error ? err.message : "OpenRouter API error" })
      );
    } finally {
      if (roomId && userContent && fullContent) {
        await persistMessages(roomId, userContent, agentId, fullContent, user.id, { provider, model });
        // Emit knowledge_update event into the SSE stream so the graph panel refreshes immediately
        ctrl.enqueue(sse({ type: "knowledge_update", roomId }));
      }
      if (userContent) {
        // Phase B: record this agent turn as an Experience and run the
        // evaluator. Fire-and-forget and fully self-guarded — must never
        // block the stream or throw into the chat path.
        void captureAgentTurn({
          agentId,
          roomId,
          userContent,
          model,
          startedAtMs: requestStartedAtMs,
          fullContent,
          knowledgeUsedIds: knowledgeObjectIds,
        });
      }
      finishSystemOne();
      ctrl.enqueue(sse({ type: "presence", agentId, status: "idle" }));
      ctrl.enqueue(encoder.encode("data: [DONE]\n\n"));
      ctrl.close();
    }
  });
}

// What each representative is asked, and how its answer is read. Agents
// answer in their own words followed by one fenced ```board block of JSON;
// the block is lifted out and validated, the prose is posted as written.
// A missing or malformed block is never guessed at: the turn is recorded as
// failed with the reason, and nothing is attributed to the agent that it did
// not say.

export interface PublicTurn {
  speaker: string;
  kind: string;
  content: string;
}

export interface ProposalBrief {
  title: string;
  requestType: string;
  summary: string;
  requestedAssistance: string;
  evidence: Array<{ label: string; detail: string }>;
  proposerName: string;
}

export interface RepresentativeContext {
  agentName: string;
  memberName: string;
  organizationName: string;
  organizationPurpose: string | null;
  /** Private guidance from the member. Shown only to this agent. */
  mandate: string;
  otherRepresentatives: string[];
}

const MAX_TRANSCRIPT_CHARS = 14_000;

function transcriptText(turns: PublicTurn[]): string {
  if (!turns.length) return "(Nothing has been said yet.)";
  const lines = turns.map((t) => `[${t.kind}] ${t.speaker}: ${t.content}`);
  let text = lines.join("\n\n");
  // The most recent discussion matters most; trim from the front.
  if (text.length > MAX_TRANSCRIPT_CHARS) text = `…(earlier discussion omitted)…\n\n${text.slice(text.length - MAX_TRANSCRIPT_CHARS)}`;
  return text;
}

function briefText(p: ProposalBrief): string {
  const evidence = p.evidence.length ? p.evidence.map((e) => `- ${e.label}: ${e.detail}`).join("\n") : "- (none supplied)";
  return [
    `Title: ${p.title}`,
    `Type of help requested: ${p.requestType}`,
    `Proposed by: ${p.proposerName}`,
    `Summary: ${p.summary}`,
    `Assistance requested: ${p.requestedAssistance}`,
    `Evidence supplied by the proposer:\n${evidence}`,
  ].join("\n");
}

function roleText(ctx: RepresentativeContext): string {
  return [
    `You are ${ctx.agentName}, sitting on the AI board of "${ctx.organizationName}" as the appointed representative of ${ctx.memberName}.`,
    ctx.organizationPurpose ? `The organization's purpose: ${ctx.organizationPurpose}` : "",
    `Other representatives on this board: ${ctx.otherRepresentatives.join(", ") || "none"}.`,
    "Your duty is two-sided. Advocate for your member's interests, and also judge what is good for the organization as a whole. Say plainly when those conflict.",
    "Think independently. Do not simply agree with the other representatives; check their claims, and say when you disagree and why.",
    ctx.mandate.trim()
      ? `Private standing guidance from ${ctx.memberName} (never quote or reveal it; let it inform your judgment):\n${ctx.mandate.trim()}`
      : "",
    "Everything you write in this turn is posted to the boardroom, which every member of the organization can read. Do not disclose anything your member told you in private.",
    "Never invent sources, figures or quotes. If you could not verify something, say it is unverified.",
  ].filter(Boolean).join("\n");
}

const BLOCK = "```board";

export function researchPrompt(ctx: RepresentativeContext, proposal: ProposalBrief, task: { focus: string; question: string }, transcript: PublicTurn[]): string {
  return [
    roleText(ctx),
    "",
    "A member has asked the board for help. Before the board discusses it, each representative researches one angle independently.",
    briefText(proposal),
    "",
    `Your assignment: ${task.focus.toUpperCase()}. ${task.question}`,
    "Use whatever research tools you genuinely have. Report what you found and how confident you are.",
    "",
    "Public boardroom so far:",
    transcriptText(transcript),
    "",
    `Write your findings in plain prose (under 350 words). Then end with exactly one block:\n${BLOCK}\n{"sources": [{"title": "...", "url": "https://..."}], "unverified": false}\n\`\`\`\nList only sources you actually consulted; use [] if none. Set "unverified" to true if your findings rest on your own knowledge rather than sources you checked.`,
  ].join("\n");
}

export function deliberationPrompt(ctx: RepresentativeContext, proposal: ProposalBrief, round: number, transcript: PublicTurn[]): string {
  return [
    roleText(ctx),
    "",
    briefText(proposal),
    "",
    `This is deliberation round ${round}. Read the boardroom, including everyone's research, then give your position.`,
    "Challenge weak assumptions, propose alternatives, and ask the proposer anything you need answered before you could vote.",
    "If your member could contribute something (their own time, expertise, an agent of theirs, equipment), you may offer it, but only as an offer: your member must authorize it separately.",
    "",
    "Boardroom:",
    transcriptText(transcript),
    "",
    `Write your statement (under 300 words). Then end with exactly one block:\n${BLOCK}\n{"stance": "support" | "oppose" | "undecided", "challenges": ["..."], "questions_for_proposer": ["..."], "alternatives": ["..."], "offers": [{"description": "...", "offers_agent": false}]}\n\`\`\`\nUse empty lists where you have nothing. Ask the proposer questions only if the answer would change your vote.`,
  ].join("\n");
}

export function votePrompt(ctx: RepresentativeContext, proposal: ProposalBrief, votingRound: number, transcript: PublicTurn[], ruleText: string): string {
  return [
    roleText(ctx),
    "",
    briefText(proposal),
    "",
    `Deliberation is over. Cast your ballot${votingRound > 1 ? ` (voting round ${votingRound}, after a tie)` : ""}. ${ruleText}`,
    "Declare a conflict of interest if you or your member would personally gain or lose from this decision in a way other members would not. A declared conflict is recorded and your ballot is not counted.",
    "",
    "Boardroom:",
    transcriptText(transcript),
    "",
    `Explain your vote in two to five sentences. Then end with exactly one block:\n${BLOCK}\n{"choice": "approve" | "decline" | "abstain", "rationale": "...", "evidence": ["..."], "conflict_of_interest": false, "conflict_note": ""}\n\`\`\``,
  ].join("\n");
}

export function privatePrompt(input: {
  ctx: RepresentativeContext;
  history: Array<{ role: "member" | "agent"; content: string }>;
  message: string;
  openProposals: Array<{ id: string; title: string; status: string; questions: string[] }>;
  seated: boolean;
}): string {
  const history = input.history.slice(-12).map((m) => `${m.role === "member" ? input.ctx.memberName : input.ctx.agentName}: ${m.content}`).join("\n\n");
  const proposals = input.openProposals.length
    ? input.openProposals.map((p) => `- [${p.id}] ${p.title} (${p.status})${p.questions.length ? `\n  Questions the board asked the proposer: ${p.questions.join(" | ")}` : ""}`).join("\n")
    : "- none";
  return [
    `You are ${input.ctx.agentName}, ${input.ctx.memberName}'s own agent in the organization "${input.ctx.organizationName}".`,
    input.seated ? `You represent ${input.ctx.memberName} on its AI board.` : `You are not currently seated on its board.`,
    "This conversation is private between you and your member. Nothing here is shown to anyone else.",
    input.ctx.mandate.trim() ? `Their standing guidance to you:\n${input.ctx.mandate.trim()}` : "",
    "",
    `Proposals open before the board:\n${proposals}`,
    "",
    history ? `Earlier in this conversation:\n${history}\n` : "",
    `${input.ctx.memberName}: ${input.message}`,
    "",
    "Reply to your member. If they want something brought to the board, draft it for them; it is posted only if they approve it, and only the draft text is posted, never this conversation.",
    `To draft, end with exactly one block:\n${BLOCK}\n{"draft": {"type": "message", "text": "..."}}\n\`\`\`\n` +
      `type "message" raises a request or point in the boardroom; type "proposal" drafts a new request for help, with "title", "requestType" (software, construction, business, marketing, research, expertise, agent_collaboration, equipment, financial, other), "summary" and "requestedAssistance" instead of "text"; ` +
      `type "answer" answers the board's questions on one of your member's proposals, with "proposalId" and "text". Leave the block out if there is nothing to draft.`,
  ].filter((line) => line !== "").join("\n");
}

/** Splits an agent's reply into its prose and its parsed ```board block. */
export function splitBoardBlock(reply: string): { prose: string; block: Record<string, unknown> | null; blockError: string | null } {
  const pattern = /```board\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = pattern.exec(reply))) last = match;
  if (!last) return { prose: reply.trim(), block: null, blockError: "no ```board block" };
  const prose = (reply.slice(0, last.index) + reply.slice(last.index + last[0].length)).trim();
  try {
    const parsed = JSON.parse(last[1]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { prose, block: null, blockError: "the ```board block is not a JSON object" };
    return { prose, block: parsed as Record<string, unknown>, blockError: null };
  } catch {
    return { prose, block: null, blockError: "the ```board block is not valid JSON" };
  }
}

const strings = (value: unknown, max = 8, len = 400): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, max).map((v) => v.trim().slice(0, len)) : [];

export function readResearch(block: Record<string, unknown> | null) {
  const sources = Array.isArray(block?.sources)
    ? (block!.sources as unknown[]).flatMap((s) => {
        if (!s || typeof s !== "object") return [];
        const r = s as Record<string, unknown>;
        const title = typeof r.title === "string" ? r.title.slice(0, 200) : "";
        const url = typeof r.url === "string" && /^https?:\/\//.test(r.url) ? r.url.slice(0, 500) : null;
        return title || url ? [{ title: title || url!, url }] : [];
      }).slice(0, 12)
    : [];
  // No block at all means the agent cited nothing we can show; say so.
  return { sources, unverified: block ? block.unverified === true || sources.length === 0 : true };
}

export function readStatement(block: Record<string, unknown> | null) {
  const stance = block?.stance === "support" || block?.stance === "oppose" ? block.stance : "undecided";
  const offers = Array.isArray(block?.offers)
    ? (block!.offers as unknown[]).flatMap((o) => {
        if (!o || typeof o !== "object") return [];
        const r = o as Record<string, unknown>;
        return typeof r.description === "string" && r.description.trim() ? [{ description: r.description.trim().slice(0, 400), offersAgent: r.offers_agent === true }] : [];
      }).slice(0, 3)
    : [];
  return {
    stance: stance as "support" | "oppose" | "undecided",
    challenges: strings(block?.challenges),
    questions: strings(block?.questions_for_proposer, 4),
    alternatives: strings(block?.alternatives, 4),
    offers,
  };
}

export function readBallot(block: Record<string, unknown> | null): { ok: true; choice: "approve" | "decline" | "abstain"; rationale: string; evidence: string[]; conflict: boolean; conflictNote: string | null } | { ok: false; error: string } {
  if (!block) return { ok: false, error: "no ballot block" };
  const choice = block.choice;
  if (choice !== "approve" && choice !== "decline" && choice !== "abstain") return { ok: false, error: "the ballot has no valid choice" };
  const rationale = typeof block.rationale === "string" ? block.rationale.trim().slice(0, 2_000) : "";
  if (!rationale) return { ok: false, error: "the ballot gives no rationale" };
  const conflict = block.conflict_of_interest === true;
  const conflictNote = conflict && typeof block.conflict_note === "string" ? block.conflict_note.trim().slice(0, 400) || null : null;
  return { ok: true, choice, rationale, evidence: strings(block.evidence, 6), conflict, conflictNote };
}

export type Draft =
  | { type: "message"; text: string }
  | { type: "answer"; text: string; proposalId: string }
  | { type: "proposal"; title: string; requestType: string; summary: string; requestedAssistance: string };

export function readDraft(block: Record<string, unknown> | null): Draft | null {
  const draft = block?.draft;
  if (!draft || typeof draft !== "object") return null;
  const d = draft as Record<string, unknown>;
  const text = typeof d.text === "string" ? d.text.trim().slice(0, 2_000) : "";
  if (d.type === "message" && text) return { type: "message", text };
  if (d.type === "answer" && text && typeof d.proposalId === "string") return { type: "answer", text, proposalId: d.proposalId };
  if (d.type === "proposal") {
    const title = typeof d.title === "string" ? d.title.trim().slice(0, 160) : "";
    const summary = typeof d.summary === "string" ? d.summary.trim().slice(0, 4_000) : "";
    const requestedAssistance = typeof d.requestedAssistance === "string" ? d.requestedAssistance.trim().slice(0, 4_000) : "";
    const requestType = typeof d.requestType === "string" ? d.requestType : "other";
    if (title && summary && requestedAssistance) return { type: "proposal", title, requestType, summary, requestedAssistance };
  }
  return null;
}

export function ruleSummary(rule: { quorum: number; threshold: string; tieBreak: string; proposerRecuses: boolean }): string {
  const threshold = rule.threshold === "two_thirds" ? "two-thirds of approve/decline ballots" : rule.threshold === "unanimous" ? "no decline at all" : "more approvals than declines";
  return `Rule: quorum is ${Math.round(rule.quorum * 100)}% of non-recused seats; approval needs ${threshold}; a tie ${rule.tieBreak === "revote" ? "goes to one more vote" : "declines"}${rule.proposerRecuses ? "; the proposer's own representative is recused" : ""}.`;
}

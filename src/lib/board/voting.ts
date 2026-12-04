// The rules a proposal is decided under. Pure functions, no database: the
// rule is frozen onto the proposal when it is submitted, and the tally is
// recomputed from ballots, so anyone can check an outcome by hand.
//
//   Seats      every representative seated when voting closes.
//   Recused    a ballot whose agent declared a conflict of interest, or the
//              proposer's own representative when proposerRecuses is on. It
//              is recorded and shown, never counted, and the seat is taken
//              out of the quorum base.
//   Quorum     ceil(quorum × (seats − recused)) counted ballots, at least 1.
//              Abstentions are present: they count toward quorum.
//   Majority   decided among approve + decline only:
//                simple      approve > decline
//                two_thirds  approve ≥ ⅔ of (approve + decline)
//                unanimous   approve ≥ 1 and decline = 0
//   Tie        (simple only, approve = decline > 0) tieBreak "decline"
//              declines; "revote" asks for one more round of ballots, and a
//              second tie declines.
//   Nobody     approve + decline = 0 (everyone abstained) declines.

export type Threshold = "simple" | "two_thirds" | "unanimous";
export type TieBreak = "decline" | "revote";

export interface VotingRule {
  quorum: number;
  threshold: Threshold;
  tieBreak: TieBreak;
  proposerRecuses: boolean;
}

export const DEFAULT_VOTING_RULE: VotingRule = { quorum: 0.5, threshold: "simple", tieBreak: "decline", proposerRecuses: true };

export interface ExecutionBudget {
  /** Every agent turn of any kind counts, including failed ones. */
  maxAgentTurns: number;
  turnTimeoutMs: number;
  maxRounds: number;
  maxClarifications: number;
  /** Times an interrupted run is picked back up before it is marked stalled. */
  maxRecoveries: number;
}

export const DEFAULT_BUDGET: ExecutionBudget = { maxAgentTurns: 60, turnTimeoutMs: 4 * 60_000, maxRounds: 2, maxClarifications: 2, maxRecoveries: 2 };

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback;

/** Reads a stored or submitted rule, keeping only known fields within range. */
export function parseVotingRule(value: unknown, base: VotingRule = DEFAULT_VOTING_RULE): VotingRule {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    quorum: clamp(raw.quorum, 0.1, 1, base.quorum),
    threshold: raw.threshold === "two_thirds" || raw.threshold === "unanimous" || raw.threshold === "simple" ? raw.threshold : base.threshold,
    tieBreak: raw.tieBreak === "revote" || raw.tieBreak === "decline" ? raw.tieBreak : base.tieBreak,
    proposerRecuses: typeof raw.proposerRecuses === "boolean" ? raw.proposerRecuses : base.proposerRecuses,
  };
}

export function parseBudget(value: unknown, base: ExecutionBudget = DEFAULT_BUDGET): ExecutionBudget {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    maxAgentTurns: Math.round(clamp(raw.maxAgentTurns, 4, 200, base.maxAgentTurns)),
    turnTimeoutMs: Math.round(clamp(raw.turnTimeoutMs, 30_000, 15 * 60_000, base.turnTimeoutMs)),
    maxRounds: Math.round(clamp(raw.maxRounds, 1, 4, base.maxRounds)),
    maxClarifications: Math.round(clamp(raw.maxClarifications, 0, 5, base.maxClarifications)),
    maxRecoveries: Math.round(clamp(raw.maxRecoveries, 0, 5, base.maxRecoveries)),
  };
}

export type Choice = "approve" | "decline" | "abstain";

export interface BallotInput {
  seatId: string;
  memberUserId: string;
  choice: Choice;
  conflictOfInterest: boolean;
}

export interface Tally {
  approve: number;
  decline: number;
  abstain: number;
  recused: number;
  counted: number;
  seats: number;
  quorum: number;
  quorumMet: boolean;
}

export type Decision =
  | { outcome: "approved"; reason: string; tally: Tally }
  | { outcome: "declined"; reason: string; tally: Tally }
  | { outcome: "no_quorum"; reason: string; tally: Tally }
  | { outcome: "revote"; reason: string; tally: Tally };

/** Whether a ballot is set aside for a conflict of interest under `rule`. */
export function isRecused(ballot: Pick<BallotInput, "memberUserId" | "conflictOfInterest">, rule: VotingRule, proposerUserId: string): boolean {
  return ballot.conflictOfInterest || (rule.proposerRecuses && ballot.memberUserId === proposerUserId);
}

export function tallyBallots(input: { ballots: BallotInput[]; seatCount: number; rule: VotingRule; proposerUserId: string }): Tally {
  const recusedSeats = new Set<string>();
  let approve = 0, decline = 0, abstain = 0;
  for (const ballot of input.ballots) {
    if (isRecused(ballot, input.rule, input.proposerUserId)) { recusedSeats.add(ballot.seatId); continue; }
    if (ballot.choice === "approve") approve++;
    else if (ballot.choice === "decline") decline++;
    else abstain++;
  }
  const recused = recusedSeats.size;
  const eligible = Math.max(input.seatCount - recused, 0);
  const quorum = Math.max(1, Math.ceil(input.rule.quorum * eligible));
  const counted = approve + decline + abstain;
  return { approve, decline, abstain, recused, counted, seats: input.seatCount, quorum, quorumMet: counted >= quorum };
}

export function decide(input: { ballots: BallotInput[]; seatCount: number; rule: VotingRule; proposerUserId: string; votingRound: number }): Decision {
  const tally = tallyBallots(input);
  if (!tally.quorumMet) {
    return { outcome: "no_quorum", reason: `Quorum not met: ${tally.counted} of the ${tally.quorum} ballots needed were cast.`, tally };
  }
  const decisive = tally.approve + tally.decline;
  if (decisive === 0) return { outcome: "declined", reason: "Every counted representative abstained, so nothing carried.", tally };

  if (input.rule.threshold === "unanimous") {
    return tally.decline === 0
      ? { outcome: "approved", reason: `Unanimous: ${tally.approve} approve.`, tally }
      : { outcome: "declined", reason: `Needed unanimity; ${tally.decline} declined.`, tally };
  }
  if (input.rule.threshold === "two_thirds") {
    return tally.approve * 3 >= decisive * 2
      ? { outcome: "approved", reason: `Two-thirds reached: ${tally.approve} of ${decisive}.`, tally }
      : { outcome: "declined", reason: `Two-thirds not reached: ${tally.approve} of ${decisive}.`, tally };
  }
  if (tally.approve > tally.decline) return { outcome: "approved", reason: `Majority: ${tally.approve} approve to ${tally.decline} decline.`, tally };
  if (tally.decline > tally.approve) return { outcome: "declined", reason: `Majority: ${tally.decline} decline to ${tally.approve} approve.`, tally };
  if (input.rule.tieBreak === "revote" && input.votingRound < 2) {
    return { outcome: "revote", reason: `Tied ${tally.approve}–${tally.decline}. One more round of ballots.`, tally };
  }
  return { outcome: "declined", reason: `Tied ${tally.approve}–${tally.decline}; a tie does not carry.`, tally };
}

export const REQUEST_TYPES = [
  "software", "construction", "business", "marketing", "research", "expertise", "agent_collaboration", "equipment", "financial", "other",
] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_TYPE_LABELS: Record<RequestType, string> = {
  software: "Software build",
  construction: "Construction project",
  business: "Business idea",
  marketing: "Marketing",
  research: "Research",
  expertise: "Expertise",
  agent_collaboration: "Agent collaboration",
  equipment: "Equipment or resources",
  financial: "Financial support",
  other: "Other",
};

export function isRequestType(value: unknown): value is RequestType {
  return typeof value === "string" && (REQUEST_TYPES as readonly string[]).includes(value);
}

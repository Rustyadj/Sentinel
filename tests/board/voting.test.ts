// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readBallot, readDraft, readResearch, readStatement, splitBoardBlock } from "@/lib/board/prompts";
import { decide, DEFAULT_VOTING_RULE, parseBudget, parseVotingRule, tallyBallots, type BallotInput, type VotingRule } from "@/lib/board/voting";

const PROPOSER = "proposer";
const ballot = (seatId: string, choice: BallotInput["choice"], memberUserId = `member-${seatId}`, conflictOfInterest = false): BallotInput => ({ seatId, memberUserId, choice, conflictOfInterest });
const rule = (over: Partial<VotingRule> = {}): VotingRule => ({ ...DEFAULT_VOTING_RULE, proposerRecuses: false, ...over });

describe("the voting rules", () => {
  it("approves on a simple majority of approve over decline", () => {
    const d = decide({ ballots: [ballot("a", "approve"), ballot("b", "approve"), ballot("c", "decline")], seatCount: 3, rule: rule(), proposerUserId: PROPOSER, votingRound: 1 });
    expect(d.outcome).toBe("approved");
    expect(d.tally).toMatchObject({ approve: 2, decline: 1, abstain: 0, recused: 0, quorum: 2, quorumMet: true });
  });

  it("counts abstentions toward quorum but not toward the majority", () => {
    const d = decide({ ballots: [ballot("a", "approve"), ballot("b", "abstain"), ballot("c", "abstain")], seatCount: 4, rule: rule(), proposerUserId: PROPOSER, votingRound: 1 });
    expect(d.tally.quorumMet).toBe(true);
    expect(d.outcome).toBe("approved");
  });

  it("does not decide without quorum", () => {
    const d = decide({ ballots: [ballot("a", "approve")], seatCount: 5, rule: rule(), proposerUserId: PROPOSER, votingRound: 1 });
    expect(d.outcome).toBe("no_quorum");
    expect(d.tally.quorum).toBe(3);
  });

  it("declines when everyone counted abstains", () => {
    expect(decide({ ballots: [ballot("a", "abstain"), ballot("b", "abstain")], seatCount: 2, rule: rule(), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("declined");
  });

  it("recuses a declared conflict and the proposer's own representative, and shrinks the quorum base", () => {
    const ballots = [ballot("p", "approve", PROPOSER), ballot("a", "approve", "a", true), ballot("b", "decline"), ballot("c", "approve")];
    const t = tallyBallots({ ballots, seatCount: 4, rule: rule({ proposerRecuses: true }), proposerUserId: PROPOSER });
    expect(t).toMatchObject({ approve: 1, decline: 1, recused: 2, counted: 2, quorum: 1 });
    // Without proposer recusal the proposer's approval counts.
    expect(tallyBallots({ ballots, seatCount: 4, rule: rule({ proposerRecuses: false }), proposerUserId: PROPOSER }).approve).toBe(2);
  });

  it("breaks a tie by declining, or by one more vote, then declining", () => {
    const tied = [ballot("a", "approve"), ballot("b", "decline")];
    expect(decide({ ballots: tied, seatCount: 2, rule: rule(), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("declined");
    expect(decide({ ballots: tied, seatCount: 2, rule: rule({ tieBreak: "revote" }), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("revote");
    expect(decide({ ballots: tied, seatCount: 2, rule: rule({ tieBreak: "revote" }), proposerUserId: PROPOSER, votingRound: 2 }).outcome).toBe("declined");
  });

  it("applies two-thirds and unanimity thresholds", () => {
    const twoToOne = [ballot("a", "approve"), ballot("b", "approve"), ballot("c", "decline")];
    expect(decide({ ballots: twoToOne, seatCount: 3, rule: rule({ threshold: "two_thirds" }), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("approved");
    expect(decide({ ballots: [...twoToOne, ballot("d", "decline")], seatCount: 4, rule: rule({ threshold: "two_thirds" }), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("declined");
    expect(decide({ ballots: twoToOne, seatCount: 3, rule: rule({ threshold: "unanimous" }), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("declined");
    expect(decide({ ballots: [ballot("a", "approve"), ballot("b", "abstain")], seatCount: 2, rule: rule({ threshold: "unanimous" }), proposerUserId: PROPOSER, votingRound: 1 }).outcome).toBe("approved");
  });

  it("reads stored rules and budgets defensively", () => {
    expect(parseVotingRule({ quorum: 7, threshold: "everyone", tieBreak: "revote", injected: true })).toEqual({ ...DEFAULT_VOTING_RULE, quorum: 1, tieBreak: "revote" });
    expect(parseBudget({ maxAgentTurns: 1_000_000, maxRounds: 0 })).toMatchObject({ maxAgentTurns: 200, maxRounds: 1 });
  });
});

describe("reading what an agent said", () => {
  it("splits prose from the last board block", () => {
    const { prose, block } = splitBoardBlock('I support this.\n```board\n{"stance":"oppose"}\n```\nMore.\n```board\n{"stance":"support"}\n```');
    expect(block).toEqual({ stance: "support" });
    expect(prose).toContain("I support this.");
    expect(prose).not.toContain('"stance":"support"');
  });

  it("refuses a ballot it cannot read instead of guessing", () => {
    expect(readBallot(null)).toEqual({ ok: false, error: "no ballot block" });
    expect(readBallot({ choice: "yes", rationale: "fine" }).ok).toBe(false);
    expect(readBallot({ choice: "approve", rationale: "" }).ok).toBe(false);
    expect(readBallot({ choice: "approve", rationale: "Good value.", conflict_of_interest: true, conflict_note: "my member sells this" })).toMatchObject({ ok: true, conflict: true, conflictNote: "my member sells this" });
    expect(splitBoardBlock("```board\n{not json}\n```").blockError).toMatch(/not valid JSON/);
  });

  it("marks research without checked sources as unverified and drops non-http links", () => {
    expect(readResearch(null)).toEqual({ sources: [], unverified: true });
    expect(readResearch({ sources: [{ title: "Spec", url: "https://example.com/spec" }, { title: "x", url: "javascript:alert(1)" }], unverified: false })).toEqual({
      sources: [{ title: "Spec", url: "https://example.com/spec" }, { title: "x", url: null }], unverified: false,
    });
  });

  it("keeps only well-formed statements, offers and drafts", () => {
    const s = readStatement({ stance: "maybe", questions_for_proposer: ["Budget?", 3, ""], offers: [{ description: "Two days of review", offers_agent: true }, { nope: 1 }] });
    expect(s.stance).toBe("undecided");
    expect(s.questions).toEqual(["Budget?"]);
    expect(s.offers).toEqual([{ description: "Two days of review", offersAgent: true }]);
    expect(readDraft({ draft: { type: "answer", text: "We have $5k.", proposalId: "p1" } })).toEqual({ type: "answer", text: "We have $5k.", proposalId: "p1" });
    expect(readDraft({ draft: { type: "proposal", title: "Only a title" } })).toBeNull();
    expect(readDraft({ draft: { type: "shell", text: "rm -rf" } })).toBeNull();
  });
});

import { expect, it } from "bun:test";
import * as fc from "fast-check";
import { runGates } from "../src/control/gates.js";
import { parseVoteFromOutput, tallyVotes } from "../src/governance/voting.js";
import { DEFAULT_CONFIG, type Proposal, type VotePosition } from "../src/types/index.js";

const position = fc.constantFrom<VotePosition>("for", "against", "abstain");
const weight = fc.integer({ min: 1, max: 3 });
const percent = fc.integer({ min: 1, max: 100 });
const options = { numRuns: process.env.DAO_NIGHTLY === "1" ? 5000 : 500 };
const council = fc.array(fc.record({ weight, vote: fc.option(position) }), { minLength: 1, maxLength: 24 });

function ballot(members: { weight: number; vote: VotePosition | null }[]) {
  const electorate = members.map(({ weight }, i) => ({ id: String(i), weight }));
  const proposal: Proposal = {
    id: 1,
    title: "Ballot",
    type: "product-feature",
    description: "test",
    proposedBy: "user",
    status: "deliberating",
    createdAt: "2031-01-01T00:00:00.000Z",
    agentOutputs: [],
    votes: members.flatMap(({ vote, weight }, i) =>
      vote === null
        ? []
        : [
            {
              agentId: String(i),
              agentName: `Agent ${i}`,
              position: vote,
              weight,
              reasoning: "test",
            },
          ],
    ),
  };
  return { electorate, proposal };
}

it("adding a silent elector cannot improve participation or change the approval score", () => {
  fc.assert(
    fc.property(council, weight, (members, extra) => {
      const { electorate, proposal } = ballot(members);
      const before = tallyVotes(proposal, DEFAULT_CONFIG, electorate);
      const after = tallyVotes(proposal, DEFAULT_CONFIG, [...electorate, { id: "silent", weight: extra }]);
      const cast = members.reduce((sum, m) => sum + (m.vote === null ? 0 : m.weight), 0);
      const possible = members.reduce((sum, m) => sum + m.weight, extra);
      expect(after.quorumPercent).toBe(Math.round((cast / possible) * 100));
      expect(after.quorumPercent).toBeLessThanOrEqual(before.quorumPercent);
      expect(after.quorumMet && !before.quorumMet).toBe(false);
      expect(after.approvalScore).toBe(before.approvalScore);
      expect(after.approved && !before.approved).toBe(false);
    }),
    options,
  );
});

it("reversing the ballot changes neither the weighted totals nor the decision", () => {
  fc.assert(
    fc.property(council, (members) => {
      const { electorate, proposal } = ballot(members);
      const before = tallyVotes(proposal, DEFAULT_CONFIG, electorate);
      const reversed = [...proposal.votes].reverse();
      const after = tallyVotes({ ...proposal, votes: reversed }, DEFAULT_CONFIG, electorate);
      expect(after).toEqual({ ...before, votes: reversed });
    }),
    options,
  );
});

it("tally and blocking gates enforce the minimum integer weights, not rounded percentages", () => {
  fc.assert(
    fc.property(council, percent, percent, (members, quorumPercent, approvalPercent) => {
      const { electorate, proposal } = ballot(members);
      const config = {
        ...DEFAULT_CONFIG,
        requiredGates: ["quorum-quality", "type-specific-quality"],
        typeQuorum: { "product-feature": { quorumPercent, approvalPercent, description: "test" } },
      };
      const total = members.reduce((sum, m) => sum + m.weight, 0);
      const sumFor = (vote: (typeof members)[number]["vote"]) =>
        members.reduce((sum, m) => sum + (m.vote === vote ? m.weight : 0), 0);
      const yes = sumFor("for");
      const decisive = yes + sumFor("against");
      const quorum = total - sumFor(null) >= Math.ceil((total * quorumPercent) / 100);
      const approved = quorum && decisive > 0 && yes >= Math.ceil((decisive * approvalPercent) / 100);
      const tally = tallyVotes(proposal, config, electorate);
      expect(tally.quorumMet).toBe(quorum);
      expect(tally.approved).toBe(approved);
      const control = runGates({ ...proposal, status: "approved" }, config, { electorate, now: proposal.createdAt });
      expect(control.allGatesPassed).toBe(approved);
      expect(control.blockerCount).toBe(Number(!quorum) + Number(!approved));
    }),
    options,
  );
});

it("fenced examples and delegated votes cannot supply or replace the parent vote", () => {
  fc.assert(
    fc.property(
      fc.option(position),
      position,
      fc.constantFrom("## Vote", "Vote:", "  Vote"),
      fc.string(),
      (parent, child, heading, text) => {
        const content = [
          "```",
          "## Vote",
          child,
          "```",
          heading,
          parent ?? "",
          "## Delegated Facets",
          "## Vote",
          child,
          text,
        ].join("\n");
        expect(parseVoteFromOutput("parent", "Parent", 2, content)?.position).toBe(parent ?? undefined);
      },
    ),
    options,
  );
});

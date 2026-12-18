import { expect, it, mock } from "bun:test";
import { RejectProposalUseCase } from "../src/application/proposals/reject-proposal.use-case.js";
import { tallyVotes } from "../src/governance/voting.js";
import { PersistConflictError } from "../src/ports/persist-conflict.js";
import { createInitialState, DEFAULT_CONFIG, type Proposal } from "../src/types/index.js";

const clock = { now: () => "2031-01-01T00:00:00.000Z" };

function proposal(votes: Proposal["votes"] = []): Proposal {
  return {
    id: 1,
    title: "Example",
    description: "Example",
    proposedBy: "user",
    type: "product-feature",
    status: "open",
    createdAt: clock.now(),
    agentOutputs: [],
    votes,
  };
}

it("unanimous abstention counts toward quorum but never grants approval", () => {
  const p = proposal([{ agentId: "a", agentName: "A", position: "abstain", reasoning: "unsure", weight: 3 }]);
  expect(tallyVotes(p, DEFAULT_CONFIG, [{ id: "a", weight: 3 }])).toMatchObject({
    quorumMet: true,
    approved: false,
    approvalScore: 0,
  });
});

it("a concurrent execution wins over a stale rejection without a second write or a phantom audit", async () => {
  let state = createInitialState("/tmp/dao-conflict");
  state.initialized = true;
  state.proposals.push({ ...proposal(), status: "controlled" });
  const committed = structuredClone(state);
  committed.proposals = [{ ...proposal(), status: "executed", resolvedAt: clock.now() }];
  const persist = mock(async () => {
    throw new PersistConflictError("stale revision", true);
  });
  const reload = mock(async () => {
    state = structuredClone(committed);
  });
  const repository = { get: () => state, persist, reload, markArchivedDirty() {} };
  const result = await new RejectProposalUseCase({ repository, clock }).execute({
    proposalId: 1,
    actor: "cli-user",
    reason: "scope changed",
  });
  expect(result.ok).toBe(false);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(state).toEqual(committed);
});

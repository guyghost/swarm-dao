import { expect, it } from "bun:test";
import { runGates } from "../src/control/gates.js";
import { dispatchProposalEvent } from "../src/governance/proposal.utils.js";
import { tallyVotes } from "../src/governance/voting.js";
import type { ProposalEvent } from "../src/models/proposal.machine.js";
import { DEFAULT_CONFIG, type Proposal, type ProposalStatus } from "../src/types/index.js";

type EventName = ProposalEvent["type"];
type Edges = Partial<Record<EventName, ProposalStatus>>;

// Independent oracle. Missing edges mean refusal, not a successful self-transition.
const active = { DISCARD: "rejected", ERROR: "failed" } as const;
const edges: Record<ProposalStatus, Edges> = {
  open: { ...active, DELIBERATE: "deliberating" },
  deliberating: { ...active, ABORT_DELIBERATION: "open", APPROVE: "approved", REJECT: "rejected" },
  approved: { ...active, CONTROL_PASS: "controlled", CONTROL_FAIL: "failed", FAIL: "failed", REJECT: "rejected" },
  controlled: { ...active, EXECUTE_SUCCESS: "executed", FAIL: "failed" },
  failed: { REJECT: "rejected" },
  executed: {},
  rejected: {},
};

const clock = { now: () => "2031-01-01T00:00:00.000Z" };
const config = { ...DEFAULT_CONFIG, requiredGates: ["quorum-quality", "type-specific-quality"] };
const electorate = [{ id: "a", weight: 1 }];
const initial: Proposal = {
  id: 1,
  title: "Test",
  description: "test",
  proposedBy: "user",
  type: "product-feature",
  status: "open",
  agentOutputs: [],
  createdAt: clock.now(),
  votes: [{ agentId: "a", agentName: "A", weight: 1, position: "for", reasoning: "yes" }],
};
// Keep successful payloads even when the live electorate cannot reach quorum.
const events: { [K in EventName]: Extract<ProposalEvent, { type: K }> } = {
  APPROVE: { type: "APPROVE", tally: tallyVotes(initial, config, electorate) },
  CONTROL_PASS: { type: "CONTROL_PASS", result: runGates(initial, config, { electorate, now: clock.now() }) },
  ERROR: { type: "ERROR", message: "interrupted" },
  FAIL: { type: "FAIL" },
  DISCARD: { type: "DISCARD" },
  DELIBERATE: { type: "DELIBERATE" },
  ABORT_DELIBERATION: { type: "ABORT_DELIBERATION" },
  REJECT: { type: "REJECT" },
  CONTROL_FAIL: { type: "CONTROL_FAIL" },
  EXECUTE_SUCCESS: { type: "EXECUTE_SUCCESS" },
};

it("explores every state/event pair from open, including rejected events and failed guards", () => {
  // Breadth-first search: expand one reachable snapshot per state, bounding cycles.
  const reached = new Map<ProposalStatus, Proposal>([["open", structuredClone(initial)]]);
  for (const [state, snapshot] of reached) {
    for (const event of Object.values(events)) {
      const target = edges[state][event.type];
      const label = `${state} + ${event.type}`;
      const proposal = structuredClone(snapshot);
      const result = dispatchProposalEvent(proposal, event, { clock, config, electorate });
      expect(result.ok, label).toBe(target !== undefined);
      if (!target) {
        expect(proposal, label).toEqual(snapshot);
        continue;
      }
      expect(proposal.status, label).toBe(target);
      expect(proposal.resolvedAt, label).toBe(target === "executed" || target === "rejected" ? clock.now() : undefined);
      if (!reached.has(target)) reached.set(target, proposal);
      if (event.type === "APPROVE" || event.type === "CONTROL_PASS") {
        const blocked = structuredClone(snapshot);
        const silent = { id: "absent", weight: 3 };
        const denied = dispatchProposalEvent(blocked, event, { clock, config, electorate: [...electorate, silent] });
        expect(denied.ok, `${label} without quorum`).toBe(false);
        expect(blocked, label).toEqual(snapshot);
      }
    }
  }
  expect(reached.size).toBe(Object.keys(edges).length);
});

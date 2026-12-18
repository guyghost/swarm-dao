# Proposal Lifecycle State Machine

The proposal lifecycle is modelled as an **XState v5 machine** that is the
sole source of truth for every status transition. There is exactly one
sanctioned way to move a proposal between statuses — the dispatch service
`dispatchProposalEvent`. No code mutates `proposal.status` directly.

## Why a model, not a matrix

This project follows a strict discipline:

> **Model → Review → Implement → Verify.** If the behaviour cannot be
> modelled, it is not ready to be implemented. If a state transition
> depends on an LLM, the architecture is wrong. **The LLM produces
> signals; the model decides.**

The previous design kept two parallel systems — a 15-state XState machine
that nothing drove, and a hand-rolled `VALID_TRANSITIONS` matrix that ran
production. This file documents the distilled replacement: the 7 statuses
that actually exist, the events that move between them, and the guards
that make permissions into invariants of the model.

## The model

Seven states, mirroring `ProposalStatus` one-for-one:

```text
open         ──DELIBERATE──▶  deliberating
open         ──DISCARD────▶   rejected

deliberating ──APPROVE[tallyApproved]──▶  approved
deliberating ──REJECT─────────────────▶   rejected
deliberating ──ABORT_DELIBERATION─────▶   open

approved     ──CONTROL_PASS[gatesPassed]──▶  controlled
approved     ──CONTROL_FAIL────────────────▶  failed
approved     ──REJECT | DISCARD────────────▶  rejected
approved     ──FAIL────────────────────────▶  failed

controlled   ──EXECUTE_SUCCESS──▶  executed
controlled   ──FAIL─────────────▶  failed
controlled   ──DISCARD──────────▶  rejected

executed   ─ final
failed     ──REJECT────────────▶  rejected
rejected   ─ final
```

Two **escape hatches** are available from `open`, `deliberating`, `approved` and `controlled`:

- `DISCARD` → `rejected` (explicit cancellation by an operator)
- `ERROR { message }` → `failed` (any unrecoverable runtime error)

Only `executed` and `rejected` are final. `failed` permits only `REJECT`
to record an auditable closure; it cannot resume execution. An interrupted
deliberation can instead return to `open` before a decision is made.

### Distill decisions

- **No `executing` transitory state.** The current runtime executes
  proposals synchronously; nothing observes an intermediate state.
  Success or failure is an explicit `EXECUTE_SUCCESS` / `FAIL` event.
- **No retry.** The old machine carried a 3× retry loop that production
  never wired up. If async execution arrives later, the model will grow
  from the shape the runtime actually takes.
- **Only two guards.** Risk-zone / mandatory-dry-run is already enforced
  upstream by the `mandatory-dry-run` control gate in
  `control/gates.ts`, which makes `ControlCheckResult.allGatesPassed`
  false for red-zone proposals without a dry run. Duplicating that here
  would be unearned complexity.

## Guards (permissions as invariants)

| Guard | Fires on | Condition |
| --- | --- | --- |
| `tallyApproved` | `APPROVE` | Recomputed tally from current votes and electorate approves |
| `gatesPassed` | `CONTROL_PASS` | Replayed gates pass with no blockers in the current DAO context |

A guard that fails leaves the proposal in its current state; the
dispatch service reports the transition as rejected (see below).

## The dispatch service

`dispatchProposalEvent(proposal, event, options): DispatchResult` is the only
sanctioned mutation path. It:

1. Refuses to act if the proposal is already in a final status
   (`isProposalFinal`) — terminal immutability is explicit, not an
   XState implementation detail.
2. Rehydrates an actor at the proposal's persisted status via
   `createProposalMachine(initial)`.
3. Asks the actor `.can(event)` (guards evaluated).
4. If allowed, sends the event and writes the new status and
   `resolvedAt` back onto the proposal. On a terminal transition it
   stamps `resolvedAt`.
5. Returns `{ ok: true, status }` or `{ ok: false, error }`.

```ts
import { dispatchProposalEvent, type Proposal } from "@guyghost/swarm-dao-core";

const result = dispatchProposalEvent(proposal, { type: "DELIBERATE" });
if (!result.ok) {
  console.warn(result.error); // e.g. guard failed or terminal
}
```

The event payload is not authority. Both guarded events require `config`.
Pass the same electorate, dependency list and DAO root used by the original
checks, so a replay sees silent voters and in-flight delegation markers.

```ts
const options = { config: state.config, electorate: state.agents,
  allProposals: state.proposals, daoRoot: state.daoRoot };
// In deliberation:
dispatchProposalEvent(proposal, { type: "APPROVE", tally }, options);
// Later, in control:
dispatchProposalEvent(proposal, { type: "CONTROL_PASS", result: control }, options);
```

## What was removed

- `VALID_TRANSITIONS` / `canTransition` / `transitionProposal` from
  `lifecycle.ts` — the hand-rolled matrix. Risk helpers
  (`classifyRiskZone`, `getRequiredApprovals`, `requiresSecurityReview`)
  remain; they are read-only inputs, not transitions.
- `updateProposalStatus` from `persistence.ts` — a backdoor that did
  `proposal.status = status` with no validation. Gone.
- The actor-facing helpers `createProposalActor`, `sendProposalEvent`,
  `progressProposal`, `getProposalContext`, `getProposalState`,
  `canSendProposalEvent`, `getAvailableProposalEvents`,
  `onProposalStateChange` — the dead 15-state API with no production
  consumer.

## Where the model is consumed

The proposal use cases in `packages/core/src/application/proposals/` and
`packages/core/src/delivery/execution.ts` dispatch events. Hosts call the
application rather than selecting a target status.

## Validation

The machine is tested for nominal flow, guards, forbidden transitions,
escape hatches, and terminal immutability in:

- `packages/core/tests/proposal.machine.test.ts`
- `packages/core/tests/proposal.model.test.ts` (independent transition oracle)
- [Proposal TLA+ model](../formal/Proposal.tla) (bounded safety checks)

Run focused checks:

```bash
bun run --cwd packages/core lint
bun run --cwd packages/core typecheck
bun test packages/core/tests/proposal.machine.test.ts packages/core/tests/proposal.model.test.ts
```

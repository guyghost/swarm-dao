import { expect, it } from "bun:test";
import * as fc from "fast-check";
import { createGraphEngineeringActor, type GraphEngineeringEvent } from "../src/models/graph-engineering.machine.js";
import { createImprovementActor, type ImprovementEvent } from "../src/models/improvement-loop.machine.js";

type Signal = GraphEngineeringEvent | ImprovementEvent;
type Step<E extends Signal> = [event: E, target: string, attempt: number];
type GraphStep = Step<GraphEngineeringEvent>;
type ImprovementStep = Step<ImprovementEvent>;
const sources = ["ai", "human", "tool", "system"] as const;
const terminal = new Set(["succeeded", "failed", "blocked", "cancelled"]);
const cancel = { type: "CANCEL", source: "human", reason: "stop" } as const;
const deny = { type: "PERMISSION_DENIED", source: "tool", reason: "denied" } as const;
const evaluate = { type: "EVALUATE", source: "system" } as const;
const sample = { value: "rose", evidence: "sample" };
const options = { numRuns: process.env.DAO_NIGHTLY === "1" ? 500 : 40 };

// Paths encode the contract, not the machine's guards, constants or snapshot.can().
// Try every other principal at the exact point where the real principal can act.
type Interrupt = typeof cancel | typeof deny;
function replay<E extends Signal>(
  actor: {
    send(event: E | Interrupt): void;
    stop(): void;
    getSnapshot(): { value: string; status: string; context: { attempt: number; maxRetries: number } };
  },
  initial: string,
  path: Step<E>[],
) {
  let state = initial;
  let approved: string | null = null;
  let draft: string | null = null;
  let rejected: string | null = null;
  function refused(event: E | Interrupt) {
    const before = structuredClone(actor.getSnapshot().context);
    actor.send(event);
    const after = actor.getSnapshot();
    const label = `${state}: ${JSON.stringify(event)}`;
    expect(after.value, label).toBe(state);
    expect(after.context, label).toEqual(before);
    expect(after.status, label).toBe(terminal.has(state) ? "done" : "active");
  }
  try {
    expect(actor.getSnapshot().value).toBe(initial);
    for (const [event, target, attempt] of path) {
      for (const source of sources) {
        if (source !== event.source) refused({ ...event, source });
      }
      if (event.type === "MODEL_DRAFTED") draft = event.modelHash;
      if (event.type === "MODEL_REJECTED") rejected = draft;
      if (event.type === "MODEL_APPROVED") {
        if (rejected) refused({ ...event, modelHash: rejected });
        refused({ ...event, modelHash: `${event.modelHash} ` });
        approved = event.modelHash;
      }
      if (event.type === "REFERENCE_CHANGE_APPROVED") {
        refused({ ...event, referenceHash: `${event.referenceHash} ` });
        approved = event.referenceHash;
      }
      actor.send(event);
      state = target;
      const { value, context, status } = actor.getSnapshot();
      expect(value, event.type).toBe(state);
      expect(status).toBe(terminal.has(state) ? "done" : "active");
      expect(context.attempt).toBe(attempt);
      expect(context.maxRetries).toBe(2);
      expect(context).toHaveProperty(initial === "draft" ? "approvedModelHash" : "approvedReferenceHash", approved);
    }
    expect(terminal.has(state)).toBe(true);
    // Replay the entire input after finalization, including global interrupts.
    refused(cancel);
    refused(deny);
    for (const [event] of path) refused(event);
  } finally {
    actor.stop();
  }
}

function graph(revisions: string[], failures: boolean[], success: boolean): GraphStep[] {
  const path: GraphStep[] = [];
  for (const modelHash of [...revisions, "reviewed"]) {
    path.push(
      [{ type: "MODEL_DRAFTED", source: "ai", modelHash }, "modelReview", 0],
      [{ type: "MODEL_CONTRACT_VALID", source: "tool", evidence: "valid" }, "awaitingApproval", 0],
    );
    if (modelHash !== "reviewed")
      path.push([{ type: "MODEL_REJECTED", source: "human", reason: "revise" }, "draft", 0]);
  }
  path.push(
    [{ type: "MODEL_APPROVED", source: "human", modelHash: "reviewed" }, "ready", 0],
    [{ type: "START_IMPLEMENTATION", source: "system" }, "implementing", 0],
  );
  for (const [attempt, implementationFailed] of failures.entries()) {
    const failure = attempt === 2 ? "failed" : "implementing";
    const next = Math.min(2, attempt + 1);
    if (implementationFailed) {
      path.push([{ type: "IMPLEMENTATION_FAILED", source: "ai", reason: "build" }, failure, next]);
      continue;
    }
    path.push([
      { type: "IMPLEMENTATION_READY", source: "ai", implementationHash: `impl-${attempt}` },
      "verifying",
      attempt,
    ]);
    const pass = success && attempt === failures.length - 1;
    for (const anchor of [
      "graph-tests",
      "architecture-contract",
      "repository-ci",
      "runtime-scenario",
      "regression",
    ] as const) {
      const status = pass || anchor !== "regression" ? "passed" : "failed";
      path.push([{ type: "ANCHOR_RECORDED", source: "tool", anchor, status, evidence: "run" }, "verifying", attempt]);
    }
    path.push([evaluate, pass ? "succeeded" : failure, pass ? attempt : next]);
  }
  return path;
}

function improvement(adjustments: number[], retries: number, success: boolean): ImprovementStep[] {
  const path: ImprovementStep[] = [];
  for (const [round, count] of [...adjustments, retries].entries()) {
    for (let attempt = 0; attempt <= count; attempt++) {
      const detached = round < adjustments.length && attempt === count;
      const pass = round === adjustments.length && success && attempt === count;
      path.push(
        [{ type: "METRIC_SAMPLED", source: "ai", sample }, "sampling", attempt],
        [{ type: "COUNTER_SAMPLED", source: "ai", sample }, "sampling", attempt],
        [{ type: "SAMPLES_SEALED", source: "tool" }, "auditing", attempt],
        [{ type: "DRIFT_ESTIMATE", source: "ai", driftClass: detached ? "detached" : "none" }, "arbitrating", attempt],
        [{ type: "ARBITRATION", source: "tool", outcome: "balanced" }, "grounding", attempt],
      );
      if (pass) {
        for (const anchor of ["drift-audit", "anchor-reality", "frozen-set-intact", "regression"] as const) {
          path.push([
            { type: "ANCHOR_RECORDED", source: "tool", anchor, status: "passed", evidence: "run" },
            "grounding",
            attempt,
          ]);
        }
      }
      if (detached) {
        path.push(
          [evaluate, "adjusting", attempt],
          [{ type: "REFERENCE_CHANGE_APPROVED", source: "human", referenceHash: "reference" }, "sampling", 0],
        );
      } else if (attempt < count) {
        path.push(
          [evaluate, "retrying", attempt],
          [{ type: "RETRY_AUTHORIZED", source: "human" }, "sampling", attempt + 1],
        );
      } else path.push([evaluate, pass ? "succeeded" : "failed", attempt]);
    }
  }
  return path;
}

const checkGraph = (path: GraphStep[]) => replay(createGraphEngineeringActor("test"), "draft", path);
const checkImprovement = (path: ImprovementStep[]) =>
  replay(createImprovementActor({ cycleId: "test", scope: "test", referenceHash: "reference" }), "sampling", path);

it("Graph retries automatically; implementation and evaluation failures share two retries", () => {
  checkGraph(graph([], [false, false, false], false));
  checkGraph(graph([], [false, true, true], false));
  checkGraph(graph([], [true, false, false], true));
});

it("improvement stops for human retries and only exact reference approval resets the budget", () => {
  checkImprovement(improvement([2], 2, false));
  checkImprovement(improvement([1], 2, true));
  const path = improvement([1], 0, true);
  const review = path.findIndex(([event]) => event.type === "REFERENCE_CHANGE_APPROVED");
  checkImprovement([
    ...path.slice(0, review),
    [{ type: "REFERENCE_CHANGE_REJECTED", source: "human", reason: "keep reference" }, "failed", 1],
  ]);
});

it("only humans can cancel and only tools can block at every active step", () => {
  const g = graph(["old"], [false, false], true);
  const i = improvement([1], 1, true);
  for (const event of [cancel, deny]) {
    const target = event === cancel ? "cancelled" : "blocked";
    for (let n = 0; n < g.length; n++) checkGraph([...g.slice(0, n), [event, target, g[n - 1]?.[2] ?? 0]]);
    for (let n = 0; n < i.length; n++) checkImprovement([...i.slice(0, n), [event, target, i[n - 1]?.[2] ?? 0]]);
  }
});

const budget = fc.integer({ min: 0, max: 2 });
it("long Graph histories of rejected drafts cannot grant authority or extend retries", () => {
  fc.assert(
    fc.property(
      fc.array(fc.uuid(), { minLength: 12, maxLength: 32 }),
      fc.boolean(),
      fc.boolean(),
      budget,
      (drafts, first, second, retries) => {
        checkGraph(graph(drafts, [...[first, second].slice(0, retries), false], true));
      },
    ),
    options,
  );
});

it("long improvement histories keep reference changes distinct from retries", () => {
  fc.assert(
    fc.property(fc.array(budget, { minLength: 5, maxLength: 12 }), budget, fc.boolean(), (rounds, retries, success) => {
      checkImprovement(improvement(rounds, success ? retries : 2, success));
    }),
    options,
  );
});

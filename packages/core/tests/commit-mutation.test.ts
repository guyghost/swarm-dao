import { expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileDaoStateRepository } from "../src/adapters/persistence/file-dao-state.repository.js";
import { commitMutation } from "../src/application/commit-mutation.js";
import { RejectProposalUseCase } from "../src/application/proposals/reject-proposal.use-case.js";
import { PersistConflictError } from "../src/ports/persist-conflict.js";
import { createInitialState } from "../src/types/index.js";

const conflict = new PersistConflictError("no write", true);
const partial = new PersistConflictError("archive already written", false);
const diskError = new Error("disk full");

for (const { name, failures, attempts, error, canReload = true } of [
  { name: "success on the last attempt", failures: [conflict, conflict], attempts: 3, error: undefined },
  { name: "exhausted budget", failures: [conflict, conflict, conflict], attempts: 3, error: conflict },
  { name: "partial commit after a clean conflict", failures: [conflict, partial], attempts: 2, error: partial },
  { name: "ordinary I/O error", failures: [diskError], attempts: 1, error: diskError },
  { name: "no reload capability", failures: [conflict], attempts: 1, error: conflict, canReload: false },
]) {
  it(`commitMutation: ${name}`, async () => {
    const trace: string[] = [];
    const state = createInitialState("/tmp/test");
    let writes = 0;
    const repository = {
      get: () => state,
      markArchivedDirty() {},
      reload: canReload
        ? async () => {
            trace.push("reload");
          }
        : undefined,
      persist: async () => {
        trace.push("persist");
        const failure = failures[writes++];
        if (failure) throw failure;
      },
    };
    const result = commitMutation(repository, async () => {
      trace.push("apply");
      return { persist: true, value: writes + 1 };
    });
    if (error) await expect(result).rejects.toBe(error);
    else expect(await result).toBe(attempts);
    expect(trace).toEqual([
      "apply",
      "persist",
      ...Array(attempts - 1)
        .fill(["reload", "apply", "persist"])
        .flat(),
    ]);
  });
}

it("recovers the closed proposal once if audit append fails between archive and state commits", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dao-partial-"));
  try {
    const clock = { now: () => "2031-01-01T00:00:00.000Z" };
    const repository = await FileDaoStateRepository.open(cwd);
    const state = repository.get();
    state.initialized = true;
    state.proposals.push({
      id: state.nextProposalId++,
      title: "Partial",
      description: "test",
      type: "product-feature",
      proposedBy: "user",
      status: "open",
      votes: [],
      agentOutputs: [],
      createdAt: clock.now(),
    });
    await repository.persist();
    const live = join(cwd, ".dao", "state.json");
    const before = await readFile(live, "utf8");
    const audit = join(cwd, ".dao", "audit.jsonl");
    // Force the append to fail even as root, without patching global fs APIs.
    await mkdir(audit);
    const reject = new RejectProposalUseCase({ repository, clock });
    await expect(reject.execute({ proposalId: 1, actor: "test", reason: "withdrawn" })).rejects.toThrow(/EISDIR/);
    expect(await readFile(live, "utf8")).toBe(before);
    await rmdir(audit);
    const reopened = await FileDaoStateRepository.open(cwd);
    expect(reopened.get().proposals.map(({ id, status }) => ({ id, status }))).toEqual([{ id: 1, status: "rejected" }]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

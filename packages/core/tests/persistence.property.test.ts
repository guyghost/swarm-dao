import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  type ArchivePartition,
  mergeArchive,
  parseArchive,
  partitionState,
} from "../src/adapters/persistence/archive.js";
import { FileDaoStateRepository } from "../src/adapters/persistence/file-dao-state.repository.js";
import { createInitialState, type DAOState, type Proposal } from "../src/types/index.js";

const nightly = process.env.DAO_NIGHTLY === "1";
const timestamp = "2031-01-01T00:00:00.000Z";
const satellites = ["controlResults", "deliveryPlans", "artefacts", "outcomes", "snapshots", "verifications"] as const;
const row = fc.record({
  id: fc.integer({ min: 1, max: 10000 }),
  status: fc.constantFrom<Proposal["status"]>(
    "open",
    "deliberating",
    "approved",
    "controlled",
    "executed",
    "rejected",
    "failed",
  ),
  title: fc.string(),
  keys: fc.subarray([...satellites]),
});
const rows = fc.uniqueArray(row, { selector: ({ id }) => id, maxLength: 24 });

function populate(
  state: DAOState,
  entries: Array<Pick<Proposal, "id" | "status" | "title"> & { keys: (typeof satellites)[number][] }>,
) {
  for (const { id, title, status, keys } of entries) {
    state.proposals.push({
      id,
      title,
      status,
      type: "product-feature",
      description: `Proposal ${id}`,
      proposedBy: "tester",
      createdAt: timestamp,
      votes: [{ agentId: "a", agentName: "Agent", position: "for", reasoning: title, weight: 1 }],
      agentOutputs: [],
    });
    // Persistence treats satellite payloads as opaque. Distinct markers detect cross-map swaps.
    for (const key of keys) Object.assign(state[key], { [id]: { proposalId: id, key, title } });
  }
}

function checkSplit(before: DAOState, live: DAOState, archive: ArchivePartition) {
  const isLive = ({ status }: Proposal) => status === "open" || status === "deliberating";
  expect(live.proposals).toEqual(before.proposals.filter(isLive));
  expect(archive.proposals).toEqual(before.proposals.filter((p) => !isLive(p)));
  expect(live.auditLog).toEqual([]);
  const closed = new Set(archive.proposals.map(({ id }) => String(id)));
  for (const key of satellites) {
    const entries = Object.entries(before[key]);
    expect(live[key]).toEqual(Object.fromEntries(entries.filter(([id]) => !closed.has(id))));
    expect(archive[key]).toEqual(Object.fromEntries(entries.filter(([id]) => closed.has(id))));
  }
}

it("partition and serialized archive merge preserve every proposal and satellite without mutating the source", () => {
  fc.assert(
    fc.property(rows, (entries) => {
      const state = createInitialState("/dao");
      populate(state, entries);
      const before = structuredClone(state);
      const { live, archive } = partitionState(state);
      expect(state).toEqual(before);
      checkSplit(before, live, archive);
      mergeArchive(live, parseArchive(JSON.stringify(archive)));
      before.proposals.sort((a, b) => a.id - b.id);
      expect(live).toEqual(before);
    }),
    { numRuns: nightly ? 2000 : 200 },
  );
});

it("disk round-trip restores satellites and audit entries and keeps both ID counters collision-free", async () => {
  await fc.assert(
    fc.asyncProperty(rows, fc.boolean(), async (entries, stale) => {
      const root = await mkdtemp(join(tmpdir(), "dao-property-"));
      try {
        const repository = await FileDaoStateRepository.loadAt(root);
        const state = repository.get();
        populate(state, entries);
        state.auditLog = entries.map(({ id, title }, index) => ({
          id: 2 * index + 1,
          proposalId: id,
          timestamp,
          layer: "governance",
          action: "created",
          actor: "tester",
          details: title,
        }));
        const proposalFloor = Math.max(0, ...entries.map(({ id }) => id)) + 1;
        const auditFloor = (state.auditLog.at(-1)?.id ?? 0) + 1;
        state.nextProposalId = stale ? 1 : proposalFloor + 5;
        state.nextAuditId = stale ? 1 : auditFloor + 5;
        const before = structuredClone(state);
        await repository.persist();
        const live = JSON.parse(await readFile(join(root, "state.json"), "utf8")) as DAOState;
        const archive = parseArchive(await readFile(join(root, "archive.json"), "utf8"));
        checkSplit(before, live, archive);
        const restored = (await FileDaoStateRepository.loadAt(root)).get();
        expect(restored.proposals).toEqual(before.proposals.sort((a, b) => a.id - b.id));
        for (const key of satellites) expect(restored[key]).toEqual(before[key]);
        expect(restored.auditLog).toEqual(before.auditLog);
        expect(restored.nextProposalId).toBe(Math.max(before.nextProposalId, proposalFloor));
        expect(restored.nextAuditId).toBe(Math.max(before.nextAuditId, auditFloor));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }),
    { numRuns: nightly ? 150 : 20 },
  );
}, 30000);

# Swarm DAO documentation

[Back to the project](../README.md)

- [Usage](./USAGE.md) · [Commands](./DAO_COMMAND_REGISTRY.md) · [Agent prompts](./AGENT-PROMPTS.md)
- [Extension guide](./EXTENSION-GUIDE.md) · [MCP integration](./MCP_INTEGRATION.md)
- [Proposal lifecycle](./XSTATE_PROPOSAL_MACHINE.md) · [Behavioral contracts](../models/README.md)
- [Architecture](./ADR-001-unified-architecture.md) · [Hexagonal core](./ADR-002-hexagonal-core.md) · [Sandbox](./ADR-003-sandbox-evolutions.md)
- [Archive](./ADR-004-proposal-archive.md) · [Audit](./ADR-005-audit-jsonl.md) · [Model resolution](./ADR-006-inherited-model-resolution.md) · [DAO home](./ADR-007-external-dao-home.md)

## Verification guide

Run from the repository root. Build before testing: some suites consume the packages through `dist`. Keep the ordinary test processes isolated by package.

```sh
bun install --frozen-lockfile
bun run setup-workspace
bun run build
bun run lint
bun run typecheck
bun run test
bun run test:integration
```

The [extended workflow](../.github/workflows/verification.yml) runs daily at 03:27 UTC and on manual dispatch. PRs run the default samples in ordinary CI. Changes to the formal models, checker or workflow also run TLC on PRs. Reproduce the extended checks with:

```sh
DAO_NIGHTLY=1 bun test --timeout 60000 packages/core/tests/*.property.test.ts packages/core/tests/*.model.test.ts
bun test packages/cli/tests/*.process.test.ts
bun test packages/core/tests/commit-mutation.test.ts packages/core/tests/file-repository.concurrency.test.ts packages/integration-tests/tests/e2e/execution-worktree.test.ts
bash scripts/check-formal.sh
```

| Check | Default → extended | What it establishes |
| --- | --- | --- |
| Voting | 500 → 5,000 per property | Integer thresholds, silent voters, order and signal isolation |
| Persistence | 200 → 2,000 partitions; 20 → 150 disk round trips | Satellite ownership, audit and ID restoration |
| Authority | 40 → 500 per generated property | Graph system retries vs. human Improvement retries, source and hash checks |
| Proposal | One reachable snapshot per state | All state/event pairs in the selected context, not all histories |
| CLI and Git | Real processes and temporary repositories | Restart, concurrent writes, audit and worktree reuse; the Git conflict is injected |

For a fast-check failure, save the seed, path, minimized input and test name. Temporarily add `seed` and `path` from the failure to that property's `fc.assert` options, keeping the same profile and generator. Run `bun test <file> -t '<test name>'`. Convert the minimized example into a deterministic regression and remove the temporary replay options.

## Formal checks

The [checker](../scripts/check-formal.sh) requires Java (CI uses 21), `curl` and `shasum`. It downloads `tla2tools.jar` v1.8.0 into a temporary directory and checks its SHA-256. For an offline run set `TLA2TOOLS_JAR` to a local copy of that exact artifact.

- [Persistence](../formal/Persistence.tla): two writers, three attempts per writer. Checks published updates, retry limits, partial failures and termination assuming progress. The lease is abstract; the model does not simulate filesystem durability or reconstruct audit records.
- [Permissions](../formal/Permissions.tla): Graph Engineering after contract validation, two reviewed hashes and two retries. Assumes trusted source attribution. Only the internal retry decision is fair; a human need not respond.
- [Proposal](../formal/Proposal.tla): evidence and event claims are independent booleans. Checks execution prerequisites, closure after failure and terminal immutability. The arithmetic is tested separately with fast-check.

TLC explores these finite specifications, not the TypeScript implementation. For a counterexample, save the trace, translate its inputs into a Bun test and compare the two behaviors before changing either model or implementation.

import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");
const actions = ["missingReason", "reject"] as const;

// Independent two-state model: only the first valid rejection can change the DAO.
for (const first of actions) {
  for (const second of actions) {
    it(`CLI rejection across restarts: ${first} → ${second}`, async () => {
      const cwd = await mkdtemp(join(tmpdir(), "dao-rejection-"));
      function run(code: number, ...args: string[]) {
        const result = Bun.spawnSync([process.execPath, cli, ...args], {
          cwd,
          env: { ...process.env, HOME: cwd, SWARM_DAO_HOME: join(cwd, ".swarm-dao"), NO_COLOR: "1" },
        });
        expect(result.exitCode, `${args.join(" ")}: ${result.stderr}`).toBe(code);
        return result.stdout.toString();
      }
      try {
        run(0, "init");
        run(0, "setup");
        run(0, "propose", "--title=Example", "--type=product-feature", "--description=Example");
        let acceptedReason: string | undefined;
        for (const [step, action] of [first, second].entries()) {
          const reason = `scope-${step}`;
          const allowed = action === "reject" && !acceptedReason;
          const flags = action === "reject" ? [`--reason=${reason}`] : [];
          run(allowed ? 0 : 1, "reject-proposal", "1", ...flags);
          if (allowed) acceptedReason = reason;
          const status = acceptedReason ? "rejected" : "open";
          expect(run(0, "show", "1")).toMatch(new RegExp(`status:\\s+${status}\\b`));
          const audit = run(0, "audit", "--proposal=1");
          expect(audit.match(/proposal_rejected/g) ?? []).toHaveLength(acceptedReason ? 1 : 0);
          if (acceptedReason) expect(audit).toContain(`DISCARD: ${acceptedReason}`);
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }, 15000);
  }
}

import { expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

it("two CLI writers preserve both proposals and their own audit entries after restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dao-writers-"));
  const cli = (...args: string[]) =>
    exec(process.execPath, [join(import.meta.dir, "../src/cli.ts"), ...args], {
      cwd,
      timeout: 10000,
      env: { ...process.env, HOME: cwd, SWARM_DAO_HOME: join(cwd, ".swarm-dao"), NO_COLOR: "1" },
    });
  try {
    await cli("init");
    await cli("setup");
    const titles = ["First-writer", "Second-writer"];
    // Neither process is guaranteed to acquire the lock first. Wait for both before cleanup, even on failure.
    const results = await Promise.allSettled(
      titles.map((title) => cli("propose", `--title=${title}`, "--type=product-feature", "--description=test")),
    );
    const ids = new Set<string>();
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      const id = result.value.stdout.match(/Proposal #(\d+) created/)?.[1];
      if (!id) throw new Error(result.value.stdout);
      ids.add(id);
      expect((await cli("show", id)).stdout).toContain(`Proposal #${id}: ${titles[index]}`);
      const audit = (await cli("audit", `--proposal=${id}`)).stdout;
      expect(audit.match(/proposal-created/g)).toHaveLength(1);
      expect(audit).toContain(`via cli: ${titles[index]}`);
    }
    expect([...ids].sort()).toEqual(["1", "2"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGraphCli } from "../src/cli.js";

describe("graph CLI", () => {
  it("requires a run id and a signal path before submission", async () => {
    await expect(runGraphCli(["submit"])).rejects.toThrow("--run-id is required");
    await expect(runGraphCli(["submit", "--run-id", "test"])).rejects.toThrow("--signal is required");
  });

  it("keeps the active run and its state intact after an invalid signal", async () => {
    const root = await mkdtemp(join(tmpdir(), "graph-cli-"));
    try {
      const args = ["--run-id", "test", "--evidence-root", root];
      const signal = join(root, "invalid.json");
      const snapshot = join(root, "test", "snapshot.json");
      expect(await runGraphCli(["init", ...args])).toBe(0);
      const before = await readFile(snapshot, "utf8");
      await writeFile(signal, "{}");
      expect(await runGraphCli(["submit", ...args, "--signal", signal])).toBe(2);
      expect(await runGraphCli(["status", "--run-id", "other"], { evidenceRoot: root })).toBe(0);
      expect(JSON.parse(await readFile(join(root, "active-run.json"), "utf8"))).toEqual({ runId: "test" });
      expect(await readFile(snapshot, "utf8")).toBe(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

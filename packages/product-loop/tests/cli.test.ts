import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProductCli } from "../src/cli.js";

describe("product CLI", () => {
  it("refuses incomplete submissions", async () => {
    await expect(runProductCli(["submit"])).rejects.toThrow("--run-id is required");
    await expect(runProductCli(["submit", "--run-id", "test"])).rejects.toThrow("--signal is required");
  });

  it("distinguishes interrupted JSON from a rejected signal and journals only the latter", async () => {
    const root = await mkdtemp(join(tmpdir(), "product-cli-"));
    try {
      const signal = join(root, "invalid.json");
      const submit = ["submit", "--run-id", "test", "--signal", signal, "--evidence-root", root];
      await writeFile(signal, "{");
      await expect(runProductCli(submit)).rejects.toThrow(SyntaxError);
      await writeFile(signal, "{}");
      expect(await runProductCli(submit)).toBe(2);
      expect(await runProductCli(["status", "--run-id", "test"], { evidenceRoot: root })).toBe(0);
      const entry = JSON.parse(await readFile(join(root, "test", "journal.ndjson"), "utf8"));
      expect(entry).toMatchObject({ sequence: 1, accepted: false });
      expect(entry.afterState).toBe(entry.beforeState);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

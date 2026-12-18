import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORCHESTRATOR_MIN_COOLDOWN_MS, runSeriesCliInner } from "../src/orchestrator.js";

describe("series CLI safeguards", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "series-cli-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const args = () => ["--series-id", "test", "--evidence-root", root];

  it("rejects incomplete or unsafe initialization before creating a series", async () => {
    const init = ["init", ...args()];
    await expect(runSeriesCliInner(init)).rejects.toThrow("--scope is required");
    init.push("--scope", "test");
    await expect(runSeriesCliInner(init)).rejects.toThrow("--reference-hash is required");
    init.push("--reference-hash", "fixture", "--cooldown-ms", String(ORCHESTRATOR_MIN_COOLDOWN_MS - 1));
    await expect(runSeriesCliInner(init)).rejects.toThrow("--cooldown-ms must be an integer");
    expect(await readdir(root)).toEqual([]);
  });

  it("blocks a worker impersonating the human retry channel before creating a runner", async () => {
    const file = join(root, "invalid.json");
    const submit = ["submit", ...args()];
    await expect(runSeriesCliInner(submit)).rejects.toThrow("--event is required");
    await writeFile(file, JSON.stringify({ type: "RETRY_WORKERS", source: "tool" }));
    await expect(runSeriesCliInner([...submit, "--event", file])).rejects.toThrow("only forwards human events");
    expect(await readdir(root)).toEqual(["invalid.json"]);
  });

  it.each([
    ['{"sequence":', "is not valid JSON"],
    ['{"sequence":2,"seriesId":"test","accepted":false}', "violates the sequence contract"],
    ['{"sequence":1,"seriesId":"test","accepted":true}', "has no event"],
  ])("refuses to resume a damaged series journal: %s", async (content, reason) => {
    const directory = join(root, "test");
    await mkdir(directory);
    const journal = join(directory, "journal.ndjson");
    await writeFile(journal, content);
    await expect(runSeriesCliInner(["status", ...args()])).rejects.toThrow(`series journal line 1 ${reason}`);
    expect(await readFile(journal, "utf8")).toBe(content);
    expect(await readdir(directory)).toEqual(["journal.ndjson"]);
  });
});

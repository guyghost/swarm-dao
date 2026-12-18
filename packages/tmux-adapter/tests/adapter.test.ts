// Unit tests for the tmux host adapter: session-program construction,
// sanitization, capture-pane harvest, fail-fast, timeouts, and containment —
// with a fake tmux runner over a real temporary working directory.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DAOAgent, Proposal } from "@guyghost/swarm-dao-core";
import { createInitialState } from "@guyghost/swarm-dao-core";
import { createTmuxHostAdapter, sanitizeSessionName } from "../src/adapter.js";

type Call = { argv: string[]; options?: { cwd?: string } };

/** Joined argv form for assertions only — the adapter never builds a shell
 * line; tmux commands ride as argv elements (the pane program is one element). */
const line = (call: Call | undefined): string => (call?.argv ?? []).join(" ");

function fakeTmux() {
  const calls: Call[] = [] as Call[];
  let paneContent = "";
  let exitCode = "0";
  let newSessionFails = false;
  const api = {
    calls,
    /** What the pane will hold (returned by capture-pane) and its exit code. */
    pane(content: string, code = "0") {
      paneContent = content;
      exitCode = code;
    },
    failNewSession(message: string) {
      newSessionFails = true;
      api.paneError = message;
    },
    paneError: "",
    runner: {
      exec: async (argv: readonly string[], options?: { cwd?: string }) => {
        calls.push({ argv: [...argv], options });
        const joined = argv.join(" ");
        if (joined.includes("capture-pane")) {
          return { stdout: paneContent, stderr: "", exitCode: 0 };
        }
        if (joined.includes("tmux new-session") && newSessionFails) {
          return { stdout: "", stderr: api.paneError, exitCode: 1 };
        }
        if (joined.includes("tmux new-session")) {
          // The pane writes its done marker when the session program runs.
          // The program carries the prompt path inside its shell code; the
          // runDir is derivable from the -c cwd (same repository root).
          const cwdAt = argv.indexOf("-c");
          const cwd = cwdAt >= 0 ? (argv[cwdAt + 1] ?? "") : "";
          const runDir = path.join(cwd, ".dao", "tmux", "1", "critic");
          const proposalMatch = joined.match(/-p(\d+)-/);
          const runDir2 =
            proposalMatch !== null
              ? path.join(
                  cwd,
                  ".dao",
                  "tmux",
                  proposalMatch[1] ?? "",
                  joined.match(/-p\d+-([A-Za-z0-9_-]+)/)?.[1] ?? "",
                )
              : runDir;
          if (runDir2) {
            await fs.mkdir(runDir2, { recursive: true });
            await fs.writeFile(path.join(runDir2, "done"), exitCode);
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    },
  };
  return api;
}

function agent(id: string): DAOAgent {
  return { id, name: `Agent ${id}`, role: "r", description: "d", weight: 1, systemPrompt: `PROMPT-${id}` };
}

function proposal(id: number): Proposal {
  return {
    id,
    title: "Tmux Feature",
    type: "product-feature",
    description: "d",
    proposedBy: "t",
    status: "deliberating",
    votes: [],
    agentOutputs: [],
    ...createInitialState("/tmp/.dao"),
  } as unknown as Proposal;
}

describe("tmux host adapter", () => {
  let workDir: string;

  beforeAll(async () => {
    workDir = await fs.mkdtemp(path.join(tmpdir(), "swarm-dao-tmux-unit-"));
  });

  afterAll(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  test("streams the agent command into the pane program and harvests via capture-pane", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\nok\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "agent-cli" });

    const output = await adapter.spawnAgent({
      agent: agent("critic"),
      proposal: proposal(1),
      systemPrompt: "PROMPT-critic",
    });

    const newSession = fake.calls.find((c) => line(c).includes("tmux new-session"));
    const capture = fake.calls.find((c) => line(c).includes("capture-pane"));
    const kill = fake.calls.filter((c) => line(c).includes("tmux kill-session"));
    expect(line(newSession)).toContain("swarm-dao-p1-critic");
    expect(line(newSession)).toContain("agent-cli");
    expect(line(newSession)).toContain("PROMPT=");
    expect(line(newSession)).not.toContain("> output.md"); // output streams to the pane
    // Stale-name purge before creation, then cleanup after harvest.
    const newSessionIndex = fake.calls.findIndex((c) => line(c).includes("tmux new-session"));
    expect(kill.length).toBe(2);
    const firstKill = kill[0] ?? { argv: [] };
    const secondKill = kill[1] ?? { argv: [] };
    expect(fake.calls.indexOf(firstKill)).toBeLessThan(newSessionIndex);
    expect(fake.calls.indexOf(secondKill)).toBeGreaterThan(fake.calls.indexOf(capture ?? { argv: [] }));

    const prompt = await fs.readFile(path.join(workDir, ".dao/tmux/1/critic/prompt.md"), "utf8");
    expect(prompt).toBe("PROMPT-critic");

    expect(output.agentId).toBe("critic");
    expect(output.error).toBeUndefined();
    expect(output.content).toContain("## Vote");
  });

  test("hostile agent ids cannot traverse out of the run directory", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\na\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "agent-cli" });

    await adapter.spawnAgent({
      agent: agent("../../etc-passwd"),
      proposal: proposal(8),
      systemPrompt: "P",
    });
    const newSession = fake.calls.find((c) => line(c).includes("tmux new-session"));
    expect(line(newSession)).toContain("swarm-dao-p8-etc-passwd");
    // The run directory uses the sanitized segment — no traversal.
    expect(line(newSession)).toContain(".dao/tmux/8/etc-passwd");
    expect(line(newSession)).not.toContain("../");
    const marker = path.join(workDir, ".dao/tmux/8/etc-passwd/done");
    expect(await fs.readFile(marker, "utf8")).toBe("0");
  });

  test("a non-zero exit code surfaces as an error with the pane content kept", async () => {
    const fake = fakeTmux();
    fake.pane("partial output", "127");
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "agent-cli" });

    const output = await adapter.spawnAgent({
      agent: agent("critic"),
      proposal: proposal(2),
      systemPrompt: "P",
    });
    expect(output.error).toContain("127");
    expect(output.content).toContain("partial output");
  });

  test("a tmux new-session failure fails fast instead of timing out", async () => {
    const fake = fakeTmux();
    fake.failNewSession("no server running");
    const adapter = createTmuxHostAdapter({
      workDir,
      runner: fake.runner,
      command: "agent-cli",
      timeoutMs: 5_000,
      pollIntervalMs: 50,
    });

    const startedAt = Date.now();
    const output = await adapter.spawnAgent({
      agent: agent("critic"),
      proposal: proposal(3),
      systemPrompt: "P",
    });
    expect(output.error).toContain("tmux new-session failed");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("a timeout kills the session and reports a deterministic error", async () => {
    // A fake that never writes the done marker: strip the simulate behavior.
    const calls: Call[] = [];
    const runner = {
      exec: async (argv: readonly string[], options?: { cwd?: string }) => {
        calls.push({ argv: [...argv], options });
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const adapter = createTmuxHostAdapter({
      workDir,
      runner,
      command: "agent-cli",
      timeoutMs: 150,
      pollIntervalMs: 50,
    });

    const output = await adapter.spawnAgent({
      agent: agent("slow"),
      proposal: proposal(4),
      systemPrompt: "P",
    });
    expect(output.error).toContain("timed out");
    expect(calls.some((c) => line(c).includes("tmux kill-session"))).toBe(true);
  });

  test("the per-call timeoutMs overrides the adapter default", async () => {
    const calls: Call[] = [];
    const runner = {
      exec: async (argv: readonly string[], options?: { cwd?: string }) => {
        calls.push({ argv: [...argv], options });
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const adapter = createTmuxHostAdapter({
      workDir,
      runner,
      command: "agent-cli",
      timeoutMs: 60_000,
      pollIntervalMs: 50,
    });
    const output = await adapter.spawnAgent({
      agent: agent("slow"),
      proposal: proposal(5),
      systemPrompt: "P",
      timeoutMs: 120,
    });
    expect(output.error).toContain("timed out after 120ms");
  });

  test("missing command configuration fails with a copy-pasteable setup message", async () => {
    const fake = fakeTmux();
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "" });
    const output = await adapter.spawnAgent({ agent: agent("any"), proposal: proposal(6), systemPrompt: "P" });
    expect(output.error).toContain('your-agent-cli "$PROMPT"');
    expect(output.error).toContain(".dao/config.json");
  });

  test("keepSessions leaves the pane alive without an exit race", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\na\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({
      workDir,
      runner: fake.runner,
      command: "agent-cli",
      keepSessions: true,
    });

    await adapter.spawnAgent({ agent: agent("critic"), proposal: proposal(7), systemPrompt: "P" });
    const kills = fake.calls.filter((c) => line(c).includes("tmux kill-session"));
    const newSessionIndex = fake.calls.findIndex((c) => line(c).includes("tmux new-session"));
    // Only the pre-creation purge: the pane idles so the operator can inspect
    // its scrollback after harvest.
    expect(kills).toHaveLength(1);
    expect(fake.calls.indexOf(kills[0] ?? { argv: [] })).toBeLessThan(newSessionIndex);
    expect(line(fake.calls[newSessionIndex])).toContain("while :");
  });

  test("logging is best effort before setup and appends only to this workspace", async () => {
    const root = await fs.mkdtemp(path.join(workDir, "logs-"));
    const adapter = createTmuxHostAdapter({ workDir: root });
    expect(adapter.getWorkingDirectory()).toBe(root);
    await adapter.log({ service: "test", level: "info", message: "before setup" });
    await fs.mkdir(path.join(root, ".dao"));
    await adapter.log({ service: "test", level: "warn", message: "retry" });
    await adapter.log({ service: "test", level: "info", message: "done" });
    expect(await adapter.readFile(".dao/tmux.log")).toBe("[tmux:warn] retry\n[tmux:info] done\n");
  });

  test("readFile/writeFile are contained under workDir", async () => {
    const fake = fakeTmux();
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "x" });
    await fs.mkdir(path.join(workDir, "notes"), { recursive: true });
    await adapter.writeFile("notes/inner.txt", "ok");
    expect(await adapter.readFile("notes/inner.txt")).toBe("ok");
    // Absolute escape and traversal are refused.
    await expect(adapter.writeFile("../outside.txt", "x")).rejects.toThrow("escapes");
    await expect(adapter.readFile("/etc/passwd")).rejects.toThrow("escapes");
  });

  test("symlinks cannot bypass workspace containment", async () => {
    const fake = fakeTmux();
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "x" });
    const outside = await fs.mkdtemp(path.join(tmpdir(), "swarm-dao-tmux-out-"));
    try {
      await fs.symlink(outside, path.join(workDir, "escape"));
      await expect(adapter.readFile("escape/secret.txt")).rejects.toThrow("escapes");
      await expect(adapter.writeFile("escape/secret.txt", "x")).rejects.toThrow("escapes");
    } finally {
      await fs.rm(path.join(workDir, "escape"), { force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  test("writes through an in-workspace symlink land on the checked canonical path", async () => {
    const fake = fakeTmux();
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "x" });
    const target = path.join(workDir, "canonical");
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, path.join(workDir, "alias"));
    await adapter.writeFile("alias/note.txt", "bound");
    expect(await fs.readFile(path.join(target, "note.txt"), "utf8")).toBe("bound");
    // I/O used the resolved target: replacing the symlink afterwards cannot
    // redirect a path the adapter already returned.
    await fs.rm(path.join(workDir, "alias"), { force: true });
    expect(await fs.readFile(path.join(target, "note.txt"), "utf8")).toBe("bound");
  });

  test("spawnAgents fans out one session per agent", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\na\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "agent-cli" });

    const outputs = await adapter.spawnAgents({
      agents: [agent("a"), agent("b"), agent("c")],
      proposal: proposal(9),
      maxConcurrent: 3,
    });
    expect(outputs).toHaveLength(3);
    const sessions = fake.calls.filter((c) => line(c).includes("tmux new-session"));
    expect(sessions.length).toBe(3);
    const names = sessions.map((s) => {
      const at = s.argv.indexOf("-s");
      return at >= 0 ? s.argv[at + 1] : undefined;
    });
    expect(new Set(names).size).toBe(3);
  });

  test("session names sanitize unsafe characters", () => {
    expect(sanitizeSessionName("critic/risk agent")).toBe("critic-risk-agent");
    expect(sanitizeSessionName("a`b$c;d")).toBe("a-b-c-d");
    expect(sanitizeSessionName("")).toBe("agent");
  });
});

describe("tmux adapter per-agent commands (models/agent-runtime.md tmux row)", () => {
  let workDir: string;

  beforeAll(async () => {
    workDir = await fs.mkdtemp(path.join(tmpdir(), "swarm-dao-tmux-harness-"));
  });

  afterAll(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  test("agentCommands[agentId] overrides the global command; others fall back", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\na\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({
      workDir,
      runner: fake.runner,
      command: "agent-cli",
      agentCommands: { critic: "codex exec --full-auto" },
    });

    await adapter.spawnAgent({
      agent: agent("critic"),
      proposal: proposal(1),
      systemPrompt: "P",
    });

    const newSession = fake.calls.find((c) => line(c).includes("tmux new-session"));
    expect(line(newSession)).toContain("codex exec --full-auto");

    // A different agent id falls back to the global command.
    fake.calls.length = 0;
    await adapter.spawnAgent({
      agent: agent("scout"),
      proposal: proposal(1),
      systemPrompt: "P",
    });
    const newSession2 = fake.calls.find((c) => line(c).includes("tmux new-session"));
    expect(line(newSession2)).toContain("agent-cli");
    expect(line(newSession2)).not.toContain("codex exec");
  });

  test("an unknown agent id with no per-agent command falls back to the global command", async () => {
    const fake = fakeTmux();
    fake.pane("## Analysis\na\n## Vote\nfor\n## Reasoning\nr");
    const adapter = createTmuxHostAdapter({
      workDir,
      runner: fake.runner,
      command: "agent-cli",
      agentCommands: { critic: "claude -p" },
    });

    await adapter.spawnAgent({
      agent: agent("architect"),
      proposal: proposal(1),
      systemPrompt: "P",
    });

    const newSession = fake.calls.find((c) => line(c).includes("tmux new-session"));
    expect(line(newSession)).toContain("agent-cli");
  });

  test("HostAdapter.exec is shell-free: metacharacters never run as shell (issue #165)", async () => {
    const fake = fakeTmux();
    const adapter = createTmuxHostAdapter({ workDir, runner: fake.runner, command: "agent-cli" });
    // With the old exec()-based implementation this ran TWO commands via
    // /bin/sh. execCommand must refuse the metacharacter instead.
    const result = await adapter.exec("echo a; echo b");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("a");
    expect(result.stdout).not.toContain("b");
    expect(result.stderr).toMatch(/metacharacters|Unsafe/i);
  });
});

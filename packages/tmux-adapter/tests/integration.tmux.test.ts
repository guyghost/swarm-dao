// Integration: the real tmux binary, real detached panes, a scripted
// "agent", real completion markers, and pane-streamed output harvested via
// capture-pane. Skipped entirely when tmux is not installed. Each test owns
// a private tmux socket and workspace, independent of the operator’s server.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DAOAgent, Proposal } from "@guyghost/swarm-dao-core";
import { createTmuxHostAdapter } from "../src/adapter.js";

const execAsync = promisify(execFile);
const hasTmux = await execAsync("tmux", ["-V"])
  .then(() => true)
  .catch(() => false);

describe.skipIf(!hasTmux)("tmux adapter (real tmux)", () => {
  let workDir: string;
  let socket: string;
  let previousTmux: string | undefined;

  beforeEach(async () => {
    previousTmux = process.env.TMUX;
    socket = `dao-test-${randomUUID()}`;
    workDir = await fs.mkdtemp(path.join(tmpdir(), "swarm-dao-tmux-it-"));
    // Keep a private server alive between commands. Let the real adapter spawn
    // tmux without an injected runner; TMUX selects this socket in child processes.
    const { stdout } = await execAsync("tmux", [
      "-L",
      socket,
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      "fixture",
      "-P",
      "-F",
      "#{socket_path},#{pid},0",
      "sleep 60",
    ]);
    const address = stdout.trim();
    if (!address.includes(`/${socket},`)) throw new Error(`Unexpected tmux address: ${address}`);
    process.env.TMUX = address;
  });

  afterEach(async () => {
    if (previousTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = previousTmux;
    try {
      await execAsync("tmux", ["-L", socket, "kill-server"]);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  const agent: DAOAgent = {
    id: "echo-agent",
    name: "Echo Agent",
    role: "r",
    description: "d",
    weight: 1,
    systemPrompt: "",
  };

  const proposal: Proposal = {
    id: 42,
    title: "t",
    type: "product-feature",
    description: "d",
    proposedBy: "t",
    status: "deliberating",
    votes: [],
    agentOutputs: [],
    createdAt: "2031-01-01T00:00:00.000Z",
  };

  test("a real pane streams the agent output and the harvest captures it", async () => {
    // The scripted agent: answer with a vote, echoing the $PROMPT variable.
    // (\n — printf renders the newlines; the command itself stays one line.)
    const command = `printf '## Analysis\\nprompt-was-%s\\n\\n## Vote\\nfor\\n\\n## Reasoning\\nr\\n' "$PROMPT"`;
    const adapter = createTmuxHostAdapter({ workDir, command, timeoutMs: 5000, pollIntervalMs: 100 });

    const output = await adapter.spawnAgent({
      agent,
      proposal,
      systemPrompt: "UNIQUE-PROMPT-42",
    });

    expect(output.error).toBeUndefined();
    expect(output.content).toContain("## Vote");
    expect(output.content).toContain("for");
    // The pane received the actual prompt content.
    expect(output.content).toContain("prompt-was-UNIQUE-PROMPT-42");
    // The session is cleaned up.
    const sessions = await execAsync("tmux", ["-L", socket, "list-sessions"]);
    expect(sessions.stdout).not.toContain("swarm-dao-p42");
  }, 20_000);

  test("keepSessions leaves the pane alive for inspection", async () => {
    const command = `printf '## Analysis\\na\\n\\n## Vote\\nabstain\\n\\n## Reasoning\\nr\\n'`;
    const adapter = createTmuxHostAdapter({
      workDir,
      command,
      timeoutMs: 5000,
      pollIntervalMs: 100,
      keepSessions: true,
    });

    const output = await adapter.spawnAgent({ agent, proposal, systemPrompt: "x" });
    expect(output.content).toContain("abstain");
    const sessions = await execAsync("tmux", ["-L", socket, "list-sessions"]);
    expect(sessions.stdout).toContain("swarm-dao-p42-echo-agent");
  }, 20_000);
});

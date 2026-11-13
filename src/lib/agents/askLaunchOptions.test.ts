import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* A private state directory per test; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-launch-options-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  closeAgentStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { agentHomeDirectory, closeAgentStoreForTests, createAgent } = await import("./store");
const { askMembershipSlot } = await import("./levels");
const { claudeStructuredHostOptions } = await import("@/lib/runtime/structuredSpawn");
const { restrictedAgentAllowedTools, restrictedAgentPermissionMode } = await import("@/lib/runtime/claudeStreamBrokerHost");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");

const AGENT = `agent-${"e".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const CONVERSATION = "conversation_work-ask";

/* The composed Claude start of a default (restricted) Work ask, the way a fresh spawn builds it. */
async function composed(sandboxMode: "restricted" | "full") {
  createAgent({ fields: { name: "Builder", level: "work", web: false, sandbox: sandboxMode }, now: T0, mintId: () => AGENT });
  const rows = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("work", "ask_0123456789abcdef01234567") }];
  const registry = { conversationMemberships: (id: string) => id === CONVERSATION ? rows : [] };
  const worktree = path.join(sandbox, "repo-agent-ask_0123456789abcdef01234567");
  const options = await claudeStructuredHostOptions({
    spec: { engine: "claude", command: "", windowName: "claude", transcript: null, cwd: worktree,
      launchProfile: emptyLaunchProfile({ cwd: worktree, sandbox: sandboxMode, permissionMode: "bypassPermissions", mcpServers: ["viewer"] }) },
    account: { engine: "claude", accountId: "default", kind: "legacy", home: sandbox, transcriptRoot: sandbox, env: { NODE_ENV: "test" } },
    receipt: { conversationId: CONVERSATION },
    registry,
  } as never, { env: { NODE_ENV: "test" }, host: {} });
  return options;
}

test("a default Work ask's composed start is restricted without Bash, in dontAsk, with its knowledge copy reachable", async () => {
  const options = await composed("restricted");
  expect(options.restricted).toBe(true);
  expect(options.agentRun).toBe(true);
  expect(options.tools).toEqual(["Read", "Grep", "Glob", "ToolSearch", "Edit", "Write"]);
  expect(options.addDirs).toEqual([path.join(agentHomeDirectory(AGENT), "runs", CONVERSATION, "knowledge")]);
  /* The launch profile asks for bypassPermissions, which the CLI refuses under --restricted. */
  expect(options.permissionMode).toBe("bypassPermissions");
  expect(restrictedAgentPermissionMode(options.permissionMode, options.restricted && options.agentRun === true)).toBe("dontAsk");
  expect(restrictedAgentAllowedTools(options)).toEqual([...options.tools!, "mcp__viewer"]);
});

test("sandbox full keeps the agent's commands and is not restricted", async () => {
  const options = await composed("full");
  expect(options.restricted).toBe(false);
  expect(options.tools).toContain("Bash");
});

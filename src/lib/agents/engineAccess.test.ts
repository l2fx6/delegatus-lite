import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* A private state directory per test; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-engine-access-"));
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

const { agentHomeDirectory, archiveAgent, closeAgentStoreForTests, createAgent, deleteAgent, updateAgent } = await import("./store");
const { agentEngineAccessForConversation, claudeAgentRunOptions, codexAgentAccessOptions } = await import("./engineAccess");
const { askMembershipSlot } = await import("./levels");

const AGENT = `agent-${"c".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const CONVERSATION = "conversation_agent-run";

function registry(rows: { kind: string; containerId: string; role: string; slot: string }[]) {
  return { conversationMemberships: (id: string) => id === CONVERSATION ? rows : [] };
}

test("an ordinary conversation gets no agent access, so its tools stay as they are", () => {
  expect(agentEngineAccessForConversation(registry([]), CONVERSATION)).toBeUndefined();
  expect(agentEngineAccessForConversation(null, CONVERSATION)).toBeUndefined();
  expect(claudeAgentRunOptions(registry([]), CONVERSATION, "restricted")).toEqual({});
  expect(codexAgentAccessOptions(undefined)).toEqual({});
});

test("an ask admitted at Answer only starts without command tools, and a resume after the agent was raised to Work stays there", () => {
  createAgent({ fields: { name: "Adviser", level: "answer", web: true }, now: T0, mintId: () => AGENT });
  const rows = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("answer", "ask_0123456789abcdef01234567") }];
  expect(claudeAgentRunOptions(registry(rows), CONVERSATION, "restricted")).toMatchObject({ tools: ["Read", "Grep", "Glob", "ToolSearch", "WebSearch"], agentRun: true });
  updateAgent(AGENT, 1, { level: "work" }, T0);
  const resumed = agentEngineAccessForConversation(registry(rows), CONVERSATION);
  expect(resumed?.level).toBe("answer");
  expect(codexAgentAccessOptions(resumed)).toEqual({ sandbox: "read-only", permissionProfile: undefined, permissionProfileConfig: undefined, disabledFeatures: expect.arrayContaining(["shell_tool"]) });
});

test("a chat follows the agent's current level at each start; Work runs as Analyse", () => {
  createAgent({ fields: { name: "Designer", level: "work", web: false }, now: T0, mintId: () => AGENT });
  const rows = [{ kind: "agent", containerId: AGENT, role: "chat", slot: "chat:abc" }];
  expect(agentEngineAccessForConversation(registry(rows), CONVERSATION)?.level).toBe("analyse");
  updateAgent(AGENT, 1, { level: "answer" }, T0);
  expect(agentEngineAccessForConversation(registry(rows), CONVERSATION)?.level).toBe("answer");
});

test("a run whose agent was deleted starts at Answer only without web search, never with the full tool set", () => {
  createAgent({ fields: { name: "Gone", level: "analyse", web: true }, now: T0, mintId: () => AGENT });
  archiveAgent(AGENT, 1, T0);
  deleteAgent(AGENT, 2, "Gone", T0);
  const rows = [{ kind: "agent", containerId: AGENT, role: "chat", slot: "chat:abc" }];
  expect(agentEngineAccessForConversation(registry(rows), CONVERSATION)).toMatchObject({ level: "answer", claudeTools: ["Read", "Grep", "Glob", "ToolSearch"] });
  /* A membership naming an agent that never existed reads the same way. */
  const unknown = [{ kind: "agent", containerId: `agent-${"d".repeat(32)}`, role: "ask", slot: "ask:analyse:ask_0123456789abcdef01234567" }];
  expect(agentEngineAccessForConversation(registry(unknown), CONVERSATION)?.level).toBe("answer");
});

test("a restricted Work ask starts without Bash on a fresh start and on every resume, with its knowledge copy as an extra folder; sandbox full keeps commands", () => {
  createAgent({ fields: { name: "Builder", level: "work", web: false, sandbox: "restricted" }, now: T0, mintId: () => AGENT });
  const rows = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("work", "ask_0123456789abcdef01234567") }];
  const fresh = claudeAgentRunOptions(registry(rows), CONVERSATION, "restricted");
  expect(fresh.tools).toEqual(["Read", "Grep", "Glob", "ToolSearch", "Edit", "Write"]);
  expect(fresh.agentRun).toBe(true);
  expect(fresh.addDirs).toEqual([path.join(agentHomeDirectory(AGENT), "runs", CONVERSATION, "knowledge")]);
  /* A resume, startup adoption and a migration successor read the same durable rows, so none of them can add a shell back. */
  expect(claudeAgentRunOptions(registry(rows), CONVERSATION, "restricted")).toEqual(fresh);
  expect(claudeAgentRunOptions(registry(rows), CONVERSATION, undefined).tools).not.toContain("Bash");
  expect(claudeAgentRunOptions(registry(rows), CONVERSATION, "full").tools).toContain("Bash");
});

test("a restricted Analyse ask, an Analyse chat and a Work ask lowered to Analyse start without Bash, on a fresh start and on every resume", () => {
  createAgent({ fields: { name: "Builder", level: "work", web: false, sandbox: "restricted" }, now: T0, mintId: () => AGENT });
  const workAsk = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("work", "ask_0123456789abcdef01234567") }];
  const analyseAsk = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("analyse", "ask_0123456789abcdef01234568") }];
  const chat = [{ kind: "agent", containerId: AGENT, role: "chat", slot: "chat:abc" }];
  const workTools = claudeAgentRunOptions(registry(workAsk), CONVERSATION, "restricted").tools!;
  for (const rows of [analyseAsk, chat]) {
    for (const sandbox of ["restricted", null, undefined] as const) {
      const tools = claudeAgentRunOptions(registry(rows), CONVERSATION, sandbox).tools!;
      expect(tools).not.toContain("Bash");
      for (const tool of tools) expect(workTools).toContain(tool);
    }
    expect(claudeAgentRunOptions(registry(rows), CONVERSATION, "full").tools).toContain("Bash");
  }
  /* The operator lowers the agent to Analyse while the Work ask is live: the resume narrows, and still has no shell. */
  updateAgent(AGENT, 1, { level: "analyse" }, T0);
  for (const sandbox of ["restricted", null, undefined] as const) {
    const lowered = claudeAgentRunOptions(registry(workAsk), CONVERSATION, sandbox).tools!;
    expect(lowered).not.toContain("Bash");
    for (const tool of lowered) expect(workTools).toContain(tool);
  }
});

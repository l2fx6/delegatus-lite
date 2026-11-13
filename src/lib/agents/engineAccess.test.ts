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

const { archiveAgent, closeAgentStoreForTests, createAgent, deleteAgent, updateAgent } = await import("./store");
const { agentEngineAccessForConversation, claudeAgentAccessOptions, codexAgentAccessOptions } = await import("./engineAccess");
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
  expect(claudeAgentAccessOptions(undefined)).toEqual({});
  expect(codexAgentAccessOptions(undefined)).toEqual({});
});

test("an ask admitted at Answer only starts without command tools, and a resume after the agent was raised to Work stays there", () => {
  createAgent({ fields: { name: "Adviser", level: "answer", web: true }, now: T0, mintId: () => AGENT });
  const rows = [{ kind: "agent", containerId: AGENT, role: "ask", slot: askMembershipSlot("answer", "ask_0123456789abcdef01234567") }];
  expect(claudeAgentAccessOptions(agentEngineAccessForConversation(registry(rows), CONVERSATION))).toEqual({ tools: ["Read", "Grep", "Glob", "ToolSearch", "WebSearch"] });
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

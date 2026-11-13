import { expect, test } from "bun:test";

import { agentEngineAccess, agentRunFromMemberships, askLevel, askMembershipSlot, chatLevel, effectiveRunLevel, narrowestLevel } from "./levels";

const AGENT = `agent-${"a".repeat(32)}`;
const OTHER = `agent-${"b".repeat(32)}`;
const row = (containerId: string, role: string, slot: string, kind = "agent") => ({ kind, containerId, role, slot });

test("a caller narrows an ask and never widens it", () => {
  expect(askLevel("work", undefined)).toBe("work");
  expect(askLevel("work", "analyse")).toBe("analyse");
  expect(askLevel("work", "answer")).toBe("answer");
  expect(askLevel("answer", "analyse")).toBe("answer");
  expect(askLevel("analyse", "work")).toBe("analyse");
  expect(narrowestLevel("analyse", "answer")).toBe("answer");
});

test("a chat reads Work as Analyse, because it has no project checkout", () => {
  expect(chatLevel("work")).toBe("analyse");
  expect(chatLevel("analyse")).toBe("analyse");
  expect(chatLevel("answer")).toBe("answer");
});

test("an ask's level comes from its durable slot; an unreadable slot reads as the narrowest level", () => {
  expect(agentRunFromMemberships([row(AGENT, "ask", askMembershipSlot("analyse", "ask_0123456789abcdef01234567"))]))
    .toEqual({ agentId: AGENT, mode: "ask", launchLevel: "analyse", runId: "ask_0123456789abcdef01234567" });
  expect(agentRunFromMemberships([row(AGENT, "ask", "ask:sudo:whatever")])).toMatchObject({ mode: "ask", launchLevel: "answer", runId: null });
  expect(agentRunFromMemberships([row(AGENT, "chat", "chat:abc")])).toEqual({ agentId: AGENT, mode: "chat", launchLevel: null, runId: null });
  expect(agentRunFromMemberships([row("pipeline-1", "builder", "s", "pipeline")])).toBeNull();
  expect(agentRunFromMemberships([])).toBeNull();
  /* Two agents on one conversation name no single agent run. */
  expect(agentRunFromMemberships([row(AGENT, "chat", "chat:a"), row(OTHER, "chat", "chat:b")])).toBeNull();
});

test("the agent's current level narrows every start, so lowering it in Settings reaches a running ask", () => {
  expect(effectiveRunLevel({ mode: "ask", launchLevel: "analyse" }, { level: "answer" })).toBe("answer");
  expect(effectiveRunLevel({ mode: "ask", launchLevel: "answer" }, { level: "work" })).toBe("answer");
  expect(effectiveRunLevel({ mode: "chat", launchLevel: null }, { level: "work" })).toBe("analyse");
});

test("each level's engine tool list: Answer only has no command or write tool; Analyse adds them; web search follows the switch", () => {
  const answer = agentEngineAccess("answer", { web: true });
  expect(answer.claudeTools).toEqual(["Read", "Grep", "Glob", "ToolSearch", "WebSearch"]);
  expect(answer.codexSandbox).toBe("read-only");
  expect(answer.codexDisabledFeatures).toEqual(expect.arrayContaining(["shell_tool", "unified_exec"]));
  expect(agentEngineAccess("answer", { web: false }).claudeTools).not.toContain("WebSearch");
  const analyse = agentEngineAccess("analyse", { web: false });
  expect(analyse.claudeTools).toEqual(["Read", "Grep", "Glob", "ToolSearch", "Bash", "Edit", "Write"]);
  expect(analyse.codexSandbox).toBeUndefined();
  /* Work reaching an engine start outside a worktree starts as Analyse, never wider. */
  expect(agentEngineAccess("work", { web: false })).toEqual(analyse);
  for (const level of ["answer", "analyse", "work"] as const) {
    expect(agentEngineAccess(level, { web: true }).claudeTools).not.toContain("WebFetch");
    expect(agentEngineAccess(level, { web: true }).claudeTools).not.toContain("Agent");
  }
});

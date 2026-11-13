import { expect, test } from "bun:test";

import { permitAgentRunTool } from "./toolPolicy";

const OWN = `agent-${"a".repeat(32)}`;
const OTHER = `agent-${"b".repeat(32)}`;
const run = { agentId: OWN };
const lookups = {
  agentIdFor: (reference: string) => ({ designer: OWN, analyst: OTHER } as Record<string, string>)[reference.toLowerCase()] ?? null,
  agentRunOf: (conversationId: string) => conversationId === "conversation_own-run" ? { agentId: OWN }
    : conversationId === "conversation_other-run" ? { agentId: OTHER } : null,
};
const permit = (tool: string, args: Record<string, unknown> = {}) => permitAgentRunTool(run, tool, args, lookups);

test("an agent run asking an agent is refused with agent_depth", () => {
  expect(permit("ask_agent", { agent: OTHER, question: "q" })).toMatchObject({ allowed: false, code: "agent_depth" });
  expect(permit("ask_agent", { agent: OWN, question: "q" })).toMatchObject({ allowed: false, code: "agent_depth" });
});

test("everything outside the closed list is refused with agent_tool_refused, reads and writes alike", () => {
  for (const tool of ["spawn_agent", "create_task", "create_pipeline", "send_message", "list_agents", "list_tasks", "search_transcripts", "deploy_exact_sha", "bridge_report"]) {
    expect(permit(tool)).toMatchObject({ allowed: false, code: "agent_tool_refused" });
  }
});

test("get_agent and feed_agent reach only the run's own agent, by id or name", () => {
  expect(permit("get_agent", { agent: OWN })).toEqual({ allowed: true });
  expect(permit("get_agent", { agent: "Designer" })).toEqual({ allowed: true });
  expect(permit("get_agent", { agent: OTHER })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("get_agent", { agent: "Analyst" })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("get_agent", {})).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("feed_agent", { agent: OWN, title: "t", text: "x" })).toEqual({ allowed: true });
  expect(permit("feed_agent", { agent: OTHER, title: "t", text: "x" })).toMatchObject({ code: "agent_tool_refused" });
});

test("conversation_messages reads only the agent's own runs, named by id", () => {
  expect(permit("conversation_messages", { conversationId: "conversation_own-run" })).toEqual({ allowed: true });
  expect(permit("conversation_messages", { conversationId: "conversation_other-run" })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("conversation_messages", { conversationId: "conversation_project-seat" })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("conversation_messages", { transcriptPath: "/somewhere/else.jsonl" })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("conversation_messages", { conversationId: "conversation_own-run", transcriptPath: "/x.jsonl" })).toMatchObject({ code: "agent_tool_refused" });
});

test("leave_lesson writes only the run's own scopes", () => {
  expect(permit("leave_lesson", { lesson: { scope: "project", rule: "r", why: "w" } })).toEqual({ allowed: true });
  expect(permit("leave_lesson", { lesson: { scope: "role", rule: "r", why: "w" } })).toEqual({ allowed: true });
  expect(permit("leave_lesson", { none: "nothing learned" })).toEqual({ allowed: true });
  expect(permit("leave_lesson", { lesson: { scope: "machine", rule: "r", why: "w" } })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("leave_lesson", { rewrite: { id: "r_0000000000000000", rule: "r", why: "w" } })).toMatchObject({ code: "agent_tool_refused" });
  expect(permit("leave_lesson", { problem: { statement: "s", evidence: "e" } })).toMatchObject({ code: "agent_tool_refused" });
});

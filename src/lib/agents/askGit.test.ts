import { expect, test } from "bun:test";

import { agentRunGitBinding } from "./askGit";

/* The push refusal of an agent's own run is read from the durable `agent`
   membership at every engine start; nothing a run says reaches it. */
const AGENT = `agent-${"c".repeat(32)}`;
type Row = { kind: string; containerId: string; role: string; slot: string };
const registry = (rows: Record<string, Row[]>) => ({ conversationMemberships: (id: string) => rows[id] ?? [] });

test("every run of an agent is refused pushes; an ordinary conversation, a stage and an unreadable id get nothing", () => {
  const rows = {
    conversation_work: [{ kind: "agent", containerId: AGENT, role: "ask", slot: "ask:work:ask_000000000000000000000001" }],
    conversation_home: [{ kind: "agent", containerId: AGENT, role: "ask", slot: "ask:answer:ask_000000000000000000000002" }],
    conversation_chat: [{ kind: "agent", containerId: AGENT, role: "chat", slot: "chat:abc" }],
    conversation_stage: [{ kind: "pipeline", containerId: "p1", role: "builder", slot: "s" }],
  };
  expect(agentRunGitBinding(registry(rows), "conversation_work")).toEqual({ LLV_AGENT_GIT_PUSH_REFUSED: "agent-ask:ask_000000000000000000000001" });
  expect(agentRunGitBinding(registry(rows), "conversation_home")).toEqual({ LLV_AGENT_GIT_PUSH_REFUSED: "agent-ask:ask_000000000000000000000002" });
  expect(agentRunGitBinding(registry(rows), "conversation_chat")).toEqual({ LLV_AGENT_GIT_PUSH_REFUSED: "agent-chat" });
  expect(agentRunGitBinding(registry(rows), "conversation_stage")).toEqual({});
  expect(agentRunGitBinding(registry(rows), "conversation_unknown")).toEqual({});
  expect(agentRunGitBinding(registry(rows), undefined)).toEqual({});
  expect(agentRunGitBinding(registry(rows), "/transcripts/x.jsonl")).toEqual({});
});

test("a membership read that fails stops the start instead of starting the run without its fence", () => {
  const failing = { conversationMemberships: () => { throw new Error("registry busy"); } };
  expect(() => agentRunGitBinding(failing, "conversation_work")).toThrow("registry busy");
});

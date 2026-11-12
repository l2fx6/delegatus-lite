import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";

/* The Memory tab's API, `/api/agents/<id>/memory` (docs/design/agents-entity.md
   §6.5), through the real route. A private state directory per test; names
   and ids are invented. */
const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-memory-route-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  setSystemTime(new Date("2026-11-12T10:00:00.000Z"));
});
afterAll(async () => {
  setSystemTime();
  setCallerConversationResolverForTests(null);
  closeAgentStoreForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const route = await import("./route");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { archiveAgent, closeAgentStoreForTests, createAgent, deleteAgent } = await import("@/lib/agents/store");
const { leaveLessonForAgent } = await import("@/lib/agents/memory");
const { leaveLessons, recordLessonRequest, activeRules } = await import("@/lib/memory/roleStore");
const { chooseSource } = await import("@/lib/memory/fixtures/source");

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- response bodies are read loosely
const ORIGIN = { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin" };
const T0 = "2026-11-12T10:00:00.000Z";
let counter = 0;
const nextId = () => `agent-${(++counter).toString(16).padStart(32, "0")}`;
const create = (name: string) => createAgent({ fields: { name }, now: T0, mintId: nextId }).agent;
const RULE = "Name the source and its month whenever an answer relies on a figure.";
const EDITED = "Name the source and its month when an answer relies on any figure.";
const WHY = "The operator asked where a market number came from twice.";

function request(method: string, id: string, body?: unknown, headers: Record<string, string> = ORIGIN): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/agents/${id}/memory`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function read(response: Response): Promise<{ status: number; body: Json; cache: string | null }> {
  return { status: response.status, body: await response.json() as Json, cache: response.headers.get("cache-control") };
}
const get = async (id: string, headers?: Record<string, string>) => read(await route.GET(request("GET", id, undefined, headers), ctx(id)));
const post = async (id: string, body: unknown, headers?: Record<string, string>) => read(await route.POST(request("POST", id, body, headers), ctx(id)));
const teach = (agentId: string, rule = RULE) => leaveLessonForAgent({ agentId, conversationId: "conversation_chat", project: agentId }, { lesson: { scope: "agent", rule, why: WHY } });

test("GET lists the agent's rules with the scope revision; a lesson left later shows on the next read", async () => {
  const agent = create("Game Designer");
  expect(await get(agent.id)).toMatchObject({ status: 200, cache: "no-store", body: { memory: { agentId: agent.id, scope: `project:${agent.id}`, enabled: true, revision: 0, active: [], left: [] } } });
  teach(agent.id);
  const after = await get(agent.id);
  expect(after.body.memory).toMatchObject({ revision: 1, active: [{ rule: RULE, why: WHY, stageId: "agent", state: "active" }] });
  teach(agent.id, "Prefer the shortest table that answers the question about prices.");
  expect((await get(agent.id)).body.memory.active).toHaveLength(2);
});

test("POST edits, removes, restores and reverts with the revision it read; each answer carries the memory after it", async () => {
  const agent = create("Editor");
  teach(agent.id);
  const id = (await get(agent.id)).body.memory.active[0].id as string;

  const edited = await post(agent.id, { action: "edit", ruleId: id, expectedRevision: 1, rule: EDITED });
  expect(edited).toMatchObject({ status: 200, cache: "no-store", body: { rule: { id, state: "active" }, memory: { revision: 2, active: [{ id, rule: EDITED }] } } });
  const earlier = edited.body.memory.active[0].versions as Json[];
  expect(earlier.map(version => version.rule)).toEqual([RULE]);
  /* The read after the write, through a fresh request, sees the same. */
  expect((await get(agent.id)).body.memory).toMatchObject({ revision: 2, active: [{ id, rule: EDITED }] });

  const stale = await post(agent.id, { action: "remove", ruleId: id, expectedRevision: 1 });
  expect(stale).toMatchObject({ status: 409, body: { code: "agent_memory_revision_conflict", memory: { revision: 2, active: [{ id, rule: EDITED }] } } });

  const reverted = await post(agent.id, { action: "revert", ruleId: earlier[0]!.id, expectedRevision: 2 });
  expect(reverted).toMatchObject({ status: 200, body: { memory: { revision: 3, active: [{ id, rule: RULE }] } } });

  const removed = await post(agent.id, { action: "remove", ruleId: id, expectedRevision: 3 });
  expect(removed).toMatchObject({ status: 200, body: { rule: { id, state: "archived" }, memory: { revision: 4, active: [], left: [{ id, reason: "deleted" }] } } });
  expect(activeRules(`project:${agent.id}`)).toEqual([]);

  const restored = await post(agent.id, { action: "restore", ruleId: id, expectedRevision: 4 });
  expect(restored).toMatchObject({ status: 200, body: { rule: { id, state: "active" }, memory: { revision: 5, active: [{ id, rule: RULE }], left: [] } } });
});

test("a rule of a project or of another agent is not found through this agent's memory, and stays as it was", async () => {
  const a = create("Owner A");
  const b = create("Owner B");
  teach(b.id);
  const source = { project: "game-repo", pipelineId: "p", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_stage" };
  recordLessonRequest({ ...source, at: T0 });
  leaveLessons({ request: source, source, lessons: [{ scope: "project", rule: "Run the touched tests by path before reporting a change as done.", why: WHY }], none: null, now: T0 });
  for (const scope of [`project:${b.id}`, "project:game-repo"]) {
    const ruleId = activeRules(scope)[0]!.id;
    expect(await post(a.id, { action: "remove", ruleId, expectedRevision: 0 })).toMatchObject({ status: 404, body: { code: "agent_memory_not_found" } });
    expect(await post(a.id, { action: "edit", ruleId, expectedRevision: 0, rule: EDITED })).toMatchObject({ status: 404, body: { code: "agent_memory_not_found" } });
    expect(activeRules(scope)).toHaveLength(1);
  }
  expect(activeRules(`project:${b.id}`)[0]!.rule).toBe(RULE);
});

test("an agent session, a cross-site write and malformed bodies are refused; a deleted agent has no memory; an archived one keeps it", async () => {
  const agent = create("Guarded");
  teach(agent.id);
  const id = activeRules(`project:${agent.id}`)[0]!.id;
  setCallerConversationResolverForTests(digest => digest ? "conversation_agent_session" : null);
  try {
    const agentHeaders = { ...ORIGIN, "x-llv-spawn-capability": "c".repeat(43) };
    expect(await get(agent.id, agentHeaders)).toMatchObject({ status: 403, body: { code: "agent_forbidden" } });
    expect(await post(agent.id, { action: "remove", ruleId: id, expectedRevision: 1 }, agentHeaders)).toMatchObject({ status: 403, body: { code: "agent_forbidden" } });
  } finally { setCallerConversationResolverForTests(null); }
  expect((await post(agent.id, { action: "remove", ruleId: id, expectedRevision: 1 }, { ...ORIGIN, origin: "http://elsewhere.example", "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect(await post(agent.id, "not json")).toMatchObject({ status: 400, body: { code: "agent_memory_invalid" } });
  expect(await post(agent.id, [id])).toMatchObject({ status: 400, body: { code: "agent_memory_invalid" } });
  expect(await post(agent.id, { action: "remove", ruleId: id })).toMatchObject({ status: 400, body: { code: "agent_memory_invalid" } });
  expect(await post(agent.id, { action: "edit", ruleId: id, expectedRevision: 1, rule: "Before answering issue 42, inspect recent transcript activity." })).toMatchObject({ status: 400, body: { code: "agent_memory_invalid", refusal: "LESSON_ABOUT_ONE_TASK" } });
  expect(await post(agent.id, { action: "edit", ruleId: id, expectedRevision: 1, rule: RULE })).toMatchObject({ status: 409, body: { code: "agent_memory_refused", refusal: "RULE_UNCHANGED" } });
  expect(activeRules(`project:${agent.id}`)[0]!.rule).toBe(RULE);

  const archived = archiveAgent(agent.id, agent.revision, "2026-11-12T10:01:00.000Z");
  expect((await get(agent.id)).body.memory.active).toHaveLength(1);
  deleteAgent(agent.id, archived.revision, "Guarded", "2026-11-12T10:02:00.000Z");
  expect(await get(agent.id)).toMatchObject({ status: 404, body: { code: "agent_not_found" } });
  expect(await post(agent.id, { action: "remove", ruleId: id, expectedRevision: 1 })).toMatchObject({ status: 404, body: { code: "agent_not_found" } });
  expect(await get(nextId())).toMatchObject({ status: 404 });
});

test("while learned rules are off on the installation the memory reads as off", async () => {
  const agent = create("Quiet");
  chooseSource("engines");
  expect(await get(agent.id)).toMatchObject({ status: 200, body: { memory: { enabled: false } } });
});

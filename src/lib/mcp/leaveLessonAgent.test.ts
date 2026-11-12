import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* leave_lesson's agent level (docs/design/agents-entity.md §6.5), through the
   MCP service with the server's attribution stubbed and the run proof read
   from a registry of durable memberships. State is private; names and ids
   are invented. */
const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lesson-"));
let state = 0;
beforeEach(() => { process.env.LLV_STATE_DIR = path.join(sandbox, `state-${++state}`); fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true }); });
afterAll(() => {
  closeAgentStoreForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});
const { viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");
const { archiveAgent, closeAgentStoreForTests, createAgent, deleteAgent, ensureAgentHome, updateAgent } = await import("@/lib/agents/store");
const { agentRunOfConversation, withAgentMemorySelector } = await import("@/lib/agents/memory");
const { learnedRulesForLaunchProfile } = await import("@/lib/memory/roleLaunch");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { roleMemoryCollection, activeRules, leaveLessons, recordLessonRequest } = await import("@/lib/memory/roleStore");

const T0 = "2026-11-12T10:00:00.000Z";
let counter = 0;
const nextId = () => `agent-${(++counter).toString(16).padStart(32, "0")}`;
const create = (name: string) => createAgent({ fields: { name, baseRole: "builder" }, now: T0, mintId: nextId }).agent;
type Row = { kind: string; containerId: string };
const RULE = "Name the source and its month whenever an answer relies on a figure.";
const WHY = "The operator asked where a market number came from twice.";
const lesson = (scope: string, rule = RULE) => ({ lesson: { scope, rule, why: WHY } });

const registryOf = (rows: Record<string, Row[]>) => ({ conversationMemberships: (id: string) => rows[id] ?? [] });

/** The service as one caller sees it; `projects` is each conversation's recorded project. */
function service(conversationId: string, rows: Record<string, Row[]>, projects: Record<string, string> = {}) {
  const registry = registryOf(rows);
  return createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind: "agent", conversationId, role: null }),
    authorizedSeats: () => [],
    operatorConversation: () => null,
    agentRun: (id: string) => agentRunOfConversation(registry, id, projects[id] ?? null),
    listPipelineRecords: () => [],
  } as never), new MemoryMcpReceiptStore());
}
let request = 0;
const call = (api: ReturnType<typeof service>, args: Record<string, unknown>) => api.callTool("leave_lesson", { clientRequestId: `agent-lesson-${++request}`, ...args });
const ruleRows = () => (roleMemoryCollection()?.snapshot() ?? []).filter(row => row.kind === "rule");

test("a lesson from an agent's chat lands in its agent's scope and reaches that agent's next chat, and no project's or other agent's start", async () => {
  const designer = create("Game Designer");
  const other = create("Copywriter");
  /* A project with its own rule, so its start renders a block to look into. */
  const source = { project: "game-repo", pipelineId: "p", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_stage" };
  recordLessonRequest({ ...source, at: T0 });
  leaveLessons({ request: source, source, lessons: [{ scope: "project", rule: "Run the touched tests by path before reporting a change as done.", why: WHY }], none: null, now: T0 });
  const rows: Record<string, Row[]> = {
    conversation_chat: [{ kind: "agent", containerId: designer.id }],
    conversation_fresh: [{ kind: "agent", containerId: designer.id }],
    conversation_other: [{ kind: "agent", containerId: other.id }],
  };
  const projects = { conversation_chat: designer.id, conversation_fresh: designer.id, conversation_other: other.id };
  expect(await call(service("conversation_chat", rows, projects), { correction: true, ...lesson("agent") })).toMatchObject({
    ok: true, agentId: designer.id, scope: `project:${designer.id}`, left: [{ scope: `project:${designer.id}`, state: "active" }],
  });
  expect(ruleRows().filter(row => row.kind === "rule" && row.source.origin === "agent").map(row => row.kind === "rule" ? [row.scope, row.source, row.operatorCorrection] : null)).toEqual([
    [`project:${designer.id}`, { origin: "agent", project: designer.id, roleId: null, fixRound: false, conversationId: "conversation_chat" }, true],
  ]);

  /* The next chat (Start fresh: a new conversation of the same agent) starts with it. */
  const next = await learnedRulesForLaunchProfile(withAgentMemorySelector(registryOf(rows), "conversation_fresh", emptyLaunchProfile({ cwd: ensureAgentHome(designer.id) })));
  expect(next).toContain(RULE);
  /* Not the project's start, nor another agent's, nor a plain conversation's. */
  const projectStart = await learnedRulesForLaunchProfile(emptyLaunchProfile({ cwd: path.join(sandbox, "checkout"), learnedRules: { project: "game-repo", roleId: "builder" } }));
  expect(projectStart).toContain("Run the touched tests by path");
  expect(projectStart).not.toContain(RULE);
  const otherStart = await learnedRulesForLaunchProfile(withAgentMemorySelector(registryOf(rows), "conversation_other", emptyLaunchProfile({ cwd: ensureAgentHome(other.id) })));
  expect(otherStart ?? "").not.toContain(RULE);
  expect(activeRules("project:game-repo")).toHaveLength(1);
  expect(activeRules(`project:${other.id}`)).toEqual([]);
  expect(activeRules("machine")).toEqual([]);
});

test("leave_lesson at the agent level is refused for a caller that is not a run of that agent, and stores nothing", async () => {
  const agent = create("Strict");
  const other = create("Other");
  const rows: Record<string, Row[]> = {
    conversation_forged: [],
    conversation_pipeline: [{ kind: "pipeline", containerId: "pipeline-1" }],
    conversation_two: [{ kind: "agent", containerId: agent.id }, { kind: "agent", containerId: other.id }],
    conversation_wrongkind: [{ kind: "orchestrator", containerId: agent.id }],
    conversation_other: [{ kind: "agent", containerId: other.id }],
  };
  /* A forged caller (no agent membership), a stage, memberships of two agents, an agent key under another kind. */
  for (const id of ["conversation_forged", "conversation_pipeline", "conversation_two", "conversation_wrongkind", "conversation_unknown"]) {
    expect([id, await call(service(id, rows), lesson("agent"))]).toMatchObject([id, { ok: false, details: { code: "LESSON_NOT_AN_AGENT_RUN" } }]);
  }
  expect(ruleRows()).toEqual([]);
  /* Another agent's run writes only its own agent's memory: no argument names a target. */
  expect(await call(service("conversation_other", rows, { conversation_other: other.id }), { lesson: { scope: "agent", rule: RULE, why: WHY, agentId: agent.id } })).toMatchObject({ ok: true, agentId: other.id });
  expect(activeRules(`project:${agent.id}`)).toEqual([]);
  expect(activeRules(`project:${other.id}`)).toHaveLength(1);
});

test("an archived or deleted agent's run is refused at every level", async () => {
  const agent = create("Sleeper");
  const rows: Record<string, Row[]> = { conversation_chat: [{ kind: "agent", containerId: agent.id }] };
  const projects = { conversation_chat: agent.id };
  const archived = archiveAgent(agent.id, agent.revision, "2026-11-12T10:01:00.000Z");
  for (const scope of ["agent", "project"]) expect(await call(service("conversation_chat", rows, projects), lesson(scope))).toMatchObject({ ok: false, details: { code: "LESSON_AGENT_ARCHIVED" } });
  deleteAgent(agent.id, archived.revision, "Sleeper", "2026-11-12T10:02:00.000Z");
  for (const scope of ["agent", "project"]) expect(await call(service("conversation_chat", rows, projects), lesson(scope))).toMatchObject({ ok: false, details: { code: "LESSON_AGENT_NOT_FOUND" } });
  expect(ruleRows()).toEqual([]);
});

test("an agent with memory switched off refuses leave_lesson at the agent and project levels and stores nothing; switched on, it writes again", async () => {
  const agent = create("Off");
  const rows: Record<string, Row[]> = { conversation_chat: [{ kind: "agent", containerId: agent.id }] };
  const api = service("conversation_chat", rows, { conversation_chat: agent.id });
  const off = updateAgent(agent.id, agent.revision, { memory: false }, "2026-11-12T10:01:00.000Z");
  for (const scope of ["agent", "project"]) expect(await call(api, lesson(scope))).toMatchObject({ ok: false, details: { code: "LESSON_AGENT_MEMORY_OFF" } });
  expect(ruleRows()).toEqual([]);
  updateAgent(agent.id, off.revision, { memory: true }, "2026-11-12T10:02:00.000Z");
  expect(await call(api, lesson("agent"))).toMatchObject({ ok: true, agentId: agent.id });
  expect(activeRules(`project:${agent.id}`)).toHaveLength(1);
});

test("a home run's project level is its agent; its role and machine levels are refused", async () => {
  const agent = create("Home");
  const rows: Record<string, Row[]> = { conversation_chat: [{ kind: "agent", containerId: agent.id }] };
  const api = service("conversation_chat", rows, { conversation_chat: agent.id });
  expect(await call(api, lesson("project"))).toMatchObject({ ok: true, scope: `project:${agent.id}` });
  for (const scope of ["role", "machine"]) expect(await call(api, lesson(scope, "Prefer the shortest table that answers the question about prices."))).toMatchObject({ ok: false, details: { code: "LESSON_WRONG_LEVEL" } });
  expect(activeRules(`project:${agent.id}`)).toHaveLength(1);
  expect(activeRules(`role:${agent.id}:builder`)).toEqual([]);
  expect(activeRules("machine")).toEqual([]);
});

test("a Work ask's project level means its project, as for any session; its agent level reaches its agent", async () => {
  const agent = create("Asked");
  const rows: Record<string, Row[]> = { conversation_ask: [{ kind: "agent", containerId: agent.id }] };
  const api = service("conversation_ask", rows, { conversation_ask: "game-repo" });
  /* Like any conversation that holds no stage attempt, seat or operator root. */
  expect(await call(api, lesson("project"))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
  expect(activeRules(`project:${agent.id}`)).toEqual([]);
  expect(await call(api, lesson("agent"))).toMatchObject({ ok: true, scope: `project:${agent.id}` });
  expect(activeRules("project:game-repo")).toEqual([]);
});

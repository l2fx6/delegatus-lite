import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";

/* Agent memory (docs/design/agents-entity.md §6.5, §3.4): the selector an
   agent's run starts with, the channel budget beside a full agent block, the
   Work-ask hook and the Memory tab's store operations. Every test writes a
   private state directory; names and ids are invented. */
const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-memory-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  store.closeAgentStoreForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const store = await import("./store");
const memory = await import("./memory");
const { composeAgentBlock, AGENT_BLOCK_MAX_BYTES } = await import("./block");
const { learnedRulesForLaunchProfile, LEARNED_RULES_MAX_BYTES, AGENT_RUN_RULES_MAX_BYTES, AGENT_CHANNEL_NOTICE_RESERVE_BYTES, AGENT_CHANNEL_SEPARATOR_BYTES } = await import("@/lib/memory/roleLaunch");
const { TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } = await import("@/lib/runtime/telegramConnectorEnv");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { activeRules, leaveLessons, recordLessonRequest } = await import("@/lib/memory/roleStore");
const { renderAgentRulesSelection } = await import("@/lib/memory/roleRender");
const { chooseSource } = await import("@/lib/memory/fixtures/source");
const { StateLockDeferredError } = await import("@/lib/state/lockWait");
type RoleMemoryRule = import("@/lib/memory/roleTypes").RoleMemoryRule;

const T0 = "2026-11-12T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
let counter = 0;
const nextId = () => `agent-${(++counter).toString(16).padStart(32, "0")}`;
const create = (name: string, extra: Record<string, unknown> = {}) => store.createAgent({ fields: { name, ...extra }, now: T0, mintId: nextId }).agent;
type Row = { kind: string; containerId: string };
const registry = (rows: Record<string, Row[]>) => ({ conversationMemberships: (id: string) => rows[id] ?? [] });
const utf8 = (text: string) => Buffer.byteLength(text, "utf8");

const RULE = "Name the source and its month whenever an answer relies on a figure.";
const WHY = "The operator asked where a market number came from twice.";
const run = (agentId: string, conversationId = "conversation_chat") => ({ agentId, conversationId, project: agentId });
const lesson = (rule = RULE, scope = "agent") => ({ lesson: { scope, rule, why: WHY } });
const agentScope = (id: string) => `project:${id}`;

/* ---- the selector each engine start reads ---- */

test("an agent's home run starts with its agent's selector, read from its membership, its home and its current base role", () => {
  const designer = create("Game Designer", { baseRole: "builder" });
  const reviewer = create("Second Opinion", { baseRole: "reviewer" });
  const rows = registry({ conversation_chat: [{ kind: "agent", containerId: designer.id }], conversation_review: [{ kind: "agent", containerId: reviewer.id }] });
  const home = store.ensureAgentHome(designer.id);
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", emptyLaunchProfile({ cwd: home }))?.learnedRules).toEqual({ project: designer.id, roleId: "builder" });
  /* A clean base role reads no role rules, but the agent's own memory still arrives. */
  expect(memory.withAgentMemorySelector(rows, "conversation_review", emptyLaunchProfile({ cwd: store.ensureAgentHome(reviewer.id) }))?.learnedRules).toEqual({ project: reviewer.id, roleId: null });
  /* The selector follows the current definition, not the one the chat started with. */
  store.updateAgent(designer.id, designer.revision, { baseRole: null }, at(1));
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", emptyLaunchProfile({ cwd: home, learnedRules: { project: designer.id, roleId: "builder" } }))?.learnedRules).toEqual({ project: designer.id, roleId: null });
});

test("a selector on an agent's key that the start cannot prove is the agent's own run is dropped; other selectors pass untouched", () => {
  const a = create("Analyst A");
  const b = create("Analyst B");
  const homeA = store.ensureAgentHome(a.id);
  const forged = emptyLaunchProfile({ cwd: homeA, learnedRules: { project: a.id, roleId: "builder" } });
  const rows = registry({
    conversation_plain: [],
    conversation_b: [{ kind: "agent", containerId: b.id }],
    conversation_two: [{ kind: "agent", containerId: a.id }, { kind: "agent", containerId: b.id }],
    conversation_ask: [{ kind: "agent", containerId: a.id }],
  });
  /* No membership, a membership of another agent, memberships of two agents, no registry. */
  expect(memory.withAgentMemorySelector(rows, "conversation_plain", forged)?.learnedRules).toBeUndefined();
  expect(memory.withAgentMemorySelector(rows, "conversation_b", forged)?.learnedRules).toBeUndefined();
  expect(memory.withAgentMemorySelector(rows, "conversation_two", forged)?.learnedRules).toBeUndefined();
  expect(memory.withAgentMemorySelector(null, "conversation_ask", forged)?.learnedRules).toBeUndefined();
  /* A run of A outside A's home (a Work ask in a checkout, lane 1e) keeps its project's selector. */
  const checkout = emptyLaunchProfile({ cwd: path.join(sandbox, "checkout"), learnedRules: { project: "game-repo", roleId: "builder" } });
  expect(memory.withAgentMemorySelector(rows, "conversation_ask", checkout)).toBe(checkout);
  expect(memory.withAgentMemorySelector(rows, "conversation_plain", checkout)).toBe(checkout);
  expect(memory.withAgentMemorySelector(null, "conversation_plain", checkout)).toBe(checkout);
  expect(memory.withAgentMemorySelector(rows, "conversation_ask", null)).toBeNull();
});

test("a deleted agent's run starts without agent memory; an archived agent's chat keeps it on resume", () => {
  const agent = create("Archivist");
  const rows = registry({ conversation_chat: [{ kind: "agent", containerId: agent.id }] });
  const profile = emptyLaunchProfile({ cwd: store.ensureAgentHome(agent.id) });
  const archived = store.archiveAgent(agent.id, agent.revision, at(1));
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", profile)?.learnedRules).toEqual({ project: agent.id, roleId: null });
  store.deleteAgent(agent.id, archived.revision, "Archivist", at(2));
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", profile)?.learnedRules).toBeUndefined();
});

test("a busy registry defers the start; any other registry failure starts without agent memory and logs only the cause class", () => {
  const agent = create("Busy");
  const profile = emptyLaunchProfile({ cwd: store.ensureAgentHome(agent.id), learnedRules: { project: agent.id, roleId: null } });
  expect(() => memory.withAgentMemorySelector({ conversationMemberships: () => { throw new StateLockDeferredError("registry.memberships"); } }, "conversation_chat", profile)).toThrow(StateLockDeferredError);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(memory.withAgentMemorySelector({ conversationMemberships: () => { throw new TypeError("private detail"); } }, "conversation_chat", profile)?.learnedRules).toBeUndefined();
    expect(warn.mock.calls.flat().join(" ")).toContain("TypeError");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("private detail");
  } finally { warn.mockRestore(); }
});

/* ---- the channel budget (§3.4) and the agent-run trim rule ---- */

function fakeRule(id: string, scope: string, text: string): RoleMemoryRule {
  return { kind: "rule", id, scope, rule: text, why: WHY, state: "active", hints: [], source: { origin: "agent", project: "x", roleId: null, fixRound: false, conversationId: "conversation_x" }, createdAt: T0, changedAt: T0 } as unknown as RoleMemoryRule;
}

test("the trim rule drops other scopes' lowest-ranked rules first and the agent's own only when they alone overflow", () => {
  const own = agentScope("agent-" + "a".repeat(32));
  const rules = (scope: string, prefix: string, count: number) => Array.from({ length: count }, (_, i) => fakeRule(`r_${prefix}${i.toString(16).padStart(15, "0")}`, scope, `${prefix} rule ${i} ${"words ".repeat(40)}`.slice(0, 300)));
  const role = `role:agent-${"a".repeat(32)}:builder`;
  const scopes = [
    { scope: role, rules: rules(role, "1", 10) },
    { scope: own, rules: rules(own, "2", 10) },
    { scope: "machine", rules: rules("machine", "3", 10) },
  ];
  const whole = renderAgentRulesSelection(scopes, Infinity, own);
  expect(whole.rules).toHaveLength(30);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    /* Room for the agent's ten and some others: every own rule stays, the others' last-ranked leave. */
    const short = renderAgentRulesSelection(scopes, utf8(whole.block) - 3000, own);
    expect(utf8(short.block)).toBeLessThanOrEqual(utf8(whole.block) - 3000);
    expect(short.rules.filter(rule => rule.scope === own)).toHaveLength(10);
    expect(short.rules.length).toBeLessThan(30);
    for (const entry of scopes.filter(entry => entry.scope !== own)) {
      const kept = short.rules.filter(rule => rule.scope === entry.scope);
      expect(kept).toEqual(entry.rules.slice(0, kept.length));
    }
    /* Room for less than the agent's own rules: only own rules, their first-ranked, in order. */
    const ownOnly = renderAgentRulesSelection(scopes, 2000, own);
    expect(utf8(ownOnly.block)).toBeLessThanOrEqual(2000);
    expect(ownOnly.rules.length).toBeGreaterThan(0);
    expect(ownOnly.rules).toEqual(scopes[1]!.rules.slice(0, ownOnly.rules.length));
  } finally { warn.mockRestore(); }
});

test("a full 48 KB agent block and a large rule set stay under the 120 000-byte channel, the agent's own rules kept whole", async () => {
  expect(utf8(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE) + AGENT_CHANNEL_SEPARATOR_BYTES).toBeLessThanOrEqual(AGENT_CHANNEL_NOTICE_RESERVE_BYTES);
  expect(AGENT_RUN_RULES_MAX_BYTES + AGENT_CHANNEL_SEPARATOR_BYTES + AGENT_BLOCK_MAX_BYTES + AGENT_CHANNEL_NOTICE_RESERVE_BYTES).toBe(LEARNED_RULES_MAX_BYTES);
  const agent = create("Loremaster", { baseRole: "builder" });
  /* Fill the agent's scope, its base role's scope under its key and the
     machine scope to their bound with two-byte text: far past what the
     channel leaves the rules. */
  let attempt = 0;
  for (const scope of ["role", "project", "machine"] as const) {
    for (let i = 0; i < 48; i++) {
      const source = { project: agent.id, pipelineId: "fill", stageId: "build", attempt: ++attempt, roleId: "builder", fixRound: false, conversationId: `conversation_fill_${attempt}` };
      recordLessonRequest({ ...source, at: T0 });
      leaveLessons({ request: source, source, lessons: [{ scope, rule: `${scope} ${i}: ${"літери ".repeat(60)}`.slice(0, 300), why: WHY }], none: null, now: T0 });
    }
  }
  const own = activeRules(agentScope(agent.id));
  expect(own.length).toBeGreaterThan(40);
  const stored = [`role:${agent.id}:builder`, agentScope(agent.id), "machine"].flatMap(scope => activeRules(scope));
  expect(utf8(stored.map(rule => rule.rule).join("\n"))).toBeGreaterThan(AGENT_RUN_RULES_MAX_BYTES);

  const rows = registry({ conversation_chat: [{ kind: "agent", containerId: agent.id }] });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let rules: string | undefined;
  try {
    rules = await learnedRulesForLaunchProfile(memory.withAgentMemorySelector(rows, "conversation_chat", emptyLaunchProfile({ cwd: store.ensureAgentHome(agent.id) })));
  } finally { warn.mockRestore(); }
  const block = composeAgentBlock({ agent: { ...agent, definition: { ...agent.definition, instructions: "Шукай джерела. ".repeat(6000) } }, roleScaffold: "Builder guidance. ".repeat(500) });
  expect(utf8(block)).toBeGreaterThan(AGENT_BLOCK_MAX_BYTES - 300);
  expect(utf8(block)).toBeLessThanOrEqual(AGENT_BLOCK_MAX_BYTES);
  expect(utf8(rules!)).toBeLessThanOrEqual(AGENT_RUN_RULES_MAX_BYTES);
  /* Both hosts join the channel the same way; the Claude host may add the Telegram notice. */
  const channel = [rules, block, TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE].join("\n\n");
  expect(utf8(channel)).toBeLessThan(LEARNED_RULES_MAX_BYTES);
  for (const rule of own) expect(rules).toContain(`[${rule.id}]`);
  expect(stored.filter(rule => !rules!.includes(`[${rule.id}]`)).length).toBeGreaterThan(0);
}, 30_000);

test("a project's start is unchanged: its rules keep the whole 120 000-byte ceiling", async () => {
  const source = { project: "game-repo", pipelineId: "p", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_stage" };
  recordLessonRequest({ ...source, at: T0 });
  leaveLessons({ request: source, source, lessons: [{ scope: "project", rule: RULE, why: WHY }], none: null, now: T0 });
  const profile = emptyLaunchProfile({ cwd: path.join(sandbox, "checkout"), learnedRules: { project: "game-repo", roleId: "builder" } });
  const block = await learnedRulesForLaunchProfile(memory.withAgentMemorySelector(registry({}), "conversation_stage", profile));
  expect(block).toContain(RULE);
});

/* ---- the Work-ask hook for lane 1e ---- */

test("agentRulesForWorkAsk renders only the agent's own rules within the bytes it is given, and nothing while memory is off", () => {
  const agent = create("Helper");
  memory.leaveLessonForAgent(run(agent.id), lesson(), T0);
  memory.leaveLessonForAgent(run(agent.id), lesson("Prefer the shortest table that answers the question about prices."), at(1));
  const ask = memory.agentRulesForWorkAsk(agent.id, Infinity)!;
  expect([...ask.ruleIds].sort()).toEqual(activeRules(agentScope(agent.id)).map(rule => rule.id).sort());
  expect(ask.ruleIds).toHaveLength(2);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const short = memory.agentRulesForWorkAsk(agent.id, utf8(ask.block) - 40)!;
    expect(short.ruleIds).toHaveLength(1);
    expect(utf8(short.block)).toBeLessThanOrEqual(utf8(ask.block) - 40);
  } finally { warn.mockRestore(); }
  expect(memory.agentRulesForWorkAsk("game-repo", Infinity)).toBeUndefined();
  chooseSource("engines");
  expect(memory.agentRulesForWorkAsk(agent.id, Infinity)).toBeUndefined();
});

test("a Work ask's start carries its agent's own lessons inside the agent block; a chat's block does not, and memory switched off carries none", async () => {
  const { agentBlockForConversation } = await import("./block");
  const agent = create("Level Builder");
  memory.leaveLessonForAgent(run(agent.id), lesson(), T0);
  const rows = { conversationMemberships: (id: string) => ({
    conversation_work: [{ kind: "agent", containerId: agent.id, role: "ask", slot: "ask:work:ask_000000000000000000000001" }],
    conversation_home: [{ kind: "agent", containerId: agent.id, role: "ask", slot: "ask:analyse:ask_000000000000000000000002" }],
    conversation_chat: [{ kind: "agent", containerId: agent.id, role: "chat", slot: "chat:abc" }],
  } as Record<string, { kind: string; containerId: string; role: string; slot: string }[]>)[id] ?? [] };
  const work = (await agentBlockForConversation(rows, "conversation_work"))!;
  expect(work).toContain("## Your memory: lessons from your earlier runs");
  expect(work).toContain(RULE);
  expect(utf8(work)).toBeLessThanOrEqual(AGENT_BLOCK_MAX_BYTES);
  /* Home runs read the agent's scope through their learned-rules selector instead. */
  for (const id of ["conversation_home", "conversation_chat"]) expect(await agentBlockForConversation(rows, id)).not.toContain(RULE);
  store.updateAgent(agent.id, agent.revision, { memory: false }, at(1));
  expect(await agentBlockForConversation(rows, "conversation_work")).not.toContain(RULE);
});

/* ---- the agent level of leave_lesson, at the store edge ---- */

test("a lesson from an agent's run lands in that agent's scope only, with an agent source", () => {
  const a = create("A");
  const b = create("B");
  expect(memory.leaveLessonForAgent(run(a.id), lesson(), T0)).toMatchObject({ agentId: a.id, scope: agentScope(a.id), left: [{ scope: agentScope(a.id), state: "active" }] });
  /* In a home run, level project means the same scope. */
  memory.leaveLessonForAgent(run(a.id), lesson("Prefer the shortest table that answers the question about prices.", "project"), at(1));
  expect(activeRules(agentScope(a.id)).map(rule => rule.source)).toEqual([
    { origin: "agent", project: a.id, roleId: null, fixRound: false, conversationId: "conversation_chat" },
    { origin: "agent", project: a.id, roleId: null, fixRound: false, conversationId: "conversation_chat" },
  ]);
  expect(activeRules(agentScope(b.id))).toEqual([]);
  expect(activeRules("machine")).toEqual([]);
});

function refusalCode(operation: () => unknown): string {
  try { operation(); } catch (error) { return (error as { code?: string }).code ?? String(error); }
  throw new Error("expected a refusal");
}

test("the agent level refuses a caller that is not a live run of an agent, other levels, declines, problems and usage", () => {
  const agent = create("Strict");
  const other = create("Other");
  expect(refusalCode(() => memory.leaveLessonForAgent(null, lesson(), T0))).toBe("LESSON_NOT_AN_AGENT_RUN");
  for (const [args, code] of [
    [lesson(RULE, "role"), "LESSON_WRONG_LEVEL"],
    [lesson(RULE, "machine"), "LESSON_WRONG_LEVEL"],
    [{ lesson: { scope: "agent", role: "builder", rule: RULE, why: WHY } }, "LESSON_WRONG_LEVEL"],
    [{ none: "Nothing new to keep." }, "LESSON_INVALID"],
    [{ problem: { statement: "The activity signal is broken.", evidence: "A working transcript was reported stalled." } }, "LESSON_IS_PROBLEM"],
    [{ ...lesson(), applied: ["r_00000000000000a1"] }, "RULE_NOT_DELIVERED"],
    [lesson("Before answering issue 42, inspect recent transcript activity."), "LESSON_ABOUT_ONE_TASK"],
  ] as const) expect([code, refusalCode(() => memory.leaveLessonForAgent(run(agent.id), args as never, T0))]).toEqual([code, code]);
  /* A Work ask (its project is the asking project) uses level agent for its agent; project there is not the agent. */
  expect(refusalCode(() => memory.leaveLessonForAgent({ ...run(agent.id), project: "game-repo" }, lesson(RULE, "project"), T0))).toBe("LESSON_WRONG_LEVEL");
  /* Another agent's run cannot rewrite this agent's rule, and no other id leaks in the suggestion. */
  memory.leaveLessonForAgent(run(agent.id), lesson(), T0);
  const id = activeRules(agentScope(agent.id))[0]!.id;
  let message = "";
  try { memory.leaveLessonForAgent(run(other.id, "conversation_other"), { rewrite: { id, rule: "Name the source and its month when an answer relies on any figure.", why: WHY } }, at(1)); }
  catch (error) { message = (error as Error).message; expect((error as { code: string }).code).toBe("RULE_NOT_READABLE"); }
  expect(message).not.toContain(id);
  expect(activeRules(agentScope(agent.id))[0]!.rule).toBe(RULE);
  expect(activeRules(agentScope(other.id))).toEqual([]);
  /* Its own run can. */
  memory.leaveLessonForAgent(run(agent.id), { rewrite: { id, rule: "Name the source and its month when an answer relies on any figure.", why: WHY } }, at(2));
  expect(activeRules(agentScope(agent.id))[0]).toMatchObject({ id, rule: "Name the source and its month when an answer relies on any figure." });
});

test("an archived or deleted agent's run is refused, and so is every run while learned rules are off", () => {
  const agent = create("Sleeper");
  const archived = store.archiveAgent(agent.id, agent.revision, at(1));
  expect(refusalCode(() => memory.leaveLessonForAgent(run(agent.id), lesson(), at(2)))).toBe("LESSON_AGENT_ARCHIVED");
  store.deleteAgent(agent.id, archived.revision, "Sleeper", at(3));
  expect(refusalCode(() => memory.leaveLessonForAgent(run(agent.id), lesson(), at(4)))).toBe("LESSON_AGENT_NOT_FOUND");
  expect(refusalCode(() => memory.leaveLessonForAgent(run(nextId()), lesson(), at(4)))).toBe("LESSON_AGENT_NOT_FOUND");
  const live = create("Awake");
  chooseSource("engines");
  expect(refusalCode(() => memory.leaveLessonForAgent(run(live.id), lesson(), at(5)))).toBe("LESSON_SWITCHED_OFF");
  expect(activeRules(agentScope(agent.id))).toEqual([]);
  expect(activeRules(agentScope(live.id))).toEqual([]);
});

/* ---- the Memory tab's operations ---- */

test("edit keeps the earlier text, remove keeps the record, restore and revert bring them back; each names the revision it read", async () => {
  const agent = create("Editor");
  memory.leaveLessonForAgent(run(agent.id), lesson(), T0);
  let view = await memory.agentMemoryView(agent.id);
  expect(view).toMatchObject({ agentId: agent.id, scope: agentScope(agent.id), enabled: true, revision: 1, active: [{ rule: RULE, stageId: "agent" }], left: [] });
  const id = view.active[0]!.id;
  const edited = "Name the source and its month when an answer relies on any figure.";
  memory.changeAgentMemory(agent.id, { action: "edit", ruleId: id, expectedRevision: 1, rule: edited }, at(1));
  view = await memory.agentMemoryView(agent.id);
  expect(view.revision).toBe(2);
  expect(view.active[0]).toMatchObject({ id, rule: edited, why: WHY, revisedBy: { by: "operator" } });
  const earlier = view.active[0]!.versions!;
  expect(earlier.map(version => version.rule)).toEqual([RULE]);
  /* A stale revision is refused for every action, and nothing changes. */
  for (const body of [
    { action: "edit", ruleId: id, expectedRevision: 1, rule: "Name every source and its month when an answer relies on a figure." },
    { action: "remove", ruleId: id, expectedRevision: 1 },
    { action: "revert", ruleId: earlier[0]!.id, expectedRevision: 1 },
  ]) expect(() => memory.changeAgentMemory(agent.id, body, at(2))).toThrow(expect.objectContaining({ code: "agent_memory_revision_conflict" }));
  expect((await memory.agentMemoryView(agent.id)).revision).toBe(2);

  memory.changeAgentMemory(agent.id, { action: "revert", ruleId: earlier[0]!.id, expectedRevision: 2 }, at(3));
  view = await memory.agentMemoryView(agent.id);
  expect(view.active[0]).toMatchObject({ id, rule: RULE });
  expect(view.active[0]!.versions!.map(version => version.rule)).toContain(edited);

  memory.changeAgentMemory(agent.id, { action: "remove", ruleId: id, expectedRevision: view.revision }, at(4));
  view = await memory.agentMemoryView(agent.id);
  expect(view.active).toEqual([]);
  expect(view.left).toEqual([expect.objectContaining({ id, state: "archived", reason: "deleted", rule: RULE })]);
  expect(() => memory.changeAgentMemory(agent.id, { action: "restore", ruleId: id, expectedRevision: view.revision - 1 }, at(5))).toThrow(expect.objectContaining({ code: "agent_memory_revision_conflict" }));
  memory.changeAgentMemory(agent.id, { action: "restore", ruleId: id, expectedRevision: view.revision }, at(5));
  view = await memory.agentMemoryView(agent.id);
  expect(view.active).toEqual([expect.objectContaining({ id, state: "active", rule: RULE })]);
  expect(view.left).toEqual([]);
});

test("the Memory tab never reaches a rule of another scope and refuses malformed or task-bound changes", async () => {
  const a = create("Owner A");
  const b = create("Owner B");
  memory.leaveLessonForAgent(run(a.id), lesson(), T0);
  memory.leaveLessonForAgent(run(b.id, "conversation_b"), lesson("Prefer the shortest table that answers the question about prices."), T0);
  const source = { project: "game-repo", pipelineId: "p", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_stage" };
  recordLessonRequest({ ...source, at: T0 });
  leaveLessons({ request: source, source, lessons: [{ scope: "project", rule: "Run the touched tests by path before reporting a change as done.", why: WHY }], none: null, now: T0 });
  const ruleA = activeRules(agentScope(a.id))[0]!.id;
  const ruleB = activeRules(agentScope(b.id))[0]!.id;
  const ruleProject = activeRules("project:game-repo")[0]!.id;
  for (const ruleId of [ruleB, ruleProject]) {
    for (const action of ["remove", "restore"]) {
      expect(() => memory.changeAgentMemory(a.id, { action, ruleId, expectedRevision: 1 }, at(1))).toThrow(expect.objectContaining({ code: "agent_memory_not_found" }));
    }
    expect(() => memory.changeAgentMemory(a.id, { action: "edit", ruleId, expectedRevision: 1, rule: "Prefer the longest table that answers any question about prices." }, at(1))).toThrow(expect.objectContaining({ code: "agent_memory_not_found" }));
  }
  expect(activeRules(agentScope(b.id))).toHaveLength(1);
  expect(activeRules("project:game-repo")).toHaveLength(1);
  for (const body of [
    { action: "rename", ruleId: ruleA, expectedRevision: 1 },
    { action: "remove", ruleId: "../r_1", expectedRevision: 1 },
    { action: "remove", ruleId: ruleA },
    { action: "remove", ruleId: ruleA, expectedRevision: -1 },
    { action: "remove", ruleId: ruleA, expectedRevision: 1, rule: "text" },
    { action: "edit", ruleId: ruleA, expectedRevision: 1, rule: "short" },
    { action: "edit", ruleId: ruleA, expectedRevision: 1, rule: "Before answering issue 42, inspect recent transcript activity." },
    { action: "edit", ruleId: ruleA, expectedRevision: 1, rule: RULE + " Always.", why: 7 },
  ]) expect(() => memory.changeAgentMemory(a.id, body, at(1))).toThrow(expect.objectContaining({ code: "agent_memory_invalid" }));
  expect(() => memory.changeAgentMemory(a.id, { action: "edit", ruleId: ruleA, expectedRevision: 1, rule: RULE }, at(1))).toThrow(expect.objectContaining({ code: "agent_memory_refused", refusal: "RULE_UNCHANGED" }));
  expect(() => memory.changeAgentMemory(a.id, { action: "restore", ruleId: "r_00000000000000ff", expectedRevision: 1 }, at(1))).toThrow(expect.objectContaining({ code: "agent_memory_not_found" }));
  expect(activeRules(agentScope(a.id))[0]!.rule).toBe(RULE);
});

test("while learned rules are off the view says so, and an agent with no rules reads revision 0", async () => {
  const agent = create("Quiet");
  expect(await memory.agentMemoryView(agent.id)).toMatchObject({ enabled: true, revision: 0, active: [], left: [] });
  chooseSource("engines");
  expect(await memory.agentMemoryView(agent.id)).toMatchObject({ enabled: false });
});

/* ---- the agent's own memory switch (§3.2 row 18): off reads nothing and writes nothing ---- */

test("an agent with memory switched off gets no selector, no Work-ask rules and no new lessons; switched back on, its rules arrive again", async () => {
  const agent = create("Forgetful", { baseRole: "builder" });
  const rows = registry({ conversation_chat: [{ kind: "agent", containerId: agent.id }] });
  const profile = emptyLaunchProfile({ cwd: store.ensureAgentHome(agent.id) });
  memory.leaveLessonForAgent(run(agent.id), lesson(), T0);
  const ruleId = activeRules(agentScope(agent.id))[0]!.id;
  const off = store.updateAgent(agent.id, agent.revision, { memory: false }, at(1));
  expect(off.definition.memory).toBe(false);

  expect(memory.withAgentMemorySelector(rows, "conversation_chat", profile)?.learnedRules).toBeUndefined();
  /* A forged selector on the agent's key is dropped as well. */
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", { ...profile, learnedRules: { project: agent.id, roleId: null } })?.learnedRules).toBeUndefined();
  expect(await learnedRulesForLaunchProfile(memory.withAgentMemorySelector(rows, "conversation_chat", profile))).toBeUndefined();
  expect(memory.agentRulesForWorkAsk(agent.id, Infinity)).toBeUndefined();
  for (const scope of ["agent", "project"]) {
    expect(refusalCode(() => memory.leaveLessonForAgent(run(agent.id), lesson("Prefer the shortest table that answers the question about prices.", scope), at(2)))).toBe("LESSON_AGENT_MEMORY_OFF");
  }
  expect(refusalCode(() => memory.leaveLessonForAgent(run(agent.id), { rewrite: { id: ruleId, rule: "Name the source and its month when an answer relies on any figure.", why: WHY } }, at(2)))).toBe("LESSON_AGENT_MEMORY_OFF");
  expect(activeRules(agentScope(agent.id)).map(rule => rule.rule)).toEqual([RULE]);

  /* The Memory view says why, and keeps the rules visible to the operator. */
  expect(await memory.agentMemoryView(agent.id)).toMatchObject({ enabled: false, pausedBy: "agentMemory", active: [{ id: ruleId }] });
  chooseSource("engines");
  expect(await memory.agentMemoryView(agent.id)).toMatchObject({ enabled: false, pausedBy: "memorySource" });
  chooseSource("active");

  store.updateAgent(agent.id, off.revision, { memory: true }, at(3));
  expect(memory.withAgentMemorySelector(rows, "conversation_chat", profile)?.learnedRules).toEqual({ project: agent.id, roleId: "builder" });
  expect(await learnedRulesForLaunchProfile(memory.withAgentMemorySelector(rows, "conversation_chat", profile))).toContain(RULE);
  expect(memory.agentRulesForWorkAsk(agent.id, Infinity)?.ruleIds).toEqual([ruleId]);
  expect(await memory.agentMemoryView(agent.id)).toMatchObject({ enabled: true });
  expect((await memory.agentMemoryView(agent.id)).pausedBy).toBeUndefined();
  memory.leaveLessonForAgent(run(agent.id), lesson("Prefer the shortest table that answers the question about prices."), at(4));
  expect(activeRules(agentScope(agent.id))).toHaveLength(2);
});

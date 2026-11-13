import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";

/* Each case makes several state-store writes; under machine load one write can
   take seconds, so a case is bounded by a minute, not bun's five seconds. */
setDefaultTimeout(60_000);

/* A private state directory per test; nothing reaches the operator's state.
   The spawn lane, the runtime and delivery are stand-ins that record calls. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-ask-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  closeAgentStoreForTests();
  closeAskStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { archiveAgent, closeAgentStoreForTests, createAgent, updateAgent } = await import("./store");
const { closeAskStoreForTests, getAsk, openAsks, agentAskQueue, AGENT_ASK_CALLER_OPEN_MAX } = await import("./asks");
const { askAgent, pumpAgentAsks, ASK_HOST_GRACE_MS, ASK_RUN_SLOT_MAX_MS, ASK_STARTING_STALE_MS } = await import("./ask");
type AskPumpDependencies = import("./ask").AskPumpDependencies;
type AskRunFacts = import("./ask").AskRunFacts;

const AGENT = `agent-${"f".repeat(32)}`;
const OTHER_AGENT = `agent-${"9".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const SEAT = "conversation_project-seat";
const WORKER = "conversation_project-worker";
const AGENT_RUN = "conversation_agent-own-run";

function world(options: { facts?: (conversationId: string) => AskRunFacts } = {}) {
  let clock = Date.parse(T0);
  let mint = 0;
  const spawns: { body: Record<string, unknown>; launch: Record<string, unknown> }[] = [];
  const deliveries: { conversationId: string; clientMessageId: string; text: string }[] = [];
  const attempts = new Map<string, string>();
  const logs: string[] = [];
  const conversations: Record<string, { project: string | null; memberships: { kind: string; containerId: string; role: string; slot: string }[] }> = {
    [SEAT]: { project: "repo-puzzle", memberships: [{ kind: "orchestrator", containerId: "repo-puzzle", role: "orchestrator", slot: "seat" }] },
    [WORKER]: { project: "repo-puzzle", memberships: [] },
    [AGENT_RUN]: { project: OTHER_AGENT, memberships: [{ kind: "agent", containerId: OTHER_AGENT, role: "ask", slot: "ask:answer:ask_000000000000000000000abc" }] },
  };
  let drained = false;
  let spawnOutcome: ((count: number) => { status: number; body: Record<string, unknown> } | null) | null = null;
  let deliver: AskPumpDependencies["deliver"] = async (request) => { deliveries.push(request); return { ok: true }; };
  const dependencies: AskPumpDependencies = {
    now: () => new Date(clock).toISOString(),
    mintRunId: () => `ask_${(++mint).toString(16).padStart(24, "0")}`,
    callerConversation: id => conversations[id] ?? null,
    drainHeld: () => drained,
    async spawn(body, launch) {
      const scripted = spawnOutcome?.(spawns.length + 1);
      if (scripted) return scripted;
      spawns.push({ body, launch: launch as unknown as Record<string, unknown> });
      const conversationId = `conversation_run-${spawns.length}`;
      attempts.set(body.clientAttemptId as string, conversationId);
      return { status: 201, body: { ok: true, conversationId } };
    },
    conversationForAttempt: attempt => attempts.get(attempt) ?? null,
    attachments: {},
    facts: async (id) => options.facts?.(id) ?? { runtime: { host: "hosted", turn: "running" }, answer: { text: null, error: null } },
    recipient: id => ({ kind: "deliver", conversationId: id, path: `/transcripts/${id}.jsonl` }),
    origin: () => ({ kind: "agent" }) as never,
    deliver: (request) => deliver(request),
    log: message => { logs.push(message); },
  };
  return {
    dependencies, spawns, deliveries, attempts, logs, conversations,
    advance: (ms: number) => { clock += ms; },
    setDrain: (held: boolean) => { drained = held; },
    setSpawnOutcome: (next: typeof spawnOutcome) => { spawnOutcome = next; },
    setDeliver: (next: AskPumpDependencies["deliver"]) => { deliver = next; },
  };
}

const seat = { kind: "manager" as const, conversationId: SEAT };
let key = 0;
const ask = (extra: Record<string, unknown> = {}) => ({ clientRequestId: `request-${String(++key).padStart(6, "0")}`, agent: AGENT, question: "Which mechanic fits a cozy puzzle?", ...extra });

function agent(fields: Record<string, unknown> = {}) {
  return createAgent({ fields: { name: "Game Designer", level: "analyse", concurrency: 2, ...fields }, now: T0, mintId: () => AGENT }).agent;
}

test("an orchestrator's ask at level answer starts a fresh run in the agent home, recorded with its caller and project", async () => {
  agent({ level: "work" });
  const run = world();
  const result = await askAgent(ask({ level: "answer", taskId: "task-1" }), seat, run.dependencies);
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  expect(result.ask).toMatchObject({ agentId: AGENT, agentName: "Game Designer", level: "answer", state: "running", queuePosition: 0, project: "repo-puzzle", answerDelivery: "message", conversationId: "conversation_run-1" });
  expect(run.spawns).toHaveLength(1);
  const { body, launch } = run.spawns[0]!;
  const runDirectory = path.join(process.env.LLV_STATE_DIR!, "agents", AGENT, "home", "runs", result.ask.runId);
  expect(body).toMatchObject({ cwd: runDirectory, project: AGENT, clientAttemptId: `agentask_${result.ask.runId.slice(4)}` });
  expect(body.prompt).toContain("Which mechanic fits a cozy puzzle?");
  expect(launch).toEqual({ agentId: AGENT, mode: "ask", level: "answer", runId: result.ask.runId, sandbox: "restricted" });
  expect(getAsk(result.ask.runId)).toMatchObject({ caller: { kind: "manager", conversationId: SEAT }, project: "repo-puzzle", taskId: "task-1", question: null, state: "running" });
});

test("a caller narrows the level, never widens it; an agent at Work asked by a caller whose folder is unknown runs in its home at Analyse and says so", async () => {
  agent({ level: "answer" });
  const run = world();
  const narrowed = await askAgent(ask({ level: "analyse" }), seat, run.dependencies);
  expect(narrowed.ok && narrowed.ask.level).toBe("answer");
  updateAgent(AGENT, 1, { level: "work" }, T0);
  const before = run.spawns.length;
  const work = await askAgent(ask(), seat, run.dependencies);
  /* Work asks in project worktrees are covered in askWork.test.ts; this caller has no recorded folder to branch from. */
  expect(work).toMatchObject({ ok: true, ask: { level: "analyse", work: null, note: expect.stringContaining("folder") } });
  expect(run.spawns.length).toBe(before + 1);
  expect(run.spawns.at(-1)!.launch).toMatchObject({ level: "analyse" });
  expect(await askAgent(ask({ level: "work" }), seat, run.dependencies)).toMatchObject({ ok: false, code: "agent_invalid" });
});

test("hostile callers and agents are refused with a named reason and launch nothing", async () => {
  agent();
  const run = world();
  const refusals: [string, Promise<unknown>][] = [
    /* A caller the server could not name. */
    ["agent_caller_unidentified", askAgent(ask(), { kind: "unidentified", conversationId: null }, run.dependencies)],
    /* A forged caller: a conversation the registry does not hold. */
    ["agent_caller_unknown", askAgent(ask(), { kind: "agent", conversationId: "conversation_forged" }, run.dependencies)],
    ["agent_caller_unknown", askAgent(ask(), { kind: "manager", conversationId: null }, run.dependencies)],
    /* A looping caller: another agent's own ask run asking this agent. */
    ["agent_depth", askAgent(ask(), { kind: "agent", conversationId: AGENT_RUN }, run.dependencies)],
    /* The same run naming its own agent, or asking through the root's label. */
    ["agent_depth", askAgent(ask({ agent: OTHER_AGENT }), { kind: "agent", conversationId: AGENT_RUN }, run.dependencies)],
    ["agent_depth", askAgent(ask(), { kind: "gateway", conversationId: AGENT_RUN }, run.dependencies)],
    /* An id no agent has, and a name no agent has. */
    ["agent_not_found", askAgent(ask({ agent: `agent-${"0".repeat(32)}` }), seat, run.dependencies)],
    ["agent_not_found", askAgent(ask({ agent: "Nobody" }), seat, run.dependencies)],
    ["agent_invalid", askAgent(ask({ question: "  " }), seat, run.dependencies)],
    ["agent_invalid", askAgent(ask({ question: "x".repeat(32_001) }), seat, run.dependencies)],
  ];
  for (const [code, pending] of refusals) expect(await pending).toMatchObject({ ok: false, code });
  expect(run.spawns).toEqual([]);
  expect(openAsks()).toEqual({ agents: [], deliveries: [], checkouts: [] });
});

test("an archived agent and one that takes no asks are refused by name and launch nothing", async () => {
  agent();
  const run = world();
  updateAgent(AGENT, 1, { askable: false }, T0);
  expect(await askAgent(ask(), seat, run.dependencies)).toMatchObject({ ok: false, code: "agent_not_askable" });
  updateAgent(AGENT, 2, { askable: true }, T0);
  archiveAgent(AGENT, 3, T0);
  expect(await askAgent(ask(), seat, run.dependencies)).toMatchObject({ ok: false, code: "agent_archived" });
  expect(await askAgent(ask({ agent: "game designer" }), seat, run.dependencies)).toMatchObject({ ok: false, code: "agent_archived" });
  expect(run.spawns).toEqual([]);
});

test("an over-quota caller is refused and launches nothing", async () => {
  agent({ concurrency: 4 });
  const run = world();
  for (let index = 0; index < AGENT_ASK_CALLER_OPEN_MAX; index += 1) expect((await askAgent(ask(), { kind: "agent", conversationId: WORKER }, run.dependencies)).ok).toBe(true);
  const launched = run.spawns.length;
  expect(await askAgent(ask(), { kind: "agent", conversationId: WORKER }, run.dependencies)).toMatchObject({ ok: false, code: "agent_ask_quota" });
  expect(run.spawns.length).toBe(launched);
  /* Another caller is not held by this one's quota. */
  expect((await askAgent(ask(), seat, run.dependencies)).ok).toBe(true);
}, 60_000);

test("two asks at once run as two sessions within the cap; the third waits and starts when one answers", async () => {
  agent({ concurrency: 2 });
  const answers = new Map<string, string>();
  const run = world({ facts: id => answers.has(id) ? { runtime: { host: "hosted", turn: "idle" }, answer: { text: answers.get(id)!, error: null } } : { runtime: { host: "hosted", turn: "running" }, answer: { text: null, error: null } } });
  const [first, second, third] = await Promise.all([askAgent(ask(), seat, run.dependencies), askAgent(ask(), { kind: "agent", conversationId: WORKER }, run.dependencies), askAgent(ask(), seat, run.dependencies)].map(async (pending, index) => {
    const result = await pending;
    if (!result.ok) throw new Error(`ask ${index}: ${result.code}`);
    return result.ask;
  }));
  expect(new Set([first!.conversationId, second!.conversationId, third!.conversationId].filter(Boolean)).size).toBe(2);
  const waiting = [first!, second!, third!].find(view => view.state === "queued")!;
  expect(waiting.queuePosition).toBe(1);
  expect(run.spawns).toHaveLength(2);

  /* Nothing has answered: the pump changes nothing. */
  await pumpAgentAsks(run.dependencies);
  expect(run.spawns).toHaveLength(2);
  expect(run.deliveries).toEqual([]);

  /* One run answers: its slot frees, the waiting ask starts, the answer reaches its caller. */
  answers.set("conversation_run-1", "Use a gentle tile-matching loop.");
  await pumpAgentAsks(run.dependencies);
  expect(run.spawns).toHaveLength(3);
  expect(getAsk(waiting.runId)).toMatchObject({ state: "running", conversationId: "conversation_run-3" });
  const settled = [first!, second!, third!].find(view => view.conversationId === "conversation_run-1")!;
  expect(getAsk(settled.runId)).toMatchObject({ state: "answered", answer: { state: "delivered", attempts: 1 } });
  expect(run.deliveries).toHaveLength(1);
  expect(run.deliveries[0]).toMatchObject({ conversationId: getAsk(settled.runId)!.caller.conversationId, clientMessageId: `agentask_answer_${settled.runId.slice(4)}` });
  expect(run.deliveries[0]!.text).toContain("Use a gentle tile-matching loop.");
  expect(agentAskQueue(AGENT).queued).toEqual([]);
});

test("an uncertain delivery is retried under the same key; a caller who asked for no notice gets none", async () => {
  agent();
  const run = world({ facts: () => ({ runtime: { host: "hosted", turn: "idle" }, answer: { text: "An answer.", error: null } }) });
  const told = await askAgent(ask(), seat, run.dependencies);
  const quiet = await askAgent(ask({ notify: false }), seat, run.dependencies);
  if (!told.ok || !quiet.ok) throw new Error("asks refused");
  expect(quiet.ask.answerDelivery).toBe("none");
  const keys: string[] = [];
  run.setDeliver(async (request) => { keys.push(request.clientMessageId); return { ok: false, error: "receipt pending", uncertain: true }; });
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(told.ask.runId)?.answer).toMatchObject({ state: "pending", attempts: 1 });
  expect(getAsk(quiet.ask.runId)?.answer).toMatchObject({ state: "skipped" });
  run.setDeliver(async (request) => { keys.push(request.clientMessageId); return { ok: true }; });
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(told.ask.runId)?.answer).toMatchObject({ state: "delivered", attempts: 2 });
  expect(new Set(keys).size).toBe(1);
  expect(openAsks()).toEqual({ agents: [], deliveries: [], checkouts: [] });
});

test("a run whose host is gone without an answer fails after the grace; one that never answers frees its slot at the bound with an alarm", async () => {
  agent({ concurrency: 1 });
  let host = "hosted";
  const run = world({ facts: () => ({ runtime: { host, turn: host === "hosted" ? "running" : "unknown" }, answer: { text: null, error: null } }) });
  const first = await askAgent(ask(), seat, run.dependencies);
  const second = await askAgent(ask(), seat, run.dependencies);
  if (!first.ok || !second.ok) throw new Error("asks refused");
  expect(second.ask.state).toBe("queued");
  host = "dead";
  run.advance(ASK_HOST_GRACE_MS - 1);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)?.state).toBe("running");
  run.advance(1);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_run_ended" } });
  expect(getAsk(second.ask.runId)?.state).toBe("running");
  host = "hosted";
  run.advance(ASK_RUN_SLOT_MAX_MS);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(second.ask.runId)).toMatchObject({ state: "expired", error: { code: "agent_ask_expired" } });
  expect(run.logs.some(line => line.includes("alarm") && line.includes(second.ask.runId))).toBe(true);
  expect(agentAskQueue(AGENT)).toEqual({ running: [], queued: [] });
});

test("an ask left starting by a lost launch is recovered from its spawn attempt, never launched twice", async () => {
  agent();
  const run = world();
  /* The first launch reaches the spawn lane but its answer is lost. */
  const lost = run.dependencies.spawn;
  run.dependencies.spawn = async (body, launch) => { await lost(body, launch); throw new Error("connection reset"); };
  await expect(askAgent(ask(), seat, run.dependencies)).rejects.toThrow("connection reset");
  run.dependencies.spawn = lost;
  const [runId] = agentAskQueue(AGENT).running;
  expect(getAsk(runId!)?.state).toBe("starting");
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(runId!)?.state).toBe("starting");
  run.advance(ASK_STARTING_STALE_MS);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(runId!)).toMatchObject({ state: "running", conversationId: "conversation_run-1", question: null });
  expect(run.spawns).toHaveLength(1);
});

test("an agent archived while an ask waited fails that ask by name and the next one starts", async () => {
  agent({ concurrency: 1 });
  const answered = new Set<string>();
  const run = world({ facts: id => ({ runtime: { host: "hosted", turn: answered.has(id) ? "idle" : "running" }, answer: { text: answered.has(id) ? "Done." : null, error: null } }) });
  const first = await askAgent(ask(), seat, run.dependencies);
  const waiting = await askAgent(ask(), seat, run.dependencies);
  if (!first.ok || !waiting.ok) throw new Error("asks refused");
  archiveAgent(AGENT, 1, T0);
  answered.add(first.ask.conversationId!);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(waiting.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_archived" }, question: null });
  expect(run.spawns).toHaveLength(1);
});

test("the knowledge and memory seam: absent until a lane installs it, then called with the run folder before launch", async () => {
  agent({ concurrency: 4 });
  const run = world();
  const plain = await askAgent(ask(), seat, run.dependencies);
  if (!plain.ok) throw new Error(plain.code);
  expect(getAsk(plain.ask.runId)).toMatchObject({ knowledge: { state: "absent", value: null }, memory: { state: "absent", value: null }, definitionRevision: 1 });

  const seen: string[] = [];
  run.dependencies.attachments = {
    knowledgeSnapshot: context => { seen.push(context.runDirectory); fs.writeFileSync(path.join(context.runDirectory, "snapshot.md"), "synthetic"); return { versions: [{ source: "s1", version: 2 }] }; },
    memoryScope: context => ({ scope: `project:${context.agentId}` }),
  };
  const attached = await askAgent(ask(), seat, run.dependencies);
  if (!attached.ok) throw new Error(attached.code);
  expect(fs.existsSync(path.join(seen[0]!, "snapshot.md"))).toBe(true);
  expect(run.spawns.at(-1)!.body.cwd).toBe(seen[0]);
  expect(getAsk(attached.ask.runId)).toMatchObject({ knowledge: { state: "attached", value: { versions: [{ source: "s1", version: 2 }] } }, memory: { state: "attached", value: { scope: `project:${AGENT}` } } });

  run.dependencies.attachments = { knowledgeSnapshot: () => { throw new Error("shelf unreadable"); } };
  const before = run.spawns.length;
  const failed = await askAgent(ask(), seat, run.dependencies);
  expect(failed).toMatchObject({ ok: false, code: "agent_knowledge_unavailable" });
  expect(run.spawns.length).toBe(before);
});

test("a failed run-facts read leaves a healthy ask running and its queue untouched; a host seen dead still fails after the grace", async () => {
  agent({ concurrency: 1 });
  let readable = true;
  let host = "hosted";
  const run = world({ facts: () => {
    if (!readable) throw new Error("runtime host socket reset");
    return { runtime: { host, turn: host === "hosted" ? "running" : "unknown" }, answer: { text: null, error: null } };
  } });
  const first = await askAgent(ask(), seat, run.dependencies);
  const second = await askAgent(ask(), seat, run.dependencies);
  if (!first.ok || !second.ok) throw new Error("asks refused");
  run.advance(ASK_HOST_GRACE_MS + 1_000);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)?.state).toBe("running");
  /* The runtime host restarts: every read fails, past the grace. */
  readable = false;
  await pumpAgentAsks(run.dependencies);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)).toMatchObject({ state: "running", error: null });
  expect(getAsk(second.ask.runId)?.state).toBe("queued");
  expect(run.spawns).toHaveLength(1);
  expect(run.deliveries).toEqual([]);
  expect(run.logs.some(line => line.includes("run facts unavailable"))).toBe(true);
  /* The read works again and the host is gone: now it counts. */
  readable = true;
  host = "dead";
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_run_ended" } });
  expect(getAsk(second.ask.runId)?.state).toBe("running");
});

test("an unreadable run is still released at the slot bound, with the alarm", async () => {
  agent({ concurrency: 1 });
  const run = world({ facts: () => { throw new Error("runtime host socket reset"); } });
  const first = await askAgent(ask(), seat, run.dependencies);
  if (!first.ok) throw new Error("ask refused");
  run.advance(ASK_RUN_SLOT_MAX_MS);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(first.ask.runId)).toMatchObject({ state: "expired", error: { code: "agent_ask_expired" } });
  expect(run.logs.some(line => line.includes("alarm"))).toBe(true);
});

test("a queued ask that fails at launch tells its caller once, under one key, retried when the send is uncertain", async () => {
  agent({ concurrency: 1 });
  const answered = new Set<string>();
  const run = world({ facts: id => ({ runtime: { host: "hosted", turn: answered.has(id) ? "idle" : "running" }, answer: { text: answered.has(id) ? "Done." : null, error: null } }) });
  const first = await askAgent(ask({ notify: false }), seat, run.dependencies);
  const waiting = await askAgent(ask(), { kind: "agent", conversationId: WORKER }, run.dependencies);
  if (!first.ok || !waiting.ok) throw new Error("asks refused");
  expect(waiting.ask.state).toBe("queued");
  archiveAgent(AGENT, 1, T0);
  answered.add(first.ask.conversationId!);
  const keys: string[] = [];
  run.setDeliver(async (request) => { keys.push(request.clientMessageId); run.deliveries.push(request); return { ok: false, error: "receipt pending", uncertain: true }; });
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(waiting.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_archived" }, answer: { state: "pending", attempts: 1 } });
  run.setDeliver(async (request) => { keys.push(request.clientMessageId); run.deliveries.push(request); return { ok: true }; });
  await pumpAgentAsks(run.dependencies);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(waiting.ask.runId)?.answer).toMatchObject({ state: "delivered", attempts: 2 });
  expect(new Set(keys)).toEqual(new Set([`agentask_failed_${waiting.ask.runId.slice(4)}`]));
  expect(keys).toHaveLength(2);
  const last = run.deliveries.at(-1)!;
  expect(last).toMatchObject({ conversationId: WORKER });
  expect(last.text).toContain("agent_archived");
  expect(last.text).toContain(waiting.ask.runId);
  /* The caller that asked for no notice gets nothing, and the failed ask owes nothing more. */
  expect(run.deliveries.every(request => request.conversationId === WORKER)).toBe(true);
  expect(openAsks()).toEqual({ agents: [], deliveries: [], checkouts: [] });
});

test("a run that ends on an engine error and an ask that expires each tell their caller once", async () => {
  agent({ concurrency: 2 });
  let broken = false;
  const run = world({ facts: () => broken
    ? { runtime: { host: "hosted", turn: "idle" }, answer: { text: null, error: "overloaded" } }
    : { runtime: { host: "hosted", turn: "running" }, answer: { text: null, error: null } } });
  const errored = await askAgent(ask(), seat, run.dependencies);
  if (!errored.ok) throw new Error("ask refused");
  broken = true;
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(errored.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_run_failed" }, answer: { state: "delivered" } });
  expect(run.deliveries).toHaveLength(1);
  expect(run.deliveries[0]).toMatchObject({ conversationId: SEAT, clientMessageId: `agentask_failed_${errored.ask.runId.slice(4)}` });
  expect(run.deliveries[0]!.text).toContain("agent_run_failed");

  broken = false;
  const slow = await askAgent(ask(), seat, run.dependencies);
  if (!slow.ok) throw new Error("ask refused");
  run.advance(ASK_RUN_SLOT_MAX_MS);
  await pumpAgentAsks(run.dependencies);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(slow.ask.runId)).toMatchObject({ state: "expired", answer: { state: "delivered" } });
  expect(run.deliveries).toHaveLength(2);
  expect(run.deliveries[1]).toMatchObject({ clientMessageId: `agentask_failed_${slow.ask.runId.slice(4)}` });
  expect(run.deliveries[1]!.text).toContain("agent_ask_expired");
});

test("an ask refused or failed inline answers its own request and sends no notice", async () => {
  agent({ concurrency: 1 });
  const run = world();
  run.dependencies.attachments = { knowledgeSnapshot: () => { throw new Error("shelf unreadable"); } };
  expect(await askAgent(ask(), seat, run.dependencies)).toMatchObject({ ok: false, status: 502, code: "agent_knowledge_unavailable" });
  await pumpAgentAsks(run.dependencies);
  expect(run.deliveries).toEqual([]);
  expect(openAsks()).toEqual({ agents: [], deliveries: [], checkouts: [] });
});

test("an automatic-update drain holds asks: admitted queued with nothing launched or told, claimed by nothing, and launched exactly once after it lifts", async () => {
  agent({ concurrency: 2 });
  const run = world();
  run.setDrain(true);
  const first = await askAgent(ask(), seat, run.dependencies);
  const second = await askAgent(ask(), seat, run.dependencies);
  const third = await askAgent(ask(), seat, run.dependencies);
  if (!first.ok || !second.ok || !third.ok) throw new Error("asks refused");
  expect([first, second, third].map(result => [result.status, result.ask.state, result.ask.queuePosition])).toEqual([[202, "queued", 1], [202, "queued", 2], [202, "queued", 3]]);
  for (let pass = 0; pass < 3; pass += 1) {
    run.advance(ASK_STARTING_STALE_MS);
    await pumpAgentAsks(run.dependencies);
  }
  expect(run.spawns).toEqual([]);
  expect(run.deliveries).toEqual([]);
  expect(agentAskQueue(AGENT)).toEqual({ running: [], queued: [first.ask.runId, second.ask.runId, third.ask.runId] });
  expect([first, second, third].map(result => getAsk(result.ask.runId)?.state)).toEqual(["queued", "queued", "queued"]);

  run.setDrain(false);
  await pumpAgentAsks(run.dependencies);
  await pumpAgentAsks(run.dependencies);
  expect(run.spawns).toHaveLength(2);
  expect(new Set(run.spawns.map(spawn => spawn.body.clientAttemptId)).size).toBe(2);
  expect(agentAskQueue(AGENT)).toEqual({ running: [first.ask.runId, second.ask.runId], queued: [third.ask.runId] });
  expect(run.deliveries).toEqual([]);
});

test("a drain lets a run already going settle and deliver its answer, and holds only the queued ask behind it", async () => {
  agent({ concurrency: 1 });
  const answered = new Set<string>();
  const run = world({ facts: id => ({ runtime: { host: "hosted", turn: answered.has(id) ? "idle" : "running" }, answer: { text: answered.has(id) ? "Done." : null, error: null } }) });
  const running = await askAgent(ask(), seat, run.dependencies);
  const waiting = await askAgent(ask(), seat, run.dependencies);
  if (!running.ok || !waiting.ok) throw new Error("asks refused");
  run.setDrain(true);
  answered.add(running.ask.conversationId!);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(running.ask.runId)).toMatchObject({ state: "answered", answer: { state: "delivered" } });
  expect(run.deliveries).toHaveLength(1);
  expect(getAsk(waiting.ask.runId)?.state).toBe("queued");
  expect(run.spawns).toHaveLength(1);
  run.setDrain(false);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(waiting.ask.runId)).toMatchObject({ state: "running" });
  expect(run.spawns).toHaveLength(2);
});

test("a drain that begins between the check and the spawn waits the ask in its queue, without a failure or a notice", async () => {
  agent({ concurrency: 1 });
  const run = world();
  let calls = 0;
  run.setSpawnOutcome(() => (calls += 1) === 1 ? { status: 503, body: { code: "AUTO_UPDATE_DRAIN" } } : null);
  const held = await askAgent(ask(), seat, run.dependencies);
  expect(held).toMatchObject({ ok: true, status: 202, ask: { state: "queued", queuePosition: 1 } });
  if (!held.ok) throw new Error("refused");
  expect(getAsk(held.ask.runId)).toMatchObject({ state: "queued", error: null, startedAt: null });
  expect(run.deliveries).toEqual([]);
  expect(run.spawns).toEqual([]);
  await pumpAgentAsks(run.dependencies);
  await pumpAgentAsks(run.dependencies);
  expect(run.spawns).toHaveLength(1);
  expect(getAsk(held.ask.runId)).toMatchObject({ state: "running", error: null });
  expect(run.deliveries).toEqual([]);
});

test("an ask whose launch keeps failing frees its slot at the bound with an alarm, the queued ask starts and the caller is told once", async () => {
  agent({ concurrency: 1 });
  const run = world();
  run.setSpawnOutcome(() => { throw new Error("run folder is not writable"); });
  const rejected = await askAgent(ask(), seat, run.dependencies).then(() => null, error => error as Error);
  expect(rejected?.message).toBe("run folder is not writable");
  const waiting = await askAgent(ask(), seat, run.dependencies);
  if (!waiting.ok) throw new Error("refused");
  const [stuck] = agentAskQueue(AGENT).running;
  expect(getAsk(stuck!)?.state).toBe("starting");
  /* Inside the bound the ask keeps its slot and is retried; the queue head waits behind it. */
  for (let pass = 0; pass < 5; pass += 1) {
    run.advance(ASK_STARTING_STALE_MS * 5);
    await pumpAgentAsks(run.dependencies);
  }
  expect(getAsk(stuck!)?.state).toBe("starting");
  expect(getAsk(waiting.ask.runId)?.state).toBe("queued");
  expect(run.logs.filter(line => line.includes("alarm"))).toEqual([]);

  run.setSpawnOutcome(null);
  run.advance(ASK_RUN_SLOT_MAX_MS);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(stuck!)).toMatchObject({ state: "failed", error: { code: "agent_ask_launch_failed" }, question: null });
  expect(run.logs.filter(line => line.includes("alarm") && line.includes(stuck!))).toHaveLength(1);
  expect(getAsk(waiting.ask.runId)).toMatchObject({ state: "running" });
  expect(run.spawns).toHaveLength(1);
  const notices = run.deliveries.filter(delivery => delivery.clientMessageId.startsWith("agentask_failed_"));
  expect(notices).toHaveLength(1);
  expect(notices[0]!.text).toContain("agent_ask_launch_failed");
  await pumpAgentAsks(run.dependencies);
  expect(run.deliveries.filter(delivery => delivery.clientMessageId.startsWith("agentask_failed_"))).toHaveLength(1);
});

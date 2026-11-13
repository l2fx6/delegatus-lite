import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";

/* Each case makes several state-store writes; under machine load one write can
   take seconds, so a case is bounded by a minute, not bun's five seconds. */
setDefaultTimeout(60_000);

/* A private state directory per test; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-asks-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  asks.closeAskStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const asks = await import("./asks");
const { admitAsk, agentAskQueue, AskStoreError, claimNextQueuedAsk, getAsk, openAsks, recordAskDelivery, recordAskLaunched, settleAsk,
  AGENT_ASK_CALLER_OPEN_MAX, AGENT_ASK_QUEUE_MAX } = asks;

const AGENT = `agent-${"1".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
let counter = 0;
const runId = () => `ask_${(++counter).toString(16).padStart(24, "0")}`;
const caller = (id: string) => ({ kind: "manager" as const, conversationId: `conversation_${id}`, deputyConversationId: null });
const QUESTION_TEXT = "Synthetic private question about the Q3 numbers.";

function admit(from: string, key: string, extra: Partial<Parameters<typeof admitAsk>[0]> = {}) {
  return admitAsk({ runId: runId(), agentId: AGENT, caller: caller(from), project: "repo-fixture", clientRequestId: key,
    question: QUESTION_TEXT, level: "answer", taskId: null, notify: true, concurrency: 2, now: T0, ...extra });
}

function refusal(operation: () => unknown): InstanceType<typeof AskStoreError> {
  try { operation(); } catch (error) {
    if (error instanceof AskStoreError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** Every row of every table in the state database, change log included, as text. */
function storedText(): string {
  const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { readonly: true });
  try {
    const tables = database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    return JSON.stringify(tables.map(({ name }) => database.query(`SELECT * FROM "${name}"`).all()));
  } finally { database.close(); }
}

test("two asks take the two slots of a concurrency-2 agent, the third waits first in, first out", () => {
  const first = admit("seat-a", "req-0000001");
  const second = admit("seat-b", "req-0000002");
  const third = admit("seat-c", "req-0000003");
  const fourth = admit("seat-d", "req-0000004");
  expect([first, second, third, fourth].map(a => [a.record.state, a.queuePosition])).toEqual([["starting", 0], ["starting", 0], ["queued", 1], ["queued", 2]]);
  expect(agentAskQueue(AGENT)).toEqual({ running: [first.record.runId, second.record.runId], queued: [third.record.runId, fourth.record.runId] });
  /* No slot frees until one settles. */
  expect(claimNextQueuedAsk(AGENT, 2, at(1))).toBeNull();
  settleAsk(first.record.runId, { state: "answered", now: at(2), deliver: true });
  expect(claimNextQueuedAsk(AGENT, 2, at(3))?.runId).toBe(third.record.runId);
  expect(claimNextQueuedAsk(AGENT, 2, at(3))).toBeNull();
  expect(agentAskQueue(AGENT)).toEqual({ running: [second.record.runId, third.record.runId], queued: [fourth.record.runId] });
});

test("a replay answers the same run; the same key with a different ask is refused", () => {
  const first = admit("seat-a", "req-replay1");
  const again = admit("seat-a", "req-replay1");
  expect(again).toMatchObject({ replayed: true, record: { runId: first.record.runId } });
  expect(refusal(() => admit("seat-a", "req-replay1", { question: "Something else entirely." })).code).toBe("agent_ask_request_conflict");
  /* Another caller's identical key is its own ask, never a replay of this one. */
  expect(admit("seat-b", "req-replay1").replayed).toBe(false);
});

test("beyond ten queued asks the agent refuses with agent_busy and writes nothing", () => {
  for (let index = 0; index < 2 + AGENT_ASK_QUEUE_MAX; index += 1) admit(`seat-${index}`, `req-busy-${index}`, { concurrency: 2 });
  const before = agentAskQueue(AGENT);
  expect(before.queued.length).toBe(AGENT_ASK_QUEUE_MAX);
  const refused = refusal(() => admit("seat-late", "req-busy-late"));
  expect(refused.code).toBe("agent_busy");
  expect(agentAskQueue(AGENT)).toEqual(before);
}, 60_000);

test("an over-quota caller is refused with agent_ask_quota, and its quota frees when an ask settles", () => {
  const held: string[] = [];
  for (let index = 0; index < AGENT_ASK_CALLER_OPEN_MAX; index += 1) held.push(admit("seat-greedy", `req-quota-${index}`, { concurrency: 4 }).record.runId);
  expect(refusal(() => admit("seat-greedy", "req-quota-over")).code).toBe("agent_ask_quota");
  settleAsk(held[0]!, { state: "failed", now: at(1), error: { code: "agent_run_ended", message: "ended" } });
  expect(admit("seat-greedy", "req-quota-after").replayed).toBe(false);
});

test("the question leaves the record at launch and at settlement, and no stored row keeps it", () => {
  const launched = admit("seat-a", "req-private1");
  const queued = admit("seat-b", "req-private2", { concurrency: 1 });
  expect(getAsk(launched.record.runId)?.question).toBe(QUESTION_TEXT);
  recordAskLaunched(launched.record.runId, { conversationId: "conversation_run-1", definitionRevision: 3, knowledge: { state: "absent", value: null }, memory: { state: "absent", value: null }, now: at(1) });
  expect(getAsk(launched.record.runId)).toMatchObject({ state: "running", question: null, conversationId: "conversation_run-1", definitionRevision: 3 });
  settleAsk(queued.record.runId, { state: "failed", now: at(2), error: { code: "agent_archived", message: "archived" } });
  expect(getAsk(queued.record.runId)?.question).toBeNull();
  asks.closeAskStoreForTests();
  expect(storedText()).not.toContain("Q3 numbers");
});

test("the open index names only what the pump must look at, and empties once answers are delivered", () => {
  const first = admit("seat-a", "req-open-001");
  expect(openAsks()).toEqual({ agents: [AGENT], deliveries: [], checkouts: [] });
  settleAsk(first.record.runId, { state: "answered", now: at(1), deliver: true });
  expect(openAsks()).toEqual({ agents: [], deliveries: [first.record.runId], checkouts: [] });
  recordAskDelivery(first.record.runId, { state: "pending", attempts: 1, at: at(2), reason: "uncertain" });
  expect(openAsks().deliveries).toEqual([first.record.runId]);
  recordAskDelivery(first.record.runId, { state: "delivered", attempts: 2, at: at(3), reason: null });
  expect(openAsks()).toEqual({ agents: [], deliveries: [], checkouts: [] });
  /* An ask answered for a caller who asked for no notice owes nothing. */
  const quiet = admit("seat-b", "req-open-002", { notify: false });
  settleAsk(quiet.record.runId, { state: "answered", now: at(4), deliver: false });
  expect(getAsk(quiet.record.runId)?.answer).toMatchObject({ state: "skipped" });
  expect(openAsks().deliveries).toEqual([]);
});

test("slots, the queue and quotas survive a restart of the process that holds them", () => {
  const first = admit("seat-a", "req-restart1", { concurrency: 1 });
  const second = admit("seat-a", "req-restart2", { concurrency: 1 });
  asks.closeAskStoreForTests();
  /* A fresh collection reads the same rows: the queue is not memory. */
  expect(agentAskQueue(AGENT)).toEqual({ running: [first.record.runId], queued: [second.record.runId] });
  expect(admit("seat-a", "req-restart2", { concurrency: 1 })).toMatchObject({ replayed: true, queuePosition: 1 });
  expect(claimNextQueuedAsk(AGENT, 1, at(1))).toBeNull();
  settleAsk(first.record.runId, { state: "expired", now: at(2), error: { code: "agent_ask_expired", message: "expired" } });
  asks.closeAskStoreForTests();
  expect(claimNextQueuedAsk(AGENT, 1, at(3))?.runId).toBe(second.record.runId);
});

test("every writer's record passes back through the strict reader", () => {
  const ask = admit("seat-a", "req-reader-1");
  recordAskLaunched(ask.record.runId, { conversationId: "conversation_run-r", definitionRevision: 1, knowledge: { state: "attached", value: { versions: [1] } }, memory: { state: "absent", value: null }, now: at(1) });
  settleAsk(ask.record.runId, { state: "answered", now: at(2), deliver: true });
  recordAskDelivery(ask.record.runId, { state: "failed", attempts: 20, at: at(3), reason: "gone" });
  asks.closeAskStoreForTests();
  expect(getAsk(ask.record.runId)).toMatchObject({ state: "answered", knowledge: { state: "attached" }, answer: { state: "failed", attempts: 20 } });
});

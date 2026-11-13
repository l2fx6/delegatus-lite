import crypto from "node:crypto";

import { statePath } from "@/lib/configDir";
import {
  initializeStateCollections,
  SqliteStateCollection,
  stateCollectionsInitialized,
  type StateBoundedTransaction,
} from "@/lib/state/sqliteStateStore";

import { isAgentProjectKey } from "./key";

/**
 * The `agent-asks` collection (docs/design/agents-entity.md §6.1, §6.2): one
 * record per Ask run, with who asked, from which project, at which level, and
 * where the run is now, plus the small index rows that keep the per-agent
 * concurrency cap, the per-agent queue and the per-caller quota exact inside
 * one bounded transaction, and that let the pump read only what is open.
 *
 * Each transaction's row budget counts every get and put it makes.
 *
 * Rows:
 * - `r:<runId>`  the ask;
 * - `k:<sha256(caller, clientRequestId)>`  which ask a request made, so a
 *   replay answers the same run instead of asking twice;
 * - `g:<agentId>`  the agent's running asks (`starting` and `running`) and its
 *   queue, first in, first out;
 * - `c:<sha256(caller)>`  the caller's open asks, for its quota;
 * - `p:open`  the agents with running or queued asks, and the asks whose answer
 *   is still to be delivered: everything the pump has to look at.
 *
 * The question is private text and lives on the record only while the ask is
 * queued or starting; the run's own transcript holds it after launch, and a
 * settled ask keeps none of it.
 *
 * A Work ask (§6.3) carries its checkout on the same record (`work`): the main
 * checkout it branched from, its worktree and branch, the base commit, and,
 * once it settles, the receipt (head, commits, changed files). `p:open` also
 * lists each ask checkout still on disk with the time it is due for removal,
 * so the pump reads only the asks whose checkout is due.
 */

export type AskLevel = "answer" | "analyse" | "work";
export type AskState = "queued" | "starting" | "running" | "answered" | "failed" | "expired";
export type AskCallerKind = "agent" | "manager" | "gateway";

export interface AskCaller {
  kind: AskCallerKind;
  /** The caller's conversation; null only for the operator's root session. */
  conversationId: string | null;
  /** A seat's live deputy, when it is the one asking (audit only). */
  deputyConversationId: string | null;
}

export interface AskAttachmentRecord {
  /** What the hook recorded, or null when no hook is installed yet. */
  value: Record<string, unknown> | null;
  /** "attached", or "absent" when no hook is installed (lanes 1c and 1f). */
  state: "attached" | "absent";
}

export interface AskDelivery {
  state: "pending" | "delivered" | "skipped" | "failed";
  attempts: number;
  at: string | null;
  reason: string | null;
}

/** Where a Work ask's checkout and branch stand. */
export interface AskWorkRecord {
  /** The main checkout of the asking project's repository. */
  repoDir: string;
  worktreeDir: string;
  branch: string;
  baseCommit: string;
  baseSource: "caller" | "default-branch";
  /**
   * `planned` (admitted, nothing on disk), `created` (the checkout exists and
   * the run works in it), `settled` (its receipt is recorded), `failed` (its
   * pending work could not be committed; the checkout is left as it is), or
   * `unused` (the ask ran without a checkout: the agent's level was lowered,
   * or the launch failed before one was made).
   */
  state: "planned" | "created" | "settled" | "failed" | "unused";
  /** Whether the checkout folder this ask made is on disk. */
  checkout: "none" | "present" | "removed";
  /** Whether the ask's branch exists. */
  branchState: "none" | "present" | "deleted" | "discarded";
  head: string | null;
  /** At most ASK_ANSWER_COMMITS_MAX, oldest first; `commitCount` is exact. */
  commits: string[];
  commitCount: number;
  /** At most ASK_ANSWER_FILES_MAX; `fileCount` is exact. */
  filesChanged: string[];
  fileCount: number;
  error: string | null;
  createdAt: string | null;
  settledAt: string | null;
  /** When the checkout is removed; null while none is due. */
  removeAfter: string | null;
  removedAt: string | null;
}

export interface AgentAskRecord {
  kind: "ask";
  runId: string;
  agentId: string;
  caller: AskCaller;
  /** The caller's project, from the server's attribution; null for the operator's root session. */
  project: string | null;
  clientRequestId: string;
  requestDigest: string;
  level: AskLevel;
  taskId: string | null;
  notify: boolean;
  /** Held only while queued or starting. */
  question: string | null;
  state: AskState;
  enqueuedAt: string;
  startedAt: string | null;
  launchedAt: string | null;
  endedAt: string | null;
  conversationId: string | null;
  clientAttemptId: string;
  definitionRevision: number | null;
  knowledge: AskAttachmentRecord | null;
  memory: AskAttachmentRecord | null;
  error: { code: string; message: string } | null;
  answer: AskDelivery | null;
  /** A Work ask's checkout and branch; null for an ask in the agent home. Absent on records written before lane 1e. */
  work: AskWorkRecord | null;
  /** Why the ask runs narrower than its agent's level (a project without a repository, the operator's own session). */
  note: string | null;
}

/** An ask checkout due for removal, and when. */
export interface AskCheckoutDue { runId: string; at: string }

interface RequestRow { kind: "request"; key: string; runId: string }
interface AgentQueueRow { kind: "agent-queue"; agentId: string; running: string[]; queued: string[] }
interface CallerRow { kind: "caller"; key: string; open: string[] }
interface OpenRow { kind: "open"; agents: string[]; deliveries: string[]; checkouts?: AskCheckoutDue[] }
type AskRow = AgentAskRecord | RequestRow | AgentQueueRow | CallerRow | OpenRow;

export const AGENT_ASKS_COLLECTION = "agent-asks";
/** §6.2: beyond 10 queued asks an agent refuses with `agent_busy`. */
export const AGENT_ASK_QUEUE_MAX = 10;
/** One caller's open asks (queued, starting and running) across every agent. */
export const AGENT_ASK_CALLER_OPEN_MAX = 6;
export const AGENT_ASK_QUESTION_MAX_BYTES = 32_000;

export type AskStoreErrorCode = "agent_busy" | "agent_ask_quota" | "agent_ask_request_conflict" | "agent_ask_not_found";

export class AskStoreError extends Error {
  constructor(readonly code: AskStoreErrorCode, message: string) {
    super(message);
    this.name = "AskStoreError";
  }
}

const sha = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
const callerKey = (caller: AskCaller): string => sha(`${caller.kind}:${caller.conversationId ?? "operator"}`).slice(0, 40);
const requestKey = (caller: AskCaller, clientRequestId: string): string => sha(`${callerKey(caller)}:${clientRequestId}`).slice(0, 40);

const rowKey = (row: AskRow): string => {
  switch (row.kind) {
    case "ask": return `r:${row.runId}`;
    case "request": return `k:${row.key}`;
    case "agent-queue": return `g:${row.agentId}`;
    case "caller": return `c:${row.key}`;
    case "open": return "p:open";
  }
};

const RUN_ID = /^ask_[0-9a-f]{24}$/;
const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
const nullableString = (value: unknown): boolean => value === null || typeof value === "string";
const attachment = (value: unknown): boolean => value === null || (!!value && typeof value === "object"
  && ((value as AskAttachmentRecord).state === "attached" || (value as AskAttachmentRecord).state === "absent"));

function decode(value: unknown): AskRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.kind === "request") return typeof row.key === "string" && typeof row.runId === "string" && RUN_ID.test(row.runId) ? value as RequestRow : null;
  if (row.kind === "agent-queue") return typeof row.agentId === "string" && isAgentProjectKey(row.agentId) && stringList(row.running) && stringList(row.queued) ? value as AgentQueueRow : null;
  if (row.kind === "caller") return typeof row.key === "string" && stringList(row.open) ? value as CallerRow : null;
  if (row.kind === "open") {
    const checkouts = row.checkouts === undefined ? [] : row.checkouts;
    const valid = Array.isArray(checkouts) && checkouts.every(entry => !!entry && typeof entry === "object"
      && typeof (entry as AskCheckoutDue).runId === "string" && RUN_ID.test((entry as AskCheckoutDue).runId) && typeof (entry as AskCheckoutDue).at === "string");
    return stringList(row.agents) && stringList(row.deliveries) && valid ? { ...(value as OpenRow), checkouts: checkouts as AskCheckoutDue[] } : null;
  }
  if (row.kind !== "ask") return null;
  const caller = row.caller as Record<string, unknown> | null;
  const answer = row.answer as Record<string, unknown> | null;
  const error = row.error as Record<string, unknown> | null;
  const valid = typeof row.runId === "string" && RUN_ID.test(row.runId)
    && typeof row.agentId === "string" && isAgentProjectKey(row.agentId)
    && !!caller && typeof caller === "object" && (caller.kind === "agent" || caller.kind === "manager" || caller.kind === "gateway")
    && nullableString(caller.conversationId) && nullableString(caller.deputyConversationId)
    && nullableString(row.project) && typeof row.clientRequestId === "string" && typeof row.requestDigest === "string"
    && (row.level === "answer" || row.level === "analyse" || row.level === "work") && nullableString(row.taskId) && typeof row.notify === "boolean"
    && nullableString(row.question)
    && ["queued", "starting", "running", "answered", "failed", "expired"].includes(row.state as string)
    && typeof row.enqueuedAt === "string" && nullableString(row.startedAt) && nullableString(row.launchedAt) && nullableString(row.endedAt)
    && nullableString(row.conversationId) && typeof row.clientAttemptId === "string"
    && (row.definitionRevision === null || Number.isSafeInteger(row.definitionRevision))
    && attachment(row.knowledge) && attachment(row.memory)
    && (error === null || (!!error && typeof error.code === "string" && typeof error.message === "string"))
    && (answer === null || (!!answer && ["pending", "delivered", "skipped", "failed"].includes(answer.state as string) && Number.isSafeInteger(answer.attempts)))
    && (row.work === undefined || row.work === null || workRecord(row.work))
    && (row.note === undefined || nullableString(row.note))
    /* Only a Work ask carries a checkout. */
    && ((row.work ?? null) === null || row.level === "work");
  /* A record written before lane 1e has neither field: it is a home ask. */
  return valid ? { ...(value as AgentAskRecord), work: (row.work ?? null) as AskWorkRecord | null, note: (row.note ?? null) as string | null } : null;
}

/** A commit id: SHA-1, or SHA-256 in a repository using it. */
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
function workRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const work = value as Record<string, unknown>;
  return typeof work.repoDir === "string" && typeof work.worktreeDir === "string" && typeof work.branch === "string" && work.branch.startsWith("agent/")
    && typeof work.baseCommit === "string" && SHA.test(work.baseCommit) && (work.baseSource === "caller" || work.baseSource === "default-branch")
    && ["planned", "created", "settled", "failed", "unused"].includes(work.state as string)
    && ["none", "present", "removed"].includes(work.checkout as string)
    && ["none", "present", "deleted", "discarded"].includes(work.branchState as string)
    && (work.head === null || (typeof work.head === "string" && SHA.test(work.head)))
    && stringList(work.commits) && Number.isSafeInteger(work.commitCount) && stringList(work.filesChanged) && Number.isSafeInteger(work.fileCount)
    && nullableString(work.error) && nullableString(work.createdAt) && nullableString(work.settledAt) && nullableString(work.removeAfter) && nullableString(work.removedAt);
}

const seed = { collection: AGENT_ASKS_COLLECTION, schemaVersion: 1, migrationId: "agent-asks-v1", key: rowKey, loadRecords: (): AskRow[] => [] };
const collections = new Map<string, SqliteStateCollection<AskRow>>();

function askCollection(create = false): SqliteStateCollection<AskRow> | null {
  const file = statePath("state.sqlite");
  const held = collections.get(file);
  if (held) return held;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<AskRow>(file, {
    collection: AGENT_ASKS_COLLECTION, schemaVersion: 1, busyMessage: "agent asks state is busy",
    key: rowKey, decode, clone: structuredClone, strictDecode: true,
  });
  collections.set(file, opened);
  return opened;
}

/** Close every opened collection: a test's stand-in for a process restart. */
export function closeAskStoreForTests(): void {
  for (const collection of collections.values()) collection.close();
  collections.clear();
}

function askRow(tx: StateBoundedTransaction<AskRow>, runId: string): AgentAskRecord | null {
  const row = tx.get(`r:${runId}`);
  return row?.kind === "ask" ? row : null;
}
function queueRow(tx: StateBoundedTransaction<AskRow>, agentId: string): AgentQueueRow {
  const row = tx.get(`g:${agentId}`);
  return row?.kind === "agent-queue" ? row : { kind: "agent-queue", agentId, running: [], queued: [] };
}
function callerRow(tx: StateBoundedTransaction<AskRow>, caller: AskCaller): CallerRow {
  const key = callerKey(caller);
  const row = tx.get(`c:${key}`);
  return row?.kind === "caller" ? row : { kind: "caller", key, open: [] };
}
function openRow(tx: StateBoundedTransaction<AskRow>): OpenRow {
  const row = tx.get("p:open");
  return row?.kind === "open" ? { ...row, checkouts: row.checkouts ?? [] } : { kind: "open", agents: [], deliveries: [], checkouts: [] };
}

function putQueue(tx: StateBoundedTransaction<AskRow>, queue: AgentQueueRow): void {
  const open = openRow(tx);
  const busy = queue.running.length > 0 || queue.queued.length > 0;
  if (busy) tx.put(queue);
  else tx.delete(`g:${queue.agentId}`);
  const agents = open.agents.filter(id => id !== queue.agentId);
  if (busy) agents.push(queue.agentId);
  tx.put({ ...open, agents: agents.sort() });
}

function putCaller(tx: StateBoundedTransaction<AskRow>, row: CallerRow): void {
  if (row.open.length > 0) tx.put(row);
  else tx.delete(`c:${row.key}`);
}

/** The digest a replay must match: the same request under the same key. */
export function askRequestDigest(input: { agentId: string; question: string; level: AskLevel; taskId: string | null; notify: boolean }): string {
  return sha(JSON.stringify([input.agentId, input.question, input.level, input.taskId, input.notify]));
}

/** A Work ask's checkout as admitted: nothing is on disk yet. */
export function plannedAskWork(plan: Pick<AskWorkRecord, "repoDir" | "worktreeDir" | "branch" | "baseCommit" | "baseSource">): AskWorkRecord {
  return {
    repoDir: plan.repoDir, worktreeDir: plan.worktreeDir, branch: plan.branch, baseCommit: plan.baseCommit, baseSource: plan.baseSource,
    state: "planned", checkout: "none", branchState: "none", head: null, commits: [], commitCount: 0, filesChanged: [], fileCount: 0,
    error: null, createdAt: null, settledAt: null, removeAfter: null, removedAt: null,
  };
}

export function mintAskRunId(random: () => Buffer = () => crypto.randomBytes(12)): string {
  const bytes = random();
  if (bytes.length !== 12) throw new Error("an ask run id needs 12 random bytes");
  return `ask_${bytes.toString("hex")}`;
}

/** The spawn attempt of an ask: derived from its run, so a relaunch after a
    lost answer replays the same launch instead of starting a second run. */
export const askClientAttemptId = (runId: string): string => `agentask_${runId.slice(4)}`;

export interface AdmitAskInput {
  runId: string;
  agentId: string;
  caller: AskCaller;
  project: string | null;
  clientRequestId: string;
  question: string;
  level: AskLevel;
  /** The level the request digest names: the level asked for, before a fallback narrowed it. Defaults to `level`. */
  requestLevel?: AskLevel;
  taskId: string | null;
  notify: boolean;
  /** A Work ask's planned checkout; null for an ask in the agent home. */
  work?: AskWorkRecord | null;
  note?: string | null;
  /** The agent's concurrency cap at admission (§3.2 #22). */
  concurrency: number;
  now: string;
}

export interface AskAdmission {
  record: AgentAskRecord;
  replayed: boolean;
  /** 0 when it holds a slot; otherwise its place in the agent's queue, from 1. */
  queuePosition: number;
}

/**
 * Admit one ask in one transaction: a replay answers the run its key made;
 * otherwise the caller's quota and the agent's queue bound are checked, and the
 * ask takes a free slot (`starting`) or the queue's tail (`queued`). A refusal
 * writes nothing.
 */
export function admitAsk(input: AdmitAskInput): AskAdmission {
  const digest = askRequestDigest({ ...input, level: input.requestLevel ?? input.level });
  return askCollection(true)!.boundedPatch(16, (tx) => {
    const key = requestKey(input.caller, input.clientRequestId);
    const prior = tx.get(`k:${key}`);
    if (prior?.kind === "request") {
      const record = askRow(tx, prior.runId);
      if (!record) throw new AskStoreError("agent_ask_request_conflict", "clientRequestId was already used for an ask that is gone");
      if (record.requestDigest !== digest) throw new AskStoreError("agent_ask_request_conflict", "clientRequestId was already used for a different ask");
      const queue = queueRow(tx, record.agentId);
      const position = record.state === "queued" ? queue.queued.indexOf(record.runId) + 1 : 0;
      return { record: structuredClone(record), replayed: true, queuePosition: Math.max(0, position) };
    }
    const caller = callerRow(tx, input.caller);
    if (caller.open.length >= AGENT_ASK_CALLER_OPEN_MAX) {
      throw new AskStoreError("agent_ask_quota", `this caller already has ${caller.open.length} open asks, the most one caller may hold; wait for an answer before asking again`);
    }
    const queue = queueRow(tx, input.agentId);
    const slot = queue.running.length < Math.max(1, input.concurrency) && queue.queued.length === 0;
    if (!slot && queue.queued.length >= AGENT_ASK_QUEUE_MAX) {
      throw new AskStoreError("agent_busy", `the agent already has ${queue.queued.length} asks waiting, the most its queue holds; ask again later`);
    }
    if (askRow(tx, input.runId)) throw new Error("ask run id collision");
    const record: AgentAskRecord = {
      kind: "ask", runId: input.runId, agentId: input.agentId, caller: { ...input.caller }, project: input.project,
      clientRequestId: input.clientRequestId, requestDigest: digest, level: input.level, taskId: input.taskId, notify: input.notify,
      question: input.question, state: slot ? "starting" : "queued", enqueuedAt: input.now, startedAt: slot ? input.now : null,
      launchedAt: null, endedAt: null, conversationId: null, clientAttemptId: askClientAttemptId(input.runId),
      definitionRevision: null, knowledge: null, memory: null, error: null, answer: null,
      work: input.work ? structuredClone(input.work) : null, note: input.note ?? null,
    };
    tx.put(record);
    tx.put({ kind: "request", key, runId: input.runId });
    if (slot) queue.running.push(input.runId);
    else queue.queued.push(input.runId);
    putQueue(tx, queue);
    putCaller(tx, { ...caller, open: [...caller.open, input.runId] });
    return { record: structuredClone(record), replayed: false, queuePosition: slot ? 0 : queue.queued.length };
  });
}

/** Move the oldest queued ask into a free slot. Null when no slot is free or nothing waits. */
export function claimNextQueuedAsk(agentId: string, concurrency: number, now: string): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(12, (tx) => {
    const queue = queueRow(tx, agentId);
    if (queue.running.length >= Math.max(1, concurrency) || queue.queued.length === 0) return null;
    const runId = queue.queued.shift()!;
    const record = askRow(tx, runId);
    if (!record || record.state !== "queued") {
      putQueue(tx, queue);
      return null;
    }
    const next: AgentAskRecord = { ...record, state: "starting", startedAt: now };
    tx.put(next);
    queue.running.push(runId);
    putQueue(tx, queue);
    return structuredClone(next);
  });
}

/**
 * Give a claimed ask's slot back before any run exists (the automatic-update
 * drain holds new launches): it returns to the head of its agent's queue, so
 * the next pass that may launch starts it first. Null when it is not a
 * `starting` ask without a run.
 */
export function requeueStartingAsk(runId: string): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(12, (tx) => {
    const record = askRow(tx, runId);
    if (!record || record.state !== "starting" || record.conversationId) return null;
    const queue = queueRow(tx, record.agentId);
    queue.running = queue.running.filter(id => id !== runId);
    queue.queued = [runId, ...queue.queued.filter(id => id !== runId)];
    const next: AgentAskRecord = { ...record, state: "queued", startedAt: null };
    tx.put(next);
    putQueue(tx, queue);
    return structuredClone(next);
  });
}

/** The run started: it holds its slot until it settles, and the question leaves the record. */
export function recordAskLaunched(runId: string, update: { conversationId: string; definitionRevision: number; knowledge: AskAttachmentRecord; memory: AskAttachmentRecord; now: string }): AgentAskRecord {
  return askCollection(true)!.boundedPatch(4, (tx) => {
    const record = askRow(tx, runId);
    if (!record) throw new AskStoreError("agent_ask_not_found", "ask not found");
    if (record.state !== "starting" && record.state !== "running") return structuredClone(record);
    const next: AgentAskRecord = {
      ...record, state: "running", question: null, conversationId: update.conversationId, launchedAt: record.launchedAt ?? update.now,
      definitionRevision: update.definitionRevision, knowledge: update.knowledge, memory: update.memory,
    };
    tx.put(next);
    return structuredClone(next);
  });
}

/**
 * Settle an ask: its slot frees, it leaves its caller's quota, and the
 * question leaves the record. An answered ask whose caller is to be told
 * waits for its delivery in `p:open`; every other settled ask is done.
 */
export function settleAsk(runId: string, outcome: { state: "answered" | "failed" | "expired"; now: string; error?: { code: string; message: string } | null; deliver?: boolean }): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(16, (tx) => {
    const record = askRow(tx, runId);
    if (!record) return null;
    if (record.state === "answered" || record.state === "failed" || record.state === "expired") return structuredClone(record);
    const deliver = outcome.deliver === true;
    const next: AgentAskRecord = {
      ...record, state: outcome.state, question: null, endedAt: outcome.now, error: outcome.error ?? null,
      /* A failed or expired ask carries a delivery only when its caller is owed a notice. */
      answer: outcome.state === "answered" ? { state: deliver ? "pending" : "skipped", attempts: 0, at: null, reason: deliver ? null : "no-notice" }
        : deliver ? { state: "pending", attempts: 0, at: null, reason: null } : null,
    };
    tx.put(next);
    const queue = queueRow(tx, record.agentId);
    queue.running = queue.running.filter(id => id !== runId);
    queue.queued = queue.queued.filter(id => id !== runId);
    putQueue(tx, queue);
    const caller = callerRow(tx, record.caller);
    putCaller(tx, { ...caller, open: caller.open.filter(id => id !== runId) });
    const open = openRow(tx);
    const deliveries = open.deliveries.filter(id => id !== runId);
    if (deliver) deliveries.push(runId);
    tx.put({ ...open, deliveries });
    return structuredClone(next);
  });
}

/** Record one delivery attempt of an answer; a terminal state leaves `p:open`. */
export function recordAskDelivery(runId: string, delivery: AskDelivery): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(6, (tx) => {
    const record = askRow(tx, runId);
    if (!record) return null;
    const next: AgentAskRecord = { ...record, answer: { ...delivery } };
    tx.put(next);
    if (delivery.state !== "pending") {
      const open = openRow(tx);
      tx.put({ ...open, deliveries: open.deliveries.filter(id => id !== runId) });
    }
    return structuredClone(next);
  });
}

function putCheckoutDue(tx: StateBoundedTransaction<AskRow>, runId: string, at: string | null): void {
  const open = openRow(tx);
  const checkouts = open.checkouts!.filter(entry => entry.runId !== runId);
  if (at) checkouts.push({ runId, at });
  checkouts.sort((left, right) => left.at < right.at ? -1 : left.at > right.at ? 1 : left.runId < right.runId ? -1 : 1);
  tx.put({ ...open, checkouts });
}

/**
 * One change to a Work ask's checkout record, with its place in the removal
 * list kept in the same transaction: a checkout on disk with `removeAfter`
 * set is listed; every other state leaves the list. Null when the ask or its
 * checkout record is gone.
 */
export function updateAskWork(runId: string, change: (work: AskWorkRecord, record: AgentAskRecord) => AskWorkRecord | null): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(6, (tx) => {
    const record = askRow(tx, runId);
    if (!record?.work) {
      /* Nothing of an ask's checkout is left to remove: it leaves the list. */
      putCheckoutDue(tx, runId, null);
      return record ? structuredClone(record) : null;
    }
    const work = change(structuredClone(record.work), structuredClone(record));
    if (!work) return structuredClone(record);
    const next: AgentAskRecord = { ...record, work };
    tx.put(next);
    putCheckoutDue(tx, runId, work.checkout === "present" && work.removeAfter ? work.removeAfter : null);
    return structuredClone(next);
  });
}

/** Record why an ask runs narrower than its agent's level, once its launch finds out. */
export function recordAskNote(runId: string, note: string): AgentAskRecord | null {
  const collection = askCollection();
  if (!collection) return null;
  return collection.boundedPatch(2, (tx) => {
    const record = askRow(tx, runId);
    if (!record) return null;
    const next: AgentAskRecord = { ...record, note };
    tx.put(next);
    return structuredClone(next);
  });
}

export function getAsk(runId: string): AgentAskRecord | null {
  if (!RUN_ID.test(runId)) return null;
  const row = askCollection()?.get(`r:${runId}`);
  return row?.kind === "ask" ? structuredClone(row) : null;
}

/** What the pump looks at: the agents with running or queued asks, the answers still to deliver, and the ask checkouts with their removal time, earliest first. */
export function openAsks(): { agents: string[]; deliveries: string[]; checkouts: AskCheckoutDue[] } {
  const row = askCollection()?.get("p:open");
  return row?.kind === "open"
    ? { agents: [...row.agents], deliveries: [...row.deliveries], checkouts: (row.checkouts ?? []).map(entry => ({ ...entry })) }
    : { agents: [], deliveries: [], checkouts: [] };
}

/** One agent's running and queued asks, by run id. */
export function agentAskQueue(agentId: string): { running: string[]; queued: string[] } {
  if (!isAgentProjectKey(agentId)) return { running: [], queued: [] };
  const row = askCollection()?.get(`g:${agentId}`);
  return row?.kind === "agent-queue" ? { running: [...row.running], queued: [...row.queued] } : { running: [], queued: [] };
}

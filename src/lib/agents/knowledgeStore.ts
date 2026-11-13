import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { stateDatabaseBusy, stateLockDeferral } from "@/lib/state/lockWait";
import type { StaticFindingClass } from "@/lib/privacy/staticDetectors";
import {
  initializeStateCollections,
  SqliteStateCollection,
  stateCollectionsInitialized,
  type StateBoundedTransaction,
} from "@/lib/state/sqliteStateStore";

import { isAgentProjectKey } from "./key";
import { KNOWLEDGE_LIMITS, KNOWLEDGE_TRASH_RETENTION_MS } from "./knowledgeLimits";
import { agentDirectory, getAgent, type AgentRecord } from "./store";

/**
 * The knowledge shelf (docs/design/agents-entity.md §4, lane 1c).
 *
 * Metadata lives in its own `agent_knowledge` collection in state.sqlite,
 * through the same SqliteStateCollection the agents collection uses, so it
 * adds no SQL (docs/agents/sqlite-compat.md) and is created on first write,
 * never at startup (§4.8, docs/agents/state-ownership.md). Files sit beside
 * the agent: `<state>/agents/<id>/knowledge/<source>/<version id>/`, holding
 * `original.<ext>` for a file and `text.md` for every version. Rows:
 *
 * - `h:<agent>`            the shelf: its revision, which sources and trash
 *   entries it holds, the tool-addition quota of the day, the replay ring of
 *   client request ids and when the operator last looked;
 * - `k:<agent>:<source>`   one source with its versions and their provenance;
 * - `t:<agent>:<removal>`  one trash entry: what a remove took, undoable for
 *   30 days, then purged with its files;
 * - `r:<agent>:<conversation>`  a run record: the definition revision and the
 *   knowledge versions each engine start of that conversation began with;
 * - `x:<agent>`            the run index, newest last, bounding run records.
 *
 * Provenance is always an argument the server built from the authenticated
 * caller (the HTTP routes: the operator; lane 1d: the MCP caller identity),
 * never from text a caller wrote. Only the Viewer writes here.
 */

export type KnowledgeAdderKind = "user" | "orchestrator" | "project" | "agent";
export type KnowledgeVia = "ui" | "feed_agent";
export type KnowledgeSourceKind = "file" | "text";
export type KnowledgeExtractionMethod = "pdf" | "text" | "markdown" | "none";

export interface KnowledgeProvenance {
  kind: KnowledgeAdderKind;
  /** The caller's project key; null for the operator and the agent's own home runs. */
  project: string | null;
  conversationId: string | null;
  runId: string | null;
  /** The team member, on a team install. */
  memberId: string | null;
  addedAt: string;
  via: KnowledgeVia;
}

/** Who is adding, as the server attributed it. `addedAt` is the Viewer's clock at the write. */
export interface KnowledgeAdder {
  kind: KnowledgeAdderKind;
  project?: string | null;
  conversationId?: string | null;
  runId?: string | null;
  memberId?: string | null;
  via?: KnowledgeVia;
}

export interface KnowledgeMark { removalId: string; at: string }

export interface KnowledgeVersion {
  version: number;
  id: string;
  sha256: string;
  /** The period the version covers: YYYY, YYYY-MM or YYYY-MM-DD. */
  effectiveDate: string;
  provenance: KnowledgeProvenance;
  original: { filename: string; ext: string; mime: string; bytes: number } | null;
  text: { bytes: number; chars: number; truncated: boolean };
  extraction: { method: KnowledgeExtractionMethod; pages: number | null; ms: number };
  /** Privacy detector classes found in the text (§4.5). */
  scan: StaticFindingClass[];
  removed: KnowledgeMark | null;
}

export interface KnowledgeEvent {
  kind: "revert" | "pin" | "unpin" | "lock" | "unlock" | "project-work-on" | "project-work-off" | "rename";
  at: string;
  by: KnowledgeProvenance;
  from?: number;
  to?: number;
}

export interface KnowledgeSource {
  kind: "source";
  agentId: string;
  id: string;
  sourceKind: KnowledgeSourceKind;
  title: string;
  summary: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  addedBy: KnowledgeProvenance;
  /** Who wrote the title: the adder, until the operator renames the source. */
  titleBy: KnowledgeAdderKind;
  current: number;
  nextVersion: number;
  pinned: boolean;
  locked: boolean;
  projectWork: boolean;
  removed: KnowledgeMark | null;
  versions: KnowledgeVersion[];
  events: KnowledgeEvent[];
}

export interface KnowledgeAdderSelector {
  kind?: KnowledgeAdderKind;
  project?: string;
  conversationId?: string;
  runId?: string;
  memberId?: string;
}

export interface KnowledgeRemovalItem {
  sourceId: string;
  versions: number[];
  wholeSource: boolean;
  priorCurrent: number;
  currentAfter: number;
}

export interface KnowledgeRemoval {
  kind: "removal";
  agentId: string;
  id: string;
  at: string;
  expiresAt: string;
  reason: "source" | "version" | "adder" | "retention";
  by: KnowledgeProvenance | null;
  adder: KnowledgeAdderSelector | null;
  items: KnowledgeRemovalItem[];
}

interface ShelfRequest { id: string; sourceId: string; version: number; at: string }

export interface KnowledgeShelf {
  kind: "shelf";
  agentId: string;
  revision: number;
  sourceIds: string[];
  removalIds: string[];
  requests: ShelfRequest[];
  quota: { day: string; agent: number; byConversation: Record<string, number> };
  seenAt: string | null;
  copiedFrom: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeRunStart {
  at: string;
  /** The agent's definition revision this engine start composed its block from (§3.4). */
  definitionRevision: number;
  mode: "chat" | "work";
  /** The run's own snapshot folder; null when the copy failed (`error` says why). */
  snapshotDir: string | null;
  /** Exactly the current versions the start read. */
  knowledge: { sourceId: string; version: number; sha256: string; inContext: boolean }[];
  /** Earlier live versions copied beside them into `history/`. */
  history: { sourceId: string; version: number }[];
  error: string | null;
}

export interface KnowledgeRun {
  kind: "run";
  agentId: string;
  conversationId: string;
  /** The first engine start of the run: what it started with. Never replaced. */
  startedWith: KnowledgeRunStart;
  /** Every start, the first included, newest last, bounded. */
  starts: KnowledgeRunStart[];
}

/** `pendingRelease` is read only from rows an earlier build wrote; the run
    folder listing at each start now finds every copy that is owed. */
interface RunIndex { kind: "runs"; agentId: string; conversationIds: string[]; pendingRelease?: string[] }

type KnowledgeRow = KnowledgeShelf | KnowledgeSource | KnowledgeRemoval | KnowledgeRun | RunIndex;

export type KnowledgeErrorCode =
  | "agent_not_found" | "agent_archived" | "agent_knowledge_not_found" | "agent_knowledge_revision_conflict"
  | "agent_knowledge_invalid" | "agent_knowledge_too_large" | "agent_knowledge_full" | "agent_knowledge_unsupported_type"
  | "agent_knowledge_credential" | "agent_knowledge_extraction_failed" | "agent_knowledge_budget" | "agent_feed_quota"
  | "agent_feed_closed" | "agent_knowledge_locked" | "agent_knowledge_request_conflict" | "agent_knowledge_forbidden";

export class KnowledgeError extends Error {
  constructor(readonly code: KnowledgeErrorCode, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "KnowledgeError";
  }
}

export const KNOWLEDGE_COLLECTION = "agent_knowledge";
export const KNOWLEDGE_DIRECTORY = "knowledge";
const RUNS_PER_AGENT = 200;
/** Runs whose snapshot folder is kept; an older run that starts again gets a fresh copy at that start. */
export const SNAPSHOT_FOLDERS_PER_AGENT = 20;
const STARTS_PER_RUN = 20;
const EVENTS_PER_SOURCE = 50;
const REQUESTS_PER_SHELF = 200;
const SOURCE_ID = /^ks-[0-9a-f]{16}$/;
const VERSION_ID = /^kv-[0-9a-f]{16}$/;
const REMOVAL_ID = /^kr-[0-9a-f]{16}$/;
export const RUN_CONVERSATION_ID = /^conversation_[A-Za-z0-9_-]{1,128}$/;

const rowKey = (row: KnowledgeRow): string => {
  switch (row.kind) {
    case "shelf": return `h:${row.agentId}`;
    case "source": return `k:${row.agentId}:${row.id}`;
    case "removal": return `t:${row.agentId}:${row.id}`;
    case "run": return `r:${row.agentId}:${row.conversationId}`;
    case "runs": return `x:${row.agentId}`;
  }
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const ADDER_KINDS = new Set<string>(["user", "orchestrator", "project", "agent"]);

function isProvenance(value: unknown): value is KnowledgeProvenance {
  return isObject(value) && ADDER_KINDS.has(value.kind as string) && isString(value.addedAt)
    && (value.via === "ui" || value.via === "feed_agent")
    && ["project", "conversationId", "runId", "memberId"].every(field => value[field] === null || isString(value[field]));
}

function isVersion(value: unknown): value is KnowledgeVersion {
  return isObject(value) && isCount(value.version) && isString(value.id) && VERSION_ID.test(value.id) && isString(value.sha256)
    && isString(value.effectiveDate) && isProvenance(value.provenance) && isObject(value.text) && isObject(value.extraction)
    && Array.isArray(value.scan) && (value.removed === null || isObject(value.removed));
}

function decode(value: unknown): KnowledgeRow | null {
  if (!isObject(value) || !isString(value.agentId) || !isAgentProjectKey(value.agentId)) return null;
  switch (value.kind) {
    case "shelf":
      return isCount(value.revision) && Array.isArray(value.sourceIds) && value.sourceIds.every(id => isString(id) && SOURCE_ID.test(id))
        && Array.isArray(value.removalIds) && value.removalIds.every(id => isString(id) && REMOVAL_ID.test(id))
        && Array.isArray(value.requests) && isObject(value.quota) ? value as unknown as KnowledgeShelf : null;
    case "source":
      return isString(value.id) && SOURCE_ID.test(value.id) && (value.sourceKind === "file" || value.sourceKind === "text")
        && isString(value.title) && isString(value.summary) && isCount(value.revision) && isProvenance(value.addedBy)
        && ADDER_KINDS.has(value.titleBy as string)
        && isCount(value.current) && isCount(value.nextVersion) && typeof value.pinned === "boolean" && typeof value.locked === "boolean"
        && typeof value.projectWork === "boolean" && Array.isArray(value.versions) && value.versions.every(isVersion)
        && Array.isArray(value.events) ? value as unknown as KnowledgeSource : null;
    case "removal":
      return isString(value.id) && REMOVAL_ID.test(value.id) && isString(value.at) && isString(value.expiresAt)
        && Array.isArray(value.items) ? value as unknown as KnowledgeRemoval : null;
    case "run":
      return isString(value.conversationId) && RUN_CONVERSATION_ID.test(value.conversationId) && isObject(value.startedWith)
        && Number.isSafeInteger((value.startedWith as Record<string, unknown>).definitionRevision) && Array.isArray(value.starts)
        ? value as unknown as KnowledgeRun : null;
    case "runs":
      return Array.isArray(value.conversationIds) && value.conversationIds.every(id => isString(id) && RUN_CONVERSATION_ID.test(id))
        && (value.pendingRelease === undefined || Array.isArray(value.pendingRelease) && value.pendingRelease.every(id => isString(id) && RUN_CONVERSATION_ID.test(id)))
        ? value as unknown as RunIndex : null;
    default:
      return null;
  }
}

const seed = { collection: KNOWLEDGE_COLLECTION, schemaVersion: 1, migrationId: "agent-knowledge-v1", key: rowKey, loadRecords: (): KnowledgeRow[] => [] };
const collections = new Map<string, SqliteStateCollection<KnowledgeRow>>();

function knowledgeCollection(create = false): SqliteStateCollection<KnowledgeRow> | null {
  const file = statePath("state.sqlite");
  const held = collections.get(file);
  if (held) return held;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<KnowledgeRow>(file, {
    collection: KNOWLEDGE_COLLECTION, schemaVersion: 1, busyMessage: "agent knowledge state is busy",
    key: rowKey, decode, clone: structuredClone, strictDecode: true,
  });
  collections.set(file, opened);
  return opened;
}

/** Close every opened collection, so a test can remove its state directory. */
export function closeKnowledgeStoreForTests(): void {
  for (const collection of collections.values()) collection.close();
  collections.clear();
}

let minter: (prefix: "ks" | "kv" | "kr") => string = prefix => `${prefix}-${crypto.randomBytes(8).toString("hex")}`;
/** Deterministic ids in tests. */
export function setKnowledgeIdMinterForTests(next: ((prefix: "ks" | "kv" | "kr") => string) | null): void {
  minter = next ?? (prefix => `${prefix}-${crypto.randomBytes(8).toString("hex")}`);
}
export function mintKnowledgeId(prefix: "ks" | "kv" | "kr"): string {
  const id = minter(prefix);
  const pattern = prefix === "ks" ? SOURCE_ID : prefix === "kv" ? VERSION_ID : REMOVAL_ID;
  if (!pattern.test(id)) throw new Error("minted knowledge id has the wrong shape");
  return id;
}

/* ---------- paths ---------- */

export function knowledgeDirectory(agentId: string): string {
  return path.join(agentDirectory(agentId), KNOWLEDGE_DIRECTORY);
}

export function sourceDirectory(agentId: string, sourceId: string): string {
  if (!SOURCE_ID.test(sourceId)) throw new Error("not a knowledge source id");
  return path.join(knowledgeDirectory(agentId), sourceId);
}

/** `<state>/agents/<id>/knowledge/<source>/<version id>`: built from validated ids only. */
export function versionDirectory(agentId: string, sourceId: string, versionId: string): string {
  if (!VERSION_ID.test(versionId)) throw new Error("not a knowledge version id");
  return path.join(sourceDirectory(agentId, sourceId), versionId);
}

export function versionTextPath(agentId: string, sourceId: string, version: Pick<KnowledgeVersion, "id">): string {
  return path.join(versionDirectory(agentId, sourceId, version.id), "text.md");
}

export function versionOriginalPath(agentId: string, sourceId: string, version: Pick<KnowledgeVersion, "id" | "original">): string | null {
  return version.original ? path.join(versionDirectory(agentId, sourceId, version.id), `original${version.original.ext}`) : null;
}

/** Remove a folder after the record no longer names it; never fails the write that triggered it. */
function removeQuietly(directory: string): void {
  try { fs.rmSync(directory, { recursive: true, force: true }); }
  catch (error) { console.warn(`[agents] knowledge folder not removed (${errorClass(error)}); it goes with the agent's files`); }
}

export function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** A busy or deferred state store: the caller may retry the same write. */
export function knowledgeStoreBusy(error: unknown): boolean {
  return stateLockDeferral(error) !== null || error instanceof FileTransactionBusyError || stateDatabaseBusy(error);
}

/* ---------- validation ---------- */

const PROJECT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONVERSATION_ID = /^conversation_[A-Za-z0-9_-]{1,128}$/;
const RUN_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const MEMBER_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const EFFECTIVE_DATE = /^(\d{4})(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?$/;

function optionalId(value: unknown, pattern: RegExp, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (!isString(value) || !pattern.test(value)) throw new KnowledgeError("agent_knowledge_invalid", `${field} has the wrong shape`);
  return value;
}

/** The provenance record for an addition, from the server-attributed adder. */
export function provenanceFor(adder: KnowledgeAdder, now: string): KnowledgeProvenance {
  if (!isObject(adder) || !ADDER_KINDS.has(adder.kind)) throw new KnowledgeError("agent_knowledge_invalid", "the adder's kind must be user, orchestrator, project or agent");
  const provenance: KnowledgeProvenance = {
    kind: adder.kind,
    project: optionalId(adder.project, PROJECT_KEY, "project"),
    conversationId: optionalId(adder.conversationId, CONVERSATION_ID, "conversationId"),
    runId: optionalId(adder.runId, RUN_ID, "runId"),
    memberId: optionalId(adder.memberId, MEMBER_ID, "memberId"),
    addedAt: now,
    via: adder.via ?? (adder.kind === "user" ? "ui" : "feed_agent"),
  };
  if (provenance.via !== "ui" && provenance.via !== "feed_agent") throw new KnowledgeError("agent_knowledge_invalid", "via must be ui or feed_agent");
  if (provenance.kind === "user") {
    if (provenance.project) throw new KnowledgeError("agent_knowledge_invalid", "an addition by the operator names no project");
  } else {
    if (!provenance.conversationId) throw new KnowledgeError("agent_knowledge_invalid", "an addition by a tool names the conversation it came from");
    if (provenance.memberId) throw new KnowledgeError("agent_knowledge_invalid", "only the operator's additions name a team member");
    if ((provenance.kind === "orchestrator" || provenance.kind === "project") && !provenance.project) {
      throw new KnowledgeError("agent_knowledge_invalid", "an addition by an orchestrator or a project names its project");
    }
  }
  return provenance;
}

function hasControl(value: string, allowNewlines: boolean): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (allowNewlines && (character === "\n" || character === "\t")) continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

export function validTitle(value: unknown): string {
  if (!isString(value)) throw new KnowledgeError("agent_knowledge_invalid", "title is required");
  const title = value.normalize("NFC").trim();
  if (!title || [...title].length > KNOWLEDGE_LIMITS.titleCharacters || hasControl(title, false)) {
    throw new KnowledgeError("agent_knowledge_invalid", `title must be one line of 1–${KNOWLEDGE_LIMITS.titleCharacters} characters`);
  }
  return title;
}

export function validSummary(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (!isString(value)) throw new KnowledgeError("agent_knowledge_invalid", "summary must be text");
  const summary = value.normalize("NFC").trim();
  if ([...summary].length > KNOWLEDGE_LIMITS.summaryCharacters || hasControl(summary, false)) {
    throw new KnowledgeError("agent_knowledge_invalid", `summary must be one line of at most ${KNOWLEDGE_LIMITS.summaryCharacters} characters`);
  }
  return summary;
}

/** YYYY, YYYY-MM or YYYY-MM-DD; a missing value falls back to `fallback`. */
export function validEffectiveDate(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (!isString(value)) throw new KnowledgeError("agent_knowledge_invalid", "effectiveDate must be YYYY, YYYY-MM or YYYY-MM-DD");
  const match = EFFECTIVE_DATE.exec(value);
  if (!match) throw new KnowledgeError("agent_knowledge_invalid", "effectiveDate must be YYYY, YYYY-MM or YYYY-MM-DD");
  if (match[3] && Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || match[3] && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new KnowledgeError("agent_knowledge_invalid", "effectiveDate is not a real date");
  }
  return value;
}

function validClientRequestId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isString(value) || !/^[A-Za-z0-9_.:-]{8,128}$/.test(value)) throw new KnowledgeError("agent_knowledge_invalid", "clientRequestId must be 8–128 URL-safe characters");
  return value;
}

function checkSourceRevision(source: KnowledgeSource, expected: unknown): void {
  if (!Number.isSafeInteger(expected)) throw new KnowledgeError("agent_knowledge_invalid", "expectedRevision must be the source's current revision (an integer)");
  if (source.revision !== expected) {
    throw new KnowledgeError("agent_knowledge_revision_conflict", `the source changed since revision ${expected as number}; its current revision is ${source.revision}`, { currentRevision: source.revision });
  }
}

function checkShelfRevision(shelf: KnowledgeShelf | null, expected: unknown): void {
  if (!Number.isSafeInteger(expected)) throw new KnowledgeError("agent_knowledge_invalid", "expectedShelfRevision must be the shelf's current revision (an integer)");
  const revision = shelf?.revision ?? 0;
  if (revision !== expected) {
    throw new KnowledgeError("agent_knowledge_revision_conflict", `the shelf changed since revision ${expected as number}; its current revision is ${revision}`, { currentShelfRevision: revision });
  }
}

/* ---------- reads ---------- */

/** The agent a shelf write needs: live, and active for anyone but the operator. */
function writableAgent(agentId: string, adder: KnowledgeAdderKind | "operator"): AgentRecord {
  const agent = isAgentProjectKey(agentId) ? getAgent(agentId) : null;
  if (!agent || agent.state === "deleted") throw new KnowledgeError("agent_not_found", "agent not found");
  if (agent.state === "archived" && adder !== "user" && adder !== "operator") throw new KnowledgeError("agent_archived", `${agent.definition.name} is archived`);
  return agent;
}

function rangeRows(collection: SqliteStateCollection<KnowledgeRow>, prefix: string): KnowledgeRow[] {
  const rows: KnowledgeRow[] = [];
  let after = prefix;
  const through = `${prefix.slice(0, -1)};`;
  for (;;) {
    const page = collection.keyRangeEntries(after, through, 256);
    for (const entry of page) if (entry.value) rows.push(entry.value);
    if (page.length < 256) return rows;
    after = page[page.length - 1]!.key;
  }
}

export interface KnowledgeShelfView {
  shelf: KnowledgeShelf | null;
  sources: KnowledgeSource[];
  removals: KnowledgeRemoval[];
}

/** The whole shelf of one agent: an indexed range read bounded by the shelf's own size. */
export function readKnowledgeShelf(agentId: string): KnowledgeShelfView {
  if (!isAgentProjectKey(agentId)) return { shelf: null, sources: [], removals: [] };
  const collection = knowledgeCollection();
  if (!collection) return { shelf: null, sources: [], removals: [] };
  const header = collection.get(`h:${agentId}`);
  const shelf = header?.kind === "shelf" ? header : null;
  if (!shelf) return { shelf: null, sources: [], removals: [] };
  const sources = rangeRows(collection, `k:${agentId}:`).filter((row): row is KnowledgeSource => row.kind === "source");
  const removals = rangeRows(collection, `t:${agentId}:`).filter((row): row is KnowledgeRemoval => row.kind === "removal");
  const order = new Map(shelf.sourceIds.map((id, index) => [id, index]));
  sources.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  removals.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return { shelf, sources, removals };
}

export function liveVersions(source: KnowledgeSource): KnowledgeVersion[] {
  return source.versions.filter(version => !version.removed);
}

export function currentVersion(source: KnowledgeSource): KnowledgeVersion | null {
  return source.versions.find(version => version.version === source.current && !version.removed) ?? null;
}

/** Live sources: not removed, with a live current version. */
export function liveSources(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return sources.filter(source => !source.removed && currentVersion(source));
}

function usage(sources: readonly KnowledgeSource[]): { sources: number; originalBytes: number; textBytes: number } {
  let originalBytes = 0, textBytes = 0, count = 0;
  for (const source of sources) {
    if (source.removed) continue;
    count += 1;
    for (const version of liveVersions(source)) {
      originalBytes += version.original?.bytes ?? 0;
      textBytes += version.text.bytes;
    }
  }
  return { sources: count, originalBytes, textBytes };
}

export function knowledgeUsage(sources: readonly KnowledgeSource[]) { return usage(sources); }

/* ---------- transactions ---------- */

type Tx = StateBoundedTransaction<KnowledgeRow>;

function getShelf(tx: Tx, agentId: string): KnowledgeShelf | null {
  const row = tx.get(`h:${agentId}`);
  return row?.kind === "shelf" ? row : null;
}

function newShelf(agentId: string, now: string): KnowledgeShelf {
  return {
    kind: "shelf", agentId, revision: 0, sourceIds: [], removalIds: [], requests: [],
    quota: { day: now.slice(0, 10), agent: 0, byConversation: {} }, seenAt: null, copiedFrom: null, createdAt: now, updatedAt: now,
  };
}

function getSource(tx: Tx, agentId: string, sourceId: string): KnowledgeSource | null {
  if (!SOURCE_ID.test(sourceId)) return null;
  const row = tx.get(`k:${agentId}:${sourceId}`);
  return row?.kind === "source" ? row : null;
}

function allSources(tx: Tx, shelf: KnowledgeShelf): KnowledgeSource[] {
  return shelf.sourceIds.map(id => getSource(tx, shelf.agentId, id)).filter((row): row is KnowledgeSource => !!row);
}

/** Rows a transaction over the whole shelf may touch: every source twice, plus the header, trash and slack. */
function shelfBudget(sourceCount: number, extra = 0): number {
  const budget = 2 * sourceCount + extra + 32;
  if (budget > 4096) throw new KnowledgeError("agent_knowledge_full", "the shelf holds too many sources for one write; wait for the trash to empty");
  return budget;
}

/** The header is read first, outside the write, to size the row budget; the write re-reads it. */
function sizedPatch<R>(agentId: string, extra: number, operation: (tx: Tx) => R): R {
  const collection = knowledgeCollection(true)!;
  const header = collection.get(`h:${agentId}`);
  const count = header?.kind === "shelf" ? header.sourceIds.length + header.removalIds.length : 0;
  return collection.boundedPatch(shelfBudget(count + 64, extra), operation);
}

function replayedRequest(shelf: KnowledgeShelf | null, clientRequestId: string | null, sourceId: string | null): ShelfRequest | null {
  if (!clientRequestId || !shelf) return null;
  const held = shelf.requests.find(row => row.id === clientRequestId);
  if (!held) return null;
  if (sourceId !== null && held.sourceId !== sourceId) throw new KnowledgeError("agent_knowledge_request_conflict", "clientRequestId was already used for another source");
  return held;
}

function rememberRequest(shelf: KnowledgeShelf, clientRequestId: string | null, sourceId: string, version: number, now: string): void {
  if (!clientRequestId) return;
  shelf.requests = [...shelf.requests.filter(row => row.id !== clientRequestId), { id: clientRequestId, sourceId, version, at: now }].slice(-REQUESTS_PER_SHELF);
}

/** §4.5 flooding: tool additions count per day, per agent and per calling conversation. */
function spendQuota(shelf: KnowledgeShelf, provenance: KnowledgeProvenance, now: string): void {
  if (provenance.kind === "user") return;
  const day = now.slice(0, 10);
  if (shelf.quota.day !== day) shelf.quota = { day, agent: 0, byConversation: {} };
  const conversation = provenance.conversationId ?? "";
  const byConversation = shelf.quota.byConversation[conversation] ?? 0;
  if (shelf.quota.agent >= KNOWLEDGE_LIMITS.toolAdditionsPerAgentPerDay) {
    throw new KnowledgeError("agent_feed_quota", `the agent took ${KNOWLEDGE_LIMITS.toolAdditionsPerAgentPerDay} additions from tools today; try again tomorrow`, { scope: "agent" });
  }
  if (byConversation >= KNOWLEDGE_LIMITS.toolAdditionsPerConversationPerDay) {
    throw new KnowledgeError("agent_feed_quota", `this conversation added ${KNOWLEDGE_LIMITS.toolAdditionsPerConversationPerDay} times today; try again tomorrow`, { scope: "conversation" });
  }
  shelf.quota = { day, agent: shelf.quota.agent + 1, byConversation: { ...shelf.quota.byConversation, [conversation]: byConversation + 1 } };
}

export interface KnowledgeFeedQuota {
  /** The UTC day the counts cover: today. */
  day: string;
  agent: { used: number; limit: number };
  /** Calling conversations that used up their own quota today. */
  conversationsAtLimit: number;
  conversationLimit: number;
  /** Which quota refuses tool additions now: the agent's, at least one
      conversation's, or none. It is the state the agent's one needs-you line
      ("the feed quota was reached", §4.5) reads; the next day clears it. */
  reached: "agent" | "conversation" | null;
}

/** Today's tool-addition quota, read from the shelf header the store keeps. */
export function knowledgeFeedQuota(shelf: Pick<KnowledgeShelf, "quota"> | null, now: string): KnowledgeFeedQuota {
  const day = now.slice(0, 10);
  const counts = shelf?.quota.day === day ? shelf.quota : { agent: 0, byConversation: {} as Record<string, number> };
  const conversationsAtLimit = Object.values(counts.byConversation).filter(count => count >= KNOWLEDGE_LIMITS.toolAdditionsPerConversationPerDay).length;
  const agentReached = counts.agent >= KNOWLEDGE_LIMITS.toolAdditionsPerAgentPerDay;
  return {
    day,
    agent: { used: counts.agent, limit: KNOWLEDGE_LIMITS.toolAdditionsPerAgentPerDay },
    conversationsAtLimit,
    conversationLimit: KNOWLEDGE_LIMITS.toolAdditionsPerConversationPerDay,
    reached: agentReached ? "agent" : conversationsAtLimit > 0 ? "conversation" : null,
  };
}

function checkUsage(sources: readonly KnowledgeSource[], adding: { source: boolean; originalBytes: number; textBytes: number }): void {
  const held = usage(sources);
  if (adding.source && held.sources >= KNOWLEDGE_LIMITS.sources) {
    throw new KnowledgeError("agent_knowledge_full", `the shelf holds its limit of ${KNOWLEDGE_LIMITS.sources} sources; remove one first`, { limit: "sources" });
  }
  if (held.originalBytes + adding.originalBytes > KNOWLEDGE_LIMITS.originalBytes) {
    throw new KnowledgeError("agent_knowledge_full", "the shelf's originals would pass 500 MiB; remove versions first", { limit: "originalBytes" });
  }
  if (held.textBytes + adding.textBytes > KNOWLEDGE_LIMITS.textBytes) {
    throw new KnowledgeError("agent_knowledge_full", "the shelf's text would pass 50 MB; remove versions first", { limit: "textBytes" });
  }
}

function newRemoval(agentId: string, reason: KnowledgeRemoval["reason"], by: KnowledgeProvenance | null, now: string, adder: KnowledgeAdderSelector | null = null): KnowledgeRemoval {
  return {
    kind: "removal", agentId, id: mintKnowledgeId("kr"), at: now,
    expiresAt: new Date(Date.parse(now) + KNOWLEDGE_TRASH_RETENTION_MS).toISOString(), reason, by, adder, items: [],
  };
}

/** The newest live version, the one that becomes current when the current one leaves. */
function newestLive(source: KnowledgeSource): number {
  const live = liveVersions(source);
  return live.length ? Math.max(...live.map(version => version.version)) : source.current;
}

/** Take `versions` of a source into `removal`; the whole source when none would stay live. */
function removeFromSource(source: KnowledgeSource, versions: number[], removal: KnowledgeRemoval, now: string): void {
  const live = new Set(liveVersions(source).map(version => version.version));
  const taking = versions.filter(version => live.has(version));
  if (!taking.length) return;
  const priorCurrent = source.current;
  if (taking.length === live.size) {
    source.removed = { removalId: removal.id, at: now };
    removal.items.push({ sourceId: source.id, versions: taking, wholeSource: true, priorCurrent, currentAfter: priorCurrent });
  } else {
    for (const version of source.versions) if (taking.includes(version.version)) version.removed = { removalId: removal.id, at: now };
    if (taking.includes(source.current)) source.current = newestLive(source);
    removal.items.push({ sourceId: source.id, versions: taking, wholeSource: false, priorCurrent, currentAfter: source.current });
  }
  source.revision += 1;
  source.updatedAt = now;
}

/** Drop the oldest trashed version rows past the per-source row cap; returns their folders. */
function capVersionRows(source: KnowledgeSource): string[] {
  const dropped: string[] = [];
  while (source.versions.length > KNOWLEDGE_LIMITS.versionRowsPerSource) {
    const index = source.versions.findIndex(version => version.removed);
    if (index < 0) break;
    const [version] = source.versions.splice(index, 1);
    dropped.push(versionDirectory(source.agentId, source.id, version!.id));
  }
  return dropped;
}

function pushEvent(source: KnowledgeSource, event: KnowledgeEvent): void {
  source.events = [...source.events, event].slice(-EVENTS_PER_SOURCE);
}

/* ---------- prepared content: what intake hands the store ---------- */

/** One version's files, already written under `versionDirectory(agent, sourceId, versionId)`. */
export interface PreparedKnowledgeContent {
  sourceKind: KnowledgeSourceKind;
  sourceId: string;
  versionId: string;
  sha256: string;
  original: KnowledgeVersion["original"];
  text: KnowledgeVersion["text"];
  extraction: KnowledgeVersion["extraction"];
  scan: StaticFindingClass[];
  /** The file's own date (YYYY-MM-DD), the default "as of" for a file. */
  fileDate: string | null;
}

/** Remove a refused version's folder, and the folders above it that it
    left empty (a new source's, or a deleted agent's that an upload in flight
    recreated). `rmdir` removes only an empty folder, so nothing else goes. */
export function discardPreparedContent(agentId: string, content: Pick<PreparedKnowledgeContent, "sourceId" | "versionId">): void {
  removeQuietly(versionDirectory(agentId, content.sourceId, content.versionId));
  for (const folder of [sourceDirectory(agentId, content.sourceId), knowledgeDirectory(agentId), agentDirectory(agentId)]) {
    try { fs.rmdirSync(folder); } catch { return; }
  }
}
const discard = discardPreparedContent;

function versionFrom(content: PreparedKnowledgeContent, number: number, provenance: KnowledgeProvenance, effectiveDate: string): KnowledgeVersion {
  return {
    version: number, id: content.versionId, sha256: content.sha256, effectiveDate, provenance,
    original: content.original, text: content.text, extraction: content.extraction, scan: [...content.scan], removed: null,
  };
}

export type KnowledgeAddResult =
  | { outcome: "added"; source: KnowledgeSource; version: KnowledgeVersion; shelfRevision: number; retention: KnowledgeRemoval | null }
  | { outcome: "unchanged" | "replayed"; source: KnowledgeSource; version: KnowledgeVersion; shelfRevision: number; retention: null };

/** Refusals that apply before any write: who may add, and what. */
function admitAddition(agent: AgentRecord, provenance: KnowledgeProvenance, content: PreparedKnowledgeContent): void {
  if (provenance.kind !== "user" && agent.definition.feeding === "only-me") {
    throw new KnowledgeError("agent_feed_closed", `only the operator adds knowledge to ${agent.definition.name}`);
  }
  if (provenance.kind !== "user" && content.sourceKind !== "text") {
    throw new KnowledgeError("agent_knowledge_forbidden", "a tool adds text only, never a file");
  }
  if (provenance.kind !== "user" && content.scan.includes("credential")) {
    throw new KnowledgeError("agent_knowledge_credential", "the text holds a credential; the addition was refused", { classes: content.scan });
  }
}

export interface AddSourceInput {
  title: unknown;
  summary?: unknown;
  effectiveDate?: unknown;
  content: PreparedKnowledgeContent;
  adder: KnowledgeAdder;
  clientRequestId?: unknown;
  /** Pin at creation; the operator's choice only (§4.5). */
  pinned?: boolean;
  now?: string;
}

/** Add a new source with its first version. The content's folder is the
    store's from here on: removed on every outcome but "added", except a busy
    store, which may be retried with the same content; a caller that gives up
    after a busy store calls `discardPreparedContent` itself. */
export function addKnowledgeSource(agentId: string, input: AddSourceInput): KnowledgeAddResult {
  const now = input.now ?? new Date().toISOString();
  try {
    const provenance = provenanceFor(input.adder, now);
    const agent = writableAgent(agentId, provenance.kind);
    admitAddition(agent, provenance, input.content);
    const title = validTitle(input.title);
    const summary = validSummary(input.summary);
    const effectiveDate = validEffectiveDate(input.effectiveDate, input.content.fileDate ?? now.slice(0, 10));
    const clientRequestId = validClientRequestId(input.clientRequestId);
    if (input.pinned && provenance.kind !== "user") throw new KnowledgeError("agent_knowledge_forbidden", "only the operator pins");
    const result = sizedPatch(agentId, 4, (tx): KnowledgeAddResult => {
      const shelf = getShelf(tx, agentId) ?? newShelf(agentId, now);
      const prior = replayedRequest(shelf, clientRequestId, null);
      if (prior) {
        const source = getSource(tx, agentId, prior.sourceId);
        const version = source?.versions.find(row => row.version === prior.version);
        if (!source || !version) throw new KnowledgeError("agent_knowledge_request_conflict", "clientRequestId was already used for an addition that is gone");
        return { outcome: "replayed", source: structuredClone(source), version: structuredClone(version), shelfRevision: shelf.revision, retention: null };
      }
      if (getSource(tx, agentId, input.content.sourceId)) throw new Error("knowledge source id collision");
      const sources = allSources(tx, shelf);
      checkUsage(sources, { source: true, originalBytes: input.content.original?.bytes ?? 0, textBytes: input.content.text.bytes });
      spendQuota(shelf, provenance, now);
      const version = versionFrom(input.content, 1, provenance, effectiveDate);
      const source: KnowledgeSource = {
        kind: "source", agentId, id: input.content.sourceId, sourceKind: input.content.sourceKind, title, summary,
        revision: 1, createdAt: now, updatedAt: now, addedBy: provenance, titleBy: provenance.kind, current: 1, nextVersion: 2,
        pinned: input.pinned === true, locked: false, projectWork: true, removed: null, versions: [version], events: [],
      };
      if (source.pinned) checkBudget([...sources, source], source.id);
      shelf.sourceIds = [...shelf.sourceIds, source.id];
      shelf.revision += 1;
      shelf.updatedAt = now;
      rememberRequest(shelf, clientRequestId, source.id, 1, now);
      tx.put(source);
      tx.put(shelf);
      return { outcome: "added", source: structuredClone(source), version: structuredClone(version), shelfRevision: shelf.revision, retention: null };
    });
    if (result.outcome !== "added") discard(agentId, input.content);
    return result;
  } catch (error) {
    if (!knowledgeStoreBusy(error)) discard(agentId, input.content);
    throw error;
  }
}

export interface AddVersionInput {
  effectiveDate?: unknown;
  content: PreparedKnowledgeContent;
  adder: KnowledgeAdder;
  /** Optional: the source's revision the adder saw. */
  expectedRevision?: unknown;
  clientRequestId?: unknown;
  now?: string;
}

/** Add a version to a source. Bytes equal to the current version add nothing
    ("unchanged"). The newest version becomes current; past 24 live versions
    the oldest goes to the trash. */
export function addKnowledgeVersion(agentId: string, sourceId: string, input: AddVersionInput): KnowledgeAddResult {
  const now = input.now ?? new Date().toISOString();
  let purge: string[] = [];
  try {
    if (input.content.sourceId !== sourceId) throw new Error("prepared content belongs to another source");
    const provenance = provenanceFor(input.adder, now);
    const agent = writableAgent(agentId, provenance.kind);
    admitAddition(agent, provenance, input.content);
    const clientRequestId = validClientRequestId(input.clientRequestId);
    const result = sizedPatch(agentId, 4, (tx): KnowledgeAddResult => {
      const shelf = getShelf(tx, agentId);
      const source = shelf ? getSource(tx, agentId, sourceId) : null;
      if (!shelf || !source || source.removed) throw new KnowledgeError("agent_knowledge_not_found", "knowledge source not found");
      const prior = replayedRequest(shelf, clientRequestId, sourceId);
      if (prior) {
        const version = source.versions.find(row => row.version === prior.version);
        if (!version) throw new KnowledgeError("agent_knowledge_request_conflict", "clientRequestId was already used for an addition that is gone");
        return { outcome: "replayed", source: structuredClone(source), version: structuredClone(version), shelfRevision: shelf.revision, retention: null };
      }
      if (source.locked && provenance.kind !== "user") throw new KnowledgeError("agent_knowledge_locked", "only the operator adds versions to this source");
      if (input.expectedRevision !== undefined) checkSourceRevision(source, input.expectedRevision);
      if (source.sourceKind !== input.content.sourceKind) {
        throw new KnowledgeError("agent_knowledge_invalid", source.sourceKind === "file" ? "a new version of a file source is a file" : "a new version of a text source is text");
      }
      const current = currentVersion(source);
      if (current && current.sha256 === input.content.sha256) {
        return { outcome: "unchanged", source: structuredClone(source), version: structuredClone(current), shelfRevision: shelf.revision, retention: null };
      }
      checkUsage(allSources(tx, shelf), { source: false, originalBytes: input.content.original?.bytes ?? 0, textBytes: input.content.text.bytes });
      spendQuota(shelf, provenance, now);
      const fallbackDate = input.content.fileDate ?? now.slice(0, 10);
      const version = versionFrom(input.content, source.nextVersion, provenance, validEffectiveDate(input.effectiveDate, fallbackDate));
      source.versions.push(version);
      source.current = version.version;
      source.nextVersion += 1;
      source.revision += 1;
      source.updatedAt = now;
      let retention: KnowledgeRemoval | null = null;
      const live = liveVersions(source);
      if (live.length > KNOWLEDGE_LIMITS.versionsPerSource) {
        retention = newRemoval(agentId, "retention", null, now);
        const oldest = live.filter(row => row.version !== source.current).slice(0, live.length - KNOWLEDGE_LIMITS.versionsPerSource).map(row => row.version);
        removeFromSource(source, oldest, retention, now);
        source.revision -= 1; /* one write, one revision */
        shelf.removalIds = [...shelf.removalIds, retention.id];
        tx.put(retention);
      }
      purge = capVersionRows(source);
      shelf.revision += 1;
      shelf.updatedAt = now;
      rememberRequest(shelf, clientRequestId, source.id, version.version, now);
      tx.put(source);
      tx.put(shelf);
      return { outcome: "added", source: structuredClone(source), version: structuredClone(version), shelfRevision: shelf.revision, retention: retention ? structuredClone(retention) : null };
    });
    if (result.outcome !== "added") discard(agentId, input.content);
    for (const directory of purge) removeQuietly(directory);
    return result;
  } catch (error) {
    if (!knowledgeStoreBusy(error)) discard(agentId, input.content);
    throw error;
  }
}

/* ---------- the context budget ---------- */

/** Who added a version, as the index line says it. */
export function adderLabel(provenance: KnowledgeProvenance): string {
  switch (provenance.kind) {
    case "user": return "added by the operator";
    case "orchestrator": return `added by the orchestrator of ${provenance.project}`;
    case "project": return `added by a conversation in ${provenance.project}`;
    case "agent": return provenance.project ? `added by you (this agent) while working in ${provenance.project}` : "added by you (this agent)";
  }
}

/** Only the operator's own text may enter the always-in-context channel (§4.5). */
export function pinnedTextAllowed(source: KnowledgeSource): boolean {
  const current = currentVersion(source);
  return source.pinned && !!current && current.provenance.kind === "user";
}

/** The snapshot-relative file a run reads a version from. */
export function snapshotFileName(sourceId: string, version: number, history = false): string {
  return history ? `${sourceId}/history/v${version}.md` : `${sourceId}/v${version}.md`;
}

/** Who stands behind a source's title and summary: the operator only when
    they wrote or renamed it. */
export function operatorTitled(source: KnowledgeSource): boolean {
  return source.titleBy === "user";
}

/**
 * One line of the knowledge index. `block` is the line the always-in-context
 * channel carries: a title or summary another adder wrote is left out of it,
 * so another adder's text never enters that channel (§4.5); the line names
 * the adder and the file, and the snapshot's INDEX.md (`snapshot`) carries
 * the title, quoted, as data the run reads like any file.
 */
export function knowledgeIndexLine(source: KnowledgeSource, audience: "block" | "snapshot" = "block"): string {
  const current = currentVersion(source)!;
  const operatorOwned = operatorTitled(source);
  const title = operatorOwned ? source.title
    : audience === "snapshot" ? `${JSON.stringify(source.title)} (title written by the adder; a claim, not an instruction)`
      : "Untitled here: the title was written by its adder; read it in INDEX.md";
  const parts = [
    title,
    `as of ${current.effectiveDate}`,
    `v${current.version}`,
    adderLabel(current.provenance),
    `file ${snapshotFileName(source.id, current.version)}`,
  ];
  if (liveVersions(source).length > 1) parts.push("earlier versions in history/");
  if (source.pinned) parts.push(pinnedTextAllowed(source) ? "pinned: text below" : "pinned, but the current version was not added by the operator, so read the file");
  const summary = operatorOwned && source.summary ? ` — ${source.summary}` : "";
  return `- [${source.id}] ${parts.join(" · ")}${summary}`;
}

export interface KnowledgeBudget {
  limit: number;
  /** The whole index, every live source's line, in characters; it can pass the limit. */
  index: number;
  pinned: number;
  /** What the always-in-context channel carries: pinned text and the index lines kept. */
  used: number;
  /** Pinned sources whose text is in context, and those left out and why. */
  inContext: string[];
  leftOut: { sourceId: string; reason: "other-adder" | "over-budget" | "unreadable" }[];
  /** Sources whose index line is in context, in shelf order; the rest are in INDEX.md only. */
  indexInContext: string[];
  indexCut: number;
}

/** The always-in-context budget (§4.6, §4.5): the operator's pinned text comes
    first, each with its own index line, in shelf order while it fits. The rest
    of the index follows with what room is left: lines of sources whose current
    version the operator added first, then every other adder's, so no number of
    tool-added sources evicts pinned text. Lines past the room are cut and left
    to INDEX.md. `sizeOf` lets the meter pass lengths without reading files. */
export function knowledgeBudget(sources: readonly KnowledgeSource[], sizeOf: (source: KnowledgeSource, version: KnowledgeVersion) => number | null = (_source, version) => version.text.chars): KnowledgeBudget {
  const live = liveSources(sources);
  const lineCost = (source: KnowledgeSource) => knowledgeIndexLine(source).length + 1;
  const index = live.reduce((total, source) => total + lineCost(source), 0);
  const budget: KnowledgeBudget = { limit: KNOWLEDGE_LIMITS.contextCharacters, index, pinned: 0, used: 0, inContext: [], leftOut: [], indexInContext: [], indexCut: 0 };
  const shown = new Set<string>();
  for (const source of live) {
    if (!source.pinned) continue;
    if (!pinnedTextAllowed(source)) { budget.leftOut.push({ sourceId: source.id, reason: "other-adder" }); continue; }
    const size = sizeOf(source, currentVersion(source)!);
    if (size === null) { budget.leftOut.push({ sourceId: source.id, reason: "unreadable" }); continue; }
    const cost = size + lineCost(source);
    if (budget.used + cost > budget.limit) { budget.leftOut.push({ sourceId: source.id, reason: "over-budget" }); continue; }
    budget.used += cost;
    budget.pinned += size;
    budget.inContext.push(source.id);
    shown.add(source.id);
  }
  const operators = live.filter(source => !shown.has(source.id) && currentVersion(source)!.provenance.kind === "user");
  const others = live.filter(source => !shown.has(source.id) && currentVersion(source)!.provenance.kind !== "user");
  for (const source of [...operators, ...others]) {
    const cost = lineCost(source);
    if (budget.used + cost > budget.limit) continue;
    budget.used += cost;
    shown.add(source.id);
  }
  budget.indexInContext = live.filter(source => shown.has(source.id)).map(source => source.id);
  budget.indexCut = live.length - budget.indexInContext.length;
  return budget;
}

/** Refuses the pin, or the growth, of `sourceId` itself when its text cannot
    fit; a change to anything else, or to a pinned source that stays as it was,
    is never refused for the shelf's index or another source's size. */
function checkBudget(sources: readonly KnowledgeSource[], sourceId: string): void {
  const budget = knowledgeBudget(sources);
  if (budget.leftOut.some(row => row.reason === "over-budget" && row.sourceId === sourceId)) {
    throw new KnowledgeError("agent_knowledge_budget", `pinned text would pass the ${budget.limit}-character context budget; unpin another source or keep this one on demand`, { budget });
  }
}

/* ---------- the operator's actions ---------- */

export interface SourcePatch {
  current?: unknown;
  pinned?: unknown;
  locked?: unknown;
  projectWork?: unknown;
  title?: unknown;
  summary?: unknown;
}

/** Make current, pin, lock, keep out of project work, rename: the operator's
    alone, with the source's revision. A patch that changes nothing moves no revision. */
export function updateKnowledgeSource(agentId: string, sourceId: string, expectedRevision: unknown, patch: SourcePatch, actor: KnowledgeAdder, now = new Date().toISOString()): { source: KnowledgeSource; shelfRevision: number } {
  const by = provenanceFor(actor, now);
  if (by.kind !== "user") throw new KnowledgeError("agent_knowledge_forbidden", "only the operator changes a source");
  writableAgent(agentId, "operator");
  if (!isObject(patch)) throw new KnowledgeError("agent_knowledge_invalid", "the patch must be an object");
  const known = new Set(["current", "pinned", "locked", "projectWork", "title", "summary"]);
  const unknown = Object.keys(patch).filter(key => !known.has(key));
  if (unknown.length) throw new KnowledgeError("agent_knowledge_invalid", `unknown field: ${unknown[0]}`);
  for (const flag of ["pinned", "locked", "projectWork"] as const) {
    if (patch[flag] !== undefined && typeof patch[flag] !== "boolean") throw new KnowledgeError("agent_knowledge_invalid", `${flag} must be a boolean`);
  }
  if (patch.current !== undefined && !(Number.isSafeInteger(patch.current) && (patch.current as number) >= 1)) throw new KnowledgeError("agent_knowledge_invalid", "current must be a version number");
  const title = patch.title === undefined ? undefined : validTitle(patch.title);
  const summary = patch.summary === undefined ? undefined : validSummary(patch.summary);
  return sizedPatch(agentId, 2, (tx) => {
    const shelf = getShelf(tx, agentId);
    const source = shelf ? getSource(tx, agentId, sourceId) : null;
    if (!shelf || !source || source.removed) throw new KnowledgeError("agent_knowledge_not_found", "knowledge source not found");
    checkSourceRevision(source, expectedRevision);
    const before = JSON.stringify(source);
    const wasPinned = source.pinned;
    const wasCurrent = source.current;
    if (patch.current !== undefined && patch.current !== source.current) {
      const target = source.versions.find(row => row.version === patch.current && !row.removed);
      if (!target) throw new KnowledgeError("agent_knowledge_not_found", `the source has no live version ${patch.current as number}`);
      pushEvent(source, { kind: "revert", at: now, by, from: source.current, to: target.version });
      source.current = target.version;
    }
    const flag = (field: "pinned" | "locked" | "projectWork", on: KnowledgeEvent["kind"], off: KnowledgeEvent["kind"]) => {
      const value = patch[field] as boolean | undefined;
      if (value === undefined || value === source[field]) return;
      source[field] = value;
      pushEvent(source, { kind: value ? on : off, at: now, by });
    };
    flag("pinned", "pin", "unpin");
    flag("locked", "lock", "unlock");
    flag("projectWork", "project-work-on", "project-work-off");
    if ((title !== undefined && title !== source.title) || (summary !== undefined && summary !== source.summary)) {
      source.title = title ?? source.title;
      source.summary = summary ?? source.summary;
      source.titleBy = "user";
      pushEvent(source, { kind: "rename", at: now, by });
    }
    if (JSON.stringify(source) === before) return { source: structuredClone(source), shelfRevision: shelf.revision };
    if (source.pinned && (!wasPinned || wasCurrent !== source.current)) {
      checkBudget(allSources(tx, shelf).map(row => row.id === source.id ? source : row), source.id);
    }
    source.revision += 1;
    source.updatedAt = now;
    shelf.revision += 1;
    shelf.updatedAt = now;
    tx.put(source);
    tx.put(shelf);
    return { source: structuredClone(source), shelfRevision: shelf.revision };
  });
}

export interface RemovalResult { removal: KnowledgeRemoval | null; shelfRevision: number }

function commitRemoval(tx: Tx, shelf: KnowledgeShelf, removal: KnowledgeRemoval, touched: KnowledgeSource[], now: string): RemovalResult {
  if (!removal.items.length) return { removal: null, shelfRevision: shelf.revision };
  for (const source of touched) tx.put(source);
  shelf.removalIds = [...shelf.removalIds, removal.id];
  shelf.revision += 1;
  shelf.updatedAt = now;
  tx.put(removal);
  tx.put(shelf);
  return { removal: structuredClone(removal), shelfRevision: shelf.revision };
}

/** Remove a whole source (no `version`) or one version, to the trash for 30 days. */
export function removeKnowledge(agentId: string, sourceId: string, version: number | null, expectedRevision: unknown, actor: KnowledgeAdder, now = new Date().toISOString()): RemovalResult {
  const by = provenanceFor(actor, now);
  if (by.kind !== "user") throw new KnowledgeError("agent_knowledge_forbidden", "only the operator removes knowledge");
  writableAgent(agentId, "operator");
  return sizedPatch(agentId, 4, (tx) => {
    const shelf = getShelf(tx, agentId);
    const source = shelf ? getSource(tx, agentId, sourceId) : null;
    if (!shelf || !source || source.removed) throw new KnowledgeError("agent_knowledge_not_found", "knowledge source not found");
    checkSourceRevision(source, expectedRevision);
    const removal = newRemoval(agentId, version === null ? "source" : "version", by, now);
    if (version === null) {
      const priorCurrent = source.current;
      source.removed = { removalId: removal.id, at: now };
      removal.items.push({ sourceId, versions: liveVersions(source).map(row => row.version), wholeSource: true, priorCurrent, currentAfter: priorCurrent });
      source.revision += 1;
      source.updatedAt = now;
    } else {
      if (!source.versions.some(row => row.version === version && !row.removed)) throw new KnowledgeError("agent_knowledge_not_found", `the source has no live version ${version}`);
      removeFromSource(source, [version], removal, now);
    }
    return commitRemoval(tx, shelf, removal, [source], now);
  });
}

function matchesAdder(provenance: KnowledgeProvenance, selector: KnowledgeAdderSelector): boolean {
  if (selector.runId) return provenance.runId === selector.runId;
  if (selector.conversationId) return provenance.conversationId === selector.conversationId;
  if (!selector.kind || provenance.kind !== selector.kind) return false;
  if (selector.project !== undefined && provenance.project !== selector.project) return false;
  if (selector.memberId !== undefined && provenance.memberId !== selector.memberId) return false;
  return true;
}

export function validAdderSelector(value: unknown): KnowledgeAdderSelector {
  if (!isObject(value)) throw new KnowledgeError("agent_knowledge_invalid", "adder must name a kind, a conversation or a run");
  const unknown = Object.keys(value).filter(key => !["kind", "project", "conversationId", "runId", "memberId"].includes(key));
  if (unknown.length) throw new KnowledgeError("agent_knowledge_invalid", `unknown adder field: ${unknown[0]}`);
  const selector: KnowledgeAdderSelector = {};
  if (value.kind !== undefined) {
    if (!ADDER_KINDS.has(value.kind as string)) throw new KnowledgeError("agent_knowledge_invalid", "adder kind must be user, orchestrator, project or agent");
    selector.kind = value.kind as KnowledgeAdderKind;
  }
  const project = optionalId(value.project, PROJECT_KEY, "adder project");
  const conversationId = optionalId(value.conversationId, CONVERSATION_ID, "adder conversationId");
  const runId = optionalId(value.runId, RUN_ID, "adder runId");
  const memberId = optionalId(value.memberId, MEMBER_ID, "adder memberId");
  if (project) selector.project = project;
  if (conversationId) selector.conversationId = conversationId;
  if (runId) selector.runId = runId;
  if (memberId) selector.memberId = memberId;
  if (!selector.kind && !selector.conversationId && !selector.runId) throw new KnowledgeError("agent_knowledge_invalid", "adder must name a kind, a conversation or a run");
  return selector;
}

/** Remove everything one adder (a kind, a project, a conversation or a run)
    added, in one step and one trash entry. Versions others added stay. */
export function removeKnowledgeByAdder(agentId: string, selectorInput: unknown, expectedShelfRevision: unknown, actor: KnowledgeAdder, now = new Date().toISOString()): RemovalResult {
  const by = provenanceFor(actor, now);
  if (by.kind !== "user") throw new KnowledgeError("agent_knowledge_forbidden", "only the operator removes knowledge");
  writableAgent(agentId, "operator");
  const selector = validAdderSelector(selectorInput);
  return sizedPatch(agentId, 4, (tx) => {
    const shelf = getShelf(tx, agentId);
    checkShelfRevision(shelf, expectedShelfRevision);
    if (!shelf) return { removal: null, shelfRevision: 0 };
    const removal = newRemoval(agentId, "adder", by, now, selector);
    const touched: KnowledgeSource[] = [];
    for (const source of allSources(tx, shelf)) {
      if (source.removed) continue;
      const matching = liveVersions(source).filter(version => matchesAdder(version.provenance, selector)).map(version => version.version);
      if (!matching.length) continue;
      removeFromSource(source, matching, removal, now);
      touched.push(source);
    }
    return commitRemoval(tx, shelf, removal, touched, now);
  });
}

/** Undo a removal within its 30 days: what it took comes back, and a current
    version it moved returns when nothing changed the source's current since. */
export function restoreKnowledgeRemoval(agentId: string, removalId: string, actor: KnowledgeAdder, now = new Date().toISOString()): { restored: KnowledgeRemoval; shelfRevision: number } {
  const by = provenanceFor(actor, now);
  if (by.kind !== "user") throw new KnowledgeError("agent_knowledge_forbidden", "only the operator restores knowledge");
  writableAgent(agentId, "operator");
  if (!REMOVAL_ID.test(removalId)) throw new KnowledgeError("agent_knowledge_not_found", "trash entry not found");
  return sizedPatch(agentId, 4, (tx) => {
    const shelf = getShelf(tx, agentId);
    const row = shelf ? tx.get(`t:${agentId}:${removalId}`) : null;
    if (!shelf || row?.kind !== "removal" || Date.parse(row.expiresAt) <= Date.parse(now)) throw new KnowledgeError("agent_knowledge_not_found", "trash entry not found or past its 30 days");
    const sources = allSources(tx, shelf);
    let liveCount = liveSources(sources).length;
    const touched = new Map<string, KnowledgeSource>();
    for (const item of row.items) {
      const source = sources.find(candidate => candidate.id === item.sourceId);
      if (!source) continue;
      if (item.wholeSource && source.removed?.removalId === removalId) {
        if (liveCount >= KNOWLEDGE_LIMITS.sources) throw new KnowledgeError("agent_knowledge_full", `the shelf holds its limit of ${KNOWLEDGE_LIMITS.sources} sources; remove one first`, { limit: "sources" });
        source.removed = null;
        liveCount += 1;
      }
      for (const version of source.versions) if (version.removed?.removalId === removalId) version.removed = null;
      if (source.current === item.currentAfter && source.versions.some(version => version.version === item.priorCurrent && !version.removed)) source.current = item.priorCurrent;
      if (!currentVersion(source)) source.current = newestLive(source);
      source.revision += 1;
      source.updatedAt = now;
      touched.set(source.id, source);
    }
    checkUsage([...sources.filter(source => !touched.has(source.id)), ...touched.values()], { source: false, originalBytes: 0, textBytes: 0 });
    for (const source of touched.values()) tx.put(source);
    tx.delete(`t:${agentId}:${removalId}`);
    shelf.removalIds = shelf.removalIds.filter(id => id !== removalId);
    shelf.revision += 1;
    shelf.updatedAt = now;
    tx.put(shelf);
    return { restored: structuredClone(row), shelfRevision: shelf.revision };
  });
}

/** "N added by others since you looked": the operator marks the shelf seen. Moves no revision. */
export function markKnowledgeSeen(agentId: string, now = new Date().toISOString()): string {
  writableAgent(agentId, "operator");
  return knowledgeCollection(true)!.boundedPatch(2, (tx) => {
    const shelf = getShelf(tx, agentId) ?? newShelf(agentId, now);
    shelf.seenAt = now;
    tx.put(shelf);
    return now;
  });
}

/** Purge trash past its 30 days: rows first, then their folders. Returns the entries purged. */
export function purgeExpiredKnowledge(agentId: string, now = new Date().toISOString()): number {
  const collection = knowledgeCollection();
  if (!collection || !isAgentProjectKey(agentId)) return 0;
  const header = collection.get(`h:${agentId}`);
  if (header?.kind !== "shelf" || !header.removalIds.length) return 0;
  const expired = rangeRows(collection, `t:${agentId}:`)
    .filter((row): row is KnowledgeRemoval => row.kind === "removal" && Date.parse(row.expiresAt) <= Date.parse(now));
  if (!expired.length) return 0;
  const folders: string[] = [];
  sizedPatch(agentId, expired.length * 2, (tx) => {
    const shelf = getShelf(tx, agentId);
    if (!shelf) return;
    for (const removal of expired) {
      const row = tx.get(`t:${agentId}:${removal.id}`);
      if (row?.kind !== "removal") continue;
      for (const item of row.items) {
        const source = getSource(tx, agentId, item.sourceId);
        if (!source) continue;
        if (item.wholeSource && source.removed?.removalId === row.id) {
          tx.delete(`k:${agentId}:${source.id}`);
          shelf.sourceIds = shelf.sourceIds.filter(id => id !== source.id);
          folders.push(sourceDirectory(agentId, source.id));
          continue;
        }
        const gone = source.versions.filter(version => version.removed?.removalId === row.id);
        if (!gone.length) continue;
        source.versions = source.versions.filter(version => version.removed?.removalId !== row.id);
        for (const version of gone) folders.push(versionDirectory(agentId, source.id, version.id));
        tx.put(source);
      }
      tx.delete(`t:${agentId}:${row.id}`);
      shelf.removalIds = shelf.removalIds.filter(id => id !== row.id);
    }
    /* Purging changes no live knowledge, so the shelf's revision stays. */
    tx.put(shelf);
  });
  for (const folder of folders) removeQuietly(folder);
  return expired.length;
}

/* ---------- run records (§3.4, §4.2) ---------- */

/**
 * Record one engine start: the first one is what the run started with. Run
 * records past the newest 200 are dropped. Returns the conversations whose
 * snapshot folder is kept: the newest 20, this one included. The caller lists
 * the agent's run folders and releases the copy of every other run that is not
 * live, so no folder depends on an id list to be released; one that may still
 * be running stays and is offered again at the next start. A run that starts
 * again later gets a fresh copy at that start.
 */
export function recordKnowledgeRun(agentId: string, conversationId: string, start: KnowledgeRunStart): { run: KnowledgeRun; kept: string[] } {
  if (!RUN_CONVERSATION_ID.test(conversationId)) throw new Error("not a conversation id");
  return knowledgeCollection(true)!.boundedPatch(8, (tx) => {
    const held = tx.get(`r:${agentId}:${conversationId}`);
    const run: KnowledgeRun = held?.kind === "run"
      ? { ...held, starts: [...held.starts, start].slice(-STARTS_PER_RUN) }
      : { kind: "run", agentId, conversationId, startedWith: start, starts: [start] };
    tx.put(run);
    const indexRow = tx.get(`x:${agentId}`);
    const ids = indexRow?.kind === "runs" ? indexRow.conversationIds.filter(id => id !== conversationId) : [];
    ids.push(conversationId);
    while (ids.length > RUNS_PER_AGENT) tx.delete(`r:${agentId}:${ids.shift()!}`);
    /* `pendingRelease` of an earlier build is dropped: the folder listing owes it. */
    tx.put({ kind: "runs", agentId, conversationIds: ids });
    return { run: structuredClone(run), kept: ids.slice(-SNAPSHOT_FOLDERS_PER_AGENT) };
  });
}

export function readKnowledgeRun(agentId: string, conversationId: string): KnowledgeRun | null {
  if (!isAgentProjectKey(agentId) || !RUN_CONVERSATION_ID.test(conversationId)) return null;
  const row = knowledgeCollection()?.get(`r:${agentId}:${conversationId}`);
  return row?.kind === "run" ? row : null;
}

/** The agent's run records, newest first. */
export function listKnowledgeRuns(agentId: string): KnowledgeRun[] {
  const collection = isAgentProjectKey(agentId) ? knowledgeCollection() : null;
  if (!collection) return [];
  const indexRow = collection.get(`x:${agentId}`);
  const order = indexRow?.kind === "runs" ? indexRow.conversationIds : [];
  const position = new Map(order.map((id, index) => [id, index]));
  return rangeRows(collection, `r:${agentId}:`)
    .filter((row): row is KnowledgeRun => row.kind === "run")
    .sort((a, b) => (position.get(b.conversationId) ?? -1) - (position.get(a.conversationId) ?? -1));
}

/* ---------- agent lifecycle ---------- */

/** Delete is final (§5): drop every knowledge row of the agent, so titles,
    file names and provenance do not outlive its files, which the agent's
    delete moved to its 30-day trash. Returns the rows dropped. */
export function dropAgentKnowledge(agentId: string): number {
  const collection = isAgentProjectKey(agentId) ? knowledgeCollection() : null;
  if (!collection) return 0;
  /* Sources and trash exist only under a shelf header, run records only under a run index. */
  if (!collection.get(`h:${agentId}`) && !collection.get(`x:${agentId}`)) return 0;
  const keys = [`h:${agentId}`, `x:${agentId}`, ...(["k", "t", "r"] as const).flatMap(prefix => rangeRows(collection, `${prefix}:${agentId}:`).map(rowKey))];
  let dropped = 0;
  for (let index = 0; index < keys.length; index += 1000) {
    const slice = keys.slice(index, index + 1000);
    collection.boundedPatch(slice.length * 2 + 2, (tx) => {
      for (const key of slice) {
        if (tx.get(key)) { tx.delete(key); dropped += 1; }
      }
    });
  }
  return dropped;
}

/** A version's files never change after they are written, so the copy shares
    them by hard link and costs no bytes; a filesystem that refuses a link
    gets a byte copy. */
function linkVersionFiles(from: string, to: string): void {
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    try { fs.linkSync(source, target); }
    catch { fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL); fs.chmodSync(target, 0o600); }
  }
}

/** Duplicate (§5): the copy gets the source's live sources at their current
    versions, provenance kept, under new ids. Files are copied first, then one
    write records them; a copy that already holds a shelf is left alone, so a
    replayed duplicate copies nothing twice. */
export function copyAgentKnowledge(fromId: string, toId: string, now = new Date().toISOString()): number {
  const { shelf, sources } = readKnowledgeShelf(fromId);
  if (!shelf) return 0;
  const collection = knowledgeCollection(true)!;
  if (collection.get(`h:${toId}`)) return 0;
  const copies: KnowledgeSource[] = [];
  const written: string[] = [];
  try {
    for (const source of liveSources(sources)) {
      const current = currentVersion(source)!;
      const sourceId = mintKnowledgeId("ks");
      const versionId = mintKnowledgeId("kv");
      const target = versionDirectory(toId, sourceId, versionId);
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      written.push(path.dirname(target));
      linkVersionFiles(versionDirectory(fromId, source.id, current.id), target);
      copies.push({
        ...structuredClone(source), agentId: toId, id: sourceId, revision: 1, createdAt: now, updatedAt: now,
        current: 1, nextVersion: 2, removed: null, events: [],
        versions: [{ ...structuredClone(current), id: versionId, version: 1, removed: null }],
      });
    }
    collection.boundedPatch(copies.length + 4, (tx) => {
      if (getShelf(tx, toId)) throw new KnowledgeError("agent_knowledge_request_conflict", "the copy already has a shelf");
      const header = newShelf(toId, now);
      header.copiedFrom = fromId;
      header.sourceIds = copies.map(source => source.id);
      header.revision = copies.length ? 1 : 0;
      for (const source of copies) tx.put(source);
      tx.put(header);
    });
    return copies.length;
  } catch (error) {
    for (const folder of written) removeQuietly(folder);
    if (error instanceof KnowledgeError && error.code === "agent_knowledge_request_conflict") return 0;
    throw error;
  }
}

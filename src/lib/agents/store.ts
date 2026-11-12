import fs from "node:fs";
import path from "node:path";

import { accountProjectBindings, bindAccountToProject } from "@/lib/accounts/projectBindings";
import { statePath } from "@/lib/configDir";
import {
  initializeStateCollections,
  SqliteStateCollection,
  stateCollectionsInitialized,
  type StateBoundedTransaction,
} from "@/lib/state/sqliteStateStore";

import {
  AGENT_NAME_MAX,
  applyAgentPatch,
  defaultAgentDefinition,
  foldAgentName,
  isAgentDefinition,
  type AgentDefinition,
  type AgentEngine,
} from "./definition";
import { AGENT_HOME_DIRECTORY, AGENTS_DIRECTORY, isAgentProjectKey, mintAgentId } from "./key";
import { copyAgentKnowledge, dropAgentKnowledge } from "./knowledgeStore";

/**
 * The `agents` collection (docs/design/agents-entity.md §3.2, §4.8).
 *
 * One collection in state.sqlite, through the same SqliteStateCollection role
 * memory uses, so agents inherit the state store's transactions, integrity
 * checks and backups and add no SQL. It is created on first write, never at
 * startup. Rows:
 *
 * - `a:<id>`  the agent: its current definition, revision, lifecycle and main
 *   chat, with the earlier definitions it replaced (so Restore works);
 * - `n:<folded name>`  the name's owner, so "unique ignoring case" holds inside
 *   one transaction instead of a racy scan;
 * - `q:<clientRequestId>`  which agent a create or duplicate request made, so
 *   a replay answers the same agent instead of making a second one.
 *
 * Only the Viewer writes here. Files live beside it under `<state>/agents/`.
 */

export type AgentState = "active" | "archived" | "deleted";

export interface AgentRevisionEntry {
  revision: number;
  savedAt: string;
  definition: AgentDefinition;
}

export interface AgentRecord {
  kind: "agent";
  id: string;
  /** The concurrency token every write that expects a revision checks. It
      moves when the definition or the lifecycle changes, never when the main
      chat pointer does, so an edit form opened before the first message can
      still save. */
  revision: number;
  /** The definition revision (§3.2, §3.4): moves only when the definition
      changes. History is keyed by it, the agent block names it, and Restore
      takes it. */
  definitionRevision: number;
  state: AgentState;
  definition: AgentDefinition;
  createdAt: string;
  updatedAt: string;
  /** The team member id on a team install; null for the operator. */
  createdBy: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
  /** The current main chat; earlier chats stay linked (Start fresh). */
  mainConversationId: string | null;
  previousConversationIds: string[];
  /** Earlier definitions, oldest first, each with the definition revision it held. */
  history: AgentRevisionEntry[];
  duplicatedFrom: string | null;
  /** Where Delete moved the agent's files, and when they are removed. */
  trash: { path: string; expiresAt: string } | null;
}

interface AgentNameRow { kind: "name"; folded: string; id: string }
interface AgentRequestRow { kind: "request"; clientRequestId: string; id: string; at: string }
type AgentRow = AgentRecord | AgentNameRow | AgentRequestRow;

export const AGENT_HISTORY_LIMIT = 50;
export const AGENT_PREVIOUS_CHATS_LIMIT = 200;
export const AGENT_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const AGENTS_COLLECTION = "agents";
const COLLECTION = AGENTS_COLLECTION;
export const DELETED_AGENT_LABEL = "Deleted agent";

export type AgentStoreErrorCode =
  | "agent_not_found" | "agent_revision_conflict" | "agent_name_taken" | "agent_invalid"
  | "agent_archived" | "agent_not_archived" | "agent_confirm_mismatch" | "agent_request_conflict";

export class AgentStoreError extends Error {
  constructor(readonly code: AgentStoreErrorCode, message: string, readonly current: AgentRecord | null = null) {
    super(message);
    this.name = "AgentStoreError";
  }
}

const rowKey = (row: AgentRow): string => row.kind === "agent" ? `a:${row.id}` : row.kind === "name" ? `n:${row.folded}` : `q:${row.clientRequestId}`;

function decode(value: unknown): AgentRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.kind === "name") return typeof row.folded === "string" && typeof row.id === "string" && isAgentProjectKey(row.id) ? value as AgentNameRow : null;
  if (row.kind === "request") return typeof row.clientRequestId === "string" && typeof row.id === "string" && isAgentProjectKey(row.id) ? value as AgentRequestRow : null;
  if (row.kind !== "agent") return null;
  const valid = typeof row.id === "string" && isAgentProjectKey(row.id)
    && Number.isSafeInteger(row.revision) && (row.revision as number) >= 1
    && Number.isSafeInteger(row.definitionRevision) && (row.definitionRevision as number) >= 1
    && (row.state === "active" || row.state === "archived" || row.state === "deleted")
    && isAgentDefinition(row.definition)
    && typeof row.createdAt === "string" && typeof row.updatedAt === "string"
    && Array.isArray(row.history) && row.history.every(entry => entry && typeof entry === "object"
      && Number.isSafeInteger((entry as AgentRevisionEntry).revision) && isAgentDefinition((entry as AgentRevisionEntry).definition))
    && Array.isArray(row.previousConversationIds) && row.previousConversationIds.every(id => typeof id === "string");
  return valid ? value as AgentRecord : null;
}

const seed = { collection: COLLECTION, schemaVersion: 1, migrationId: "agents-v1", key: rowKey, loadRecords: (): AgentRow[] => [] };
const collections = new Map<string, SqliteStateCollection<AgentRow>>();

function agentCollection(create = false): SqliteStateCollection<AgentRow> | null {
  const file = statePath("state.sqlite");
  const held = collections.get(file);
  if (held) return held;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<AgentRow>(file, {
    collection: COLLECTION, schemaVersion: 1, busyMessage: "agents state is busy",
    key: rowKey, decode, clone: structuredClone, strictDecode: true,
  });
  collections.set(file, opened);
  return opened;
}

/** Close every opened collection, so a test can remove its state directory. */
export function closeAgentStoreForTests(): void {
  labelCache = null;
  labelsUnreadable = false;
  for (const collection of collections.values()) collection.close();
  collections.clear();
}

function agentRow(tx: StateBoundedTransaction<AgentRow>, id: string): AgentRecord | null {
  const row = tx.get(`a:${id}`);
  return row?.kind === "agent" ? row : null;
}

/** The record or a refusal; a deleted agent is gone for every write. */
function liveAgent(tx: StateBoundedTransaction<AgentRow>, id: string): AgentRecord {
  const agent = isAgentProjectKey(id) ? agentRow(tx, id) : null;
  if (!agent || agent.state === "deleted") throw new AgentStoreError("agent_not_found", "agent not found");
  return agent;
}

function checkRevision(agent: AgentRecord, expectedRevision: unknown): void {
  if (!Number.isSafeInteger(expectedRevision)) throw new AgentStoreError("agent_invalid", "expectedRevision must be the agent's current revision (an integer)");
  if (agent.revision !== expectedRevision) {
    throw new AgentStoreError("agent_revision_conflict", `the agent changed since revision ${expectedRevision as number}; its current revision is ${agent.revision}`, structuredClone(agent));
  }
}

/** Claim a name for `id` inside the transaction; refuses a name another live agent holds. */
function claimName(tx: StateBoundedTransaction<AgentRow>, name: string, id: string): void {
  const folded = foldAgentName(name);
  const held = tx.get(`n:${folded}`);
  if (held?.kind === "name" && held.id !== id) {
    const owner = agentRow(tx, held.id);
    if (owner && owner.state !== "deleted") throw new AgentStoreError("agent_name_taken", `another agent is already named "${owner.definition.name}"`);
  }
  tx.put({ kind: "name", folded, id });
}

function releaseName(tx: StateBoundedTransaction<AgentRow>, name: string, id: string): void {
  const folded = foldAgentName(name);
  const held = tx.get(`n:${folded}`);
  if (held?.kind === "name" && held.id === id) tx.delete(`n:${folded}`);
}

function withHistory(agent: AgentRecord, savedAt: string): AgentRevisionEntry[] {
  return [...agent.history, { revision: agent.definitionRevision, savedAt, definition: structuredClone(agent.definition) }].slice(-AGENT_HISTORY_LIMIT);
}

function validClientRequestId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{8,128}$/.test(value)) throw new AgentStoreError("agent_invalid", "clientRequestId must be 8–128 URL-safe characters");
  return value;
}

/** A replayed request answers the agent it made the first time. */
function replayed(tx: StateBoundedTransaction<AgentRow>, clientRequestId: string | null, kind: string): AgentRecord | null {
  if (!clientRequestId) return null;
  const held = tx.get(`q:${clientRequestId}`);
  if (held?.kind !== "request") return null;
  const agent = agentRow(tx, held.id);
  if (!agent) throw new AgentStoreError("agent_request_conflict", `clientRequestId was already used for a ${kind} whose agent is gone`);
  return agent;
}

export interface CreateAgentInput {
  fields: unknown;
  /** The base role's runtime row, or the New-conversation defaults. */
  runtime?: { engine: AgentEngine; model: string; effort: string | null } | null;
  createdBy?: string | null;
  clientRequestId?: unknown;
  now?: string;
  mintId?: () => string;
}

export function createAgent(input: CreateAgentInput): { agent: AgentRecord; created: boolean } {
  const fields = input.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new AgentStoreError("agent_invalid", "agent fields must be an object");
  const name = (fields as Record<string, unknown>).name;
  if (typeof name !== "string" || !name.trim()) throw new AgentStoreError("agent_invalid", "name is required");
  const clientRequestId = validClientRequestId(input.clientRequestId);
  const now = input.now ?? new Date().toISOString();
  const id = (input.mintId ?? mintAgentId)();
  if (!isAgentProjectKey(id)) throw new Error("minted agent id has the wrong shape");
  const patched = applyAgentPatch(defaultAgentDefinition(id, name, input.runtime ?? null), fields);
  if (!patched.ok) throw new AgentStoreError("agent_invalid", patched.error);
  /* §3.2: the avatar defaults to the role costume when a base role is named
     and the operator chose none; a chosen avatar, a monogram included, stays. */
  const definition = patched.value.baseRole && !("avatar" in (fields as Record<string, unknown>))
    ? { ...patched, value: { ...patched.value, avatar: { kind: "costume" as const, role: patched.value.baseRole } } }
    : patched;
  return agentCollection(true)!.boundedPatch(8, (tx) => {
    const prior = replayed(tx, clientRequestId, "create");
    if (prior) return { agent: structuredClone(prior), created: false };
    if (agentRow(tx, id)) throw new Error("agent id collision");
    claimName(tx, definition.value.name, id);
    const agent: AgentRecord = {
      kind: "agent", id, revision: 1, definitionRevision: 1, state: "active", definition: definition.value,
      createdAt: now, updatedAt: now, createdBy: input.createdBy ?? null,
      archivedAt: null, deletedAt: null, mainConversationId: null, previousConversationIds: [],
      history: [], duplicatedFrom: null, trash: null,
    };
    tx.put(agent);
    if (clientRequestId) tx.put({ kind: "request", clientRequestId, id, at: now });
    return { agent: structuredClone(agent), created: true };
  });
}

export function getAgent(id: string): AgentRecord | null {
  if (!isAgentProjectKey(id)) return null;
  const row = agentCollection()?.get(`a:${id}`);
  return row?.kind === "agent" ? structuredClone(row) : null;
}

/** Live agents (active, and archived when asked), ordered by name, then id. */
export function listAgents(options: { includeArchived?: boolean } = {}): AgentRecord[] {
  const rows = agentCollection()?.snapshot() ?? [];
  return rows
    .filter((row): row is AgentRecord => row.kind === "agent" && (row.state === "active" || (options.includeArchived === true && row.state === "archived")))
    .map(row => structuredClone(row))
    .sort((a, b) => foldAgentName(a.definition.name).localeCompare(foldAgentName(b.definition.name)) || a.id.localeCompare(b.id));
}

/** Edit with a revision check. A patch that changes nothing changes no revision. */
export function updateAgent(id: string, expectedRevision: unknown, patch: unknown, now = new Date().toISOString()): AgentRecord {
  return agentCollection(true)!.boundedPatch(8, (tx) => {
    const agent = liveAgent(tx, id);
    checkRevision(agent, expectedRevision);
    const next = applyAgentPatch(agent.definition, patch);
    if (!next.ok) throw new AgentStoreError("agent_invalid", next.error);
    if (JSON.stringify(next.value) === JSON.stringify(agent.definition)) return structuredClone(agent);
    if (foldAgentName(next.value.name) !== foldAgentName(agent.definition.name)) {
      claimName(tx, next.value.name, id);
      releaseName(tx, agent.definition.name, id);
    } else if (next.value.name !== agent.definition.name) claimName(tx, next.value.name, id);
    const updated: AgentRecord = { ...agent, definition: next.value, history: withHistory(agent, now), revision: agent.revision + 1, definitionRevision: agent.definitionRevision + 1, updatedAt: now };
    tx.put(updated);
    return structuredClone(updated);
  });
}

/** Put back the definition an earlier revision held, as a new revision. */
export function restoreAgentRevision(id: string, expectedRevision: unknown, revision: unknown, now = new Date().toISOString()): AgentRecord {
  if (!Number.isSafeInteger(revision)) throw new AgentStoreError("agent_invalid", "revision must be an integer");
  const entry = getAgent(id)?.history.find(row => row.revision === revision);
  if (!entry) throw new AgentStoreError("agent_not_found", `the agent has no kept revision ${revision as number}`);
  return updateAgent(id, expectedRevision, entry.definition, now);
}

function setState(id: string, expectedRevision: unknown, from: AgentState, to: AgentState, now: string): AgentRecord {
  return agentCollection(true)!.boundedPatch(4, (tx) => {
    const agent = liveAgent(tx, id);
    checkRevision(agent, expectedRevision);
    if (agent.state !== from) {
      throw new AgentStoreError(from === "active" ? "agent_archived" : "agent_not_archived",
        from === "active" ? `${agent.definition.name} is archived` : `${agent.definition.name} is not archived`, structuredClone(agent));
    }
    const updated: AgentRecord = { ...agent, state: to, archivedAt: to === "archived" ? now : null, revision: agent.revision + 1, updatedAt: now };
    tx.put(updated);
    return structuredClone(updated);
  });
}

export function archiveAgent(id: string, expectedRevision: unknown, now = new Date().toISOString()): AgentRecord {
  return setState(id, expectedRevision, "active", "archived", now);
}

export function restoreAgent(id: string, expectedRevision: unknown, now = new Date().toISOString()): AgentRecord {
  return setState(id, expectedRevision, "archived", "active", now);
}

/** A name for a copy: " (copy)", then " (copy 2)", … within the 40-character cap. */
function copyName(tx: StateBoundedTransaction<AgentRow>, name: string): string {
  for (let n = 1; n < 1000; n += 1) {
    const suffix = n === 1 ? " (copy)" : ` (copy ${n})`;
    const base = [...name].slice(0, AGENT_NAME_MAX - suffix.length).join("").trimEnd();
    const candidate = `${base}${suffix}`;
    const held = tx.get(`n:${foldAgentName(candidate)}`);
    const owner = held?.kind === "name" ? agentRow(tx, held.id) : null;
    if (!owner || owner.state === "deleted") return candidate;
  }
  throw new AgentStoreError("agent_name_taken", "no free name for the copy");
}

/** Copy the definition under a new id, with the knowledge shelf's live
    sources at their current versions, provenance kept (§5). Memory and
    history are not copied. */
export function duplicateAgent(id: string, input: { createdBy?: string | null; clientRequestId?: unknown; now?: string; mintId?: () => string } = {}): { agent: AgentRecord; created: boolean } {
  const clientRequestId = validClientRequestId(input.clientRequestId);
  const now = input.now ?? new Date().toISOString();
  const copyId = (input.mintId ?? mintAgentId)();
  if (!isAgentProjectKey(copyId)) throw new Error("minted agent id has the wrong shape");
  const result = agentCollection(true)!.boundedPatch(1100, (tx) => {
    const prior = replayed(tx, clientRequestId, "duplicate");
    if (prior) return { agent: structuredClone(prior), created: false };
    const source = liveAgent(tx, id);
    if (agentRow(tx, copyId)) throw new Error("agent id collision");
    const name = copyName(tx, source.definition.name);
    claimName(tx, name, copyId);
    const agent: AgentRecord = {
      kind: "agent", id: copyId, revision: 1, definitionRevision: 1, state: "active",
      definition: { ...structuredClone(source.definition), name },
      createdAt: now, updatedAt: now, createdBy: input.createdBy ?? null,
      archivedAt: null, deletedAt: null, mainConversationId: null, previousConversationIds: [],
      history: [], duplicatedFrom: source.id, trash: null,
    };
    tx.put(agent);
    if (clientRequestId) tx.put({ kind: "request", clientRequestId, id: copyId, at: now });
    return { agent: structuredClone(agent), created: true };
  });
  copyAccountBindings(result.agent, now);
  /* Idempotent: a copy that already holds a shelf is left alone, so a
     replayed duplicate finishes a copy whose first attempt stopped here. */
  if (result.agent.duplicatedFrom) copyAgentKnowledge(result.agent.duplicatedFrom, result.agent.id, now);
  return result;
}

/** An unbound key is unrestricted, so a copy of a fenced agent carries its
    source's account bindings (engine, account, fallback) or it would widen the
    fence. Idempotent, so a replayed duplicate repairs a copy whose first
    attempt stopped before this ran. When the bindings cannot be copied the
    copy is archived — an archived agent starts no chat — and the error
    surfaces. */
function copyAccountBindings(copy: AgentRecord, now: string): void {
  if (!copy.duplicatedFrom) return;
  try {
    for (const binding of accountProjectBindings().filter((row) => row.project === copy.duplicatedFrom)) {
      const bound = bindAccountToProject(binding.engine, binding.accountId, copy.id, () => now, binding.fallback === true);
      if (!bound.ok) throw new Error(`the source's account binding could not be copied: ${bound.message}`);
    }
  } catch (error) {
    if (copy.state === "active") {
      try { archiveAgent(copy.id, copy.revision, now); } catch { /* A changed copy is no longer the one this call made. */ }
    }
    throw error;
  }
}

/** `<state>/agents/<id>`: the agent's own folder. */
export function agentDirectory(id: string): string {
  if (!isAgentProjectKey(id)) throw new Error("not an agent id");
  return statePath(AGENTS_DIRECTORY, id);
}

/** `<state>/agents/<id>/home`, the cwd of the agent's Chat runs. */
export function agentHomeDirectory(id: string): string {
  return path.join(agentDirectory(id), AGENT_HOME_DIRECTORY);
}

function trashDirectory(): string {
  return statePath(AGENTS_DIRECTORY, ".trash");
}

/** Create the home (0700, §8) for a launch; never for a deleted agent. */
export function ensureAgentHome(id: string): string {
  const home = agentHomeDirectory(id);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

/**
 * Delete permanently: only an archived agent, and only when the operator typed
 * its name. Its files move to the trash for 30 days; the record stays as a
 * tombstone so its runs keep grouping under its key, labelled "deleted agent".
 * The move happens first and is undone if the record cannot be written.
 */
export function deleteAgent(id: string, expectedRevision: unknown, confirmName: unknown, now = new Date().toISOString()): AgentRecord {
  const current = getAgent(id);
  if (!current || current.state === "deleted") throw new AgentStoreError("agent_not_found", "agent not found");
  if (typeof confirmName !== "string" || foldAgentName(confirmName) !== foldAgentName(current.definition.name)) {
    throw new AgentStoreError("agent_confirm_mismatch", "type the agent's name to delete it");
  }
  const source = agentDirectory(id);
  const target = path.join(trashDirectory(), `${id}-${now.replace(/[^0-9A-Za-z]/g, "")}`);
  let moved = false;
  if (current.state === "archived" && current.revision === expectedRevision && fs.existsSync(source)) {
    fs.mkdirSync(trashDirectory(), { recursive: true, mode: 0o700 });
    fs.renameSync(source, target);
    moved = true;
  }
  try {
    const deleted = agentCollection(true)!.boundedPatch(4, (tx) => {
      const agent = liveAgent(tx, id);
      checkRevision(agent, expectedRevision);
      if (agent.state !== "archived") throw new AgentStoreError("agent_not_archived", "archive the agent before deleting it", structuredClone(agent));
      releaseName(tx, agent.definition.name, id);
      /* Delete is final (§5 has no undelete): the record keeps only what
         grouping, the label and the chat links need. The definition collapses
         to a stub that names nothing and the earlier definitions go, so the
         agent's private text does not outlive its files. */
      const stub = defaultAgentDefinition(id, DELETED_AGENT_LABEL, null);
      stub.instructions = "";
      const updated: AgentRecord = {
        ...agent, state: "deleted", deletedAt: now, revision: agent.revision + 1, updatedAt: now,
        definition: stub, history: [],
        trash: moved ? { path: target, expiresAt: new Date(Date.parse(now) + AGENT_TRASH_RETENTION_MS).toISOString() } : null,
      };
      tx.put(updated);
      return structuredClone(updated);
    });
    /* The shelf's rows name titles, file names and callers: they go with the
       definition. A failure here is retried by every trash purge. */
    try { dropAgentKnowledge(id); }
    catch (error) { console.warn(`[agents] knowledge rows of a deleted agent kept until the next purge (${errorClass(error)})`); }
    try { purgeExpiredAgentTrash(now); }
    catch (error) { console.warn(`[agents] trash purge deferred to the next write (${errorClass(error)})`); }
    return deleted;
  } catch (error) {
    if (moved) {
      try { fs.renameSync(target, source); }
      catch (restoreError) {
        /* The files stay in the trash while the record still names the live
           folder. Say so, with both causes; the purge sweeps such a folder once
           it is older than the retention. */
        console.error(`[agents] delete aborted (${errorClass(error)}) and its files could not be moved back (${errorClass(restoreError)}); they stay in agents/.trash/${path.basename(target)}`);
      }
    }
    throw error;
  }
}

/** The cause class only: store and filesystem messages can carry private paths. */
export function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** `<id>-<the delete's own time>`; the age of an orphan is read from its name,
    since a rename keeps the folder's old modification time. */
const TRASH_FOLDER = /^agent-[0-9a-f]{32}-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;

/** Remove trashed files past their 30 days. Only paths inside the agents'
    trash are ever removed, whatever a record says. A trash folder no deleted
    record names (a delete whose move-back failed) goes once its own age passes
    the same 30 days. Returns the number of folders removed. */
export function purgeExpiredAgentTrash(now = new Date().toISOString()): number {
  const held = agentCollection();
  if (!held) return 0;
  const root = trashDirectory();
  const expired = held.snapshot().filter((row): row is AgentRecord => row.kind === "agent" && row.state === "deleted"
    && !!row.trash && Date.parse(row.trash.expiresAt) <= Date.parse(now));
  /* A delete whose knowledge rows could not be dropped is retried here; one
     agent's failure leaves the others and the file purge to go on. */
  for (const row of held.snapshot()) {
    if (row.kind !== "agent" || row.state !== "deleted") continue;
    try { dropAgentKnowledge(row.id); }
    catch (error) { console.warn(`[agents] knowledge rows of a deleted agent kept until the next purge (${errorClass(error)})`); }
  }
  let removed = 0;
  for (const agent of expired) {
    const target = path.resolve(agent.trash!.path);
    if (path.dirname(target) !== path.resolve(root) || !path.basename(target).startsWith(`${agent.id}-`)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    held.boundedPatch(2, (tx) => {
      const row = agentRow(tx, agent.id);
      if (row?.state === "deleted" && row.trash?.path === agent.trash!.path) tx.put({ ...row, trash: null });
    });
    removed += 1;
  }
  return removed + purgeOrphanedTrash(held.snapshot(), root, now);
}

function purgeOrphanedTrash(rows: AgentRow[], root: string, now: string): number {
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return 0; }
  const named = new Set(rows.flatMap(row => row.kind === "agent" && row.state === "deleted" && row.trash ? [path.resolve(row.trash.path)] : []));
  let removed = 0;
  for (const name of names) {
    const target = path.join(path.resolve(root), name);
    const stamp = TRASH_FOLDER.exec(name);
    if (!stamp || named.has(target)) continue;
    const trashedAt = Date.parse(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}.${stamp[7]}Z`);
    if (!Number.isFinite(trashedAt) || Date.parse(now) - trashedAt < AGENT_TRASH_RETENTION_MS) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) { console.warn(`[agents] orphaned trash folder not removed (${errorClass(error)})`); }
  }
  return removed;
}

/** Record the agent's main chat. `fresh` keeps the one it replaces linked.
    The chat pointer is not part of the definition or the lifecycle, so it
    moves neither revision. */
export function recordAgentMainConversation(id: string, conversationId: string, now = new Date().toISOString()): AgentRecord {
  return agentCollection(true)!.boundedPatch(4, (tx) => {
    const agent = liveAgent(tx, id);
    if (agent.mainConversationId === conversationId) return structuredClone(agent);
    const previous = agent.mainConversationId
      ? [...agent.previousConversationIds.filter(row => row !== agent.mainConversationId), agent.mainConversationId].slice(-AGENT_PREVIOUS_CHATS_LIMIT)
      : agent.previousConversationIds;
    const updated: AgentRecord = { ...agent, mainConversationId: conversationId, previousConversationIds: previous, updatedAt: now };
    tx.put(updated);
    return structuredClone(updated);
  });
}

const UNKNOWN_AGENT_LABEL = "Agent";

/** Id → label for every agent the store holds, memoized by the collection's
    revision. Built from the shared read cache without cloning, so a record
    with a long history costs nothing beyond one pass over the rows, and a
    projection that labels many files reads the collection once. */
let labelCache: { signature: string; labels: ReadonlyMap<string, string> } | null = null;
/** Set while the last read failed, so one outage logs once, not once per request. */
let labelsUnreadable = false;

export function agentLabels(): ReadonlyMap<string, string> {
  try {
    const held = agentCollection();
    if (!held) return new Map();
    const signature = held.signature();
    if (labelCache?.signature === signature) { labelsUnreadable = false; return labelCache.labels; }
    const labels = new Map<string, string>();
    for (const row of held.loadReadonly()) {
      if (row.kind === "agent") labels.set(row.id, row.state === "deleted" ? DELETED_AGENT_LABEL : row.definition.name);
    }
    labelCache = { signature, labels };
    labelsUnreadable = false;
    return labels;
  } catch (error) {
    /* Grouping must not fail because the store is unreadable, but every agent
       conversation now reads "Agent": say why once, by cause class only. */
    if (!labelsUnreadable) {
      labelsUnreadable = true;
      console.warn(`[agents] agent labels unavailable (${errorClass(error)}); conversations are labelled "${UNKNOWN_AGENT_LABEL}"`);
    }
    return new Map();
  }
}

/** The label a run of this agent groups under: its name, or "Deleted agent".
    Pass `labels` to share one collection read across many lookups. */
export function agentDisplayName(id: string, labels: ReadonlyMap<string, string> = agentLabels()): string {
  return labels.get(id) ?? UNKNOWN_AGENT_LABEL;
}

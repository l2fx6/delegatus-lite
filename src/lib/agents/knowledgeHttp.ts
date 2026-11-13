import fs from "node:fs";

import { NextResponse, type NextRequest } from "next/server";

import { waitForStateLock } from "@/lib/state/lockWait";

import { agentStoreFailure, agentView, json, readBody, writeGate } from "./http";
import { prepareFileContent, prepareTextContent, type ExtractionRuntime } from "./knowledgeIntake";
import { KNOWLEDGE_FILE_TYPES, KNOWLEDGE_LIMITS } from "./knowledgeLimits";
import {
  addKnowledgeSource,
  addKnowledgeVersion,
  currentVersion,
  discardPreparedContent,
  errorClass,
  KnowledgeError,
  knowledgeBudget,
  knowledgeFeedQuota,
  knowledgeUsage,
  listKnowledgeRuns,
  markKnowledgeSeen,
  purgeExpiredKnowledge,
  readKnowledgeShelf,
  removeKnowledge,
  removeKnowledgeByAdder,
  restoreKnowledgeRemoval,
  updateKnowledgeSource,
  validEffectiveDate,
  validSummary,
  validTitle,
  versionOriginalPath,
  versionTextPath,
  type KnowledgeAddResult,
  type KnowledgeAdder,
  type KnowledgeErrorCode,
  type KnowledgeRemoval,
  type KnowledgeShelfView,
  type KnowledgeSource,
  type PreparedKnowledgeContent,
} from "./knowledgeStore";
import { AgentStoreError, getAgent, updateAgent, type AgentRecord } from "./store";

/**
 * `/api/agents/<id>/knowledge…` (docs/design/agents-entity.md §4, §5): the
 * API the Knowledge tab calls. Every write here is the operator's (or the
 * owner's on a team install): the routes are owner-only at the gate, and an
 * agent session is refused by `writeGate` whatever its capability. The
 * provenance of an addition is built here from that gate, never from the
 * body, so a request cannot claim another adder. Tool additions on behalf of
 * an orchestrator, a project or the agent itself arrive through the store API
 * from the MCP side (lane 1d).
 */

const STATUS: Record<KnowledgeErrorCode, number> = {
  agent_not_found: 404,
  agent_archived: 409,
  agent_knowledge_not_found: 404,
  agent_knowledge_revision_conflict: 409,
  agent_knowledge_invalid: 400,
  agent_knowledge_too_large: 413,
  agent_knowledge_full: 409,
  agent_knowledge_unsupported_type: 415,
  agent_knowledge_credential: 422,
  agent_knowledge_extraction_failed: 422,
  agent_knowledge_budget: 409,
  agent_feed_quota: 429,
  agent_feed_closed: 403,
  agent_knowledge_locked: 403,
  agent_knowledge_request_conflict: 409,
  agent_knowledge_forbidden: 403,
};

/** Multipart framing on top of the 25 MiB file: a larger body is refused before it is read. */
const MULTIPART_SLACK_BYTES = 1024 * 1024;
/** A JSON text addition: the 1 MB text, JSON-escaped, and its fields. */
const JSON_BODY_BYTES = 8 * KNOWLEDGE_LIMITS.textBytesPerAddition;

function knowledgeFailure(error: unknown): NextResponse {
  if (error instanceof KnowledgeError) {
    return json({ error: error.message, code: error.code, ...error.detail }, STATUS[error.code]);
  }
  if (error instanceof AgentStoreError) return agentStoreFailure(error);
  throw error;
}

/** Run a store operation under the state lock; a refusal is an answer, not a lock failure. */
async function locked<T>(site: string, operation: () => T): Promise<T> {
  const outcome = await waitForStateLock(site, (): { value: T } | { refusal: KnowledgeError | AgentStoreError } => {
    try { return { value: operation() }; }
    catch (error) {
      if (error instanceof KnowledgeError || error instanceof AgentStoreError) return { refusal: error };
      throw error;
    }
  });
  if ("refusal" in outcome) throw outcome.refusal;
  return outcome.value;
}

/** Trash past its 30 days goes at the next write, as at every run start;
    housekeeping never fails the write that triggered it. */
async function purgeTrash(id: string, now?: string): Promise<void> {
  try { await waitForStateLock("agents.knowledge.purge", () => purgeExpiredKnowledge(id, now)); }
  catch (error) { console.warn(`[agents] knowledge trash purge deferred to the next write (${errorClass(error)})`); }
}

function liveAgent(id: string): AgentRecord {
  const agent = getAgent(id);
  if (!agent || agent.state === "deleted") throw new KnowledgeError("agent_not_found", "agent not found");
  return agent;
}

/* ---------- views ---------- */

function sourceView(source: KnowledgeSource, inContext: ReadonlySet<string>) {
  return {
    id: source.id,
    kind: source.sourceKind,
    title: source.title,
    summary: source.summary,
    revision: source.revision,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    addedBy: source.addedBy,
    titleBy: source.titleBy,
    current: source.current,
    pinned: source.pinned,
    inContext: inContext.has(source.id),
    locked: source.locked,
    projectWork: source.projectWork,
    removed: source.removed,
    versions: source.versions.map(version => ({
      version: version.version,
      id: version.id,
      current: version.version === source.current && !version.removed,
      effectiveDate: version.effectiveDate,
      sha256: version.sha256,
      provenance: version.provenance,
      original: version.original,
      text: version.text,
      extraction: version.extraction,
      scan: version.scan,
      removed: version.removed,
    })),
    events: source.events,
  };
}

function removalView(removal: KnowledgeRemoval) {
  return {
    id: removal.id, at: removal.at, expiresAt: removal.expiresAt, reason: removal.reason,
    by: removal.by, adder: removal.adder, items: removal.items,
  };
}

/** A trash entry as the tab lists it: each item also names its source, because a source removed whole is no longer among the live ones the view carries. */
function trashView(removal: KnowledgeRemoval, sources: readonly KnowledgeSource[]) {
  const titles = new Map(sources.map(source => [source.id, source.title]));
  const view = removalView(removal);
  return { ...view, items: view.items.map(item => ({ ...item, title: titles.get(item.sourceId) ?? null })) };
}

/** The shelf as the Knowledge tab reads it: live sources with every version
    and its provenance, the trash, the budget meter, usage and the limits. */
export function shelfView(agent: AgentRecord, view: KnowledgeShelfView, now = new Date().toISOString()) {
  const live = view.sources.filter(source => !source.removed);
  const budget = knowledgeBudget(live);
  const inContext = new Set(budget.inContext);
  const seenAt = view.shelf?.seenAt ?? null;
  let addedByOthersSinceSeen = 0;
  for (const source of live) {
    for (const version of source.versions) {
      if (!version.removed && version.provenance.kind !== "user" && (!seenAt || version.provenance.addedAt > seenAt)) addedByOthersSinceSeen += 1;
    }
  }
  return {
    agentId: agent.id,
    agentRevision: agent.revision,
    agentState: agent.state,
    feeding: agent.definition.feeding,
    shelfRevision: view.shelf?.revision ?? 0,
    seenAt,
    addedByOthersSinceSeen,
    /* Today's tool-addition quota: the state the agent's needs-you line reads (§4.5). */
    feedQuota: knowledgeFeedQuota(view.shelf, now),
    budget,
    usage: knowledgeUsage(live),
    limits: { ...KNOWLEDGE_LIMITS, fileTypes: Object.keys(KNOWLEDGE_FILE_TYPES) },
    sources: live.map(source => sourceView(source, inContext)),
    /* An entry past its 30 days can no longer be restored; the next write purges it. */
    trash: view.removals.filter(removal => Date.parse(removal.expiresAt) > Date.parse(now)).map(removal => trashView(removal, view.sources)),
  };
}

function addResultView(result: KnowledgeAddResult, view: KnowledgeShelfView) {
  const budget = knowledgeBudget(view.sources.filter(source => !source.removed));
  return {
    outcome: result.outcome,
    shelfRevision: result.shelfRevision,
    source: sourceView(result.source, new Set(budget.inContext)),
    version: result.version.version,
    retention: result.retention ? removalView(result.retention) : null,
  };
}

/* ---------- reads ---------- */

export async function listKnowledgeResponse(id: string): Promise<NextResponse> {
  try {
    return await locked("agents.knowledge.list", () => {
      const agent = liveAgent(id);
      return json(shelfView(agent, readKnowledgeShelf(id)));
    });
  } catch (error) { return knowledgeFailure(error); }
}

export async function getKnowledgeSourceResponse(id: string, sourceId: string): Promise<NextResponse> {
  try {
    return await locked("agents.knowledge.source", () => {
      liveAgent(id);
      const view = readKnowledgeShelf(id);
      const source = view.sources.find(row => row.id === sourceId && !row.removed);
      if (!source) throw new KnowledgeError("agent_knowledge_not_found", "knowledge source not found");
      const budget = knowledgeBudget(view.sources.filter(row => !row.removed));
      return json({ shelfRevision: view.shelf?.revision ?? 0, source: sourceView(source, new Set(budget.inContext)) });
    });
  } catch (error) { return knowledgeFailure(error); }
}

/** One version's extracted text (`as=text`, the default) or its original file
    (`as=original`), as a download. Trashed versions stay readable until purged. */
export async function readKnowledgeVersionResponse(req: NextRequest, id: string, sourceId: string, versionParam: string): Promise<NextResponse> {
  const as = req.nextUrl.searchParams.get("as") ?? "text";
  if (as !== "text" && as !== "original") return json({ error: "as must be text or original", code: "agent_knowledge_invalid" }, 400);
  const number = /^[1-9][0-9]{0,8}$/.test(versionParam) ? Number(versionParam) : NaN;
  if (!Number.isSafeInteger(number)) return json({ error: "version must be a version number", code: "agent_knowledge_invalid" }, 400);
  let found: { file: string; original: { filename: string; mime: string } | null };
  try {
    found = await locked("agents.knowledge.version", () => {
      liveAgent(id);
      const source = readKnowledgeShelf(id).sources.find(row => row.id === sourceId);
      const version = source?.versions.find(row => row.version === number);
      if (!source || !version) throw new KnowledgeError("agent_knowledge_not_found", "knowledge version not found");
      if (as === "text") return { file: versionTextPath(id, sourceId, version), original: null };
      if (!version.original) throw new KnowledgeError("agent_knowledge_not_found", "a text source has no original file");
      return { file: versionOriginalPath(id, sourceId, version)!, original: { filename: version.original.filename, mime: version.original.mime } };
    });
  } catch (error) { return knowledgeFailure(error); }
  let bytes: Buffer;
  try { bytes = await fs.promises.readFile(found.file); }
  catch { return json({ error: "the version's file is missing", code: "agent_knowledge_not_found" }, 404); }
  const kept = found.original;
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": kept ? kept.mime : "text/markdown; charset=utf-8",
      "Content-Disposition": kept ? `attachment; filename*=UTF-8''${encodeURIComponent(kept.filename)}` : "inline",
    },
  });
}

/** Run records, newest first: each run's definition revision and the exact
    knowledge versions its first engine start read, plus its later starts. */
export async function listKnowledgeRunsResponse(id: string): Promise<NextResponse> {
  try {
    return await locked("agents.knowledge.runs", () => {
      liveAgent(id);
      return json({ runs: listKnowledgeRuns(id).map(run => ({ conversationId: run.conversationId, startedWith: run.startedWith, starts: run.starts })) });
    });
  } catch (error) { return knowledgeFailure(error); }
}

/* ---------- additions ---------- */

interface AdditionFields {
  title?: unknown;
  summary?: unknown;
  effectiveDate?: unknown;
  clientRequestId?: unknown;
  expectedRevision?: unknown;
  pinned?: unknown;
}

type ParsedAddition = {
  fields: AdditionFields;
  /** A file's name without its extension: the title of a new source that names none. */
  defaultTitle: string | null;
  prepare: (sourceId: string | undefined) => Promise<PreparedKnowledgeContent>;
};

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined || value === null || value === "" || value === false || value === "false") return false;
  if (value === true || value === "true") return true;
  throw new KnowledgeError("agent_knowledge_invalid", `${field} must be a boolean`);
}

function optionalInteger(value: FormDataEntryValue | null): number | undefined {
  if (value === null || value === "") return undefined;
  return typeof value === "string" && /^-?[0-9]{1,15}$/.test(value) ? Number(value) : NaN;
}

/** A multipart body carries a file (`file` plus fields); a JSON body a text
    (`{ text, … }`). Size is checked from Content-Length before the body is read. */
async function parseAddition(req: NextRequest, agentId: string, runtime: ExtractionRuntime): Promise<ParsedAddition | NextResponse> {
  const type = req.headers.get("content-type") ?? "";
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (type.startsWith("multipart/form-data")) {
    if (Number.isFinite(declared) && declared > KNOWLEDGE_LIMITS.fileBytes + MULTIPART_SLACK_BYTES) {
      throw new KnowledgeError("agent_knowledge_too_large", "a file is limited to 25 MiB", { limit: KNOWLEDGE_LIMITS.fileBytes, bytes: declared });
    }
    let form: FormData;
    try { form = await req.formData(); }
    catch { return json({ error: "expected multipart form data", code: "agent_knowledge_invalid" }, 400); }
    const file = form.get("file");
    if (!(file instanceof File)) throw new KnowledgeError("agent_knowledge_invalid", "file is required");
    const text = (name: string) => { const value = form.get(name); return typeof value === "string" ? value : undefined; };
    const allowCredential = optionalBoolean(text("allowCredential"), "allowCredential");
    const fields: AdditionFields = {
      title: text("title"), summary: text("summary"), effectiveDate: text("effectiveDate"),
      clientRequestId: text("clientRequestId"), expectedRevision: optionalInteger(form.get("expectedRevision")), pinned: text("pinned"),
    };
    if (file.size > KNOWLEDGE_LIMITS.fileBytes) {
      throw new KnowledgeError("agent_knowledge_too_large", `a file is limited to 25 MiB; this one has ${file.size} bytes`, { limit: KNOWLEDGE_LIMITS.fileBytes, bytes: file.size });
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const base = file.name.replaceAll("\\", "/").split("/").pop() ?? "";
    const stem = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
    return {
      fields,
      defaultTitle: [...stem.trim()].slice(0, KNOWLEDGE_LIMITS.titleCharacters).join("") || null,
      prepare: sourceId => prepareFileContent(agentId, { bytes, filename: file.name, lastModified: file.lastModified, sourceId, allowCredential }, runtime),
    };
  }
  if (Number.isFinite(declared) && declared > JSON_BODY_BYTES) {
    throw new KnowledgeError("agent_knowledge_too_large", `a text addition is limited to ${KNOWLEDGE_LIMITS.textBytesPerAddition} bytes`, { limit: KNOWLEDGE_LIMITS.textBytesPerAddition, bytes: declared });
  }
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  const known = new Set(["title", "summary", "effectiveDate", "clientRequestId", "expectedRevision", "pinned", "text", "allowCredential"]);
  const unknown = Object.keys(body).filter(key => !known.has(key));
  if (unknown.length) throw new KnowledgeError("agent_knowledge_invalid", `unknown field: ${unknown[0]}`);
  const allowCredential = optionalBoolean(body.allowCredential, "allowCredential");
  return {
    fields: body,
    defaultTitle: null,
    prepare: async sourceId => prepareTextContent(agentId, { text: body.text, sourceId, allowCredential }),
  };
}

function operator(memberId: string | null): KnowledgeAdder {
  return { kind: "user", memberId, via: "ui" };
}

/** Admission before any file is written: the agent is live, and a new version's source exists with the right kind. */
function admitUpload(agentId: string, sourceId: string | null): void {
  liveAgent(agentId);
  if (!sourceId) return;
  const source = readKnowledgeShelf(agentId).sources.find(row => row.id === sourceId);
  if (!source || source.removed || !currentVersion(source)) throw new KnowledgeError("agent_knowledge_not_found", "knowledge source not found");
}

/** Add a source (no `sourceId`) or a new version of one. Intake runs outside
    the state lock; the write runs under it; a refused or failed write leaves
    no files behind. */
export async function addKnowledgeResponse(req: NextRequest, id: string, sourceId: string | null = null, runtime: ExtractionRuntime = {}, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  let content: PreparedKnowledgeContent | null = null;
  try {
    await locked("agents.knowledge.admit", () => admitUpload(id, sourceId));
    const parsed = await parseAddition(req, id, runtime);
    if (parsed instanceof NextResponse) return parsed;
    const { fields } = parsed;
    if (sourceId) {
      const misplaced = (["title", "summary", "pinned"] as const).find(field => fields[field] !== undefined);
      if (misplaced) throw new KnowledgeError("agent_knowledge_invalid", `${misplaced} belongs to the source; change it with PATCH, not on a new version`);
    } else if (fields.expectedRevision !== undefined) {
      throw new KnowledgeError("agent_knowledge_invalid", "a new source has no revision to expect");
    }
    const pinned = optionalBoolean(fields.pinned, "pinned");
    const title = fields.title ?? parsed.defaultTitle;
    /* Fields are checked before the worker runs; the store checks them again under the lock. */
    if (!sourceId) { validTitle(title); validSummary(fields.summary); }
    validEffectiveDate(fields.effectiveDate, "");
    content = await parsed.prepare(sourceId ?? undefined);
    const prepared = content;
    const result = sourceId
      ? await locked("agents.knowledge.add-version", () => addKnowledgeVersion(id, sourceId, {
        effectiveDate: fields.effectiveDate, content: prepared, adder: operator(gate.memberId), expectedRevision: fields.expectedRevision, clientRequestId: fields.clientRequestId, now,
      }))
      : await locked("agents.knowledge.add-source", () => addKnowledgeSource(id, {
        title, summary: fields.summary, effectiveDate: fields.effectiveDate, content: prepared, adder: operator(gate.memberId), clientRequestId: fields.clientRequestId, pinned, now,
      }));
    content = null;
    await purgeTrash(id, now);
    const view = await locked("agents.knowledge.read", () => readKnowledgeShelf(id));
    return json(addResultView(result, view), result.outcome === "added" ? 201 : 200);
  } catch (error) {
    /* The store removes a refused version's folder itself, except after a
       busy store, which it leaves for a retry that is not coming now. */
    if (content) discardPreparedContent(id, content);
    return knowledgeFailure(error);
  }
}

/* ---------- the operator's actions ---------- */

/** `{ expectedRevision, current?, pinned?, locked?, projectWork?, title?, summary? }`:
    Make current, pin, lock, keep out of project work, rename. */
export async function patchKnowledgeSourceResponse(req: NextRequest, id: string, sourceId: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  const { expectedRevision, ...patch } = body;
  try {
    const result = await locked("agents.knowledge.update", () => updateKnowledgeSource(id, sourceId, expectedRevision, patch, operator(gate.memberId), now));
    const view = await locked("agents.knowledge.read", () => readKnowledgeShelf(id));
    const budget = knowledgeBudget(view.sources.filter(row => !row.removed));
    return json({ shelfRevision: result.shelfRevision, source: sourceView(result.source, new Set(budget.inContext)), budget });
  } catch (error) { return knowledgeFailure(error); }
}

/** `{ expectedRevision, version? }`: a whole source, or one version, to the trash for 30 days. */
export async function removeKnowledgeResponse(req: NextRequest, id: string, sourceId: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    const unknown = Object.keys(body).filter(key => key !== "expectedRevision" && key !== "version");
    if (unknown.length) throw new KnowledgeError("agent_knowledge_invalid", `unknown field: ${unknown[0]}`);
    if (body.version !== undefined && !(Number.isSafeInteger(body.version) && (body.version as number) >= 1)) throw new KnowledgeError("agent_knowledge_invalid", "version must be a version number");
    const version = body.version === undefined ? null : body.version as number;
    const result = await locked("agents.knowledge.remove", () => removeKnowledge(id, sourceId, version, body.expectedRevision, operator(gate.memberId), now));
    await purgeTrash(id, now);
    return json({ shelfRevision: result.shelfRevision, removal: result.removal ? removalView(result.removal) : null });
  } catch (error) { return knowledgeFailure(error); }
}

/** `{ expectedShelfRevision, adder: { kind?, project?, conversationId?, runId?, memberId? } }`:
    everything one adder added, in one trash entry. */
export async function removeByAdderResponse(req: NextRequest, id: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    const result = await locked("agents.knowledge.remove-by-adder", () => removeKnowledgeByAdder(id, body.adder, body.expectedShelfRevision, operator(gate.memberId), now));
    await purgeTrash(id, now);
    return json({ shelfRevision: result.shelfRevision, removal: result.removal ? removalView(result.removal) : null });
  } catch (error) { return knowledgeFailure(error); }
}

/** Undo a removal within its 30 days. */
export async function restoreKnowledgeResponse(req: NextRequest, id: string, removalId: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  try {
    const result = await locked("agents.knowledge.restore", () => restoreKnowledgeRemoval(id, removalId, operator(gate.memberId), now));
    return json({ shelfRevision: result.shelfRevision, restored: removalView(result.restored) });
  } catch (error) { return knowledgeFailure(error); }
}

/** `{ expectedRevision, feeding: "anyone" | "only-me" }` switches who may add
    (the agent's revision; it is a definition field), and `{ seen: true }`
    marks the shelf seen for "N added by others since you looked". */
export async function patchShelfResponse(req: NextRequest, id: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    const keys = Object.keys(body).sort().join(",");
    if (keys === "seen") {
      if (body.seen !== true) throw new KnowledgeError("agent_knowledge_invalid", "seen must be true");
      const seenAt = await locked("agents.knowledge.seen", () => markKnowledgeSeen(id, now));
      return json({ seenAt });
    }
    if (keys !== "expectedRevision,feeding") throw new KnowledgeError("agent_knowledge_invalid", "send { expectedRevision, feeding } or { seen: true }");
    if (body.feeding !== "anyone" && body.feeding !== "only-me") throw new KnowledgeError("agent_knowledge_invalid", "feeding must be anyone or only-me");
    const agent = await locked("agents.knowledge.feeding", () => {
      liveAgent(id);
      return updateAgent(id, body.expectedRevision, { feeding: body.feeding }, now);
    });
    return json({ feeding: agent.definition.feeding, agent: agentView(agent) });
  } catch (error) { return knowledgeFailure(error); }
}

import { KNOWLEDGE_FILE_TYPES, KNOWLEDGE_LIMITS } from "@/lib/agents/knowledgeLimits";
import type { KnowledgeAdderKind } from "@/lib/agents/knowledgeStore";
import type { AgentMemoryView } from "@/lib/agents/memory";
import type { RuleView } from "@/lib/memory/roleTypes";

import type { AgentView } from "./agentsClient";
import type { ShelfSource, ShelfTrash, ShelfVersion, ShelfView } from "./knowledgeClient";

/*
 * An in-memory `/api/agents/<id>/knowledge*` and `/memory` stub, shaped by the
 * store's own types, for the Knowledge and Memory tab tests and the phone
 * evidence driver (it is a fixture, not a driver). It keeps the rules the UI
 * relies on: every write names the revision it read and a stale one answers
 * 409 with the codes the routes use; a remove goes to the trash and can be
 * restored; a pin that would pass the context budget is refused; a stale
 * memory revision answers 409 with the current memory.
 */

export interface KnowledgeFixtureAnswer { status: number; body: unknown }
type Json = Record<string, unknown>;

const stamp = (offset = 0) => new Date(Date.UTC(2026, 10, 12, 9, 0, 0) + offset * 1000).toISOString();

export function fixtureProvenance(kind: KnowledgeAdderKind, over: { project?: string | null; conversationId?: string | null; at?: string } = {}): ShelfVersion["provenance"] {
  return {
    kind, project: over.project ?? null, conversationId: over.conversationId ?? null, runId: null, memberId: null,
    addedAt: over.at ?? stamp(), via: kind === "user" ? "ui" : "feed_agent",
  };
}

export interface VersionSeed {
  version?: number;
  by?: KnowledgeAdderKind;
  project?: string | null;
  conversationId?: string | null;
  at?: string;
  effectiveDate?: string;
  filename?: string | null;
  bytes?: number;
  chars?: number;
  pages?: number | null;
  truncated?: boolean;
  scan?: string[];
}

export function fixtureVersion(sourceId: string, seed: VersionSeed = {}): ShelfVersion {
  const version = seed.version ?? 1;
  const filename = seed.filename === undefined ? null : seed.filename;
  const ext = filename ? filename.slice(filename.lastIndexOf(".")).toLowerCase() : "";
  const bytes = seed.bytes ?? 2_400;
  return {
    version, id: `${sourceId}:v${version}`, current: false, effectiveDate: seed.effectiveDate ?? "2026-11",
    sha256: `${sourceId}-${version}`.padEnd(64, "0"),
    provenance: fixtureProvenance(seed.by ?? "user", { project: seed.project, conversationId: seed.conversationId, at: seed.at }),
    original: filename ? { filename, ext, mime: KNOWLEDGE_FILE_TYPES[ext]?.mime ?? "text/plain", bytes } : null,
    text: { bytes, chars: seed.chars ?? bytes, truncated: seed.truncated ?? false },
    extraction: { method: ext === ".pdf" ? "pdf" : ext === ".md" ? "markdown" : "text", pages: seed.pages ?? null, ms: 12 },
    scan: (seed.scan ?? []) as ShelfVersion["scan"],
    removed: null,
  };
}

export interface SourceSeed {
  id: string;
  title: string;
  summary?: string;
  versions: VersionSeed[];
  current?: number;
  pinned?: boolean;
  locked?: boolean;
  projectWork?: boolean;
}

export function fixtureSource(agentId: string, seed: SourceSeed): ShelfSource {
  const versions = seed.versions.map((entry, index) => fixtureVersion(seed.id, { ...entry, version: entry.version ?? index + 1 }));
  const current = seed.current ?? versions[versions.length - 1]!.version;
  for (const version of versions) version.current = version.version === current;
  const first = versions[0]!;
  return {
    id: seed.id, kind: first.original ? "file" : "text", title: seed.title, summary: seed.summary ?? "", revision: 1,
    createdAt: first.provenance.addedAt, updatedAt: versions[versions.length - 1]!.provenance.addedAt,
    addedBy: first.provenance, titleBy: first.provenance.kind, current,
    pinned: seed.pinned ?? false, inContext: false, locked: seed.locked ?? false, projectWork: seed.projectWork ?? true,
    removed: null, versions, events: [],
  } as ShelfSource & { agentId?: string };
}

export interface KnowledgeFixtureOptions {
  /** The agent's record: feeding changes write through it. */
  agent: (id: string) => AgentView | undefined;
  bumpAgent: (agent: AgentView) => void;
}

interface Shelf { sources: ShelfSource[]; trash: ShelfTrash[]; revision: number; seenAt: string | null; counter: number }
interface Memory { view: AgentMemoryView }

export interface KnowledgeFixture {
  answer(url: string, method: string, body: unknown): KnowledgeFixtureAnswer | null;
  seed(agentId: string, sources: SourceSeed[]): void;
  seedTrash(agentId: string, entry: Partial<ShelfTrash> & { id: string }): void;
  shelf(agentId: string): Shelf;
  /** A tool adds a version to a source behind the page's back: the source and the shelf revisions move. */
  externalVersion(agentId: string, sourceId: string, seed?: VersionSeed): void;
  /** The next write of this kind answers the refusal, once. */
  refuseNext(kind: "add" | "version" | "patch" | "memory", answer: KnowledgeFixtureAnswer): void;
  /** Reads of the shelf or the memory answer this, once, before the real answer. */
  failNextRead(kind: "knowledge" | "memory", answer: KnowledgeFixtureAnswer): void;
  seedMemory(agentId: string, view: Partial<AgentMemoryView>): void;
  /** A run learns a rule while the page is open: the revision moves. */
  externalRule(agentId: string, rule: string, why?: string): RuleView;
  memory(agentId: string): AgentMemoryView;
}

export function fixtureRule(id: string, rule: string, why: string, over: Partial<RuleView> = {}): RuleView {
  return {
    id, rule, why, state: "active", hints: [], roleId: null, fixRound: false, stageId: "", fresh: false,
    createdAt: stamp(), changedAt: stamp(), ...over,
  };
}

const refuse = (status: number, code: string, error: string, extra: Json = {}): KnowledgeFixtureAnswer => ({ status, body: { error, code, ...extra } });

export function knowledgeFixture(options: KnowledgeFixtureOptions): KnowledgeFixture {
  const shelves = new Map<string, Shelf>();
  const memories = new Map<string, Memory>();
  const refusals = new Map<string, KnowledgeFixtureAnswer>();
  const readFailures = new Map<string, KnowledgeFixtureAnswer>();
  const shelfOf = (id: string): Shelf => {
    let shelf = shelves.get(id);
    if (!shelf) { shelf = { sources: [], trash: [], revision: 0, seenAt: null, counter: 0 }; shelves.set(id, shelf); }
    return shelf;
  };
  const memoryOf = (id: string): Memory => {
    let memory = memories.get(id);
    if (!memory) {
      memory = { view: { agentId: id, scope: `agent:${id}`, enabled: true, revision: 0, chars: 0, bound: 6_000, active: [], left: [] } };
      memories.set(id, memory);
    }
    return memory;
  };
  const tick = (shelf: Shelf) => { shelf.revision += 1; shelf.counter += 1; return shelf.counter; };
  const lengthOf = (source: ShelfSource) => (source.versions.find((version) => version.current && !version.removed) ?? source.versions[0]!).text.chars;
  const budgetOf = (shelf: Shelf): ShelfView["budget"] => {
    const limit = KNOWLEDGE_LIMITS.contextCharacters;
    let used = shelf.sources.length * 80;
    const inContext: string[] = [];
    const leftOut: ShelfView["budget"]["leftOut"] = [];
    for (const source of shelf.sources) {
      if (!source.pinned) continue;
      const current = source.versions.find((version) => version.current && !version.removed);
      if (current && current.provenance.kind !== "user") { leftOut.push({ sourceId: source.id, reason: "other-adder" }); continue; }
      if (used + lengthOf(source) > limit) { leftOut.push({ sourceId: source.id, reason: "over-budget" }); continue; }
      used += lengthOf(source);
      inContext.push(source.id);
    }
    return { limit, index: shelf.sources.length * 80, pinned: inContext.length, used, inContext, leftOut, indexInContext: shelf.sources.map((source) => source.id), indexCut: 0 };
  };
  const view = (id: string): ShelfView => {
    const shelf = shelfOf(id);
    const agent = options.agent(id);
    const budget = budgetOf(shelf);
    let addedByOthersSinceSeen = 0;
    for (const source of shelf.sources) {
      for (const version of source.versions) if (!version.removed && version.provenance.kind !== "user" && (!shelf.seenAt || version.provenance.addedAt > shelf.seenAt)) addedByOthersSinceSeen += 1;
    }
    let originalBytes = 0;
    let textBytes = 0;
    for (const source of shelf.sources) for (const version of source.versions) if (!version.removed) { originalBytes += version.original?.bytes ?? 0; textBytes += version.text.bytes; }
    return {
      agentId: id, agentRevision: agent?.revision ?? 1, agentState: agent?.state ?? "active", feeding: agent?.definition.feeding ?? "anyone",
      shelfRevision: shelf.revision, seenAt: shelf.seenAt, addedByOthersSinceSeen, budget,
      usage: { originalBytes, textBytes, sources: shelf.sources.length },
      limits: { ...KNOWLEDGE_LIMITS, fileTypes: Object.keys(KNOWLEDGE_FILE_TYPES) },
      sources: shelf.sources.map((source) => ({ ...source, inContext: budget.inContext.includes(source.id) })),
      trash: shelf.trash,
    } as unknown as ShelfView;
  };

  /** Take versions (or the whole source) off the shelf and describe what was taken as one trash entry; the source as it was rides along so Restore can put it back. */
  const takeVersions = (shelf: Shelf, source: ShelfSource, versions: number[], reason: ShelfTrash["reason"], adder: ShelfTrash["adder"] = null): ShelfTrash => {
    const snapshot = structuredClone(source);
    const whole = source.versions.every((version) => version.removed || versions.includes(version.version));
    for (const version of source.versions) if (versions.includes(version.version)) version.removed = { at: stamp(shelf.counter), removalId: `removal-${shelf.counter}` } as unknown as ShelfVersion["removed"];
    if (whole) shelf.sources = shelf.sources.filter((row) => row.id !== source.id);
    else if (versions.includes(source.current)) {
      const next = [...source.versions].reverse().find((version) => !version.removed);
      if (next) { source.current = next.version; for (const version of source.versions) version.current = version.version === next.version; }
    }
    source.revision += 1;
    return {
      id: `removal-${shelf.counter}`, at: stamp(shelf.counter), expiresAt: stamp(30 * 86_400), reason, by: fixtureProvenance("user"), adder,
      items: [{ sourceId: source.id, versions, wholeSource: whole, priorCurrent: snapshot.current, currentAfter: source.current, title: source.title, snapshot }],
    } as unknown as ShelfTrash;
  };

  const matches = (version: ShelfVersion, adder: Json) => {
    if (adder.conversationId) return version.provenance.conversationId === adder.conversationId;
    if (!adder.kind || version.provenance.kind !== adder.kind) return false;
    return adder.project === undefined || version.provenance.project === adder.project;
  };

  const readInput = (body: unknown): { file: File | null; fields: Json } => {
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      const fields: Json = {};
      let file: File | null = null;
      for (const [key, value] of body.entries()) { if (key === "file" && typeof value !== "string") file = value as File; else fields[key] = value; }
      return { file, fields };
    }
    return { file: null, fields: (body ?? {}) as Json };
  };

  const addAnswer = (shelf: Shelf, source: ShelfSource, outcome: "added" | "unchanged", version: number): KnowledgeFixtureAnswer =>
    ({ status: outcome === "added" ? 201 : 200, body: { outcome, shelfRevision: shelf.revision, source, version, retention: null } });

  return {
    shelf: shelfOf,
    memory: (id) => memoryOf(id).view,
    seed(agentId, seeds) {
      const shelf = shelfOf(agentId);
      shelf.sources = seeds.map((seed) => fixtureSource(agentId, seed));
      shelf.revision = shelf.sources.length;
    },
    seedTrash(agentId, entry) {
      shelfOf(agentId).trash.push({ reason: "source", by: null, adder: null, at: stamp(), expiresAt: stamp(20 * 86_400), items: [], ...entry } as unknown as ShelfTrash);
    },
    externalVersion(agentId, sourceId, seed = {}) {
      const shelf = shelfOf(agentId);
      const source = shelf.sources.find((row) => row.id === sourceId)!;
      tick(shelf);
      const next = Math.max(...source.versions.map((version) => version.version)) + 1;
      const added = fixtureVersion(source.id, { by: "orchestrator", project: "shop-app", ...seed, version: next, filename: source.kind === "file" ? "update.pdf" : null, at: stamp(shelf.counter) });
      for (const version of source.versions) version.current = false;
      added.current = true;
      source.versions.push(added);
      source.current = next;
      source.revision += 1;
    },
    refuseNext(kind, answer) { refusals.set(kind, answer); },
    failNextRead(kind, answer) { readFailures.set(kind, answer); },
    seedMemory(agentId, partial) { Object.assign(memoryOf(agentId).view, partial); },
    externalRule(agentId, rule, why = "") {
      const memory = memoryOf(agentId).view;
      const added = fixtureRule(`rule-${memory.revision + 1}`, rule, why);
      memory.active.push(added);
      memory.revision += 1;
      memory.chars += rule.length + why.length;
      return added;
    },
    answer(url, method, body) {
      const match = url.match(/^\/api\/agents\/(agent-[0-9a-f]{32})\/(knowledge|memory)(?:\/([^?]*))?(?:\?.*)?$/);
      if (!match) return null;
      const id = match[1]!;
      const rest = (match[3] ?? "").split("/").filter(Boolean);
      const once = (kind: string) => { const answer = refusals.get(kind); if (answer) refusals.delete(kind); return answer ?? null; };
      if (!options.agent(id)) return refuse(404, "agent_not_found", "agent not found");

      /* ---------- memory ---------- */
      if (match[2] === "memory") {
        const memory = memoryOf(id).view;
        if (method === "GET") {
          const failure = readFailures.get("memory");
          if (failure) { readFailures.delete("memory"); return failure; }
          return { status: 200, body: { memory } };
        }
        const refusal = once("memory");
        if (refusal) return refusal;
        const input = (body ?? {}) as Json;
        if (input.expectedRevision !== memory.revision) return refuse(409, "agent_memory_revision_conflict", "the memory changed", { memory });
        const rule = memory.active.find((row) => row.id === input.ruleId) ?? memory.left.find((row) => row.id === input.ruleId);
        const owner = memory.active.find((row) => row.versions?.some((version) => version.id === input.ruleId));
        switch (input.action) {
          case "edit": {
            if (!rule || rule.state !== "active") return refuse(404, "agent_memory_not_found", "rule not found");
            const text = typeof input.rule === "string" ? input.rule.trim() : "";
            if (!text) return refuse(400, "agent_memory_invalid", "rule must not be empty");
            rule.versions = [{ id: `${rule.id}-v${(rule.versions?.length ?? 0) + 1}`, rule: rule.rule, why: rule.why, hints: [], createdAt: stamp() }, ...(rule.versions ?? [])];
            rule.rule = text; rule.why = typeof input.why === "string" ? input.why : rule.why;
            break;
          }
          case "remove": {
            if (!rule || rule.state !== "active") return refuse(404, "agent_memory_not_found", "rule not found");
            memory.active = memory.active.filter((row) => row.id !== rule.id);
            memory.left.unshift({ ...rule, state: "archived", reason: "deleted" });
            break;
          }
          case "restore": {
            const left = memory.left.find((row) => row.id === input.ruleId);
            if (!left) return refuse(404, "agent_memory_not_found", "rule not found");
            memory.left = memory.left.filter((row) => row.id !== left.id);
            memory.active.push({ ...left, state: "active", reason: undefined });
            break;
          }
          case "revert": {
            const earlier = owner?.versions?.find((version) => version.id === input.ruleId);
            if (!owner || !earlier) return refuse(404, "agent_memory_not_found", "rule not found");
            owner.rule = earlier.rule; owner.why = earlier.why;
            break;
          }
          default: return refuse(400, "agent_memory_invalid", "unknown action");
        }
        memory.revision += 1;
        memory.chars = memory.active.reduce((total, row) => total + row.rule.length + row.why.length, 0);
        return { status: 200, body: { rule: memory.active.find((row) => row.id === input.ruleId) ?? null, memory } };
      }

      /* ---------- the shelf ---------- */
      const shelf = shelfOf(id);
      const parsed = readInput(body);
      const fields = parsed.fields;
      const stale = (expected: unknown, actual: number) => expected !== actual;
      const conflict = () => refuse(409, "agent_knowledge_revision_conflict", "the shelf changed");

      if (rest.length === 0) {
        if (method === "GET") {
          const failure = readFailures.get("knowledge");
          if (failure) { readFailures.delete("knowledge"); return failure; }
          return { status: 200, body: view(id) };
        }
        if (method === "PATCH") {
          if (fields.seen === true) { shelf.seenAt = stamp(shelf.counter + 1000); return { status: 200, body: { seenAt: shelf.seenAt } }; }
          const agent = options.agent(id)!;
          if (fields.expectedRevision !== agent.revision) return refuse(409, "agent_revision_conflict", "the agent changed", { current: agent });
          agent.definition.feeding = fields.feeding === "only-me" ? "only-me" : "anyone";
          options.bumpAgent(agent);
          return { status: 200, body: { feeding: agent.definition.feeding, agent } };
        }
        if (method === "POST") {
          const refusal = once("add");
          if (refusal) return refusal;
          const file = parsed.file;
          const title = (typeof fields.title === "string" && fields.title) || file?.name || "";
          if (file) {
            const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
            if (!(ext in KNOWLEDGE_FILE_TYPES)) return refuse(415, "agent_knowledge_unsupported_type", "unsupported type");
            if (file.size > KNOWLEDGE_LIMITS.fileBytes) return refuse(413, "agent_knowledge_too_large", "too large", { bytes: file.size });
          } else if (typeof fields.text !== "string" || !title) return refuse(400, "agent_knowledge_invalid", "title and text are required");
          if (shelf.sources.length >= KNOWLEDGE_LIMITS.sources) return refuse(409, "agent_knowledge_full", "the shelf is full", { limit: "sources" });
          const n = tick(shelf);
          const bytes = file?.size ?? String(fields.text).length;
          const source = fixtureSource(id, { id: `source-${n}`, title, summary: typeof fields.summary === "string" ? fields.summary : "", versions: [{ by: "user", at: stamp(n), effectiveDate: typeof fields.effectiveDate === "string" && fields.effectiveDate ? fields.effectiveDate : "2026-11", filename: file?.name ?? null, bytes }] });
          shelf.sources.push(source);
          return addAnswer(shelf, source, "added", 1);
        }
      }

      if (rest[0] === "remove-by-adder" && method === "POST") {
        if (stale(fields.expectedShelfRevision, shelf.revision)) return conflict();
        const adder = (fields.adder ?? {}) as Json;
        tick(shelf);
        let entry: ShelfTrash | null = null;
        for (const source of [...shelf.sources]) {
          const versions = source.versions.filter((version) => !version.removed && matches(version, adder)).map((version) => version.version);
          if (!versions.length) continue;
          const taken = takeVersions(shelf, source, versions, "adder", adder as ShelfTrash["adder"]);
          if (entry) (entry.items as unknown[]).push(...(taken.items as unknown[])); else entry = taken;
        }
        if (entry) shelf.trash.unshift(entry);
        return { status: 200, body: { shelfRevision: shelf.revision, removal: entry ? { id: entry.id } : null } };
      }

      if (rest[0] === "trash" && method === "POST") {
        const entry = shelf.trash.find((row) => row.id === rest[1]);
        if (!entry) return refuse(404, "agent_knowledge_not_found", "removal not found");
        tick(shelf);
        shelf.trash = shelf.trash.filter((row) => row.id !== entry.id);
        for (const item of entry.items) {
          const restored = (item as { snapshot?: ShelfSource }).snapshot;
          if (!restored) continue;
          const at = shelf.sources.findIndex((row) => row.id === restored.id);
          const back = structuredClone(restored);
          back.revision += 2;
          if (at < 0) shelf.sources.push(back); else shelf.sources[at] = back;
        }
        return { status: 200, body: { shelfRevision: shelf.revision, restored: entry.items } };
      }

      const source = shelf.sources.find((row) => row.id === rest[0]);
      if (rest[0] && !source) return refuse(404, "agent_knowledge_not_found", "source not found");
      if (source && rest[1] === "versions" && rest.length === 2 && method === "POST") {
        const refusal = once("version");
        if (refusal) return refusal;
        if (stale(fields.expectedRevision === undefined ? undefined : Number(fields.expectedRevision), source.revision)) return conflict();
        const current = source.versions.find((version) => version.current)!;
        const text = typeof fields.text === "string" ? fields.text : null;
        const file = parsed.file;
        if (file && !(file.name.slice(file.name.lastIndexOf(".")).toLowerCase() in KNOWLEDGE_FILE_TYPES)) return refuse(415, "agent_knowledge_unsupported_type", "unsupported type");
        const bytes = file?.size ?? String(text).length;
        if (bytes === current.text.bytes && (file?.name ?? null) === (current.original?.filename ?? null)) return addAnswer(shelf, source, "unchanged", current.version);
        const n = tick(shelf);
        const next = Math.max(...source.versions.map((version) => version.version)) + 1;
        const added = fixtureVersion(source.id, { by: "user", version: next, at: stamp(n), filename: file?.name ?? null, bytes });
        for (const version of source.versions) version.current = false;
        added.current = true;
        source.versions.push(added);
        source.current = next;
        source.revision += 1;
        return addAnswer(shelf, source, "added", next);
      }
      if (source && rest.length === 1 && method === "PATCH") {
        const refusal = once("patch");
        if (refusal) return refusal;
        if (stale(fields.expectedRevision, source.revision)) return conflict();
        if (typeof fields.current === "number") {
          if (!source.versions.some((version) => version.version === fields.current && !version.removed)) return refuse(404, "agent_knowledge_not_found", "version not found");
          source.current = fields.current;
          for (const version of source.versions) version.current = version.version === fields.current;
        }
        if (typeof fields.pinned === "boolean") {
          if (fields.pinned) {
            source.pinned = true;
            if (budgetOf(shelf).leftOut.some((row) => row.sourceId === source.id && row.reason === "over-budget")) {
              source.pinned = false;
              return refuse(409, "agent_knowledge_budget", "pinned text would pass the budget");
            }
          } else source.pinned = false;
        }
        if (typeof fields.locked === "boolean") source.locked = fields.locked;
        if (typeof fields.projectWork === "boolean") source.projectWork = fields.projectWork;
        if (typeof fields.title === "string") source.title = fields.title;
        if (typeof fields.summary === "string") source.summary = fields.summary;
        source.revision += 1;
        tick(shelf);
        return { status: 200, body: { shelfRevision: shelf.revision, source, budget: budgetOf(shelf) } };
      }
      if (source && rest.length === 1 && method === "DELETE") {
        if (stale(fields.expectedRevision, source.revision)) return conflict();
        tick(shelf);
        const versions = typeof fields.version === "number" ? [fields.version] : source.versions.filter((version) => !version.removed).map((version) => version.version);
        const entry = takeVersions(shelf, source, versions, typeof fields.version === "number" ? "version" : "source");
        shelf.trash.unshift(entry);
        return { status: 200, body: { shelfRevision: shelf.revision, removal: { id: entry.id } } };
      }
      return null;
    },
  };
}

/** The worked shelf of the evidence plan: four sources whose current versions were added by the operator, an orchestrator, a project's ask and the agent itself, a pinned one in context, a truncated and a scanned text, a locked and a kept-out one, a trash entry, and four rules near the memory's bound. */
export const WORKED_SHELF_TITLE = "Marketing insights: the monthly report on new games, with the retention breakdown by genre and level";
export function seedWorkedShelf(fixture: KnowledgeFixture, agentId: string, project = "market-notes"): void {
  fixture.seed(agentId, [
    { id: "src-report", title: WORKED_SHELF_TITLE, versions: [
      { filename: "insights-2026-08.pdf", pages: 12, bytes: 2_100_000, chars: 5_200, effectiveDate: "2026-08", at: "2026-10-03T09:00:00.000Z" },
      { filename: "insights-2026-09.pdf", pages: 14, bytes: 2_400_000, chars: 5_600, truncated: true, effectiveDate: "2026-09", at: "2026-11-01T09:00:00.000Z" },
    ], pinned: true },
    { id: "src-pillars", title: "Design pillars", summary: "What we keep for every new game", versions: [
      { bytes: 3_200, effectiveDate: "2026-06", at: "2026-09-12T09:00:00.000Z" },
      { by: "orchestrator", project, conversationId: "conversation_seat_orchestrator", bytes: 3_900, effectiveDate: "2026-10", at: "2026-11-10T09:00:00.000Z" },
    ] },
    { id: "src-pricing", title: "Competitor pricing notes", versions: [{ by: "project", project, conversationId: "conversation_ask_pricing", bytes: 1_048, chars: 1_048, scan: ["private_network"], effectiveDate: "2026-11-05", at: "2026-11-11T09:00:00.000Z" }] },
    { id: "src-learned", title: "What the agent learned about retention", versions: [{ by: "agent", conversationId: "conversation_agent_run", bytes: 800, effectiveDate: "2026-11", at: "2026-11-12T08:00:00.000Z" }], locked: true, projectWork: false },
  ]);
  fixture.seedTrash(agentId, { id: "removal-old", reason: "source", items: [{ sourceId: "src-old", versions: [1], wholeSource: true, priorCurrent: 1, currentAfter: 1, title: "Old pricing sheet" }] as never });
  fixture.seedMemory(agentId, {
    revision: 6, chars: 4_900, bound: 6_000,
    active: [
      fixtureRule("rule-1", "Name the source and its month whenever an answer relies on a figure.", "The operator asked where a market number came from twice.", {
        versions: [
          { id: "rule-1-v1", rule: "Name the source whenever an answer relies on a figure.", why: "The operator asked where a number came from.", hints: [], createdAt: "2026-11-02T10:00:00.000Z" },
          { id: "rule-1-v2", rule: "Name the source and the month for a figure.", why: "Months differ between reports.", hints: [], createdAt: "2026-11-05T10:00:00.000Z" },
        ],
      }),
      fixtureRule("rule-2", "Prefer the shortest table that answers the question about prices.", "Long tables were skipped."),
      fixtureRule("rule-3", "Ask which monthly report to use before comparing two months.", "Two reports disagreed on the same game."),
      fixtureRule("rule-4", "Quote the version of a knowledge source, not only its title.", "A source changed between two runs."),
    ],
    left: [fixtureRule("rule-9", "Open every answer with the month.", "", { state: "archived", reason: "stale" })],
  });
}

"use client";

import { formatArchiveBytes } from "@/components/AccountRemovalSummary";
import type { AgentMemoryView } from "@/lib/agents/memory";
import type { shelfView } from "@/lib/agents/knowledgeHttp";
import { KNOWLEDGE_FILE_TYPES, KNOWLEDGE_LIMITS } from "@/lib/agents/knowledgeLimits";
import type { KnowledgeAdderSelector, KnowledgeProvenance } from "@/lib/agents/knowledgeStore";
import { projectDisplayName } from "@/lib/displayNames";
import type { Locale, TFunction } from "@/lib/i18n";

import { agentRequest, mintClientId, type AgentAnswer, type AgentView } from "./agentsClient";

/*
 * The browser's calls to an agent's knowledge shelf and memory (the routes of
 * PR #40 and PR #43), and the words for what they refuse. No timers: a read
 * happens when a tab opens, after a write, and on Retry.
 */

export type ShelfView = ReturnType<typeof shelfView>;
export type ShelfSource = ShelfView["sources"][number];
export type ShelfVersion = ShelfSource["versions"][number];
export type ShelfTrash = ShelfView["trash"][number];
export type { AgentMemoryView };

const enc = encodeURIComponent;
const base = (id: string) => `/api/agents/${enc(id)}/knowledge`;

export type Added = { outcome: "added" | "unchanged" | "replayed"; shelfRevision: number; version: number };
export type Changed = { shelfRevision: number };
export type Removal = { shelfRevision: number; removal: { id: string } | null };

export const readShelf = (id: string) => agentRequest<ShelfView>(base(id));
export const readMemory = (id: string) => agentRequest<{ memory: AgentMemoryView }>(`/api/agents/${enc(id)}/memory`);
export const markSeen = (id: string) => agentRequest<{ seenAt: string }>(base(id), { method: "PATCH", body: { seen: true } });

/*
 * A write made outside the agent page (a file dropped on the agent's rail row)
 * tells the page that shows the same agent to read its shelf again. In-process
 * only; there is no timer behind it.
 */
const shelfListeners = new Set<(agentId: string) => void>();
export function announceShelfWrite(agentId: string): void {
  for (const listener of [...shelfListeners]) listener(agentId);
}
export function onShelfWrite(listener: (agentId: string) => void): () => void {
  shelfListeners.add(listener);
  return () => { shelfListeners.delete(listener); };
}

export interface FileAddition {
  clientRequestId: string;
  title?: string;
  effectiveDate?: string;
  allowCredential?: boolean;
  /** A new version names the source revision it was read at. */
  expectedRevision?: number;
}

export function addFile(id: string, file: File, fields: FileAddition, sourceId: string | null = null): Promise<AgentAnswer<Added>> {
  const form = new FormData();
  form.set("file", file, file.name);
  form.set("clientRequestId", fields.clientRequestId);
  if (fields.title) form.set("title", fields.title);
  if (fields.effectiveDate) form.set("effectiveDate", fields.effectiveDate);
  if (fields.allowCredential) form.set("allowCredential", "true");
  if (fields.expectedRevision !== undefined) form.set("expectedRevision", String(fields.expectedRevision));
  return agentRequest<Added>(sourceId ? `${base(id)}/${enc(sourceId)}/versions` : base(id), { form });
}

export interface TextAddition {
  clientRequestId: string;
  text: string;
  title?: string;
  summary?: string;
  effectiveDate?: string;
  allowCredential?: boolean;
  expectedRevision?: number;
}

export function addText(id: string, fields: TextAddition, sourceId: string | null = null): Promise<AgentAnswer<Added>> {
  const body: Record<string, unknown> = { text: fields.text, clientRequestId: fields.clientRequestId };
  if (fields.title !== undefined) body.title = fields.title;
  if (fields.summary) body.summary = fields.summary;
  if (fields.effectiveDate) body.effectiveDate = fields.effectiveDate;
  if (fields.allowCredential) body.allowCredential = true;
  if (fields.expectedRevision !== undefined) body.expectedRevision = fields.expectedRevision;
  return agentRequest<Added>(sourceId ? `${base(id)}/${enc(sourceId)}/versions` : base(id), { body });
}

export type SourceChange = { current?: number; pinned?: boolean; locked?: boolean; projectWork?: boolean; title?: string; summary?: string };

export const patchSource = (id: string, sourceId: string, expectedRevision: number, change: SourceChange) =>
  agentRequest<Changed>(`${base(id)}/${enc(sourceId)}`, { method: "PATCH", body: { expectedRevision, ...change } });

export const removeSource = (id: string, sourceId: string, expectedRevision: number, version?: number) =>
  agentRequest<Removal>(`${base(id)}/${enc(sourceId)}`, { method: "DELETE", body: version === undefined ? { expectedRevision } : { expectedRevision, version } });

export const removeByAdder = (id: string, expectedShelfRevision: number, adder: KnowledgeAdderSelector) =>
  agentRequest<Removal>(`${base(id)}/remove-by-adder`, { body: { expectedShelfRevision, adder } });

export const restoreRemoval = (id: string, removalId: string) =>
  agentRequest<Changed>(`${base(id)}/trash/${enc(removalId)}`, { body: {} });

export const setFeeding = (id: string, expectedRevision: number, feeding: "anyone" | "only-me") =>
  agentRequest<{ feeding: "anyone" | "only-me"; agent: AgentView }>(base(id), { method: "PATCH", body: { expectedRevision, feeding } });

export type MemoryChange =
  | { action: "edit"; ruleId: string; rule: string; why: string }
  | { action: "remove" | "restore" | "revert"; ruleId: string };

export const changeMemory = (id: string, expectedRevision: number, change: MemoryChange) =>
  agentRequest<{ memory: AgentMemoryView }>(`/api/agents/${enc(id)}/memory`, { body: { ...change, expectedRevision } });

export const versionHref = (id: string, sourceId: string, version: number, original = false) =>
  `${base(id)}/${enc(sourceId)}/versions/${version}${original ? "?as=original" : ""}`;

export { mintClientId };

/* ---------- who added it ---------- */

/** The adder as a person reads it: "you", "<project> orchestrator", "an ask from <project>", "the agent itself". */
export function whoLabel(t: TFunction, provenance: Pick<KnowledgeProvenance, "kind" | "project">): string {
  switch (provenance.kind) {
    case "user": return t("agent.who.you");
    case "agent": return t("agent.who.agent");
    case "orchestrator":
      return provenance.project ? t("agent.who.orchestrator", { project: projectDisplayName(provenance.project) }) : t("agent.knowledge.filter.orchestrators");
    case "project":
      return provenance.project ? t("agent.who.project", { project: projectDisplayName(provenance.project) }) : t("agent.knowledge.filter.projects");
  }
}

/** The selector "Remove everything added by" sends: the version's provenance with the empty fields dropped. */
export function adderSelector(provenance: Pick<KnowledgeProvenance, "kind" | "project" | "conversationId">): KnowledgeAdderSelector {
  return {
    kind: provenance.kind,
    ...(provenance.project ? { project: provenance.project } : {}),
    ...(provenance.conversationId ? { conversationId: provenance.conversationId } : {}),
  };
}

/** The store's own matching rule: a conversation names its adder alone, otherwise the kind and, when given, the project. */
export function matchesSelector(provenance: Pick<KnowledgeProvenance, "kind" | "project" | "conversationId">, selector: KnowledgeAdderSelector): boolean {
  if (selector.conversationId) return provenance.conversationId === selector.conversationId;
  if (!selector.kind || provenance.kind !== selector.kind) return false;
  if (selector.project !== undefined && provenance.project !== selector.project) return false;
  return true;
}

/** Live versions on the shelf that `selector` would remove. */
export function countByAdder(sources: readonly ShelfSource[], selector: KnowledgeAdderSelector): number {
  let count = 0;
  for (const source of sources) {
    for (const version of source.versions) if (!version.removed && matchesSelector(version.provenance, selector)) count += 1;
  }
  return count;
}

/* ---------- what a file may be, before a request is sent ---------- */

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot).toLowerCase();
}

/** A file the shelf will not take, found without a request: its type or its size. */
export function precheckFile(file: Pick<File, "name" | "size">): "unsupported_type" | "too_large" | null {
  if (!(extensionOf(file.name) in KNOWLEDGE_FILE_TYPES)) return "unsupported_type";
  if (file.size > KNOWLEDGE_LIMITS.fileBytes) return "too_large";
  return null;
}

/* ---------- the words for a refusal ---------- */

export type Refusal = { status: number; code: string; error: string; body: Record<string, unknown> };

/** A refusal that means "this moved while you looked": re-read and try again. */
export const isKnowledgeConflict = (answer: Refusal) => answer.code === "agent_knowledge_revision_conflict";
export const isCredentialRefusal = (answer: Refusal) => answer.code === "agent_knowledge_credential";
/** The gate's refusal of anyone but the owner: a 401 or a 403 that is not one of the shelf's own (a tool-side lock or closed feeding). */
export const isOwnerRefusal = (answer: Refusal) =>
  answer.status === 401 || (answer.status === 403 && !answer.code.startsWith("agent_knowledge_") && !answer.code.startsWith("agent_feed_"));

export interface RefusalContext {
  filename?: string;
  /** A text addition: its size is worded as a text, not a file. */
  text?: boolean;
  locale: Locale;
}

/** The sentence for a refusal of an addition or a change, by its code (design §9.4's table, the brief's §3.3). */
export function refusalText(t: TFunction, answer: Refusal, context: RefusalContext): string {
  const filename = context.filename ?? "";
  const size = (bytes: unknown) => (typeof bytes === "number" ? formatArchiveBytes(bytes, t, context.locale) : "");
  switch (answer.code) {
    case "agent_knowledge_too_large":
      return context.text
        ? t("agent.knowledge.error.textTooLarge", { size: size(answer.body.bytes) })
        : t("agent.knowledge.error.tooLarge", { filename, size: size(answer.body.bytes) });
    case "agent_knowledge_unsupported_type": return t("agent.knowledge.error.type", { filename });
    case "agent_knowledge_extraction_failed":
      switch (answer.body.reason) {
        case "no_text": return t("agent.knowledge.error.noText", { filename });
        case "encrypted": return t("agent.knowledge.error.encrypted", { filename });
        case "timeout": return t("agent.knowledge.error.timeout", { filename });
        default: return t("agent.knowledge.error.extraction", { filename });
      }
    case "agent_knowledge_credential": return t("agent.knowledge.error.credential", { filename: filename || t("agent.knowledge.text") });
    case "agent_knowledge_full":
      switch (answer.body.limit) {
        case "sources": return t("agent.knowledge.error.fullSources");
        case "originalBytes": return t("agent.knowledge.error.fullOriginals");
        case "textBytes": return t("agent.knowledge.error.fullText");
        default: return t("agent.error.invalid", { detail: answer.error });
      }
    case "agent_knowledge_budget": return t("agent.knowledge.error.budget");
    case "agent_knowledge_revision_conflict": return t("agent.knowledge.changed");
    case "agent_knowledge_not_found": return t("agent.knowledge.gone");
    case "network": return t("agent.error.network");
    default: return isOwnerRefusal(answer) ? t("agent.knowledge.ownerOnly") : t("agent.error.invalid", { detail: answer.error });
  }
}

/** The pre-check's refusal, worded as the server's would be. */
export function precheckText(t: TFunction, kind: "unsupported_type" | "too_large", file: Pick<File, "name" | "size">, locale: Locale): string {
  return refusalText(
    t,
    { status: kind === "too_large" ? 413 : 415, code: `agent_knowledge_${kind}`, error: kind, body: { bytes: file.size } },
    { filename: file.name, locale },
  );
}

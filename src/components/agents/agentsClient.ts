"use client";

import { useEffect, useSyncExternalStore } from "react";

import type { AgentAvatar, AgentColour, AgentDefinition } from "@/lib/agents/definition";
import type { TFunction } from "@/lib/i18n";
import type { RoleId } from "@/lib/roles/types";

/*
 * The browser's agents (docs/design/agents-entity.md §9.1): one store for every
 * surface, like `team/workspacesClient.ts`. `GET /api/agents` clones every
 * agent's full history, so nothing here polls: the list is read when a surface
 * first mounts, when the selection moves to an agent, after each write, and
 * once for an agent key the files list names but the list does not (a seen-set
 * keeps that from looping). There is no timer in this module.
 */

/** One list row, as `/api/agents` serves it. */
export interface AgentRow {
  id: string;
  revision: number;
  definitionRevision: number;
  state: "active" | "archived";
  name: string;
  description: string;
  avatar: AgentAvatar;
  colour: AgentColour;
  baseRole: RoleId | null;
  engine: "claude" | "codex";
  model: string;
  effort: string | null;
  level: AgentDefinition["level"];
  askable: boolean;
  updatedAt: string;
  mainConversationId: string | null;
}

/** The full record, as `GET /api/agents/<id>` serves it. */
export interface AgentView {
  id: string;
  revision: number;
  definitionRevision: number;
  state: "active" | "archived" | "deleted";
  definition: AgentDefinition;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  mainConversationId: string | null;
  previousConversationIds: string[];
  trashExpiresAt: string | null;
}

export type AgentsError = null | "forbidden" | "unavailable";

export interface AgentsState {
  agents: AgentRow[] | null;
  loaded: boolean;
  error: AgentsError;
}

/** The answer of a call: the parsed body travels with a refusal, because a
    409 carries the record's `current` state and a chat refusal its conversation. */
export type AgentAnswer<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; code: string; error: string; body: Record<string, unknown> };

const INITIAL: AgentsState = { agents: null, loaded: false, error: null };
let state: AgentsState = INITIAL;
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let again = false;
/** Agent keys already looked for once because the files list named them. */
const seenMissing = new Set<string>();

function emit(next: AgentsState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getAgentsState(): AgentsState {
  return state;
}

/** Test-only: forget everything a previous case left behind. */
export function resetAgentsClientForTests(): void {
  state = INITIAL;
  inFlight = null;
  again = false;
  seenMissing.clear();
}

/** JSON to an agents route. Never throws: a network failure is an answer too. */
export async function agentRequest<T>(url: string, init: { method?: string; body?: unknown; form?: FormData } = {}): Promise<AgentAnswer<T>> {
  try {
    const response = await fetch(url, {
      method: init.method ?? (init.body === undefined && !init.form ? "GET" : "POST"),
      /* A multipart body carries its own boundary header. */
      headers: init.body === undefined || init.form ? undefined : { "Content-Type": "application/json" },
      body: init.form ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
      cache: "no-store",
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        code: typeof body.code === "string" ? body.code : `http_${response.status}`,
        error: typeof body.error === "string" ? body.error : `HTTP ${response.status}`,
        body,
      };
    }
    return { ok: true, status: response.status, body: body as T };
  } catch {
    return { ok: false, status: 0, code: "network", error: "network", body: {} };
  }
}

/** Reads the list once, or once more after the read in flight. */
export function refreshAgents(): Promise<void> {
  if (inFlight) {
    again = true;
    return inFlight;
  }
  inFlight = (async () => {
    do {
      again = false;
      const answer = await agentRequest<{ agents: AgentRow[] }>("/api/agents?includeArchived=true");
      if (answer.ok) {
        emit({ agents: Array.isArray(answer.body.agents) ? answer.body.agents : [], loaded: true, error: null });
      } else if (answer.status === 403) {
        emit({ agents: null, loaded: true, error: "forbidden" });
      } else {
        /* A failed read keeps the rows already drawn and says so. */
        emit({ agents: state.agents, loaded: true, error: "unavailable" });
      }
    } while (again);
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** The agents as drawn. The first surface to mount reads the list once. */
export function useAgents({ enabled = true }: { enabled?: boolean } = {}): AgentsState {
  useEffect(() => {
    if (enabled && !state.loaded && !inFlight) void refreshAgents();
  }, [enabled]);
  return useSyncExternalStore(subscribe, getAgentsState, () => INITIAL);
}

/** The selection moved to an agent: read the list again, once. */
export function refreshForSelection(): void {
  if (state.error !== "forbidden") void refreshAgents();
}

/**
 * Agent keys the files list names that the list does not hold: one read for
 * the whole set, and each key at most once, so an agent that was deleted (its
 * runs stay readable) cannot make this loop.
 */
export function noteUnknownAgentKeys(keys: readonly string[]): void {
  if (!state.loaded || state.error === "forbidden" || inFlight) return;
  const known = new Set((state.agents ?? []).map((agent) => agent.id));
  const fresh = keys.filter((key) => !known.has(key) && !seenMissing.has(key));
  if (!fresh.length) return;
  for (const key of fresh) seenMissing.add(key);
  void refreshAgents();
}

/** A write that succeeded: the list changed, read it again. */
async function afterWrite<T>(answer: AgentAnswer<T>): Promise<AgentAnswer<T>> {
  if (answer.ok) await refreshAgents();
  return answer;
}

const enc = encodeURIComponent;

export function fetchAgent(id: string): Promise<AgentAnswer<{ agent: AgentView }>> {
  return agentRequest(`/api/agents/${enc(id)}`);
}

export async function createAgentCall(name: string, clientRequestId: string): Promise<AgentAnswer<{ agent: AgentView; created: boolean }>> {
  return afterWrite(await agentRequest("/api/agents", { body: { name, clientRequestId } }));
}

export async function patchAgentCall(id: string, expectedRevision: number, fields: Record<string, unknown>): Promise<AgentAnswer<{ agent: AgentView }>> {
  return afterWrite(await agentRequest(`/api/agents/${enc(id)}`, { method: "PATCH", body: { expectedRevision, fields } }));
}

export async function duplicateAgentCall(id: string, clientRequestId: string): Promise<AgentAnswer<{ agent: AgentView; created: boolean }>> {
  return afterWrite(await agentRequest(`/api/agents/${enc(id)}/duplicate`, { body: { clientRequestId } }));
}

export async function archiveAgentCall(id: string, expectedRevision: number): Promise<AgentAnswer<{ agent: AgentView }>> {
  return afterWrite(await agentRequest(`/api/agents/${enc(id)}/archive`, { body: { expectedRevision } }));
}

export async function restoreAgentCall(id: string, expectedRevision: number): Promise<AgentAnswer<{ agent: AgentView }>> {
  return afterWrite(await agentRequest(`/api/agents/${enc(id)}/restore`, { body: { expectedRevision } }));
}

export async function deleteAgentCall(id: string, expectedRevision: number, confirmName: string): Promise<AgentAnswer<{ agent: AgentView }>> {
  return afterWrite(await agentRequest(`/api/agents/${enc(id)}`, { method: "DELETE", body: { expectedRevision, confirmName } }));
}

export function startAgentChatCall(id: string, body: { clientAttemptId: string; prompt: string; fresh?: boolean }): Promise<AgentAnswer<{ conversationId: string; agent: AgentView }>> {
  return agentRequest(`/api/agents/${enc(id)}/chat`, { body });
}

/** A key for one submit of a form, kept by the caller across a retry. */
export function mintClientId(prefix: string): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

type Translate = TFunction;

/** The words for a refusal. The server's own text is English: it follows a
    localized lead only as detail. */
export function agentErrorText(t: Translate, code: string, detail: string, name = ""): string {
  switch (code) {
    case "agent_name_taken": return t("agent.error.nameTaken");
    case "agent_invalid": return t("agent.error.invalid", { detail });
    case "agent_archived": return t("agent.error.archived", { name });
    case "agent_not_archived": return t("agent.error.notArchived");
    case "agent_confirm_mismatch": return t("agent.error.confirmMismatch");
    case "agent_revision_conflict": return t("agent.error.changed");
    case "agent_chat_exists": return t("agent.error.chatExists");
    case "agent_not_found": return t("agent.notFound");
    case "network": return t("agent.error.network");
    default: return t("agent.error.invalid", { detail });
  }
}

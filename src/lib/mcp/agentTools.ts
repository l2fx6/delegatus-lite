import { agentAskQueue } from "@/lib/agents/asks";
import { foldAgentName } from "@/lib/agents/definition";
import { resolveAgentReference } from "@/lib/agents/reference";
import { listAgents, type AgentRecord } from "@/lib/agents/store";

import { McpDispatchVerdictError, McpToolRefusal, McpUnadmittedRefusal, type McpToolArgs, type McpToolPayload } from "./server";

/**
 * `list_agents`, `get_agent` and `ask_agent` (docs/design/agents-entity.md
 * §6.1). The reads answer from the agents store in this process; the ask goes
 * to the Viewer, which owns the runs, with the caller this server attributed.
 * Workspace members are refused by the workspace fence, and an agent's own run
 * by the agent tool contract, before any of these runs.
 */

export interface AgentToolCaller {
  kind: "manager" | "agent" | "gateway" | "unidentified";
  conversationId: string | null;
  via?: { deputy: string };
}

function busy(id: string): { running: number; queued: number } {
  const queue = agentAskQueue(id);
  return { running: queue.running.length, queued: queue.queued.length };
}

function agentRow(agent: AgentRecord) {
  const { definition } = agent;
  return {
    id: agent.id,
    name: definition.name,
    description: definition.description,
    baseRole: definition.baseRole,
    runtime: { engine: definition.engine, model: definition.model, effort: definition.effort },
    level: definition.level,
    askable: definition.askable,
    state: agent.state,
    /* The knowledge shelf is lane 1c; nothing is summarised until it exists. */
    knowledge: null,
    busy: busy(agent.id),
  };
}

export function listAgentsTool(args: McpToolArgs): McpToolPayload {
  const query = typeof args.query === "string" ? foldAgentName(args.query) : "";
  const agents = listAgents({ includeArchived: args.includeArchived === true })
    .filter(agent => !query || foldAgentName(agent.definition.name).includes(query) || foldAgentName(agent.definition.description).includes(query))
    .map(agentRow);
  return { agents, total: agents.length };
}

export function getAgentTool(args: McpToolArgs): McpToolPayload {
  const agent = typeof args.agent === "string" ? resolveAgentReference(args.agent) : null;
  if (!agent || agent.state === "deleted") throw new McpToolRefusal("no agent has that id or name", { code: "agent_not_found", retryable: false });
  const { definition } = agent;
  return {
    agent: {
      ...agentRow(agent),
      instructions: definition.instructions,
      sandbox: definition.sandbox,
      web: definition.web,
      concurrency: definition.concurrency,
      scope: definition.scope,
      feeding: definition.feeding,
      memory: definition.memory,
      definitionRevision: agent.definitionRevision,
      updatedAt: agent.updatedAt,
      /* The knowledge index (titles, dates, versions, who added each) arrives with lane 1c. */
      knowledgeIndex: null,
    },
  };
}

/** What the Viewer route trusts as the asker: this server's attribution only. */
export function askCallerBody(caller: AgentToolCaller): { kind: AgentToolCaller["kind"]; conversationId: string | null; deputyConversationId: string | null } {
  const conversationId = caller.conversationId?.startsWith("conversation_") ? caller.conversationId : null;
  const deputy = caller.via?.deputy?.startsWith("conversation_") ? caller.via.deputy : null;
  return { kind: conversationId || caller.kind === "gateway" ? caller.kind : "unidentified", conversationId, deputyConversationId: deputy };
}

/** The ask's body: the tool's own arguments, never a caller they state. */
export function askDispatchBody(args: McpToolArgs, caller: AgentToolCaller): Record<string, unknown> {
  return {
    clientRequestId: args.clientRequestId,
    agent: args.agent,
    question: args.question,
    ...(args.level !== undefined ? { level: args.level } : {}),
    ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
    ...(args.notify !== undefined ? { notify: args.notify } : {}),
    caller: askCallerBody(caller),
  };
}

/** One receipt owner per asker, so a key another caller reuses never replays this caller's ask. */
export function askReceiptScope(caller: AgentToolCaller): string {
  return `agent-ask:${caller.kind}:${caller.conversationId ?? "operator"}`;
}

/**
 * The refusals the Viewer makes before it admits an ask, and whether the same
 * call can succeed later. None of them starts a run or holds a slot, so none
 * burns the caller's `clientRequestId`: the claim is released and a repeat under
 * the same key asks again (an archived agent restored, a full queue drained).
 */
const PRE_ADMISSION_REFUSALS: Record<string, boolean> = {
  agent_invalid: false, agent_not_found: false, agent_archived: false, agent_not_askable: false,
  agent_level_unavailable: false, agent_scope_refused: false, agent_depth: false, agent_ask_request_conflict: false,
  agent_caller_unidentified: true, agent_caller_unknown: true, agent_busy: true, agent_ask_quota: true,
};

export async function askAgentTool(
  args: McpToolArgs,
  caller: AgentToolCaller,
  dispatch: (pathname: string, body: Record<string, unknown>, headers: Record<string, string>) => Promise<Record<string, unknown>>,
  headers: Record<string, string>,
): Promise<McpToolPayload> {
  let answer: Record<string, unknown>;
  try { answer = await dispatch("/api/agents/ask", askDispatchBody(args, caller), headers); }
  catch (error) {
    const code = error instanceof McpDispatchVerdictError ? error.details.code : undefined;
    const status = error instanceof McpDispatchVerdictError ? error.details.status : undefined;
    /* A 4xx with a pre-admission code is a refusal; a 502 carries an admitted ask and stays receipted. */
    if (error instanceof McpDispatchVerdictError && typeof code === "string" && typeof status === "number" && status >= 400 && status < 500 && Object.hasOwn(PRE_ADMISSION_REFUSALS, code)) {
      throw new McpUnadmittedRefusal(error.message, { code, retryable: PRE_ADMISSION_REFUSALS[code] });
    }
    throw error;
  }
  const { ok, ...ask } = answer;
  void ok;
  return ask;
}

/* ── feed_agent (docs/design/agents-entity.md §4.1, §4.4–§4.6, §6.1) ─────── */

/** The addition's body: the tool's own arguments, never a caller or adder they state. */
export function feedDispatchBody(args: McpToolArgs, caller: AgentToolCaller): Record<string, unknown> {
  return {
    clientRequestId: args.clientRequestId,
    agent: args.agent,
    title: args.title,
    text: args.text,
    ...(args.source !== undefined ? { source: args.source } : {}),
    ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
    caller: askCallerBody(caller),
  };
}

/** One receipt owner per feeder, so a key another caller reuses never replays this caller's addition. */
export function feedReceiptScope(caller: AgentToolCaller): string {
  return `agent-feed:${caller.kind}:${caller.conversationId ?? "operator"}`;
}

/**
 * The Viewer's refusals of an addition, and whether the same call can succeed
 * later. Every one is made before anything is stored, so none burns the
 * caller's `clientRequestId`: the claim is released and a repeat under the
 * same key adds once the cause is gone (tomorrow's quota, a free store, a
 * conversation the registry has caught up with).
 */
const FEED_REFUSALS: Record<string, boolean> = {
  agent_invalid: false, agent_not_found: false, agent_archived: false, agent_scope_refused: false, agent_tool_refused: false,
  agent_feed_closed: false, agent_feed_locked: false, agent_feed_credential: false, agent_knowledge_invalid: false,
  agent_knowledge_too_large: false, agent_knowledge_not_found: false, agent_knowledge_full: false,
  agent_knowledge_request_conflict: false, agent_knowledge_forbidden: false, agent_caller_forged: false,
  agent_caller_unidentified: true, agent_caller_unknown: true, agent_feed_quota: true, agent_feed_busy: true,
};

export async function feedAgentTool(
  args: McpToolArgs,
  caller: AgentToolCaller,
  dispatch: (pathname: string, body: Record<string, unknown>, headers: Record<string, string>) => Promise<Record<string, unknown>>,
  headers: Record<string, string>,
): Promise<McpToolPayload> {
  let answer: Record<string, unknown>;
  try { answer = await dispatch("/api/agents/feed", feedDispatchBody(args, caller), headers); }
  catch (error) {
    const code = error instanceof McpDispatchVerdictError ? error.details.code : undefined;
    const status = error instanceof McpDispatchVerdictError ? error.details.status : undefined;
    if (error instanceof McpDispatchVerdictError && typeof code === "string" && typeof status === "number" && status >= 400 && status < 600 && Object.hasOwn(FEED_REFUSALS, code)) {
      throw new McpUnadmittedRefusal(error.message, { code, retryable: FEED_REFUSALS[code] });
    }
    throw error;
  }
  const { ok, ...feed } = answer;
  void ok;
  return feed;
}

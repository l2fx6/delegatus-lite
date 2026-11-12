import type { NextRequest } from "next/server";

import { waitForStateLock } from "@/lib/state/lockWait";

import { AgentStoreError, ensureAgentHome, getAgent, recordAgentMainConversation, type AgentRecord } from "./store";

/**
 * The agent's main chat (docs/design/agents-entity.md §3.1 "Chat", §5 "Chat",
 * "Start fresh"). A chat run is an ordinary conversation started from the
 * agent's definition through the ordinary spawn lane, with three things that
 * make it the agent's:
 *
 * - its cwd is the agent home, which the scanner groups under `agent-<id>` by
 *   path alone (`agentIdFromHomePath`), live or deleted;
 * - its explicit project is `agent-<id>`, so ownership outranks the cwd and the
 *   agent key's allowed accounts fence the account pick (§2.5);
 * - a durable `agent` membership, which every engine start reads to compose
 *   the agent block in its own system channel (§3.4).
 *
 * Follow-up messages go through the existing conversation surface. Start
 * fresh starts a new main chat; the one it replaces stays linked.
 */

export type AgentLaunch = { agentId: string; mode: "chat"; sandbox: "restricted" | "full" };

export interface AgentChatDependencies {
  /** Run one spawn request in process with the agent seam set. */
  spawn(body: Record<string, unknown>, agentLaunch: AgentLaunch): Promise<{ status: number; body: Record<string, unknown> }>;
  /** The conversation an earlier attempt with this id already launched. */
  conversationForAttempt(clientAttemptId: string): Promise<string | null>;
  now?(): string;
}

export type AgentChatResult =
  | { ok: true; status: 200 | 201; started: boolean; conversationId: string; agent: AgentRecord; spawn?: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string; conversationId?: string; spawn?: Record<string, unknown> };

const PROMPT_MAX_BYTES = 32_000;

export async function startAgentChat(
  id: string,
  input: { clientAttemptId?: unknown; prompt?: unknown; fresh?: unknown },
  dependencies: AgentChatDependencies,
): Promise<AgentChatResult> {
  if (typeof input.clientAttemptId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.clientAttemptId)) {
    return { ok: false, status: 400, code: "agent_invalid", error: "clientAttemptId must be 8-128 URL-safe characters" };
  }
  if (input.fresh !== undefined && typeof input.fresh !== "boolean") return { ok: false, status: 400, code: "agent_invalid", error: "fresh must be a boolean" };
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) return { ok: false, status: 400, code: "agent_invalid", error: "prompt is required: a chat starts with your first message" };
  if (Buffer.byteLength(prompt, "utf8") > PROMPT_MAX_BYTES) return { ok: false, status: 413, code: "agent_invalid", error: `prompt must be at most ${PROMPT_MAX_BYTES} bytes` };

  const agent = getAgent(id);
  if (!agent || agent.state === "deleted") return { ok: false, status: 404, code: "agent_not_found", error: "agent not found" };
  if (agent.state === "archived") return { ok: false, status: 409, code: "agent_archived", error: `${agent.definition.name} is archived` };

  const replay = await dependencies.conversationForAttempt(input.clientAttemptId);
  if (agent.mainConversationId && input.fresh !== true && replay !== agent.mainConversationId) {
    return {
      ok: false, status: 409, code: "agent_chat_exists", conversationId: agent.mainConversationId,
      error: "the agent already has a main chat; send to that conversation, or start fresh",
    };
  }

  const { definition } = agent;
  const body: Record<string, unknown> = {
    engine: definition.engine,
    model: definition.model,
    ...(definition.effort ? { effort: definition.effort } : {}),
    ...(definition.account !== "auto" ? { account: definition.account } : {}),
    cwd: ensureAgentHome(agent.id),
    project: agent.id,
    title: definition.name,
    prompt,
    clientAttemptId: input.clientAttemptId,
  };
  const response = await dependencies.spawn(body, { agentId: agent.id, mode: "chat", sandbox: definition.sandbox });
  const conversationId = typeof response.body.conversationId === "string" ? response.body.conversationId : null;
  if (response.status >= 400 || response.body.ok !== true || !conversationId) {
    const error = typeof response.body.error === "string" ? response.body.error : "the chat could not be started";
    const code = typeof response.body.code === "string" ? response.body.code : "agent_chat_failed";
    return { ok: false, status: response.status >= 400 ? response.status : 502, code, error, spawn: response.body };
  }
  /* The conversation is launched; only its link to the agent is still to be
     written, so a busy agents store is waited for under the state lock rather
     than answered with a launched conversation that is not linked. The spawn
     stays outside the wait: a retry of it would start a second chat. */
  const outcome = await waitForStateLock("agents.chat-record", (): { value: AgentRecord } | { refusal: AgentStoreError } => {
    try { return { value: recordAgentMainConversation(agent.id, conversationId, dependencies.now?.()) }; }
    catch (error) {
      if (error instanceof AgentStoreError) return { refusal: error };
      throw error;
    }
  });
  if ("refusal" in outcome) {
    return { ok: false, status: 409, code: outcome.refusal.code, error: outcome.refusal.message, conversationId };
  }
  const recorded = outcome.value;
  const started = replay !== conversationId;
  return { ok: true, status: started ? 201 : 200, started, conversationId, agent: recorded, spawn: response.body };
}

/** Production: the operator's own in-process spawn lane, the same one the
    MCP server and scheduled reports use, with the agent seam added. */
export const productionAgentChatDependencies: AgentChatDependencies = {
  async spawn(body, agentLaunch) {
    const [{ executeSpawnRequest, productionSpawnCommandDependencies }, { ensureOperatorSpawnCapability }, { VIEWER_SPAWN_CAPABILITY_HEADER }, { internalSpawnHeaders }] = await Promise.all([
      import("@/lib/agent/spawnCommand"), import("@/lib/agent/operatorCapability"), import("@/lib/agent/spawnPolicy"), import("@/lib/agent/autonomousConversation"),
    ]);
    const request = { headers: internalSpawnHeaders(ensureOperatorSpawnCapability(), VIEWER_SPAWN_CAPABILITY_HEADER), json: async () => body } as unknown as NextRequest;
    const response = await executeSpawnRequest(request, { ...productionSpawnCommandDependencies, agentLaunch: () => agentLaunch });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  },
  async conversationForAttempt(clientAttemptId) {
    const { agentRegistry } = await import("@/lib/agent/registry");
    return agentRegistry().spawnReceiptForClientAttempt(clientAttemptId)?.conversationId ?? null;
  },
};

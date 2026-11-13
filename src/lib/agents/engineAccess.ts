import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";

import { agentEngineAccess, agentRunFromMemberships, effectiveRunLevel, type AgentEngineAccess } from "./levels";
import { getAgent } from "./store";

/**
 * The engine tool list one engine start of an agent run gets
 * (docs/design/agents-entity.md §7.2), read from the run's durable `agent`
 * membership and the agent's CURRENT definition at every start, a resume and
 * a migration successor included, the way the relay rebuilds its profile for
 * every turn. Nothing the run says reaches it, so a resume cannot widen it.
 *
 * Undefined for every conversation that is not an agent run. An agent run
 * whose agent cannot be read starts at Answer only, the narrowest level,
 * never with the ordinary full tool set; a busy store throws, so the start
 * retries as it does for the agent block.
 */
export function agentEngineAccessForConversation(
  registry: { conversationMemberships(id: ViewerConversationId): readonly { kind: string; containerId: string; role: string; slot: string }[] } | null | undefined,
  conversationId: string | null | undefined,
): AgentEngineAccess | undefined {
  if (!registry || !conversationId?.startsWith("conversation_")) return undefined;
  const run = agentRunFromMemberships(registry.conversationMemberships(conversationId as ViewerConversationId));
  if (!run) return undefined;
  const agent = getAgent(run.agentId);
  if (!agent || agent.state === "deleted") return agentEngineAccess("answer", { web: false });
  return agentEngineAccess(effectiveRunLevel(run, agent.definition), agent.definition);
}

/** The Claude host options of that access; empty for an ordinary conversation. */
export function claudeAgentAccessOptions(access: AgentEngineAccess | undefined): { tools?: string[] } {
  return access?.claudeTools ? { tools: access.claudeTools } : {};
}

/** The Codex host options of that access; empty for an ordinary conversation.
    A read-only sandbox replaces the attempt's permission profile, which would
    otherwise grant writes in its scratch. */
export function codexAgentAccessOptions(access: AgentEngineAccess | undefined): {
  sandbox?: string; permissionProfile?: undefined; permissionProfileConfig?: undefined; disabledFeatures?: string[];
} {
  if (!access) return {};
  return {
    ...(access.codexSandbox ? { sandbox: access.codexSandbox, permissionProfile: undefined, permissionProfileConfig: undefined } : {}),
    ...(access.codexDisabledFeatures?.length ? { disabledFeatures: access.codexDisabledFeatures } : {}),
  };
}

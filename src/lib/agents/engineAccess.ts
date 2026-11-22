import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";

import { agentEngineAccess, agentRunFromMemberships, effectiveRunLevel, type AgentEngineAccess } from "./levels";
import { RUN_CONVERSATION_ID } from "./knowledgeStore";
import { runScratchDirectory } from "./knowledgeSnapshot";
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
  sandbox?: "restricted" | "full" | null,
): AgentEngineAccess | undefined {
  if (!registry || !conversationId?.startsWith("conversation_")) return undefined;
  const run = agentRunFromMemberships(registry.conversationMemberships(conversationId as ViewerConversationId));
  if (!run) return undefined;
  const agent = getAgent(run.agentId);
  if (!agent || agent.state === "deleted") return agentEngineAccess("answer", { web: false }, sandbox);
  return agentEngineAccess(effectiveRunLevel(run, agent.definition), agent.definition, sandbox);
}

/**
 * The Claude host options of an agent run, empty for an ordinary conversation:
 * the tool list, the mark that makes the host start a restricted run in a
 * permission mode the CLI accepts (`agentRun`), and the run's scratch as
 * an additional folder, because a restricted run's file tools reach only its
 * working directories and a Work ask's working directory is its worktree.
 * This one run folder holds its knowledge copy and operator attachments; no
 * agent home, inbox or sibling run is added to the allowed directories.
 * `sandbox` is the launch profile's: the restricted boundary does not confine a
 * shell, so a restricted Work run starts without one (levels.ts).
 */
export function claudeAgentRunOptions(
  registry: Parameters<typeof agentEngineAccessForConversation>[0],
  conversationId: string | null | undefined,
  sandbox: "restricted" | "full" | null | undefined,
): { tools?: string[]; agentRun?: true; addDirs?: string[] } {
  const access = agentEngineAccessForConversation(registry, conversationId, sandbox);
  if (!access) return {};
  const run = agentRunFromMemberships(registry!.conversationMemberships(conversationId as ViewerConversationId));
  return {
    ...(access.claudeTools ? { tools: access.claudeTools } : {}),
    agentRun: true,
    ...(run && RUN_CONVERSATION_ID.test(conversationId!) ? { addDirs: [runScratchDirectory(run.agentId, conversationId!)] } : {}),
  };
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

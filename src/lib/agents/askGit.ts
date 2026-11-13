import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { AGENT_GIT_PUSH_REFUSED_ENV } from "@/lib/git/agentHistoryGuard";

import { agentRunFromMemberships } from "./levels";

/**
 * The git fence of an agent's own run (docs/design/agents-entity.md §6.3,
 * "Fences of a Work ask", enforcement 3): no run of an agent pushes. A Work
 * ask's commits reach its caller on the ask's branch, which the Viewer
 * records at settle; a home run has no checkout to push from at all.
 *
 * Read from the run's durable `agent` membership at every engine start (a
 * fresh spawn, a resume, startup adoption, an account migration), through the
 * one function each start path already calls for the stage git guard, so a
 * resume cannot shed it. The flag reaches only the launch source the agent
 * git guard is built from (src/lib/git/agentHistoryGuard.ts), which bakes the
 * refusal into the generated hooks and command shim the run is given.
 *
 * A membership read that fails throws, so the start retries rather than
 * starting the run without its fence.
 */
export function agentRunGitBinding(
  registry: { conversationMemberships(id: ViewerConversationId): readonly { kind: string; containerId: string; role: string; slot: string }[] },
  conversationId: string | null | undefined,
): Record<string, string> {
  if (!conversationId?.startsWith("conversation_")) return {};
  const run = agentRunFromMemberships(registry.conversationMemberships(conversationId as ViewerConversationId));
  return run ? { [AGENT_GIT_PUSH_REFUSED_ENV]: run.mode === "ask" ? `agent-ask:${run.runId ?? "unknown"}` : "agent-chat" } : {};
}

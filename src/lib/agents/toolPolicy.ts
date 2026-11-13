import { isAgentProjectKey } from "./key";
import type { AgentRunMembership } from "./levels";

/**
 * The Delegatus MCP surface of an agent's own run (docs/design/agents-entity.md
 * §7.2): a closed list, for every level and for chat and ask runs alike.
 *
 * - `leave_lesson`, for its own scopes: a lesson at the role or project level
 *   (in the agent home both land under the agent's key) or `none`; never the
 *   machine level, a rewrite of a rule it reads, or a problem report;
 * - `get_agent` and `feed_agent`, for itself;
 * - `conversation_messages`, for its own runs, named by conversation id.
 *
 * Everything else is refused with `agent_tool_refused`; `ask_agent` with
 * `agent_depth`, because an agent asking agents is deferred (§6.2, §12). The
 * check is keyed on the run's durable `agent` membership, never on a role
 * string or an argument, so a run cannot talk its way out of it.
 */

export type AgentToolVerdict =
  | { allowed: true }
  | { allowed: false; code: "agent_tool_refused" | "agent_depth"; error: string; retryable?: true };

export const AGENT_RUN_TOOLS: readonly string[] = ["leave_lesson", "get_agent", "feed_agent", "conversation_messages"];

export interface AgentToolLookups {
  /** The agent an id or a name resolves to, or null. */
  agentIdFor(reference: string): string | null;
  /** The agent run a conversation is, from its memberships, or null. */
  agentRunOf(conversationId: string): Pick<AgentRunMembership, "agentId"> | null;
}

const ALLOWED: AgentToolVerdict = { allowed: true };

function refused(tool: string, why: string): AgentToolVerdict {
  return { allowed: false, code: "agent_tool_refused", error: `An agent's run reaches only leave_lesson, get_agent, feed_agent and conversation_messages, each for itself; ${tool} ${why}, so Delegatus refused it.` };
}

/**
 * The verdict while Delegatus cannot read who is calling (an attribution or
 * membership read failed): the caller may be an agent's own run, so the fence
 * stays up for every tool and the call can be repeated once the read works.
 */
export function agentRunUnreadableVerdict(tool: string): AgentToolVerdict {
  return { allowed: false, code: "agent_tool_refused", retryable: true, error: `Delegatus could not read which conversation is calling, so ${tool} was refused; an agent's own run reaches only a short list of tools. Repeat the call shortly.` };
}

export function permitAgentRunTool(run: Pick<AgentRunMembership, "agentId">, tool: string, args: Record<string, unknown>, lookups: AgentToolLookups): AgentToolVerdict {
  if (tool === "ask_agent") {
    return { allowed: false, code: "agent_depth", error: "An agent's own run cannot ask an agent; agents asking agents is not available. Answer from what you know, or say what you would need." };
  }
  if (!AGENT_RUN_TOOLS.includes(tool)) return refused(tool, "is outside that list");
  if (tool === "get_agent" || tool === "feed_agent") {
    const reference = typeof args.agent === "string" ? args.agent.trim() : "";
    const target = !reference ? null : isAgentProjectKey(reference) ? reference : lookups.agentIdFor(reference);
    return target === run.agentId ? ALLOWED : refused(tool, "names another agent");
  }
  if (tool === "conversation_messages") {
    if (typeof args.conversationId !== "string" || args.transcriptPath !== undefined || args.selectedContext !== undefined) {
      return refused(tool, "must name one of your own runs by conversationId");
    }
    return lookups.agentRunOf(args.conversationId)?.agentId === run.agentId ? ALLOWED : refused(tool, "names a conversation that is not one of your runs");
  }
  /* leave_lesson */
  const lesson = args.lesson as { scope?: unknown } | undefined;
  if (args.rewrite !== undefined || args.problem !== undefined) return refused(tool, "may only leave a lesson or none");
  if (lesson && lesson.scope === "machine") return refused(tool, "may not write a machine-wide lesson");
  return ALLOWED;
}

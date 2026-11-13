import { foldAgentName } from "./definition";
import { isAgentProjectKey } from "./key";
import { getAgent, listAgents, type AgentRecord } from "./store";

/** An agent by its id or its name, ignoring case (agents-entity.md §3.2 #2).
    Archived and deleted agents are returned, so each caller can name its own
    refusal for them. */
export function resolveAgentReference(reference: string): AgentRecord | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  if (isAgentProjectKey(trimmed)) return getAgent(trimmed);
  const folded = foldAgentName(trimmed);
  return listAgents({ includeArchived: true }).find(agent => foldAgentName(agent.definition.name) === folded) ?? null;
}

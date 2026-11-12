import type { TFunction } from "@/lib/i18n";
import { agentErrorText, archiveAgentCall, duplicateAgentCall, mintClientId, refreshAgents, restoreAgentCall, type AgentView } from "./agentsClient";

type Translate = TFunction;

/** What an action on one agent needs to know about it. */
export interface AgentTarget {
  id: string;
  name: string;
  revision: number;
  state: "active" | "archived";
}

export type ActionResult = { ok: true; agent: AgentView } | { ok: false; text: string };

/** Archive, restore or duplicate, with the refusal already in words. A revision
    conflict reads the list again so the next try carries the current revision. */
export async function runAgentAction(t: Translate, kind: "archive" | "restore" | "duplicate", target: AgentTarget): Promise<ActionResult> {
  const answer = kind === "duplicate"
    ? await duplicateAgentCall(target.id, mintClientId("dup"))
    : kind === "archive"
      ? await archiveAgentCall(target.id, target.revision)
      : await restoreAgentCall(target.id, target.revision);
  if (answer.ok) return { ok: true, agent: answer.body.agent };
  if (answer.code === "agent_revision_conflict") void refreshAgents();
  return { ok: false, text: agentErrorText(t, answer.code, answer.error, target.name) };
}

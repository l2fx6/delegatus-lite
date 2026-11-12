import { NextResponse, type NextRequest } from "next/server";

import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { waitForStateLock } from "@/lib/state/lockWait";
import { refuseAnonymous, teamActor } from "@/lib/team/actor";

import { AgentMemoryError, agentMemoryView, changeAgentMemory } from "./memory";
import { getAgent } from "./store";

/**
 * `/api/agents/<id>/memory`, what the agent page's Memory tab calls
 * (docs/design/agents-entity.md §6.5, §9.2): the learned-rules window filtered
 * to the agent's scope `project:agent-<id>`.
 *
 * - `GET` answers `{ memory }` (`AgentMemoryView`): the scope revision, the
 *   active rules in the order a start reads them, each with its earlier texts,
 *   and the rules that left, each restorable; `enabled: false` while learned
 *   rules are off on the installation.
 * - `POST { action, ruleId, expectedRevision, rule?, why? }` makes one change
 *   (edit, remove, restore, revert) and answers `{ rule, memory }`; a moved
 *   revision is refused 409 with the current `memory`.
 *
 * Owner-only at the gate (`src/lib/team/workspaceRoutes.ts`); an agent session
 * is refused here as well, read or write: an agent changes its memory only
 * through `leave_lesson`, which proves the run it is.
 */

const headers = { "Cache-Control": "no-store" };

const STATUS: Record<AgentMemoryError["code"], number> = {
  agent_memory_invalid: 400,
  agent_memory_not_found: 404,
  agent_memory_revision_conflict: 409,
  agent_memory_refused: 409,
};

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers });
}

function gate(req: NextRequest, write: boolean): NextResponse | null {
  if (write) {
    const rejection = rejectCrossOrigin(req);
    if (rejection) return rejection;
  }
  const actor = teamActor(req);
  const anonymous = refuseAnonymous(actor);
  if (anonymous) return anonymous;
  if (actor.kind === "agent") return json({ error: "an agent session cannot read or change an agent's memory here; leave_lesson writes it", code: "agent_forbidden" }, 403);
  return null;
}

/** An agent that was deleted has no memory tab; an archived one keeps it. */
async function liveAgent(id: string): Promise<NextResponse | null> {
  const agent = await waitForStateLock("agents.memory-agent", () => getAgent(id));
  return !agent || agent.state === "deleted" ? json({ error: "agent not found", code: "agent_not_found" }, 404) : null;
}

export async function agentMemoryResponse(req: NextRequest, id: string): Promise<NextResponse> {
  const refused = gate(req, false) ?? await liveAgent(id);
  if (refused) return refused;
  return json({ memory: await agentMemoryView(id) });
}

export async function changeAgentMemoryResponse(req: NextRequest, id: string, now?: string): Promise<NextResponse> {
  const refused = gate(req, true) ?? await liveAgent(id);
  if (refused) return refused;
  let body: unknown;
  try { body = await req.json(); }
  catch { return json({ error: "invalid JSON", code: "agent_memory_invalid" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "request body must be an object", code: "agent_memory_invalid" }, 400);
  try {
    const outcome = await waitForStateLock("agents.memory-change", (): { rule: ReturnType<typeof changeAgentMemory> } | { refusal: AgentMemoryError } => {
      try { return { rule: changeAgentMemory(id, body as Record<string, unknown>, now) }; }
      catch (error) {
        if (error instanceof AgentMemoryError) return { refusal: error };
        throw error;
      }
    });
    if ("refusal" in outcome) throw outcome.refusal;
    return json({ rule: { id: outcome.rule.id, state: outcome.rule.state }, memory: await agentMemoryView(id) });
  } catch (error) {
    if (!(error instanceof AgentMemoryError)) throw error;
    const current = error.code === "agent_memory_revision_conflict" ? { memory: await agentMemoryView(id) } : {};
    return json({ error: error.message, code: error.code, ...(error.refusal ? { refusal: error.refusal } : {}), ...current }, STATUS[error.code]);
  }
}

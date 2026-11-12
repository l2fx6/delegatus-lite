import { NextResponse, type NextRequest } from "next/server";

import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { actorMemberId, refuseAnonymous, teamActor } from "@/lib/team/actor";
import { waitForStateLock } from "@/lib/state/lockWait";

import { productionAgentChatDependencies, startAgentChat, type AgentChatDependencies } from "./chat";
import type { AgentEngine } from "./definition";
import {
  AgentStoreError,
  archiveAgent,
  createAgent,
  deleteAgent,
  duplicateAgent,
  errorClass,
  getAgent,
  listAgents,
  purgeExpiredAgentTrash,
  restoreAgent,
  restoreAgentRevision,
  updateAgent,
  type AgentRecord,
} from "./store";

/**
 * `/api/agents` (docs/design/agents-entity.md §5): create, read, list, edit
 * with a revision check, duplicate, archive, restore, delete to a 30-day
 * trash, and start the agent's chat. The routes are owner-only at the gate
 * (`src/lib/team/workspaceRoutes.ts`); a write from an agent session is
 * refused here as well, because no tool, caller or agent run may change an
 * agent's definition (§3.2).
 */

const headers = { "Cache-Control": "no-store" };

const STATUS: Record<AgentStoreError["code"], number> = {
  agent_not_found: 404,
  agent_revision_conflict: 409,
  agent_name_taken: 409,
  agent_invalid: 400,
  agent_archived: 409,
  agent_not_archived: 409,
  agent_confirm_mismatch: 400,
  agent_request_conflict: 409,
};

/** Run a store operation under the state lock. A refusal is an answer, not a
    lock failure, so it leaves the lock's diagnostics and is rethrown here. */
async function locked<T>(site: string, operation: () => T): Promise<T> {
  const outcome = await waitForStateLock(site, (): { value: T } | { refusal: AgentStoreError } => {
    try { return { value: operation() }; }
    catch (error) {
      if (error instanceof AgentStoreError) return { refusal: error };
      throw error;
    }
  });
  if ("refusal" in outcome) throw outcome.refusal;
  return outcome.value;
}

/** Trash past its 30 days goes at the next write; housekeeping never fails
    the write that triggered it. */
function purgeTrash(now?: string): void {
  try { purgeExpiredAgentTrash(now); }
  catch (error) { console.warn(`[agents] trash purge deferred to the next write (${errorClass(error)})`); }
}

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers });
}

function failure(error: unknown): NextResponse {
  if (error instanceof AgentStoreError) return agentStoreFailure(error);
  throw error;
}

export function agentStoreFailure(error: AgentStoreError): NextResponse {
  return json({ error: error.message, code: error.code, ...(error.current ? { current: agentView(error.current) } : {}) }, STATUS[error.code]);
}

/** The full record, as the agent page reads it. */
export function agentView(agent: AgentRecord) {
  return {
    id: agent.id,
    revision: agent.revision,
    definitionRevision: agent.definitionRevision,
    state: agent.state,
    definition: agent.definition,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    createdBy: agent.createdBy,
    archivedAt: agent.archivedAt,
    deletedAt: agent.deletedAt,
    mainConversationId: agent.mainConversationId,
    previousConversationIds: agent.previousConversationIds,
    revisions: agent.history.map(entry => ({ revision: entry.revision, savedAt: entry.savedAt, name: entry.definition.name })),
    duplicatedFrom: agent.duplicatedFrom,
    trashExpiresAt: agent.trash?.expiresAt ?? null,
  };
}

/** One list row, the way the project list carries a project. */
function agentRow(agent: AgentRecord) {
  const { definition } = agent;
  return {
    id: agent.id,
    revision: agent.revision,
    definitionRevision: agent.definitionRevision,
    state: agent.state,
    name: definition.name,
    description: definition.description,
    avatar: definition.avatar,
    colour: definition.colour,
    baseRole: definition.baseRole,
    engine: definition.engine,
    model: definition.model,
    effort: definition.effort,
    level: definition.level,
    askable: definition.askable,
    updatedAt: agent.updatedAt,
    mainConversationId: agent.mainConversationId,
  };
}

export async function readBody(req: NextRequest): Promise<Record<string, unknown> | NextResponse> {
  let body: unknown;
  try { body = await req.json(); }
  catch { return json({ error: "invalid JSON", code: "agent_invalid" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "request body must be an object", code: "agent_invalid" }, 400);
  return body as Record<string, unknown>;
}

/** A write needs the operator (or the owner on a team install) or the Viewer
    itself; an agent session is refused whatever its capability. */
export function writeGate(req: NextRequest): { memberId: string | null } | NextResponse {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const actor = teamActor(req);
  const anonymous = refuseAnonymous(actor);
  if (anonymous) return anonymous;
  if (actor.kind === "agent") return json({ error: "an agent session cannot change agents", code: "agent_forbidden" }, 403);
  return { memberId: actorMemberId(actor) };
}

/** The base role's runtime row, the default runtime of a new agent that names one. */
async function baseRoleRuntime(baseRole: unknown): Promise<{ engine: AgentEngine; model: string; effort: string | null } | null> {
  if (typeof baseRole !== "string") return null;
  const { loadRoleDefinitions } = await import("@/lib/roles/store");
  const role = loadRoleDefinitions().find(candidate => candidate.id === baseRole);
  return role ? { engine: role.config.engine, model: role.config.model, effort: role.config.effort || null } : null;
}

export async function listAgentsResponse(req: NextRequest): Promise<NextResponse> {
  const includeArchived = req.nextUrl.searchParams.get("includeArchived") === "true";
  const agents = await waitForStateLock("agents.list", () => listAgents({ includeArchived }));
  return json({ agents: agents.map(agentRow) });
}

export async function createAgentResponse(req: NextRequest, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  const { clientRequestId, ...fields } = body;
  try {
    const runtime = "engine" in fields ? null : await baseRoleRuntime(fields.baseRole);
    const result = await locked("agents.create", () => createAgent({ fields, runtime, createdBy: gate.memberId, clientRequestId, now }));
    purgeTrash(now);
    return json({ agent: agentView(result.agent), created: result.created }, result.created ? 201 : 200);
  } catch (error) { return failure(error); }
}

export async function getAgentResponse(id: string): Promise<NextResponse> {
  const agent = await waitForStateLock("agents.read", () => getAgent(id));
  if (!agent || agent.state === "deleted") return json({ error: "agent not found", code: "agent_not_found" }, 404);
  return json({ agent: agentView(agent) });
}

/** `{ expectedRevision, fields }` edits; `{ expectedRevision, restoreRevision }`
    puts an earlier definition back as a new revision. */
export async function patchAgentResponse(req: NextRequest, id: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    if ("restoreRevision" in body) {
      if ("fields" in body) return json({ error: "send fields or restoreRevision, not both", code: "agent_invalid" }, 400);
      return json({ agent: agentView(await locked("agents.restore-revision", () => restoreAgentRevision(id, body.expectedRevision, body.restoreRevision, now))) });
    }
    return json({ agent: agentView(await locked("agents.update", () => updateAgent(id, body.expectedRevision, body.fields, now))) });
  } catch (error) { return failure(error); }
}

export async function deleteAgentResponse(req: NextRequest, id: string, now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    return json({ agent: agentView(await locked("agents.delete", () => deleteAgent(id, body.expectedRevision, body.confirmName, now))) });
  } catch (error) { return failure(error); }
}

export async function lifecycleAgentResponse(req: NextRequest, id: string, action: "duplicate" | "archive" | "restore", now?: string): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  try {
    if (action === "duplicate") {
      const result = await locked("agents.duplicate", () => duplicateAgent(id, { createdBy: gate.memberId, clientRequestId: body.clientRequestId, now }));
      purgeTrash(now);
      return json({ agent: agentView(result.agent), created: result.created }, result.created ? 201 : 200);
    }
    const write = action === "archive" ? archiveAgent : restoreAgent;
    return json({ agent: agentView(await locked(`agents.${action}`, () => write(id, body.expectedRevision, now))) });
  } catch (error) { return failure(error); }
}

/** `{ clientAttemptId, prompt, fresh? }`: start the main chat with its first
    message; `fresh: true` starts a new one and keeps the old one linked. */
export async function startAgentChatResponse(req: NextRequest, id: string, dependencies: AgentChatDependencies = productionAgentChatDependencies): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  const body = await readBody(req);
  if (body instanceof NextResponse) return body;
  const result = await startAgentChat(id, body, dependencies);
  if (!result.ok) {
    return json({ error: result.error, code: result.code, ...(result.conversationId ? { conversationId: result.conversationId } : {}), ...(result.spawn ? { spawn: result.spawn } : {}) }, result.status);
  }
  return json({ conversationId: result.conversationId, started: result.started, agent: agentView(result.agent), spawn: result.spawn }, result.status);
}

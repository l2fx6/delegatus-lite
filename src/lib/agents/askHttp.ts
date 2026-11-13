import { NextResponse, type NextRequest } from "next/server";

import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

import { askAgent, discardAskBranch, productionAskDependencies, type AskDependencies, type TrustedAskCaller } from "./ask";
import { writeGate } from "./http";

/**
 * `POST /api/agents/ask`, the Viewer half of `ask_agent`
 * (docs/design/agents-entity.md §6.1, §6.4).
 *
 * Only the Delegatus MCP server calls it, with its internal service claim;
 * the caller it names is the server's own attribution, never a tool argument.
 * A request without that claim is refused before its body is read, whatever
 * caller it states, so no browser, agent session or other service can ask
 * in another conversation's name.
 */

const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

function trustedCaller(value: unknown): TrustedAskCaller | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const caller = value as Record<string, unknown>;
  if (!["agent", "manager", "gateway", "unidentified"].includes(caller.kind as string)) return null;
  const id = (key: string): string | null | undefined => caller[key] === undefined || caller[key] === null ? null
    : typeof caller[key] === "string" && (caller[key] as string).startsWith("conversation_") ? caller[key] as string : undefined;
  const conversationId = id("conversationId");
  const deputyConversationId = id("deputyConversationId");
  if (conversationId === undefined || deputyConversationId === undefined) return null;
  return { kind: caller.kind as TrustedAskCaller["kind"], conversationId, deputyConversationId };
}

export async function askAgentResponse(req: NextRequest, load: () => Promise<AskDependencies> = productionAskDependencies): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const claim = internalServiceClaim(req);
  if (claim.claim !== "valid" || claim.service !== "mcp") {
    return json({ error: "asks reach an agent through the Delegatus MCP tool ask_agent", code: "agent_caller_forged" }, 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json() as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: "invalid JSON", code: "agent_invalid" }, 400);
  }
  const caller = trustedCaller(body.caller);
  if (!caller) return json({ error: "the asking caller is malformed", code: "agent_caller_forged" }, 400);
  const result = await askAgent(body, caller, await load());
  if (!result.ok) return json({ ok: false, error: result.error, code: result.code, ...(result.ask ? { ask: result.ask } : {}) }, result.status);
  return json({ ok: true, ...result.ask }, result.status);
}

/**
 * `POST /api/agents/asks/<runId>/discard`: **Discard branch** of a Work ask
 * (docs/design/agents-entity.md §6.3, "Cleanup"). Owner-only at the gate and
 * refused to every agent session here, like every other agent write; the
 * caller's orchestrator decides about the branch, the operator removes it.
 */
export async function discardAskBranchResponse(
  req: NextRequest,
  runId: string,
  load: () => Promise<Parameters<typeof discardAskBranch>[1]> = async () => {
    const dependencies = await productionAskDependencies();
    return { now: dependencies.now, work: dependencies.work, runMayBeLive: dependencies.runMayBeLive ?? (() => true) };
  },
): Promise<NextResponse> {
  const gate = writeGate(req);
  if (gate instanceof NextResponse) return gate;
  if (!/^ask_[0-9a-f]{24}$/.test(runId)) return json({ error: "not an ask run id", code: "agent_ask_not_found" }, 404);
  const result = await discardAskBranch(runId, await load());
  if (!result.ok) return json({ ok: false, error: result.error, code: result.code, ...(result.heldBy ? { heldBy: result.heldBy } : {}) }, result.status);
  return json({ ok: true, ask: result.ask }, 200);
}

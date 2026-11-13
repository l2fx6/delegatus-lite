import { NextResponse, type NextRequest } from "next/server";

import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

import { feedAgent, productionFeedDependencies, type FeedDependencies, type TrustedFeedCaller } from "./feed";
import { KNOWLEDGE_LIMITS } from "./knowledgeLimits";

/**
 * `POST /api/agents/feed`, the Viewer half of `feed_agent`
 * (docs/design/agents-entity.md §4.8, §6.1, §6.4).
 *
 * Only the Delegatus MCP server calls it, with its internal service claim;
 * the caller it names is the server's own attribution, never a tool argument.
 * A request without that claim is refused before its body is read, whatever
 * caller it states, so no browser, agent session or other service can add
 * knowledge in another conversation's name. The operator adds on the
 * Knowledge tab, through `/api/agents/<id>/knowledge`.
 */

const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

/** The 1 MB text, JSON-escaped, and its fields: a larger body is refused before it is read. */
const BODY_BYTES = 8 * KNOWLEDGE_LIMITS.textBytesPerAddition;

function trustedCaller(value: unknown): TrustedFeedCaller | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const caller = value as Record<string, unknown>;
  if (!["agent", "manager", "gateway", "unidentified"].includes(caller.kind as string)) return null;
  const id = (key: string): string | null | undefined => caller[key] === undefined || caller[key] === null ? null
    : typeof caller[key] === "string" && (caller[key] as string).startsWith("conversation_") ? caller[key] as string : undefined;
  const conversationId = id("conversationId");
  const deputyConversationId = id("deputyConversationId");
  if (conversationId === undefined || deputyConversationId === undefined) return null;
  return { kind: caller.kind as TrustedFeedCaller["kind"], conversationId, deputyConversationId };
}

export async function feedAgentResponse(req: NextRequest, load: () => Promise<FeedDependencies> = productionFeedDependencies): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const claim = internalServiceClaim(req);
  if (claim.claim !== "valid" || claim.service !== "mcp") {
    return json({ error: "tools add knowledge through the Delegatus MCP tool feed_agent; the operator adds it on the Knowledge tab", code: "agent_caller_forged" }, 403);
  }
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > BODY_BYTES) {
    return json({ error: `a text addition is limited to ${KNOWLEDGE_LIMITS.textBytesPerAddition} bytes`, code: "agent_knowledge_too_large", limit: KNOWLEDGE_LIMITS.textBytesPerAddition }, 413);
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
  if (!caller) return json({ error: "the feeding caller is malformed", code: "agent_caller_forged" }, 400);
  const result = await feedAgent(body, caller, await load());
  if (!result.ok) return json({ ok: false, error: result.error, code: result.code, ...(result.detail ?? {}) }, result.status);
  return json({ ok: true, ...result.feed }, result.status);
}

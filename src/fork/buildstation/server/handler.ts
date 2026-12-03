import type { NextRequest, NextResponse } from "next/server";

import { keysJson, keysOwnerGate, readBoundedJson } from "@/lib/keys/access";

import type { KeyCheck } from "../types";
import { matchAllowed } from "./allowlist";
import { callUpstream, defaultUpstream, type Upstream, type UpstreamDeps } from "./upstream";

/*
 * The module's whole server side. `src/app/api/fork/buildstation/[...path]`
 * only hands the request here.
 *
 *   GET verify              { state }     asks BuildStation whether it accepts
 *                                         the key in the request header
 *   GET|POST proxy/<path>   the allowlisted BuildStation call, made with the
 *                                         key in the request header
 *
 * The key lives in the browser and arrives in `X-BuildStation-Key` with each
 * request. It is forwarded as `X-API-Key` and never stored, logged or echoed.
 * Every route passes the same owner gate as the Keys page.
 */

const MAX_CALL_BODY = 16_384;
const KEY_HEADER = "x-buildstation-key";

/** Printable ASCII with no space, so the value is safe as a header and as one line. */
const KEY_SHAPE = /^[\x21-\x7e]{1,512}$/;

/** The check a key goes through: BuildStation's own project list, as the client always used. */
const VERIFY_REQUEST = { method: "GET", path: "/api/projects", query: "", body: null } as const;

export function checkOf(result: Upstream): KeyCheck {
  if (result.kind === "ok") return "valid";
  if (result.kind === "rejected") return "rejected";
  // A refusal other than 401/403 (a rate limit, a missing route) says nothing about the key.
  return "unreachable";
}

/** The key the browser sent, or null when it sent none. A value that cannot be a key is `""`. */
function requestKey(req: NextRequest): string | null {
  const value = req.headers.get(KEY_HEADER)?.trim();
  if (value === undefined || value === "") return null;
  return KEY_SHAPE.test(value) ? value : "";
}

async function verify(req: NextRequest, deps: UpstreamDeps): Promise<NextResponse> {
  const key = requestKey(req);
  if (key === null) return keysJson({ error: "BuildStation API key not configured", code: "not_configured" }, 409);
  // A value no BuildStation key can have is refused without asking BuildStation.
  if (key === "") return keysJson({ state: "rejected" satisfies KeyCheck });
  // Verification is the provider's HTTP acceptance decision. Its response
  // body is irrelevant; proxy responses still require valid JSON.
  return keysJson({ state: checkOf(await callUpstream(key, VERIFY_REQUEST, deps, false)) });
}

async function proxy(req: NextRequest, segments: readonly string[], deps: UpstreamDeps): Promise<NextResponse> {
  const allowed = matchAllowed(req.method, segments, req.nextUrl.searchParams);
  if (!allowed) return keysJson({ error: "this BuildStation call is not available", code: "not_allowed" }, 404);

  let body: string | null = null;
  if (allowed.body) {
    const parsed = req.headers.get("content-length") === "0" ? {} : await readBoundedJson(req, MAX_CALL_BODY);
    if (!parsed) return keysJson({ error: "invalid request body", code: "invalid_body" }, 400);
    body = JSON.stringify(parsed);
  }

  const key = requestKey(req);
  if (key === null) return keysJson({ error: "BuildStation API key not configured", code: "not_configured" }, 409);
  if (key === "") return keysJson({ error: "BuildStation rejected the API key", code: "rejected" }, 424);

  const result = await callUpstream(key, { method: allowed.method, path: allowed.path, query: allowed.query, body }, deps);
  switch (result.kind) {
    case "ok": return keysJson(result.json);
    case "rejected": return keysJson({ error: "BuildStation rejected the API key", code: "rejected" }, 424);
    case "unreachable": return keysJson({ error: "BuildStation did not answer", code: "unreachable" }, 502);
    case "refused": return keysJson({ error: result.message, code: "upstream" }, result.status);
  }
}

export async function handleBuildStation(req: NextRequest, segments: readonly string[], deps: UpstreamDeps = defaultUpstream): Promise<NextResponse> {
  const refusal = keysOwnerGate(req);
  if (refusal) return refusal;
  try {
    if (segments.length === 1 && segments[0] === "verify" && req.method === "GET") return await verify(req, deps);
    if (segments[0] === "proxy") return await proxy(req, segments.slice(1), deps);
  } catch {
    return keysJson({ error: "BuildStation request failed", code: "failed" }, 500);
  }
  return keysJson({ error: "not found", code: "not_found" }, 404);
}

/*
 * One call to BuildStation with the key the browser sent. The outcome is one of four
 * kinds, so the callers never inspect a status themselves:
 *
 * - `ok`          2xx, with the parsed JSON body;
 * - `rejected`    401 or 403: BuildStation does not accept the key;
 * - `unreachable` a network error, a timeout, a redirect, a 5xx or an answer
 *                 that is not JSON: nothing is known about the key;
 * - `refused`     another 4xx, passed on with a short message.
 *
 * Nothing returned carries the key: it is cut out of every text first.
 */

export const BUILDSTATION_URL = "https://raccoons-builds.fly.dev";
export const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2_000_000;

export type Upstream =
  | { kind: "ok"; json: unknown }
  | { kind: "rejected" }
  | { kind: "unreachable" }
  | { kind: "refused"; status: number; message: string };

export interface UpstreamDeps {
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
  baseUrl: string;
  timeoutMs: number;
  timeoutSignal?: (timeoutMs: number) => AbortSignal;
}

export const defaultUpstream: UpstreamDeps = {
  fetchImpl: (input, init) => fetch(input, init),
  baseUrl: BUILDSTATION_URL,
  timeoutMs: UPSTREAM_TIMEOUT_MS,
};

function redact(value: unknown, key: string): unknown {
  if (typeof value === "string") return key ? value.split(key).join("[redacted]") : value;
  if (Array.isArray(value)) return value.map((item) => redact(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name, key) as string, redact(item, key)]));
  }
  return value;
}

async function boundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function callUpstream(
  key: string,
  request: { method: "GET" | "POST"; path: string; query: string; body: string | null },
  deps: UpstreamDeps = defaultUpstream,
  parseJson = true,
): Promise<Upstream> {
  let response: Response;
  let text: string | null;
  try {
    response = await deps.fetchImpl(`${deps.baseUrl}${request.path}${request.query}`, {
      method: request.method,
      headers: { "X-API-Key": key, Accept: "application/json", ...(request.body === null ? {} : { "Content-Type": "application/json" }) },
      body: request.body,
      redirect: "manual",
      signal: (deps.timeoutSignal ?? AbortSignal.timeout)(deps.timeoutMs),
    });
    if (response.status === 401 || response.status === 403) { void response.body?.cancel(); return { kind: "rejected" }; }
    if (response.status >= 300 && response.status < 400 || response.status >= 500) { void response.body?.cancel(); return { kind: "unreachable" }; }
    if (response.ok && !parseJson) { void response.body?.cancel(); return { kind: "ok", json: null }; }
    text = await boundedText(response);
  } catch {
    return { kind: "unreachable" };
  }
  if (text === null) return { kind: "unreachable" };
  let json: unknown;
  try {
    json = redact(JSON.parse(text), key);
  } catch {
    return response.ok ? { kind: "unreachable" } : { kind: "refused", status: response.status, message: `HTTP ${response.status}` };
  }
  if (response.ok) return { kind: "ok", json };
  const message = (json as { error?: unknown } | null)?.error;
  return { kind: "refused", status: response.status, message: typeof message === "string" && message ? message.slice(0, 200) : `HTTP ${response.status}` };
}

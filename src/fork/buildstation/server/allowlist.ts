/*
 * The only BuildStation requests the proxy makes: the ones `../client.ts`
 * sends. A request is matched on method and path shape, every path segment
 * must be a plain identifier, and only the query parameters named here are
 * forwarded. Anything else is refused before the key is read.
 */

export interface AllowedRequest {
  /** The BuildStation path, built from validated segments only; the query is separate. */
  path: string;
  method: "GET" | "POST";
  /** Whether the request carries a JSON object body. */
  body: boolean;
  /** The query to send: only the parameters this route allows, each checked. */
  query: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

type Query = (params: URLSearchParams) => string;
const noQuery: Query = () => "";

const search: Query = (params) => {
  const q = params.get("q");
  return q && q.length <= 200 ? `?q=${encodeURIComponent(q)}` : "";
};

const limit: Query = (params) => {
  const value = params.get("limit");
  if (!value || !/^\d{1,3}$/.test(value)) return "";
  const n = Number(value);
  return n >= 1 && n <= 100 ? `?limit=${n}` : "";
};

/** Segment patterns: "*" is an identifier, anything else is literal. */
const ROUTES: ReadonlyArray<{ method: "GET" | "POST"; shape: readonly string[]; body: boolean; query: Query }> = [
  { method: "GET", shape: ["api", "projects"], body: false, query: search },
  { method: "GET", shape: ["api", "projects", "*"], body: false, query: noQuery },
  { method: "GET", shape: ["api", "projects", "*", "presets"], body: false, query: noQuery },
  { method: "GET", shape: ["api", "projects", "*", "builds"], body: false, query: limit },
  { method: "GET", shape: ["api", "projects", "*", "builds", "*"], body: false, query: noQuery },
  { method: "GET", shape: ["api", "builds"], body: false, query: noQuery },
  { method: "POST", shape: ["api", "projects", "*", "builds"], body: true, query: noQuery },
  { method: "POST", shape: ["api", "projects", "*", "presets", "*", "trigger"], body: true, query: noQuery },
  { method: "POST", shape: ["api", "projects", "*", "builds", "*", "cancel"], body: false, query: noQuery },
  { method: "POST", shape: ["api", "projects", "*", "builds", "*", "retry"], body: false, query: noQuery },
];

export function matchAllowed(method: string, segments: readonly string[], params: URLSearchParams): AllowedRequest | null {
  for (const route of ROUTES) {
    if (route.method !== method || route.shape.length !== segments.length) continue;
    const fits = route.shape.every((part, i) => (part === "*" ? ID.test(segments[i]!) : part === segments[i]));
    if (!fits) continue;
    return { path: `/${segments.join("/")}`, method: route.method, body: route.body, query: route.query(params) };
  }
  return null;
}

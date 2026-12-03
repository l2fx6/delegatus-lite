import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";

import { handleBuildStation } from "./handler";
import type { UpstreamDeps } from "./upstream";

/*
 * The server side of BuildStation: the three-way key check, the proxy, the
 * owner gate, and that the key — sent with each request by the browser — is
 * forwarded and never kept. BuildStation is a stub; every case runs under a
 * throw-away state directory. Keys are built at run time from runs of one
 * character so no line here is shaped like a secret.
 */

const ORIGIN = "http://127.0.0.1:8898";
const PAGE = { host: "127.0.0.1:8898", origin: ORIGIN, "sec-fetch-site": "same-origin" };
const KEY_A = ["rk", "a".repeat(40)].join("_");
const KEY_B = ["rk", "b".repeat(40)].join("_");

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const SAVED = ["LLV_STATE_DIR", "XDG_CONFIG_HOME", "LLV_STAGING"] as const;
const saved: Record<string, string | undefined> = {};
let root = "";

interface Call { url: string; method: string; key: string | null; body: string | null; contentType: string | null }
let calls: Call[] = [];
let redirects: (RequestRedirect | undefined)[] = [];
/** What the stub BuildStation answers; a key not named here is rejected. */
let behaviour: (call: Call, signal: AbortSignal | null | undefined) => Promise<Response> | Response = () => Response.json({ data: [] });

const deps = (timeoutMs = 5_000, timeoutSignal?: UpstreamDeps["timeoutSignal"]): UpstreamDeps => ({
  baseUrl: "https://buildstation.test",
  timeoutMs,
  ...(timeoutSignal ? { timeoutSignal } : {}),
  fetchImpl: ((input: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: String(input), method: init?.method ?? "GET", key: headers.get("x-api-key"), body: typeof init?.body === "string" ? init.body : null, contentType: headers.get("content-type") };
    calls.push(call);
    redirects.push(init?.redirect);
    return Promise.resolve(behaviour(call, init?.signal));
  }) as UpstreamDeps["fetchImpl"],
});

/** Accepts only KEY_A, as the stub BuildStation. */
const acceptsA = (call: Call): Response => (call.key === KEY_A ? Response.json({ data: [{ id: "p1", name: "Game" }] }) : Response.json({ error: "Invalid key" }, { status: 401 }));

beforeEach(() => {
  for (const name of SAVED) saved[name] = process.env[name];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-buildstation-"));
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.LLV_STATE_DIR = path.join(root, "state");
  delete process.env.LLV_STAGING;
  calls = [];
  redirects = [];
  behaviour = acceptsA;
});

afterEach(() => {
  setCallerConversationResolverForTests(null);
  for (const name of SAVED) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  fs.rmSync(root, { recursive: true, force: true });
});

function request(method: string, pathname: string, init: { headers?: Record<string, string>; body?: unknown } = {}): NextRequest {
  const operator: Record<string, string> = !init.headers ? { cookie: `llv_operator=${soloBrowserSession()}` } : {};
  return new NextRequest(`${ORIGIN}${pathname}`, {
    method,
    headers: { "content-type": "application/json", ...operator, ...(init.headers ?? PAGE) },
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
  });
}

const segments = (pathname: string) => pathname.split("?")[0]!.split("/").filter(Boolean);
const KEY_HEADER = "x-buildstation-key";
type Init = { headers?: Record<string, string>; body?: unknown; key?: string | null };
async function call(method: string, pathname: string, init: Init = {}, upstream = deps()) {
  const url = `/api/fork/buildstation/${pathname}`;
  const key = init.key === undefined ? KEY_A : init.key;
  const withKey: Init = key === null ? init : { ...init, headers: { ...(init.headers ?? PAGE), ...(init.headers ? {} : { cookie: `llv_operator=${soloBrowserSession()}` }), [KEY_HEADER]: key } };
  const response = await handleBuildStation(request(method, url, withKey), segments(pathname), upstream);
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) as Record<string, unknown> : null, headers: response.headers };
}
const verify = (key?: string | null, upstream?: UpstreamDeps) => call("GET", "verify", { key }, upstream);

/** Every file under the sandboxed state and config directories, so "nothing is kept" is checked on disk. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}
const keptAnywhere = (key: string) => filesUnder(root).some((file) => fs.readFileSync(file, "utf8").includes(key));

describe("the check of a key has three answers", () => {
  test("valid: any 2xx status accepts the key, including empty and non-JSON replies", async () => {
    for (const response of [Response.json({ data: [] }), new Response(null, { status: 204 }), new Response(null, { status: 205 }), new Response("accepted", { status: 200 })]) {
      behaviour = () => response;
      const answer = await verify();
      expect(answer.status).toBe(200);
      expect(answer.json).toEqual({ state: "valid" });
    }
    expect(calls.map((c) => c.url)).toEqual(Array(4).fill("https://buildstation.test/api/projects"));
  });

  for (const code of [401, 403]) {
    test(`rejected: BuildStation answers ${code}`, async () => {
      behaviour = () => Response.json({ error: "no" }, { status: code });
      const answer = await verify(KEY_B);
      expect(answer.status).toBe(200);
      expect(answer.json).toEqual({ state: "rejected" });
    });
  }

  test("the key the browser sent is the one BuildStation is asked about", async () => {
    expect((await verify(KEY_A)).json).toEqual({ state: "valid" });
    expect((await verify(KEY_B)).json).toEqual({ state: "rejected" });
    expect(calls.map((c) => c.key)).toEqual([KEY_A, KEY_B]);
  });

  const unreachable: Array<[string, () => Promise<Response> | Response]> = [
    ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", () => new Response("down", { status: 500 })],
    ["a gateway error", () => new Response("bad gateway", { status: 502 })],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })],
    ["a rate limit", () => Response.json({ error: "slow down" }, { status: 429 })],
  ];
  for (const [what, reply] of unreachable) {
    test(`unreachable: ${what}; the key is not called wrong`, async () => {
      behaviour = reply;
      const result = await verify();
      expect(result.status).toBe(200);
      expect(result.json).toEqual({ state: "unreachable" });
    });
  }

  test("unreachable: no answer within the timeout", async () => {
    const controller = new AbortController();
    const started = deferred();
    let requestedTimeout = 0;
    behaviour = (_call, signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      started.resolve();
    });
    const pending = verify(KEY_A, deps(30, (timeoutMs) => { requestedTimeout = timeoutMs; return controller.signal; }));
    await started.promise;
    expect(requestedTimeout).toBe(30);
    controller.abort(new Error("controlled timeout"));
    expect((await pending).json).toEqual({ state: "unreachable" });
  });

  test("no key, or a value no key can be, never reaches BuildStation", async () => {
    const missing = await verify(null);
    expect(missing.status).toBe(409);
    expect(missing.json).toMatchObject({ code: "not_configured" });
    for (const bad of ["has space inside", "é".repeat(5), "x".repeat(513)]) {
      const answer = await verify(bad);
      expect(answer.json).toEqual({ state: "rejected" });
    }
    expect(calls).toHaveLength(0);
  });

  test("a key with stray whitespace around it is trimmed", async () => {
    expect((await verify(`  ${KEY_A}  `)).json).toEqual({ state: "valid" });
    expect(calls[0]!.key).toBe(KEY_A);
  });

  test("only GET verifies; there is no route to save, read or clear a key", async () => {
    for (const [method, pathname] of [["POST", "verify"], ["PUT", "key"], ["GET", "key"], ["DELETE", "key"], ["PUT", "verify"]] as const) {
      const answer = await call(method, pathname, method === "GET" || method === "DELETE" ? {} : { body: { key: KEY_A } });
      expect(answer.status).toBe(404);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("the proxy", () => {
  test("forwards the key the browser sent as X-API-Key and answers BuildStation's JSON", async () => {
    behaviour = (c) => Response.json({ data: [{ id: "p1" }], seenKey: c.key === KEY_A });
    const answer = await call("GET", "proxy/api/projects?q=sand", { headers: { ...PAGE, cookie: `llv_operator=${soloBrowserSession()}`, "x-api-key": KEY_B, authorization: `Bearer ${KEY_B}` } });
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({ data: [{ id: "p1" }], seenKey: true });
    expect(calls).toEqual([{ url: "https://buildstation.test/api/projects?q=sand", method: "GET", key: KEY_A, body: null, contentType: null }]);
  });

  test("each request is forwarded with its own key; a key from an earlier request is never reused", async () => {
    behaviour = () => Response.json({ data: [] });
    await call("GET", "proxy/api/builds", { key: KEY_A });
    await call("GET", "proxy/api/builds", { key: KEY_B });
    expect(calls.map((c) => c.key)).toEqual([KEY_A, KEY_B]);
    const without = await call("GET", "proxy/api/builds", { key: null });
    expect(without.status).toBe(409);
    expect(calls).toHaveLength(2);
  });

  test("decoded JSON values and property names are redacted for both success and error bodies", async () => {
    const escapedKey = [...KEY_A].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    behaviour = () => new Response(`{"echo":"${escapedKey}","${escapedKey}":"literal ${KEY_A}"}`, { status: 200, headers: { "content-type": "application/json" } });
    const success = await call("GET", "proxy/api/projects");
    expect(success.status).toBe(200);
    expect(success.text).not.toContain(KEY_A);
    expect(success.json).toEqual({ echo: "[redacted]", "[redacted]": `literal [redacted]` });

    behaviour = () => new Response(`{"error":"rejected ${escapedKey}"}`, { status: 400, headers: { "content-type": "application/json" } });
    const failure = await call("GET", "proxy/api/projects");
    expect(failure.status).toBe(400);
    expect(failure.text).not.toContain(KEY_A);
    expect(failure.json).toEqual({ error: `rejected [redacted]`, code: "upstream" });
  });

  test("proxy JSON remains required even when a successful status has an empty body", async () => {
    behaviour = () => new Response(null, { status: 204 });
    const answer = await call("GET", "proxy/api/projects");
    expect(answer.status).toBe(502);
    expect(answer.json).toMatchObject({ code: "unreachable" });
  });

  test("forwards a POST body as JSON and nothing but the allowed query", async () => {
    behaviour = () => Response.json({ data: { id: "b3" } });
    const answer = await call("POST", "proxy/api/projects/p1/presets/s1/trigger?x=1", { body: { notes: "hi" } });
    expect(answer.json).toEqual({ data: { id: "b3" } });
    expect(calls).toEqual([{ url: "https://buildstation.test/api/projects/p1/presets/s1/trigger", method: "POST", key: KEY_A, body: JSON.stringify({ notes: "hi" }), contentType: "application/json" }]);
    calls = [];
    await call("POST", "proxy/api/projects/p1/builds", { body: { branch: "main", platform: "android" } });
    await call("POST", "proxy/api/projects/p1/builds/b1/cancel", { body: {} });
    await call("POST", "proxy/api/projects/p1/builds/b1/retry");
    expect(calls.map((c) => [c.method, c.url.replace("https://buildstation.test", ""), c.body])).toEqual([
      ["POST", "/api/projects/p1/builds", JSON.stringify({ branch: "main", platform: "android" })],
      ["POST", "/api/projects/p1/builds/b1/cancel", null],
      ["POST", "/api/projects/p1/builds/b1/retry", null],
    ]);
  });

  test("only the allowlisted query parameters are forwarded", async () => {
    behaviour = () => Response.json({ data: [] });
    await call("GET", "proxy/api/projects?q=sand&admin=1&x=%2e%2e");
    await call("GET", "proxy/api/projects/p1/builds?limit=5&offset=9");
    await call("GET", "proxy/api/projects/p1/builds?limit=5000");
    await call("GET", "proxy/api/builds?limit=5&q=x");
    expect(calls.map((c) => c.url.replace("https://buildstation.test", ""))).toEqual([
      "/api/projects?q=sand",
      "/api/projects/p1/builds?limit=5",
      "/api/projects/p1/builds",
      "/api/builds",
    ]);
  });

  test("a body that is not a JSON object, or is too large, is refused before BuildStation is asked", async () => {
    for (const body of ["not json", "[1]", "null", JSON.stringify({ notes: "x".repeat(17_000) })]) {
      const answer = await call("POST", "proxy/api/projects/p1/builds", { body });
      expect(answer.status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  test("a call outside the allowlist is refused without asking BuildStation", async () => {
    const refused: Array<[string, string]> = [
      ["GET", "proxy/api/users"], ["GET", "proxy/api/projects/p1/members"], ["POST", "proxy/api/projects"],
      ["DELETE", "proxy/api/projects/p1"], ["PUT", "proxy/api/projects/p1"], ["GET", "proxy"], ["GET", "proxy/admin"],
      ["GET", "proxy/api/projects/../users"], ["GET", "nothing"], ["POST", "verify/extra"],
    ];
    for (const [method, pathname] of refused) {
      const answer = await call(method, pathname, method === "POST" ? { body: {} } : {});
      expect([404, 400]).toContain(answer.status);
      expect(answer.status).not.toBe(200);
    }
    expect(calls).toHaveLength(0);
  });

  test("a segment that decodes to a slash cannot widen the path", async () => {
    const answer = await handleBuildStation(request("GET", "/api/fork/buildstation/proxy/api/projects/a%2F..%2Fusers", { headers: { ...PAGE, cookie: `llv_operator=${soloBrowserSession()}`, [KEY_HEADER]: KEY_A } }), ["proxy", "api", "projects", "a/../users"], deps());
    expect(answer.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  test("without a key in the request it answers not_configured and does not ask BuildStation", async () => {
    const answer = await call("GET", "proxy/api/builds", { key: null });
    expect(answer.status).toBe(409);
    expect(answer.json).toMatchObject({ code: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  test("a value that cannot be a key is answered as rejected without asking BuildStation", async () => {
    const answer = await call("GET", "proxy/api/builds", { key: "has space inside" });
    expect(answer.status).toBe(424);
    expect(answer.json).toMatchObject({ code: "rejected" });
    expect(calls).toHaveLength(0);
  });

  test("BuildStation rejecting the key is told apart from it not answering", async () => {
    for (const code of [401, 403]) {
      behaviour = () => Response.json({ error: "denied" }, { status: code });
      const answer = await call("GET", "proxy/api/builds");
      expect(answer.status).toBe(424);
      expect(answer.json).toMatchObject({ code: "rejected" });
    }
    for (const failing of [() => Promise.reject(new TypeError("fetch failed")), () => new Response("x", { status: 503 })]) {
      behaviour = failing;
      const answer = await call("GET", "proxy/api/builds");
      expect(answer.status).toBe(502);
      expect(answer.json).toMatchObject({ code: "unreachable" });
    }
  });

  test("another BuildStation refusal passes on its status and message", async () => {
    behaviour = () => Response.json({ error: "Project not found" }, { status: 404 });
    const answer = await call("GET", "proxy/api/projects/p9");
    expect(answer.status).toBe(404);
    expect(answer.json).toEqual({ error: "Project not found", code: "upstream" });
    behaviour = () => new Response("plain", { status: 404 });
    expect((await call("GET", "proxy/api/projects/p9")).json).toEqual({ error: "HTTP 404", code: "upstream" });
  });

  test("a redirect is not followed and says nothing about the key", async () => {
    behaviour = () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } });
    const answer = await call("GET", "proxy/api/builds");
    expect(answer.status).toBe(502);
    expect(answer.json).toMatchObject({ code: "unreachable" });
    expect(calls).toHaveLength(1);
    expect(redirects).toEqual(["manual"]);
  });

  test("it times out instead of waiting for BuildStation", async () => {
    const controller = new AbortController();
    const started = deferred();
    let requestedTimeout = 0;
    behaviour = (_call, signal) => {
      const pending = new Promise<Response>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
      started.resolve();
      return pending;
    };
    const answerPromise = call("GET", "proxy/api/builds", {}, deps(30, (timeoutMs) => { requestedTimeout = timeoutMs; return controller.signal; }));
    await started.promise;
    expect(requestedTimeout).toBe(30);
    controller.abort(new Error("controlled timeout"));
    const answer = await answerPromise;
    expect(answer.status).toBe(502);
    expect(answer.json).toMatchObject({ code: "unreachable" });
  });
});

describe("the server keeps no key", () => {
  test("after a check and proxy calls, no file under the state or config directories holds the key", async () => {
    await verify(KEY_A);
    behaviour = () => Response.json({ data: [] });
    await call("GET", "proxy/api/projects");
    await call("POST", "proxy/api/projects/p1/builds", { body: { branch: "main", platform: "android" } });
    expect(keptAnywhere(KEY_A)).toBe(false);
    expect(fs.existsSync(path.join(root, "state", "buildstation"))).toBe(false);
  });

  test("a request without the key header does not work even right after one that had it", async () => {
    behaviour = () => Response.json({ data: [] });
    expect((await call("GET", "proxy/api/builds")).status).toBe(200);
    const next = await call("GET", "proxy/api/builds", { key: null });
    expect(next.status).toBe(409);
    expect(calls).toHaveLength(1);
  });
});

describe("no response, log or error carries the key", () => {
  test("not the check, the proxy, even when BuildStation echoes the key back", async () => {
    const info = spyOn(console, "info");
    const log = spyOn(console, "log");
    const error = spyOn(console, "error");
    const warn = spyOn(console, "warn");
    try {
      const outputs: string[] = [];
      outputs.push((await verify(KEY_A)).text);
      behaviour = (c) => Response.json({ data: [{ id: "p1", note: `token ${c.key}` }], echo: c.key });
      outputs.push((await call("GET", "proxy/api/projects")).text);
      behaviour = (c) => Response.json({ error: `bad key ${c.key}` }, { status: 400 });
      outputs.push((await call("GET", "proxy/api/projects")).text);
      behaviour = () => Promise.reject(new TypeError(`fetch failed for ${KEY_A}`));
      outputs.push((await call("GET", "proxy/api/projects")).text, (await verify(KEY_B)).text);
      behaviour = (c) => Response.json({ error: `bad key ${c.key}` }, { status: 401 });
      outputs.push((await verify(KEY_B)).text, (await call("GET", "proxy/api/projects")).text);
      outputs.push((await call("GET", "proxy/api/projects", { key: "bad key with space" })).text);
      for (const text of outputs) { expect(text).not.toContain(KEY_A); expect(text).not.toContain(KEY_B); }
      const logged = [info, log, error, warn].flatMap((spy) => spy.mock.calls).flat().map(String).join("\n");
      expect(logged).not.toContain(KEY_A);
      expect(logged).not.toContain(KEY_B);
    } finally {
      info.mockRestore(); log.mockRestore(); error.mockRestore(); warn.mockRestore();
    }
  });
});

describe("who may call it", () => {
  const AGENT_CAPABILITY = "a".repeat(43);
  const asAgent = (): Record<string, string> => {
    setCallerConversationResolverForTests((digest) => (digest === spawnCapabilityDigest(AGENT_CAPABILITY) ? "conversation_agent" : null));
    return { ...PAGE, "x-llv-spawn-capability": AGENT_CAPABILITY };
  };
  const REFUSED: [string, () => Record<string, string>][] = [
    ["an agent presenting its capability", asAgent],
    ["a caller presenting a capability no conversation owns", () => ({ ...PAGE, "x-llv-spawn-capability": "b".repeat(43) })],
    ["a spawned process's plain request, with no browser stamp", () => ({ host: "127.0.0.1:8898" })],
    ["a page on another site", () => ({ host: "127.0.0.1:8898", origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" })],
    ["a Viewer service's own request", () => ({ ...PAGE, ...internalServiceHeaders("mcp") })],
  ];
  for (const [who, headers] of REFUSED) {
    test(`${who} can neither check a key nor use the proxy, even with a key`, async () => {
      const answers = [
        await call("GET", "verify", { headers: { ...headers(), [KEY_HEADER]: KEY_A } }),
        await call("GET", "proxy/api/projects", { headers: { ...headers(), [KEY_HEADER]: KEY_A } }),
        await call("POST", "proxy/api/projects/p1/builds", { headers: { ...headers(), [KEY_HEADER]: KEY_A }, body: { branch: "main", platform: "android" } }),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(403);
        expect(answer.text).not.toContain(KEY_A);
      }
      expect(calls).toHaveLength(0);
    });
  }
});

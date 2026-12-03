import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetLocaleForTests, setLocale } from "@/lib/i18n";

import { BuildStationError, KEY_HEADER, cancelBuild, clearApiKey, listBuilds, listProjects, loadApiKey, saveApiKey, triggerBuild, verifyApiKey } from "./client";

const STORAGE = "fork-buildstation-api-key";
const KEY = ["rk", "k".repeat(30)].join("_");
const store = new Map<string, string>();
const originalFetch = globalThis.fetch;
const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

interface Call { url: string; init?: RequestInit }
let calls: Call[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: { data: [] } };
let offline = false;

const header = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

beforeEach(() => {
  store.clear();
  calls = [];
  answer = { status: 200, body: { data: [] } };
  offline = false;
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    configurable: true,
  });
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (offline) return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(Response.json(answer.body, { status: answer.status }));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (storage) Object.defineProperty(globalThis, "localStorage", storage); else delete (globalThis as Record<string, unknown>).localStorage;
  resetLocaleForTests();
});

describe("the key stays in the browser", () => {
  test("saved, loaded and cleared in localStorage under the module's own name", () => {
    expect(loadApiKey()).toBeNull();
    saveApiKey(KEY);
    expect(store.get(STORAGE)).toBe(KEY);
    expect(loadApiKey()).toBe(KEY);
    clearApiKey();
    expect(loadApiKey()).toBeNull();
    expect(store.size).toBe(0);
  });

  test("saving, loading and clearing make no request", () => {
    saveApiKey(KEY);
    loadApiKey();
    clearApiKey();
    expect(calls).toEqual([]);
  });
});

describe("every call goes to the Delegatus server", () => {
  test("no call names BuildStation's host or sends X-API-Key; each carries the key in the module's header", async () => {
    saveApiKey(KEY);
    await listProjects("sand");
    await listBuilds("p1", 5);
    await triggerBuild("p1", { branch: "main", platform: "android" });
    await cancelBuild("p1", "b1");
    await verifyApiKey(KEY);
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.url.startsWith("/api/fork/buildstation/")).toBe(true);
      expect(call.url).not.toContain("raccoons-builds");
      expect(header(call, "x-api-key")).toBeNull();
      expect(header(call, KEY_HEADER)).toBe(KEY);
      expect(call.url).not.toContain(KEY);
      expect(String(call.init?.body ?? "")).not.toContain(KEY);
    }
  });

  test("calls use the proxy paths, methods and bodies BuildStation expects", async () => {
    saveApiKey(KEY);
    await listProjects();
    await listProjects("sand fall");
    await listBuilds("p1");
    await triggerBuild("p1", { branch: "main", platform: "android" });
    await cancelBuild("p 1", "b1");
    expect(calls.map((c) => `${c.init?.method ?? "GET"} ${c.url}`)).toEqual([
      "GET /api/fork/buildstation/proxy/api/projects",
      "GET /api/fork/buildstation/proxy/api/projects?q=sand%20fall",
      "GET /api/fork/buildstation/proxy/api/projects/p1/builds?limit=20",
      "POST /api/fork/buildstation/proxy/api/projects/p1/builds",
      "POST /api/fork/buildstation/proxy/api/projects/p%201/builds/b1/cancel",
    ]);
    expect(JSON.parse(calls[3]!.init?.body as string)).toEqual({ branch: "main", platform: "android" });
  });

  test("a successful call answers the data field", async () => {
    saveApiKey(KEY);
    answer = { status: 200, body: { data: [{ id: "p1", name: "Game" }] } };
    expect(await listProjects()).toEqual([{ id: "p1", name: "Game" } as never]);
  });

  test("without a key nothing is sent and the error says it is not set, in both languages", async () => {
    const error = await listProjects().then(() => { throw new Error("should fail"); }, (e: unknown) => e as BuildStationError);
    expect(error).toBeInstanceOf(BuildStationError);
    expect(error.code).toBe("not_configured");
    expect(error.message).toBe("BuildStation API key is not set");
    setLocale("uk");
    expect((await cancelBuild("p1", "b1").then(() => null, (e: unknown) => e as BuildStationError))?.message).toBe("API-ключ BuildStation не задано");
    expect(calls).toEqual([]);
  });

  test("a rejected call leaves the saved key alone", async () => {
    saveApiKey(KEY);
    answer = { status: 424, body: { error: "x", code: "rejected" } };
    await listBuilds("p1").catch(() => undefined);
    expect(loadApiKey()).toBe(KEY);
  });
});

describe("failures are told apart", () => {
  const fail = async (status: number, body: unknown): Promise<BuildStationError> => {
    saveApiKey(KEY);
    answer = { status, body };
    return await listBuilds("p1").then(() => { throw new Error("should fail"); }, (error: unknown) => error as BuildStationError);
  };

  test("rejected and unreachable carry their code and a localized message", async () => {
    const rejected = await fail(424, { error: "x", code: "rejected" });
    expect(rejected).toBeInstanceOf(BuildStationError);
    expect(rejected.code).toBe("rejected");
    expect(rejected.message).toBe("BuildStation rejected the saved API key");
    expect((await fail(502, { error: "x", code: "unreachable" })).code).toBe("unreachable");
    setLocale("uk");
    expect((await fail(502, { error: "x", code: "unreachable" })).message).toBe("BuildStation не відповів");
    expect((await fail(424, { error: "x", code: "rejected" })).message).toBe("BuildStation відхилив збережений API-ключ");
  });

  test("another refusal keeps BuildStation's message, and an unreadable one says the status", async () => {
    expect((await fail(404, { error: "Not found", code: "upstream" })).message).toBe("Not found");
    expect((await fail(500, "nope")).message).toBe("HTTP 500");
  });
});

describe("verifying a key", () => {
  const check = (status: number, body: unknown) => { answer = { status, body }; return verifyApiKey(KEY); };

  test("asks the Delegatus server once, with the key in the header and not in the URL", async () => {
    answer = { status: 200, body: { state: "valid" } };
    expect(await verifyApiKey(KEY)).toBe("valid");
    expect(calls.map((c) => `${c.init?.method ?? "GET"} ${c.url}`)).toEqual(["GET /api/fork/buildstation/verify"]);
    expect(header(calls[0]!, KEY_HEADER)).toBe(KEY);
  });

  test("valid, rejected and unreachable are each answered as such and store nothing", async () => {
    expect(await check(200, { state: "valid" })).toBe("valid");
    expect(await check(200, { state: "rejected" })).toBe("rejected");
    expect(await check(200, { state: "unreachable" })).toBe("unreachable");
    expect(store.size).toBe(0);
  });

  test("a server that cannot be asked, refuses or answers nonsense is 'failed', never 'rejected'", async () => {
    expect(await check(403, { error: "only the owner can do this", code: "owner_required" })).toBe("failed");
    expect(await check(500, { error: "x", code: "failed" })).toBe("failed");
    expect(await check(200, { state: "maybe" })).toBe("failed");
    expect(await check(200, null)).toBe("failed");
    offline = true;
    expect(await verifyApiKey(KEY)).toBe("failed");
  });
});

import { soloBrowserSession } from "@/lib/agent/operatorSession";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test, setSystemTime } from "bun:test";
import { NextRequest } from "next/server";

import { operatorTimeZone } from "@/lib/operator/settings";
import { addDays, localDate } from "@/lib/timeTracking/schedule";
import { mutateLedger, readLedger } from "@/lib/timeTracking/ledger";
import type { TimeTrackingResponse } from "./route";
import { GET, PUT } from "./route";
import { POST as RUN } from "./run/route";
import { PUT as BIND } from "./bindings/route";

/*
 * Time tracking's routes (docs/design/time-tracking.md §8) under a throw-away
 * config home and state directory. The key value is built at run time from
 * one repeated character, so no line here is shaped like a secret.
 */

const SAVED = ["XDG_CONFIG_HOME", "LLV_STATE_DIR", "TASKFLOW_API_KEY"] as const;
const saved: Record<string, string | undefined> = {};
let root = "";

beforeEach(() => {
  setSystemTime(new Date("2026-12-15T23:30:00Z"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-time-route-"));
  for (const name of SAVED) saved[name] = process.env[name];
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.LLV_STATE_DIR = path.join(root, "state");
  delete process.env.TASKFLOW_API_KEY;
});

afterEach(() => {
  setSystemTime();
  for (const name of SAVED) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  fs.rmSync(root, { recursive: true, force: true });
});

const ORIGIN = "http://127.0.0.1:8890";
const PAGE = { host: "127.0.0.1:8890", origin: ORIGIN, "sec-fetch-site": "same-origin" };

function request(pathname: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): NextRequest {
  return new NextRequest(`${ORIGIN}${pathname}`, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", cookie: `llv_operator=${soloBrowserSession()}`, ...(init.headers ?? PAGE) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const read = async () => (await (await GET(request("/api/time-tracking"))).json()) as TimeTrackingResponse;
const write = (body: unknown) => PUT(request("/api/time-tracking", { method: "PUT", body }));

describe("time tracking settings", () => {
  test("off by default with a Monday–Friday week, seven hours and ticket creation on", async () => {
    const answer = await read();
    expect(answer.settings).toMatchObject({ enabled: false, workdays: [1, 2, 3, 4, 5], runAt: "19:00", hoursPerDay: 7, autoCreateTickets: true, baseUrl: "" });
    expect(answer.token).toBe("missing");
  });

  test("turning it on closes every day before today, so nothing already logged is logged again", async () => {
    const response = await write({ enabled: true });
    expect(response.status).toBe(200);
    const answer = await read();
    expect(answer.settings.enabled).toBe(true);
    expect(answer.settings.closedThrough).not.toBeNull();
    expect(answer.settings.closedThrough).toBe(addDays(localDate(new Date(), operatorTimeZone()), -1));
  });

  test("a six-day week, another hour and hours a day are kept", async () => {
    await write({ workdays: [1, 2, 3, 4, 5, 6], runAt: "18:30", hoursPerDay: 8.5 });
    expect((await read()).settings).toMatchObject({ workdays: [1, 2, 3, 4, 5, 6], runAt: "18:30", hoursPerDay: 8.5 });
  });

  test("refuses a malformed value and changes nothing", async () => {
    for (const body of [{ workdays: [] }, { runAt: "25:00" }, { hoursPerDay: 0.1 }, { baseUrl: "ftp://x" }, { projectsRoot: "relative" }, { unknown: 1 }, {}]) {
      expect((await write(body)).status).toBe(400);
    }
    expect((await read()).settings.workdays).toEqual([1, 2, 3, 4, 5]);
  });

  test("the key's value never appears in an answer", async () => {
    const value = `tf_${"k".repeat(32)}`;
    process.env.TASKFLOW_API_KEY = value;
    const text = await (await GET(request("/api/time-tracking"))).text();
    expect(text).not.toContain(value);
    expect(JSON.parse(text).token).toBe("env");
  });

  test("a request from another site is refused", async () => {
    const response = await GET(request("/api/time-tracking", { headers: { host: "127.0.0.1:8890", origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } }));
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("task bindings", () => {
  test("the operator's ticket replaces the stored one, and null forgets it", async () => {
    await mutateLedger(ledger => { ledger.bindings["task-1"] = { ticket: "TSK-1", source: "matched", project: "game", title: "Bombs", at: "2026-12-10T00:00:00.000Z" }; });
    const bind = (ticket: string | null) => BIND(request("/api/time-tracking/bindings", { method: "PUT", body: { taskId: "task-1", ticket } }));
    expect((await bind("TSK-9")).status).toBe(200);
    expect(readLedger().bindings["task-1"]).toMatchObject({ ticket: "TSK-9", source: "operator", title: "Bombs" });
    expect((await bind("not a key")).status).toBe(400);
    expect((await bind(null)).status).toBe(200);
    expect(readLedger().bindings["task-1"]).toBeUndefined();
  });
});

for (const [name, method, handler] of [["read", "GET", GET], ["settings", "PUT", PUT], ["bindings", "PUT", BIND], ["run", "POST", RUN]] as const) test(`${name}: rejects hostile cross-site requests before any state or external write`, async () => {
  const response = await handler(request(`/api/time-tracking/${name}`, { method, ...(method !== "GET" ? { body: { enabled: true, taskId: "task-1", ticket: "TSK-1" } } : {}), headers: { host: "127.0.0.1:8890", origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } }));
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(readLedger().days).toEqual({});
  expect((await read()).settings.enabled).toBe(false);
});

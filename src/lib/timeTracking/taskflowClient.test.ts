import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLedger, mutateLedger } from "./ledger";
import { runTimeTracking, type RunPorts } from "./run";
import { DEFAULT_TIME_TRACKING } from "./settings";
import { expect, test } from "bun:test";
import { taskflowClient, TaskflowError, type FetchPort } from "./taskflowClient";

for (const kind of ["time", "ticket"] as const) for (const failure of ["transport", "body", "json", "500", "400", "429"] as const) test(`${kind}: ${failure} preserves safe classification without response secrets`, async () => {
  const fetchPort: FetchPort = async () => {
    if (failure === "transport") throw new Error("private-content");
    return { status: ["400", "429", "500"].includes(failure) ? Number(failure) : 200,
      text: async () => { if (failure === "body") throw new Error("private-content"); return "private-content"; } };
  };
  const client = taskflowClient("https://tracker.example.com", "synthetic", fetchPort);
  try {
    if (kind === "time") await client.logTime("TSK-1", { minutes: 15, date: "2026-12-10", description: "Work" });
    else await client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" });
    throw new Error("expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(TaskflowError);
    expect((error as TaskflowError).status).toBe(failure === "transport" || failure === "body" ? "unreachable" : failure === "json" ? 200 : Number(failure));
    expect((error as Error).message).not.toContain("private-content");
  }
});

test("valid create and log responses return the server's ids", async () => {
  const client = taskflowClient("https://tracker.example.com", "synthetic", async url => ({ status: 200,
    text: async () => JSON.stringify(url.endsWith("time-logs") ? { id: "log-1", loggedAt: "2026-12-10T12:00:00Z" } : { key: "TSK-100" }) }));
  expect(await client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" })).toBe("TSK-100");
  expect(await client.logTime("TSK-100", { minutes: 15, date: "2026-12-10", description: "Work" })).toEqual({ id: "log-1", loggedAt: "2026-12-10T12:00:00Z" });
});

test("a JSON success without a valid created key remains an ambiguous result", async () => {
  for (const answer of [{}, { key: "invalid" }]) {
    const client = taskflowClient("https://tracker.example.com", "synthetic", async () => ({ status: 200, text: async () => JSON.stringify(answer) }));
    await expect(client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" })).rejects.toMatchObject({ status: 200 });
  }
});

test("a lost error body preserves the known refusal status", async () => {
  for (const status of [400, 429, 500]) {
    const client = taskflowClient("https://tracker.example.com", "synthetic", async () => ({ status, text: async () => { throw new Error("private-content"); } }));
    await expect(client.logTime("TSK-1", { minutes: 15, date: "2026-12-10", description: "Work" })).rejects.toMatchObject({ status });
  }
});


/** Real ledger, synthetic transport, fixed dates: invalid replies must not
 * become durable evidence that work is absent or a write was accepted. */
function validationWorld(fetchPort: FetchPort, withTask = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-contract-"));
  const file = path.join(root, "ledger.json");
  let cursor = "2026-12-09";
  const client = taskflowClient("https://tracker.example.com", "synthetic", fetchPort);
  const ports: RunPorts = {
    settings: () => ({ ...DEFAULT_TIME_TRACKING, enabled: true, projectsRoot: "/r", baseUrl: "https://tracker.example.com", closedThrough: cursor, autoCreateTickets: withTask }),
    apiKey: () => "synthetic", client: () => client,
    repositories: async () => [{ project: "game", defaultTicket: null, scan: { root: "/r/game", commonDir: "/r/game/.git", worktrees: new Map(), commits: [
      { sha: "one", at: Date.parse("2026-12-10T10:00:00Z") / 1000, subject: "TSK-1 work", branch: "main" },
      ...(withTask ? [{ sha: "two", at: Date.parse("2026-12-10T11:00:00Z") / 1000, subject: "Settings work", branch: "main" }] : []),
    ] } }],
    sessions: async () => withTask ? [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: Date.parse("2026-12-10T10:30:00Z") / 1000, endAt: Date.parse("2026-12-10T12:00:00Z") / 1000 }] : [],
    tasks: () => [{ id: "task-1", project: "game", text: "Settings work" }], projectSlug: () => "tsk", historyKeys: async () => [], matcher: () => async () => "TSK-2",
    readLedger: () => readLedger(file), mutateLedger: change => mutateLedger(change, file),
    advanceClosedThrough: date => { cursor = date; return true; }, now: () => new Date("2026-12-10T20:00:00Z"), timeZone: () => "UTC",
  };
  return { ports, ledger: () => readLedger(file), cursor: () => cursor, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const reply = (value: unknown, status = 200) => ({ status, text: async () => JSON.stringify(value) });

for (const [name, invalid] of [["null", null], ["empty", {}], ["array", []], ["invalid key", { key: "invalid" }], ["wrong key", { key: "TSK-2" }], ["invalid metadata", { key: "TSK-1", isDone: "yes" }]] as const) test(`ticket ${name}: leaves day unplanned and recovers its allocation`, async () => {
  let valid = false, posts = 0;
  const w = validationWorld(async (_url, init) => init.method === "POST" ? (posts++, reply({ id: "log-1" })) : reply(valid ? { key: "TSK-1" } : invalid));
  try {
    expect((await runTimeTracking(w.ports)).outcome).toBe("failed");
    expect(w.ledger().days).toEqual({}); expect(w.cursor()).toBe("2026-12-09"); expect(posts).toBe(0);
    valid = true; await runTimeTracking(w.ports);
    expect(w.ledger().days["2026-12-10"]).toMatchObject({ untracked: 0, entries: [{ ticket: "TSK-1", minutes: 420, status: "logged" }] });
    expect(posts).toBe(1);
  } finally { w.close(); }
});

for (const [name, invalid] of [["null", null], ["missing rows", { total: 0 }], ["missing total", { tasks: [] }], ["string total", { tasks: [], total: "0" }], ["negative total", { tasks: [], total: -1 }], ["invalid item", { tasks: [null], total: 1 }], ["missing title", { tasks: [{ key: "TSK-2" }], total: 1 }], ["duplicate key", { tasks: [{ key: "TSK-2", title: "Work" }, { key: "TSK-2", title: "Work" }], total: 2 }], ["invalid metadata", { tasks: [{ key: "TSK-2", title: "Work", sprint: {} }], total: 1 }], ["incomplete", { tasks: [], total: 1 }], ["inconsistent total", { tasks: [{ key: "TSK-2", title: "Work" }], total: 0 }]] as const) test(`list ${name}: cannot create a ticket or redistribute the missing work`, async () => {
  let valid = false, created = 0;
  const logged: [string, number][] = [];
  const w = validationWorld(async (url, init) => {
    if (init.method === "POST") {
      if (url.endsWith("time-logs")) { logged.push([url.split("/").at(-2)!, JSON.parse(init.body!).duration]); return reply({ id: `log-${logged.length}` }); }
      created++; return reply({ key: "TSK-100" });
    }
    return reply(url.includes("?") ? valid ? { tasks: [{ key: "TSK-2", title: "Settings work" }], total: 1 } : invalid : { key: "TSK-1" });
  }, true);
  try {
    await runTimeTracking(w.ports);
    expect(w.ledger().days).toEqual({}); expect(created).toBe(0); expect(logged).toEqual([]); expect(w.cursor()).toBe("2026-12-09");
    valid = true; await runTimeTracking(w.ports);
    expect(logged).toEqual([["TSK-1", 210], ["TSK-2", 210]]); expect(created).toBe(0); expect(w.cursor()).toBe("2026-12-10");
  } finally { w.close(); }
});

for (const [name, invalid] of [["null", null], ["empty", {}], ["array", []], ["null id", { id: null }], ["empty id", { id: "" }], ["numeric id", { id: 1 }], ["bad timestamp", { id: "log-1", loggedAt: "invalid" }]] as const) test(`log ${name}: unknown stays open and is never automatically sent again`, async () => {
  let posts = 0;
  const w = validationWorld(async (_url, init) => init.method === "POST" ? (posts++, reply(invalid)) : reply({ key: "TSK-1" }));
  try {
    for (let pass = 0; pass < 3; pass++) await runTimeTracking(w.ports);
    expect(posts).toBe(1); expect(w.cursor()).toBe("2026-12-09");
    expect(w.ledger().days["2026-12-10"].entries[0]).toMatchObject({ status: "unknown", error: "api-200" });
  } finally { w.close(); }
});

test("only explicit 404 means absent; valid empty and paginated lists are supported", async () => {
  const client = taskflowClient("https://tracker.example.com", "synthetic", async url => {
    if (!url.includes("?")) return reply(null, 404);
    return reply(new URL(url).searchParams.get("page") === "1" ? { tasks: [{ key: "TSK-1", title: "Work" }], total: 2 } : { tasks: [{ key: "TSK-2", title: "Settings" }], total: 2 });
  });
  expect(await client.getTicket("TSK-1")).toBeNull();
  expect((await client.listTickets("tsk")).map(ticket => ticket.key)).toEqual(["TSK-1", "TSK-2"]);
  const empty = taskflowClient("https://tracker.example.com", "synthetic", async () => reply({ tasks: [], total: 0 }));
  expect(await empty.listTickets("tsk")).toEqual([]);
});


test("pagination bound refuses a partial list and a nullable timestamp preserves a confirmed id", async () => {
  let pages = 0;
  const oversized = taskflowClient("https://tracker.example.com", "synthetic", async () => { pages++; return reply({ tasks: [{ key: `TSK-${pages}`, title: "Work" }], total: 21 }); });
  await expect(oversized.listTickets("tsk")).rejects.toMatchObject({ status: 200 });
  expect(pages).toBe(20);
  const client = taskflowClient("https://tracker.example.com", "synthetic", async () => reply({ id: "log-1", loggedAt: null }));
  expect(await client.logTime("TSK-1", { date: "2026-12-10", minutes: 15, description: "Work" })).toEqual({ id: "log-1", loggedAt: null });
});

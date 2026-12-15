import { describe, expect, test } from "bun:test";

import { decodeLedger, type Ledger } from "./ledger";
import type { TaskSession, TrackedRepository } from "./plan";
import { runTimeTracking, type RunPorts } from "./run";
import { DEFAULT_TIME_TRACKING, type TimeTrackingSettings } from "./settings";
import { TaskflowError, type TaskflowClient, type TicketInfo } from "./taskflowClient";
import type { ScannedCommit } from "./gitScan";

const ZONE = "UTC";
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function info(key: string, title = key, done = false): TicketInfo {
  return { key, title, status: "To Do", done, projectSlug: "tsk", sprint: { id: "sprint-1", name: "S1", status: "ACTIVE" } };
}

function world(options: {
  commits: ScannedCommit[];
  tickets?: TicketInfo[];
  sessions?: TaskSession[];
  tasks?: { id: string; text: string }[];
  settings?: Partial<TimeTrackingSettings>;
  defaultTicket?: string | null;
  match?: string | null;
  now?: string;
}) {
  const tickets = new Map((options.tickets ?? []).map(ticket => [ticket.key, ticket]));
  let ledger: Ledger = decodeLedger(null);
  let closedThrough = options.settings?.closedThrough ?? "2026-12-09";
  const calls = { logs: [] as { key: string; minutes: number; date: string; description: string }[], created: [] as string[], failNextLog: null as TaskflowError | null };
  let created = 100;
  const client: TaskflowClient = {
    getTicket: async key => tickets.get(key) ?? null,
    listTickets: async () => [...tickets.values()],
    createTicket: async input => { const key = `TSK-${created++}`; tickets.set(key, info(key, input.title)); calls.created.push(input.title); return key; },
    logTime: async (key, input) => {
      if (calls.failNextLog) { const error = calls.failNextLog; calls.failNextLog = null; throw error; }
      calls.logs.push({ key, minutes: input.minutes, date: input.date, description: input.description });
      return { id: `log-${calls.logs.length}`, loggedAt: `${input.date}T12:00:00.000Z` };
    },
  };
  const repository = (): TrackedRepository => ({
    project: "game", defaultTicket: options.defaultTicket ?? null,
    scan: { root: "/r/game", commonDir: "/r/game/.git", commits: options.commits, worktrees: new Map() },
  });
  const ports: RunPorts = {
    settings: () => ({ ...DEFAULT_TIME_TRACKING, projectsRoot: "/r", enabled: true, baseUrl: "https://tracker.example.com", ...options.settings, closedThrough }),
    apiKey: () => "tf_test_key_0000000000",
    client: () => client,
    repositories: async (_settings, window) => {
      const repo = repository();
      repo.scan.commits = options.commits.filter(commit => commit.at * 1000 > window.start.getTime() && commit.at * 1000 <= window.end.getTime());
      return [repo];
    },
    sessions: async () => options.sessions ?? [],
    tasks: ids => (options.tasks ?? []).filter(task => ids.includes(task.id)).map(task => ({ ...task, project: "game" })),
    projectSlug: () => null,
    historyKeys: async () => ["TSK-1"],
    matcher: () => async () => options.match ?? null,
    readLedger: () => structuredClone(ledger),
    mutateLedger: change => { const next = structuredClone(ledger); const result = change(next); ledger = next; return result; },
    advanceClosedThrough: date => { if (date > closedThrough) closedThrough = date; return true; },
    now: () => new Date(options.now ?? "2026-12-10T20:00:00Z"),
    timeZone: () => ZONE,
  };
  return { ports, calls, client, ledger: () => ledger, closedThrough: () => closedThrough };
}

const commit = (iso: string, subject: string, branch = "main"): ScannedCommit => ({ sha: iso + subject, at: at(iso), subject, branch });

describe("a time tracking pass", () => {
  test("logs the day once, split by commits, and closes it", async () => {
    const w = world({ tickets: [info("TSK-1"), info("TSK-2")], commits: [
      commit("2026-12-10T09:00:00Z", "TSK-1: a"), commit("2026-12-10T10:00:00Z", "TSK-1: b"), commit("2026-12-10T11:00:00Z", "TSK-2 c"),
    ] });
    const first = await runTimeTracking(w.ports);
    expect(first.outcome).toBe("ok");
    expect(w.calls.logs.reduce((sum, log) => sum + log.minutes, 0)).toBe(7 * 60);
    expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-1", "TSK-2"]);
    expect(w.closedThrough()).toBe("2026-12-10");
    await runTimeTracking(w.ports);
    expect(w.calls.logs).toHaveLength(2);
  });

  test("a day without commits logs nothing and still closes", async () => {
    const w = world({ commits: [] });
    await runTimeTracking(w.ports);
    expect(w.calls.logs).toEqual([]);
    expect(w.closedThrough()).toBe("2026-12-10");
  });

  test("an agent's untagged commit goes to the ticket its task names, and the binding is kept", async () => {
    const w = world({
      tickets: [info("TSK-7", "Bombs")],
      commits: [commit("2026-12-10T09:00:00Z", "Calmer bomb")],
      sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }],
      tasks: [{ id: "task-1", text: "Bombs polish for TSK-7" }],
    });
    await runTimeTracking(w.ports);
    expect(w.calls.logs).toEqual([{ key: "TSK-7", minutes: 420, date: "2026-12-10", description: "Bombs polish for TSK-7" }]);
    expect(w.ledger().bindings["task-1"]).toMatchObject({ ticket: "TSK-7", source: "text" });
  });

  test("with no ticket named, the matched open ticket wins over creating one", async () => {
    const w = world({
      tickets: [info("TSK-1"), info("TSK-9", "Bomb mechanic")],
      match: "TSK-9",
      commits: [commit("2026-12-10T09:00:00Z", "tweak")],
      sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }],
      tasks: [{ id: "task-1", text: "Make the bomb calmer" }],
    });
    await runTimeTracking(w.ports);
    expect(w.calls.created).toEqual([]);
    expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-9"]);
  });

  test("unmatched task work gets a new ticket titled after the task", async () => {
    const w = world({
      tickets: [info("TSK-1")],
      commits: [commit("2026-12-10T09:00:00Z", "wip")],
      sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }],
      tasks: [{ id: "task-1", text: "Settings screen\nMore words" }],
    });
    await runTimeTracking(w.ports);
    expect(w.calls.created).toEqual(["Settings screen"]);
    expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-100"]);
  });

  test("with ticket creation off, work no ticket covers is left untracked", async () => {
    const w = world({ tickets: [info("TSK-1")], settings: { autoCreateTickets: false }, commits: [commit("2026-12-10T09:00:00Z", "TSK-1 a"), commit("2026-12-10T10:00:00Z", "untagged")] });
    await runTimeTracking(w.ports);
    expect(w.calls.created).toEqual([]);
    expect(w.calls.logs).toEqual([{ key: "TSK-1", minutes: 420, date: "2026-12-10", description: "TSK-1 a" }]);
    expect(w.ledger().days["2026-12-10"].untracked).toBe(1);
  });

  test("the project's default ticket takes uncovered work before any ticket is created", async () => {
    const w = world({ tickets: [info("TSK-1"), info("TSK-50")], defaultTicket: "TSK-50", commits: [commit("2026-12-10T09:00:00Z", "untagged")] });
    await runTimeTracking(w.ports);
    expect(w.calls.created).toEqual([]);
    expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-50"]);
  });

  test("an explicit 429 refusal leaves the day open and retries only refused work", async () => {
    const w = world({ tickets: [info("TSK-1"), info("TSK-2")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 a"), commit("2026-12-10T10:00:00Z", "TSK-2 b")] });
    w.calls.failNextLog = new TaskflowError(429, "refused");
    const first = await runTimeTracking(w.ports);
    expect(first.outcome).toBe("failed");
    expect(w.closedThrough()).toBe("2026-12-09");
    await runTimeTracking(w.ports);
    expect(w.calls.logs.map(log => log.key).sort()).toEqual(["TSK-1", "TSK-2"]);
    expect(w.closedThrough()).toBe("2026-12-10");
  });

  test("before the cutoff nothing is due, and a day off is never logged", async () => {
    const early = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 a")], now: "2026-12-10T15:00:00Z" });
    await runTimeTracking(early.ports);
    expect(early.calls.logs).toEqual([]);
    const weekend = world({ tickets: [info("TSK-1")], settings: { closedThrough: "2026-12-11" }, commits: [commit("2026-12-12T09:00:00Z", "TSK-1 a")], now: "2026-12-13T20:00:00Z" });
    await runTimeTracking(weekend.ports);
    expect(weekend.calls.logs).toEqual([]);
  });

  test("off, or without a token, a pass sends nothing", async () => {
    const off = world({ tickets: [info("TSK-1")], settings: { enabled: false }, commits: [commit("2026-12-10T09:00:00Z", "TSK-1 a")] });
    expect((await runTimeTracking(off.ports)).detail).toBe("disabled");
    const noKey = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 a")] });
    noKey.ports.apiKey = () => null;
    expect((await runTimeTracking(noKey.ports)).detail).toBe("no-token");
    expect([...off.calls.logs, ...noKey.calls.logs]).toEqual([]);
  });
});

describe("logging early", () => {
  test("commits after an early \"log now\" count toward the next workday", async () => {
    const commits = [commit("2026-12-10T09:00:00Z", "TSK-1 morning"), commit("2026-12-10T16:00:00Z", "TSK-2 afternoon")];
    const w = world({ tickets: [info("TSK-1"), info("TSK-2")], commits: [commits[0]], now: "2026-12-10T12:00:00Z" });
    await runTimeTracking(w.ports, { includeToday: true });
    expect(w.calls.logs.map(log => [log.key, log.date])).toEqual([["TSK-1", "2026-12-10"]]);
    const later = { ...w.ports, now: () => new Date("2026-12-11T20:00:00Z"), repositories: async (settings: TimeTrackingSettings, window: { start: Date; end: Date }) => {
      const repos = await w.ports.repositories(settings, window);
      repos[0].scan.commits = commits.filter(item => item.at * 1000 > window.start.getTime() && item.at * 1000 <= window.end.getTime());
      return repos;
    } };
    await runTimeTracking(later);
    expect(w.calls.logs.map(log => [log.key, log.date])).toEqual([["TSK-1", "2026-12-10"], ["TSK-2", "2026-12-11"]]);
  });
});

for (const status of ["unreachable", 500, 200] as const) test(`accepted time log with lost/ambiguous response ${status} never resends`, async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work")] });
  let accepted = 0;
  w.client.logTime = async () => { accepted++; throw new TaskflowError(status, "private response"); };
  expect((await runTimeTracking(w.ports)).detail).toBe("unknown");
  await runTimeTracking(w.ports);
  expect(accepted).toBe(1);
  expect(w.ledger().days["2026-12-10"].entries[0]).toMatchObject({ status: "unknown", error: `api-${status}` });
  expect(w.closedThrough()).toBe("2026-12-09");
});

test("terminal 400 marks failed, closes the day and never resends", async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work")] });
  w.calls.failNextLog = new TaskflowError(400, "refused");
  await runTimeTracking(w.ports);
  expect(w.ledger().days["2026-12-10"].entries[0].status).toBe("failed");
  expect(w.closedThrough()).toBe("2026-12-10");
  await runTimeTracking(w.ports);
  expect(w.calls.logs).toEqual([]);
});

test("list failure leaves the whole day unplanned; recovery includes task work", async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work"), commit("2026-12-10T10:00:00Z", "untagged")],
    sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T10:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }],
    tasks: [{ id: "task-1", text: "Settings screen" }] });
  const list = w.client.listTickets;
  w.client.listTickets = async () => { throw new TaskflowError(503, "down"); };
  expect((await runTimeTracking(w.ports)).detail).toBe("unreachable");
  expect(w.ledger().days).toEqual({});
  expect(w.calls.logs).toEqual([]);
  expect(w.closedThrough()).toBe("2026-12-09");
  w.client.listTickets = list;
  await runTimeTracking(w.ports);
  expect(w.calls.logs.map(log => [log.key, log.minutes])).toEqual([["TSK-1", 210], ["TSK-100", 210]]);
});

test("repository sprint-list failure cannot freeze an incomplete day either", async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "untagged")] });
  w.client.listTickets = async () => { throw new TaskflowError(503, "down"); };
  await runTimeTracking(w.ports);
  expect(w.ledger().days).toEqual({});
  expect(w.calls.created).toEqual([]);
});

for (const task of [false, true]) for (const status of ["unreachable", 500, 400, 429] as const) test(`${task ? "task" : "repository"} ticket creation ${status} has durable retry classification`, async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "untagged")],
    ...(task ? { sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }], tasks: [{ id: "task-1", text: "Settings screen" }] } : {}) });
  let attempts = 0;
  w.client.createTicket = async () => { attempts++; throw new TaskflowError(status, "private body"); };
  await runTimeTracking(w.ports);
  await runTimeTracking(w.ports);
  expect(attempts).toBe(status === 429 ? 2 : 1);
  expect(w.ledger().days).toEqual({});
  if (status !== 429) expect(Object.values(w.ledger().ticketWrites)[0].status).toBe(status === 400 ? "failed" : "unknown");
});

test("a failed pre-send persistence writes nothing externally", async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work")] });
  const mutate = w.ports.mutateLedger;
  w.ports.mutateLedger = change => mutate(ledger => {
    const result = change(ledger);
    if (ledger.days["2026-12-10"]?.entries.some(entry => entry.status === "sending")) throw new Error("disk full");
    return result;
  });
  await runTimeTracking(w.ports);
  expect(w.calls.logs).toEqual([]);
  expect(w.ledger().days["2026-12-10"].entries[0].status).toBe("pending");
});

test("accepted POST followed by persistence failure retains its claim and never resends", async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work")] });
  const mutate = w.ports.mutateLedger;
  w.ports.mutateLedger = change => mutate(ledger => {
    const result = change(ledger);
    if (ledger.days["2026-12-10"]?.entries.some(entry => entry.status === "logged")) throw new Error("disk full");
    return result;
  });
  await runTimeTracking(w.ports);
  expect(w.calls.logs).toHaveLength(1);
  expect(w.ledger().days["2026-12-10"].entries[0].status).toBe("sending");
  w.ports.mutateLedger = mutate;
  expect((await runTimeTracking(w.ports)).detail).toBe("unknown");
  expect(w.calls.logs).toHaveLength(1);
});

test("a binding changed while matching awaits wins over the stale match", async () => {
  const w = world({ tickets: [info("TSK-1"), info("TSK-9")], commits: [commit("2026-12-10T09:00:00Z", "untagged")],
    sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }], tasks: [{ id: "task-1", text: "Settings screen" }] });
  w.ports.matcher = () => async () => {
    await Promise.resolve();
    await w.ports.mutateLedger(ledger => { ledger.bindings["task-1"] = { ticket: "TSK-9", source: "operator", title: "Settings screen", project: "game", at: "2026-12-10T20:00:00Z" }; });
    return "TSK-1";
  };
  await runTimeTracking(w.ports);
  expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-9"]);
});

test("route and instrumentation module copies share durable per-entry admission", async () => {
  const source = "./run.ts";
  const a = await import(`${source}?bundle=instrumentation`);
  const b = await import(`${source}?bundle=route`);
  expect(a.runTimeTracking).not.toBe(b.runTimeTracking);
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "TSK-1 work")] });
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  w.client.getTicket = async () => {
    if (++arrivals === 2) release();
    await barrier;
    return info("TSK-1");
  };
  await Promise.all([a.runTimeTracking(w.ports), b.runTimeTracking(w.ports, { includeToday: true })]);
  expect(w.calls.logs.map(log => log.key)).toEqual(["TSK-1"]);
});

for (const task of [false, true]) test(`${task ? "task" : "repository"} ticket claim persistence failure prevents the POST`, async () => {
  const w = world({ tickets: [info("TSK-1")], commits: [commit("2026-12-10T09:00:00Z", "untagged")],
    ...(task ? { sessions: [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: at("2026-12-10T08:00:00Z"), endAt: at("2026-12-10T12:00:00Z") }], tasks: [{ id: "task-1", text: "Settings screen" }] } : {}) });
  const mutate = w.ports.mutateLedger;
  w.ports.mutateLedger = change => mutate(ledger => {
    const result = change(ledger);
    if (Object.values(ledger.ticketWrites).some(write => write.status === "sending")) throw new Error("disk full");
    return result;
  });
  await runTimeTracking(w.ports);
  expect(w.calls.created).toEqual([]);
  expect(w.ledger().ticketWrites).toEqual({});
});

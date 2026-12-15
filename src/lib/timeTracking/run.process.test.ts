import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLedger } from "./ledger";
import { DEFAULT_TIME_TRACKING } from "./settings";

const fixture = path.join(import.meta.dir, "runProcess.fixture.ts");
const ticket = { key: "TSK-1", title: "Work", projectSlug: "tsk" };

for (const kind of ["log", "task", "repo"] as const) for (const mode of ["parallel", "crash", "response-loss"] as const) test(`${kind}: ${mode} across real processes admits one external write`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-process-"));
  const children: ReturnType<typeof Bun.spawn>[] = [];
  let writes = 0;
  let logs = 0;
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const watchdog = setTimeout(() => {
    release();
    for (const child of children) if (child.exitCode === null) child.kill();
  }, 15_000);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      // Both independent runtimes reach planning before either can send.
      if (mode === "parallel" && arrivals < 2) {
        arrivals++;
        if (arrivals === 2) release();
        await barrier;
      }
      return Response.json(url.search ? { tasks: [], total: 0 } : ticket);
    }
    await request.text();
    if (url.pathname.endsWith("/time-logs")) logs++; else writes++;
    if (mode === "response-loss") return new Response("accepted but response failed", { status: 500 });
    return Response.json(url.pathname.endsWith("/time-logs") ? { id: "log-1" } : { key: "TSK-100" });
  } });
  try {
    for (const name of ["home", "config", "tmp", "state/time-tracking"]) fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, "state/time-tracking/settings.json"), JSON.stringify({ schemaVersion: 1, ...DEFAULT_TIME_TRACKING, closedThrough: "2026-12-09" }));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"), LLV_STATE_DIR: path.join(root, "state"), PROBE_ORIGIN: server.url.origin };
    delete env.LLV_STATE_OWNER;
    const launch = (crash = false) => {
      const child = Bun.spawn([process.execPath, fixture, kind, crash ? "crash" : "normal"], { env, stdout: "pipe", stderr: "pipe" });
      children.push(child);
      return child;
    };
    if (mode === "parallel") {
      const first = launch();
      const second = launch();
      expect(await Promise.all([first.exited, second.exited])).toEqual([0, 0]);
    } else {
      expect(await launch(mode === "crash").exited).toBe(mode === "crash" ? 71 : 0);
    }
    // Restart after each outcome: an in-memory guard cannot satisfy this probe.
    expect(await launch().exited).toBe(0);
    expect(kind === "log" ? logs : writes).toBe(1);
    const ledger = readLedger(path.join(root, "state/time-tracking/ledger.json"));
    const status = kind === "log" ? ledger.days["2026-12-10"].entries[0].status : Object.values(ledger.ticketWrites)[0].status;
    expect(status).toBe(mode === "parallel" ? kind === "log" ? "logged" : "created" : mode === "crash" ? "sending" : "unknown");
    // No lock survives a send, a failure or an exited owner.
    expect(fs.existsSync(path.join(root, "state/time-tracking/ledger.json.write-lock"))).toBe(false);
  } finally {
    clearTimeout(watchdog);
    release();
    for (const child of children) if (child.exitCode === null) { child.kill(); await child.exited; }
    await server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

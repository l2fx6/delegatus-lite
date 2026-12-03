import { existsSync } from "node:fs";
import { createServer, expect, fixture, gateTemporaryRoot, mkdtempSync, path, readFileSync, rmSync, root, source, spawn, spawnSync, test, writeFileSync } from "./local-gate-tests.fixture";

type GroupState = "present" | "gone" | "unsignalable";
type Clock = { now(): number; sleep(ms: number): Promise<void> };
const realClock: Clock = { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) };

// Signal 0 reaches a group only while it has a member, and the kernel keeps its
// id from being reused as a PID until then. ESRCH is the one proof it is empty;
// EPERM means a member exists that this process cannot signal, so it is not.
function probeGroup(pgid: number, send: (pid: number, signal: 0) => unknown = process.kill): GroupState {
  try { send(-pgid, 0); return "present"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "unsignalable";
    throw error;
  }
}
function groupMembers(pgid: number): string {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,comm="], { encoding: "utf8" });
  const rows = ps.stdout.split("\n").map(line => line.trim().split(/\s+/)).filter(fields => Number(fields[2]) === pgid);
  return rows.map(fields => `${fields[0]} (ppid ${fields[1]}, ${fields[3]}, ${path.basename(fields[4] ?? "")})`).join(", ") || "none listed";
}

/** Wait until the process group this test spawned detached has no member left.
 * The leader's close can precede its descendants, and the preload's guardian
 * counts any of them still alive when this file's afterAll runs as survivors.
 * None of the group's own guardians waits on that afterAll, so waiting here
 * cannot deadlock. A group that outlives the cooperative bound is killed, and
 * the test still fails with the members it left behind.
 */
async function awaitGroupGone(pgid: number, options: {
  probe?: (pgid: number) => GroupState; signal?: (signal: NodeJS.Signals) => void; members?: (pgid: number) => string;
  clock?: Clock; termMs?: number; killMs?: number; pollMs?: number;
} = {}): Promise<number> {
  const { probe = probeGroup, members = groupMembers, clock = realClock, termMs = 10_000, killMs = 5_000, pollMs = 20 } = options;
  const signal = options.signal ?? ((name: NodeJS.Signals) => process.kill(-pgid, name));
  const started = clock.now();
  const waitFor = async (budgetMs: number) => {
    const deadline = clock.now() + budgetMs;
    for (;;) {
      if (probe(pgid) === "gone") return true;
      if (clock.now() >= deadline) return false;
      await clock.sleep(pollMs);
    }
  };
  if (await waitFor(termMs)) return clock.now() - started;
  const left = members(pgid);
  try { signal("SIGKILL"); } catch (error) { if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  const killed = await waitFor(killMs);
  throw new Error(`owned process group ${pgid} was not gone ${termMs} ms after its leader closed (${left}); ${killed ? "SIGKILL was needed to end it" : `still ${probe(pgid)} ${killMs} ms after SIGKILL (${members(pgid)})`}`);
}


test.each(["recovers", "stable", "missing-peer"] as const)("real confirmation processes rendezvous on both sides: %s", async mode => {
  const f = fixture(source(true));
  const marker = path.join(f.dir, "paired-samples");
  const scheduled = `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { createConnection } from "node:net";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const prefix = ${JSON.stringify(marker)} + "-" + process.env.GATE_CONFIRMATION_FIXTURE_RUN;
const counter = prefix + "-" + side;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
if (run === 2 && side === "head" && process.env.GATE_CONFIRMATION_FIXTURE_RUN === "0" && ${JSON.stringify(mode)} !== "missing-peer") await Bun.sleep(31000);
if (run > 1) {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(process.env.GATE_RENDEZVOUS_PORT) });
    socket.once("error", reject);
    socket.once("connect", () => socket.write(JSON.stringify({ side, run }) + "\\n"));
    socket.once("data", chunk => { socket.end(); if (chunk.toString() === "release") resolve(); else reject(new Error("invalid rendezvous release")); });
  });
}
test("paired target", () => expect(side === "base" || (${JSON.stringify(mode)} === "recovers" && run > 1)).toBe(true));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "paired process schedule");
  const base = f.git("rev-parse", "HEAD");
  for (let attempt = 0; attempt < 2; attempt++) {
    f.env.GATE_CONFIRMATION_FIXTURE_RUN = String(attempt);
    const server = createServer();
    const ready = new Map<number, Map<string, import("node:net").Socket>>();
    const sockets = new Set<import("node:net").Socket>();
    let missingPeerReady: (() => void) | undefined;
    server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let buffered = "";
      socket.on("data", chunk => {
        buffered += chunk.toString();
        const newline = buffered.indexOf("\n");
        if (newline < 0) return;
        const message = JSON.parse(buffered.slice(0, newline)) as { side: string; run: number };
        const peers = ready.get(message.run) ?? new Map<string, import("node:net").Socket>();
        ready.set(message.run, peers);
        peers.set(message.side, socket);
        if (mode === "missing-peer") missingPeerReady?.();
        if (peers.has("base") && peers.has("head") && mode !== "missing-peer") {
          for (const peer of peers.values()) peer.end("release");
          ready.delete(message.run);
        }
      });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    f.env.GATE_RENDEZVOUS_PORT = String((server.address() as import("node:net").AddressInfo).port);
    const child = spawn(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], {
      cwd: f.dir, env: f.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const pgid = process.platform !== "win32" ? child.pid : undefined;
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let outcome: { status: number | null; stdout: string; stderr: string } | undefined;
    let watchdogError: unknown;
    try { outcome = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const finish = (error?: Error, status: number | null = null) => {
        if (settled) return;
        settled = true;
        if (watchdog) clearTimeout(watchdog);
        if (error) reject(error); else resolve({ status, stdout, stderr });
      };
      child.once("error", error => finish(error));
      child.once("close", (status, signal) => finish(timedOut ? new Error("rendezvous control exceeded its outer watchdog") : undefined, status ?? (signal ? 1 : null)));
      const halt = () => {
        timedOut = true;
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      };
      watchdog = setTimeout(halt, 45000);
      // Start the missing-peer window after a real retry reaches the barrier.
      // Toolchain fingerprinting and baseline setup precede that observation.
      missingPeerReady = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(halt, 1000);
      };
    }); } catch (error) { watchdogError = error; }
    finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    // The leader is gone, but its owned descendants may still be ending.
    if (pgid) await awaitGroupGone(pgid);
    if (mode === "missing-peer") {
      expect(watchdogError).toBeInstanceOf(Error);
      expect((watchdogError as Error).message).toContain("outer watchdog");
      expect(outcome).toBeUndefined();
      expect(stdout).not.toContain("NEW example.test.ts");
      expect(stdout).not.toContain("PRE-EXISTING example.test.ts");
      expect(ready.size).toBeGreaterThan(0);
      break;
    }
    expect(watchdogError).toBeUndefined();
    expect(outcome?.status, (outcome?.stdout ?? "") + (outcome?.stderr ?? "")).toBe(mode === "recovers" ? 0 : 1);
    expect(outcome?.stderr).not.toContain("gate error");
    expect(outcome?.stdout).toContain(mode === "recovers" ? "FLAKY example.test.ts: paired target (base 2 pass/0 fail; head 1 pass/1 fail)" : "NEW example.test.ts: paired target");
    expect(ready.size).toBe(0);
    for (const side of ["base", "head"]) expect(readFileSync(`${marker}-${attempt}-${side}`, "utf8")).toBe(mode === "recovers" ? "2" : "4");
  }
});

const virtualClock = () => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; }, elapsed: () => t } as Clock & { elapsed(): number }; };
const sequence = (...states: GroupState[]) => { const rest = [...states]; return () => rest.length > 1 ? rest.shift()! : rest[0]!; };

test("group wait returns at the first ESRCH and treats EPERM as still present", async () => {
  const clock = virtualClock(), signals: string[] = [];
  expect(await awaitGroupGone(7, { probe: sequence("gone"), clock, signal: name => signals.push(name) })).toBe(0);
  expect(await awaitGroupGone(7, { probe: sequence("present", "unsignalable", "unsignalable", "gone"), clock, signal: name => signals.push(name), pollMs: 10 })).toBe(30);
  expect(signals).toEqual([]);
  expect(probeGroup(7, () => { throw Object.assign(new Error("x"), { code: "ESRCH" }); })).toBe("gone");
  expect(probeGroup(7, () => { throw Object.assign(new Error("x"), { code: "EPERM" }); })).toBe("unsignalable");
  expect(() => probeGroup(7, () => { throw Object.assign(new Error("x"), { code: "EINVAL" }); })).toThrow("x");
});

test("group wait fails with its members when the group outlives both bounds", async () => {
  const clock = virtualClock(), signals: string[] = [];
  const probe = (): GroupState => "unsignalable";
  const signal = (name: string) => { signals.push(name); throw Object.assign(new Error("denied"), { code: "EPERM" }); };
  await expect(awaitGroupGone(9, { probe, clock, signal, members: () => "11 (ppid 1, S, bun)", termMs: 100, killMs: 50, pollMs: 10 }))
    .rejects.toThrow(/group 9 was not gone 100 ms.*11 \(ppid 1, S, bun\).*still unsignalable 50 ms after SIGKILL/);
  expect(signals).toEqual(["SIGKILL"]);
  expect(clock.elapsed()).toBeGreaterThanOrEqual(150);
});

test("group wait still fails when only SIGKILL could end the group", async () => {
  const clock = virtualClock(); let killed = false;
  const probe = (): GroupState => killed ? "gone" : "present";
  await expect(awaitGroupGone(9, { probe, clock, signal: () => { killed = true; }, termMs: 100, killMs: 50, pollMs: 10 }))
    .rejects.toThrow("SIGKILL was needed");
});

test("the leader closes while its descendant still lives and the wait outlasts it", async () => {
  const dir = mkdtempSync(path.join(gateTemporaryRoot(), "group-wait-"));
  const release = path.join(dir, "release"), pidFile = path.join(dir, "descendant.pid");
  const descendant = `const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 10);`;
  const leader = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "ignore" }); c.unref(); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`;
  const child = spawn(process.execPath, ["-e", leader], { stdio: "ignore", detached: true });
  const pgid = child.pid!;
  try {
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
    const descendantPid = Number(readFileSync(pidFile, "utf8"));
    // The property under test: the leader's close does not mean its group ended.
    expect(probeGroup(pgid)).toBe("present");
    expect(() => process.kill(descendantPid, 0)).not.toThrow();
    const waiting = awaitGroupGone(pgid);
    writeFileSync(release, "");
    await waiting;
    expect(probeGroup(pgid)).toBe("gone");
    expect(existsSync(pidFile)).toBe(true);
    let code: string | undefined;
    try { process.kill(descendantPid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
    expect(code).toBe("ESRCH");
  } finally {
    // Only this test's own group, recorded at spawn, is ever signalled.
    if (probeGroup(pgid) === "present") try { process.kill(-pgid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SpawnNoticeController, SPAWN_NOTICE_RETRY_MS, type SpawnNoticeControllerPorts } from "./controller";
import type { RuntimeReplay } from "@/lib/runtime/contracts";
import { spawn } from "node:child_process";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function runFixture(fixture: string, root: string, phase: string, offset = 0) {
  const child = spawn(process.execPath, [path.resolve(`src/lib/spawnNotice/fixtures/${fixture}.ts`), phase, root, String(offset)], {
    env: { ...process.env, LLV_STATE_DIR: path.join(root, "state") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const timeout = setTimeout(() => { void stopFixtureProcess(child); }, 10_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    // Successful lock-wait telemetry depends on machine load. Keep actual
    // failures and unknown output decisive without asserting a quiet machine.
    const unexpected = stderr.split("\n").filter(line => {
      if (!line) return false;
      if (!line.startsWith("[blocking-wait] ")) return true;
      try { return JSON.parse(line.slice("[blocking-wait] ".length)).stateWait?.outcome !== "success"; }
      catch { return true; }
    }).join("\n");
    expect({ code, stderr: unexpected }).toEqual({ code: 0, stderr: "" });
    return JSON.parse(stdout);
  } finally { clearTimeout(timeout); await stopFixtureProcess(child); }
}

function harness(overrides: Partial<SpawnNoticeControllerPorts> = {}) {
  const waits: { after: number; timeout: number; reply: ReturnType<typeof deferred<RuntimeReplay>> }[] = [];
  let changed = deferred<void>();
  const clock = { now: 100_000 };
  const sweeps: number[] = [];
  const errors: unknown[] = [];
  let cursors = 0;
  const controller = new SpawnNoticeController({
    current: () => true,
    now: () => clock.now,
    source: () => ({
      cursor: async () => { cursors++; return 42; },
      wait: (after, timeout, signal) => {
        const reply = deferred<RuntimeReplay>();
        const abort = () => reply.resolve({ reset: false, floorSeq: 0, events: [] });
        signal.addEventListener("abort", abort, { once: true });
        waits.push({ after, timeout, reply });
        changed.resolve();
        return reply.promise.finally(() => signal.removeEventListener("abort", abort));
      },
    }),
    sweep: async () => { sweeps.push(clock.now); },
    log: error => { errors.push(error); changed.resolve(); },
    ...overrides,
  });
  return {
    controller, waits, sweeps, clock, errors,
    cursors: () => cursors,
    async until(predicate: () => boolean) {
      while (!predicate()) { await changed.promise; changed = deferred<void>(); }
    },
    reply(index: number, kind?: string, reset = false) {
      waits[index]!.reply.resolve({ reset, floorSeq: 0, events: kind ? [{ seq: 43 + index, kind } as never] : [] });
    },
  };
}

test("startup drains persisted notices once; only a completion or the retry deadline asks again", async () => {
  const h = harness();
  h.controller.start();
  h.controller.start();
  try {
    await h.until(() => h.waits.length === 1);
    expect(h.sweeps).toEqual([100_000]);
    expect(h.waits[0]).toMatchObject({ after: 42, timeout: SPAWN_NOTICE_RETRY_MS });
    h.reply(0, "delta");
    await h.until(() => h.waits.length === 2);
    expect(h.sweeps).toHaveLength(1);
    expect(h.waits[1]!.after).toBe(43);
    h.reply(1, "turn-ended");
    await h.until(() => h.waits.length === 3);
    expect(h.sweeps).toHaveLength(2);
    h.clock.now += SPAWN_NOTICE_RETRY_MS;
    h.reply(2);
    await h.until(() => h.waits.length === 4);
    expect(h.sweeps).toEqual([100_000, 100_000, 130_000]);
    expect(h.cursors()).toBe(1);
  } finally { await h.controller.stop(); }
});

test("a retention reset re-reads metadata and durable obligations", async () => {
  const h = harness();
  h.controller.start();
  try {
    await h.until(() => h.waits.length === 1);
    h.reply(0, undefined, true);
    await h.until(() => h.waits.length === 2);
    expect(h.cursors()).toBe(2);
    expect(h.sweeps).toHaveLength(2);
  } finally { await h.controller.stop(); }
});

test.each(["metadata", "sweep", "wait"])("demotion during %s prevents further work", async phase => {
  let current = true;
  const held = deferred<number>();
  const sweeping = deferred<void>();
  const releaseSweep = deferred<void>();
  const h = harness({
    current: () => current,
    ...(phase === "metadata" ? { source: () => ({ cursor: () => held.promise, wait: async () => { throw new Error("unexpected wait"); } }) } : {}),
    ...(phase === "sweep" ? { sweep: async () => { sweeping.resolve(); await releaseSweep.promise; } } : {}),
  });
  h.controller.start();
  if (phase === "metadata") { current = false; held.resolve(42); }
  if (phase === "sweep") { await sweeping.promise; current = false; releaseSweep.resolve(); }
  if (phase === "wait") {
    await h.until(() => h.waits.length === 1);
    current = false;
    h.reply(0, "turn-ended");
  }
  await h.controller.stop();
  expect(h.waits).toHaveLength(phase === "wait" ? 1 : 0);
  expect(h.sweeps).toHaveLength(phase === "wait" ? 1 : 0);
});

test.each(["metadata", "sweep", "wait"])("a failed %s logs and holds one cancellable retry rather than spinning", async phase => {
  let attempts = 0;
  const fail = async () => { attempts++; throw new Error("offline"); };
  const h = harness({
    source: () => ({ cursor: phase === "metadata" ? fail : async () => 42, wait: phase === "wait" ? fail : async () => { throw new Error("unexpected wait"); } }),
    ...(phase === "sweep" ? { sweep: fail } : {}),
  });
  h.controller.start();
  await h.until(() => h.errors.length === 1);
  await h.controller.stop();
  expect(attempts).toBe(1);
  expect(h.errors[0]).toMatchObject({ message: "offline" });
  expect(h.waits).toHaveLength(0);
});

test("a release without traffic never opens the event source or sweeps", async () => {
  const h = harness({ current: () => false, source: () => { throw new Error("unexpected source"); } });
  h.controller.start();
  await h.controller.stop();
  expect(h.errors).toEqual([]);
  expect(h.sweeps).toEqual([]);
});

test("without a runtime source startup still recovers durable notices and shutdown cancels the retry", async () => {
  let calls = 0;
  const done = deferred<void>();
  const h = harness({ source: () => null, sweep: async () => { calls++; done.resolve(); } });
  h.controller.start();
  await done.promise;
  await h.controller.stop();
  expect(calls).toBe(1);
});

test("queued follow-up, uncertain delivery, and Viewer restart produce one observable launcher message", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notice-controller-restart-"));
  const run = (phase: string) => runFixture("controllerRecovery", root, phase);
  try {
    const first = await run("follow-up");
    expect(first).toMatchObject({ rows: ["pending", "pending"], messages: 1, attempts: 1, held: true });
    const early = await run("recover-early");
    expect(early).toMatchObject({ rows: ["pending", "pending"], messages: 1, attempts: 1 });
    const second = await run("recover");
    expect(second).toMatchObject({ rows: ["sent", "sent"], messages: 1, attempts: null, held: false });
    const third = await run("recover");
    expect(third).toMatchObject({ rows: ["sent", "sent"], messages: 1, attempts: null });
    const messages = fs.readFileSync(path.join(root, "launcher.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(messages[0]).toMatchObject({ conversationId: "conversation_launcher", origin: { kind: "agent", conversationId: "conversation_child" } });
    expect(messages[0].text).toContain("2 turns since the last notice");
    expect(messages[0].text).toContain("Queued follow-up finished.\nVerdict: pass");
    expect(first.key).toBe(second.key);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 40_000);

test("unrelated completion bursts preserve retry budget across restart while new obligations deliver immediately", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notice-burst-restart-"));
  const run = (phase: string, offset = 0) => runFixture("retryRecovery", root, phase, offset);
  try {
    const first = await run("burst");
    expect(first).toMatchObject({ pages: 19, state: "pending", freshState: "sent", messages: 1, attempt: { attempts: 1 } });
    expect(first.attempt.nextAttemptAt).toBe("2026-12-04T12:00:30.000Z");
    expect(first.requests.map((request: { child: string }) => request.child)).toEqual(["conversation_retry_child", "conversation_new_child"]);
    const early = await run("recover");
    expect(early).toMatchObject({ state: "pending", messages: 1, requests: [], attempt: { attempts: 1 } });
    expect(early.attempt).toEqual(first.attempt);
    const boundary = await run("recover", SPAWN_NOTICE_RETRY_MS - 1);
    expect(boundary).toMatchObject({ state: "pending", messages: 1, requests: [], attempt: { attempts: 1 } });
    expect(boundary.attempt).toEqual(first.attempt);
    const recovered = await run("recover", SPAWN_NOTICE_RETRY_MS);
    expect(recovered).toMatchObject({ state: "sent", messages: 2, attempt: null });
    expect(recovered.requests).toEqual([first.requests[0]]);
    const repeated = await run("recover", SPAWN_NOTICE_RETRY_MS);
    expect(repeated).toMatchObject({ state: "sent", messages: 2, requests: [], attempt: null });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("late retries reserve a new deadline and the failure bound survives every process restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notice-retry-budget-"));
  const run = (phase: string, offset = 0) => runFixture("retryRecovery", root, phase, offset);
  try {
    const first = await run("burst");
    expect(first.attempt.attempts).toBe(1);
    // A long gap permits one retry, not a burst that spends missed intervals.
    const gap = 10 * SPAWN_NOTICE_RETRY_MS;
    const late = await run("outage", gap);
    expect(late).toMatchObject({ state: "pending", attempt: { attempts: 2 } });
    expect(late.requests).toEqual([first.requests[0]]);
    const stillEarly = await run("outage", gap);
    expect(stillEarly).toMatchObject({ state: "pending", requests: [] });
    expect(stillEarly.attempt).toEqual(late.attempt);
    // Each allowed retry below is a new process and uses its persisted count.
    for (let attempt = 3; attempt <= 20; attempt++) {
      const result = await run("outage", gap + (attempt - 2) * SPAWN_NOTICE_RETRY_MS);
      expect(result.requests).toEqual([first.requests[0]]);
      expect(result.state).toBe(attempt === 20 ? "failed" : "pending");
      if (attempt < 20) expect(result.attempt.attempts).toBe(attempt);
      else expect(result.reason).toBe("temporary transport outage");
    }
    const terminal = await run("recover", gap + 20 * SPAWN_NOTICE_RETRY_MS);
    expect(terminal).toMatchObject({ state: "failed", reason: "temporary transport outage", requests: [], messages: 1, attempt: null });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test.each(["malformed", "skipped", "replaced", "torn"])("a %s ledger and unreadable child do not block another child's notice or invent an end", async damage => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notice-ledger-isolation-"));
  const run = (mode: string, offset = 0) => runFixture("ledgerIsolation", root, `${mode}-${damage}`, offset);
  try {
    const first = await run("seed");
    const gap = damage === "torn" ? null : damage === "skipped" ? "sequence-gap" : damage === "replaced" ? "ledger-replaced" : "malformed-record";
    expect(first).toMatchObject({ gap, damaged: "pending", healthy: "sent", rehosted: null });
    expect(first.activeTurn).toBe(damage === "replaced" ? "replacement" : "unknown");
    if (damage === "torn") expect(first.atEnd).toBe(false);
    expect(first.messages).toEqual([{ key: expect.any(String), recipient: "conversation_current_seat", child: "conversation_healthy" }]);
    const recovered = await run("recover", SPAWN_NOTICE_RETRY_MS);
    expect(recovered).toMatchObject({ gap, damaged: "sent", healthy: "sent" });
    expect(recovered.messages).toHaveLength(2);
    expect(recovered.messages[0]).toEqual(first.messages[0]);
    const rehosted = await run("rehost", 2 * SPAWN_NOTICE_RETRY_MS);
    expect(rehosted).toMatchObject({ gap, rehosted: "sent" });
    expect(rehosted.messages).toHaveLength(3);
    const repeated = await run("repeat", 2 * SPAWN_NOTICE_RETRY_MS);
    expect(repeated.messages).toEqual(rehosted.messages);
    expect(repeated.gap).toBe(gap);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

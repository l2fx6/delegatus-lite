import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindGateCheckRoot, runGateCheckTool } from "./gateCheckTool";
import * as gateWait from "./gateWait";
import { cpuOwnerIdentity } from "./signalSandboxContext";
import { custodyClock, physical } from "../recordedChecks/wire";
import * as completionIdentity from "./gateCompletionIdentity";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(bootSession = false, temporaryRoot = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(temporaryRoot), "gate-tool-")); roots.push(root);
  const log = path.join(root, "check.log"), dir = `${log}.gate`;
  fs.mkdirSync(dir); fs.writeFileSync(log, "working\n");
  const recorder = cpuOwnerIdentity(process.pid);
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(recorder));
  fs.writeFileSync(path.join(dir, "completion.json"), JSON.stringify({ recorder, directoryIdentity: physical(dir), deadlineUptimeMs: custodyClock() + 60_000,
    ...(bootSession ? { clockBootEpoch: completionIdentity.gateCompletionBootEpoch() } : {}) }));
  const binding = bindGateCheckRoot(root);
  const call = (signal = new AbortController().signal) => runGateCheckTool({ log, reason: "fixture check" }, binding, signal);
  return { root, binding, log, dir, call };
}
function finish(dir: string, exit: number) {
  fs.writeFileSync(path.join(dir, "exit.tmp"), `${exit}\n`);
  fs.renameSync(path.join(dir, "exit.tmp"), path.join(dir, "exit"));
}

test.each(["physical", "alias"] as const)("a %s temporary root yields the same terminal answer while indirect check paths stay refused", async kind => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-tool-alias-"))); roots.push(base);
  const link = path.join(base, "alias"); fs.symlinkSync(base, link);
  const f = fixture(false, kind === "alias" ? link : base);
  expect(path.resolve(f.root)).toBe(fs.realpathSync(f.root));
  finish(f.dir, 37);
  const result = await f.call();
  expect(result.success).toBe(true);
  expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: true, code: 37 });
  expect(() => physical(path.join(link, path.basename(f.root), "check.log.gate"))).toThrow("indirect parent");
});

for (const bootSession of [false, true]) test.each([0, 37, 124])(`one callback spans progress and preserves terminal exit %s (boot-session ${bootSession})`, async exit => {
  const f = fixture(bootSession);
  const before = fs.readFileSync(path.join(f.dir, "completion.json"));
  let settled = false;
  const held = f.call().then(result => { settled = true; return result; });
  for (let i = 0; i < 1000; i++) fs.appendFileSync(f.log, `progress ${i}\n`);
  await Promise.resolve(); expect(settled).toBe(false);
  finish(f.dir, exit);
  const result = await held;
  expect(result.success).toBe(true);
  expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: true, code: exit });
  expect(fs.readFileSync(path.join(f.dir, "completion.json"))).toEqual(before);
  expect(await f.call()).toEqual(result);
});

test.skipIf(process.platform !== "darwin")("a pinned boot session keeps a live recorder through a changed wall-clock boot estimate", async () => {
  const f = fixture(true);
  const ticket = JSON.parse(fs.readFileSync(path.join(f.dir, "completion.json"), "utf8"));
  ticket.recorder.bootEpoch = "darwin:1000000000:000001";
  fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify(ticket.recorder));
  fs.writeFileSync(path.join(f.dir, "completion.json"), JSON.stringify(ticket));
  let settled = false;
  const held = f.call().then(result => { settled = true; return result; });
  await Promise.resolve();
  expect(settled).toBe(false);
  finish(f.dir, 37);
  const answer = await held;
  expect(answer.success).toBe(true);
  expect(JSON.parse(answer.contentItems[0].text)).toMatchObject({ terminal: true, code: 37 });
});

for (const kind of ["foreign-session", "missing-kernel-proof", "malformed-session", "owner-pid", "owner-start", "owner-epoch", "legacy-stale-epoch"] as const)
  test(`completion identity rejects ${kind} even with an exit record`, async () => {
    const f = fixture(kind !== "legacy-stale-epoch");
    const ticket = JSON.parse(fs.readFileSync(path.join(f.dir, "completion.json"), "utf8"));
    const owner = JSON.parse(fs.readFileSync(path.join(f.dir, "owner.json"), "utf8"));
    if (kind === "foreign-session") ticket.clockBootEpoch = "foreign-boot-session";
    if (kind === "malformed-session") ticket.clockBootEpoch = null;
    if (kind === "owner-pid") owner.pid += 1;
    if (kind === "owner-start") owner.startIdentity += ":changed";
    if (kind === "owner-epoch") owner.bootEpoch += ":changed";
    if (kind === "legacy-stale-epoch") owner.bootEpoch = ticket.recorder.bootEpoch = "earlier-boot";
    fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify(owner));
    fs.writeFileSync(path.join(f.dir, "completion.json"), JSON.stringify(ticket));
    finish(f.dir, 0);
    const probe = kind === "missing-kernel-proof" ? spyOn(completionIdentity, "gateCompletionBootEpoch").mockReturnValue(null) : undefined;
    try { expect((await f.call()).success).toBe(false); }
    finally { probe?.mockRestore(); }
  });

test.each(["clockBootEpoch", "deadlineUptimeMs", "directoryIdentity", "recorder"])("a changed %s refuses a late boot-session result", async field => {
  const f = fixture(true), held = f.call();
  const ticket = JSON.parse(fs.readFileSync(path.join(f.dir, "completion.json"), "utf8"));
  ticket[field] = field === "deadlineUptimeMs" ? ticket[field] + 1 : "changed";
  fs.writeFileSync(path.join(f.dir, "completion.json"), JSON.stringify(ticket));
  finish(f.dir, 0);
  expect((await held).success).toBe(false);
});

test("a boot-session ticket still refuses a replaced directory", async () => {
  const f = fixture(true), held = f.call();
  fs.renameSync(f.dir, `${f.dir}.retained`);
  fs.mkdirSync(f.dir);
  for (const name of ["owner.json", "completion.json"]) fs.copyFileSync(path.join(`${f.dir}.retained`, name), path.join(f.dir, name));
  // The watcher retains the original inode; validation must reject the
  // replacement even if both directories contain a terminal result.
  finish(`${f.dir}.retained`, 0); finish(f.dir, 0);
  expect((await held).success).toBe(false);
});

test.each([94, 360])("the original %s-minute deadline expires once and stays nonterminal", async minutes => {
  const f = fixture(); let expire!: () => void, timers = 0, scheduled = 0;
  const ticket = JSON.parse(fs.readFileSync(path.join(f.dir, "completion.json"), "utf8"));
  fs.writeFileSync(path.join(f.dir, "completion.json"), JSON.stringify({ ...ticket, deadlineUptimeMs: custodyClock() + minutes * 60_000 }));
  const schedule = globalThis.setTimeout;
  let ownedTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms: number) => {
    timers++; scheduled = ms; expire = callback; ownedTimer = schedule(() => {}, ms); return ownedTimer;
  }) as typeof setTimeout);
  try {
    const held = f.call();
    expect(timers).toBe(1);
    expect(scheduled).toBeGreaterThan((minutes - 1) * 60_000);
    expire();
    const result = await held;
    expect(result.success).toBe(true);
    expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: false, code: 124 });
    expect(fs.existsSync(path.join(f.dir, "exit"))).toBe(false);
  } finally { clearTimeout(ownedTimer); timer.mockRestore(); }
});

test("cancellation closes the wait and leaves the original recording intact", async () => {
  const f = fixture(), abort = new AbortController();
  const held = f.call(abort.signal); abort.abort();
  expect(await held).toMatchObject({ success: false });
  expect(fs.readFileSync(f.log, "utf8")).toBe("working\n");
  finish(f.dir, 0); expect((await f.call()).success).toBe(true);
});

test.each(["missing", "malformed", "owner", "directory"])("unusable %s proof remains unknown", async kind => {
  const f = fixture();
  if (kind === "missing") fs.unlinkSync(path.join(f.dir, "completion.json"));
  if (kind === "malformed") fs.writeFileSync(path.join(f.dir, "completion.json"), "{}");
  if (kind === "owner") fs.writeFileSync(path.join(f.dir, "owner.json"), "{}");
  if (kind === "directory") {
    const ticket = JSON.parse(fs.readFileSync(path.join(f.dir, "completion.json"), "utf8"));
    fs.writeFileSync(path.join(f.dir, "completion.json"), JSON.stringify({ ...ticket, directoryIdentity: "0:0" }));
  }
  finish(f.dir, 0);
  expect((await f.call()).success).toBe(false);
});

test.each(["owner.json", "completion.json"])("proof %s replaced during the wait refuses its late result", async file => {
  const f = fixture(), held = f.call();
  fs.writeFileSync(path.join(f.dir, file), "{}"); finish(f.dir, 0);
  expect((await held).success).toBe(false);
});

test("foreign and indirect logs refuse before reading a result", async () => {
  const f = fixture(), other = fixture(); finish(other.dir, 0);
  const args = { log: other.log, reason: "foreign check" };
  expect((await runGateCheckTool(args, f.binding, new AbortController().signal)).success).toBe(false);
  fs.symlinkSync(other.root, path.join(f.root, "indirect"), "dir");
  expect((await runGateCheckTool({ ...args, log: path.join(f.root, "indirect/check.log") }, f.binding, new AbortController().signal)).success).toBe(false);
  expect((await runGateCheckTool({ log: f.log }, f.binding, new AbortController().signal)).success).toBe(false);
});

test("a temporary-root alias retains its physical ownership", async () => {
  const f = fixture(), alias = fixture(); finish(f.dir, 0);
  const link = path.join(alias.root, "temporary-root"); fs.symlinkSync(f.root, link, "dir");
  expect((await runGateCheckTool({ log: path.join(link, "check.log"), reason: "aliased root" }, bindGateCheckRoot(link), new AbortController().signal)).success).toBe(true);
});

for (const shape of ["internal-link", "physical-root", "normalized-child"] as const) test(`owned log waits through ${shape}`, async () => {
  const f = fixture(), alias = fixture(); finish(f.dir, 0);
  let root = f.root, log = f.log;
  if (shape === "internal-link") {
    fs.symlinkSync(f.root, path.join(f.root, "nested"), "dir");
    log = path.join(f.root, "nested", "check.log");
  } else if (shape === "physical-root") {
    root = path.join(alias.root, "alias"); fs.symlinkSync(f.root, root, "dir");
  } else {
    fs.mkdirSync(path.join(f.root, "child"));
    log = `${f.root}/child/../check.log`;
  }
  const result = await runGateCheckTool({ log, reason: "owned check" }, bindGateCheckRoot(root), new AbortController().signal);
  expect(result.success).toBe(true);
  expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: true, code: 0 });
});

for (const shape of ["absolute", "parent", "symlink", "prefix"] as const) test(`foreign ${shape} log names both paths and stays refused`, async () => {
  const f = fixture(), other = fixture(); finish(other.dir, 0);
  const root = f.root; let log = other.log;
  if (shape === "parent") log = `${f.root}/../${path.basename(other.root)}/check.log`;
  if (shape === "symlink") {
    fs.symlinkSync(other.root, path.join(f.root, "foreign"), "dir");
    log = path.join(f.root, "foreign", "check.log");
  }
  if (shape === "prefix") {
    const sibling = `${f.root}-sibling`; fs.renameSync(other.root, sibling); roots.push(sibling);
    log = path.join(sibling, "check.log");
  }
  const result = await runGateCheckTool({ log, reason: "foreign check" }, bindGateCheckRoot(root), new AbortController().signal);
  expect(result.success).toBe(false);
  expect(result.contentItems[0].text).toContain(`root=${JSON.stringify(root)}`);
  expect(result.contentItems[0].text).toContain(`log=${JSON.stringify(log)}`);
  const owned = shape === "prefix" ? log : other.log;
  expect((await runGateCheckTool({ log: owned, reason: "owner control" }, bindGateCheckRoot(path.dirname(owned)), new AbortController().signal)).success).toBe(true);
});

test("unknown stage root never adopts a caller-supplied log", async () => {
  const f = fixture(); finish(f.dir, 0);
  const result = await runGateCheckTool({ log: f.log, reason: "unknown owner" }, null, new AbortController().signal);
  expect(result.success).toBe(false);
  expect(result.contentItems[0].text).toContain("root=null");
  expect(result.contentItems[0].text).toContain(JSON.stringify(f.log));
});

test.each(["root", "parent"])("a missing %s diagnoses both paths without waiting", async missing => {
  const f = fixture();
  const root = missing === "root" ? path.join(f.root, "absent") : f.root;
  const log = missing === "parent" ? path.join(f.root, "absent/check.log") : f.log;
  const result = await runGateCheckTool({ log, reason: "missing path" }, bindGateCheckRoot(root), new AbortController().signal);
  expect(result.success).toBe(false);
  expect(result.contentItems[0].text).toContain(`root=${missing === "root" ? "null" : JSON.stringify(root)}`);
  expect(result.contentItems[0].text).toContain(`log=${JSON.stringify(log)}`);
});

for (const shape of ["symlink", "directory", "alias", "moved-root-link"] as const) test(`a bound root replaced by ${shape} refuses before reading a recording`, async () => {
  const f = fixture(), foreign = fixture(); finish(f.dir, 0); finish(foreign.dir, 0);
  let root = f.root;
  if (shape === "alias") {
    root = path.join(foreign.root, "stage-alias");
    fs.symlinkSync(f.root, root, "dir");
  }
  const binding = bindGateCheckRoot(root);
  const args = { log: path.join(root, "check.log"), reason: "bound check" };
  const wait = spyOn(gateWait, "waitForGateCompletion");
  try {
    expect((await runGateCheckTool(args, binding, new AbortController().signal)).success).toBe(true);
    expect(wait).toHaveBeenCalledTimes(1);
    wait.mockClear();
    if (shape === "alias") fs.unlinkSync(root);
    else { fs.renameSync(root, `${root}.retained`); roots.push(`${root}.retained`); }
    if (shape === "directory") fs.renameSync(foreign.root, root);
    else fs.symlinkSync(shape === "moved-root-link" ? `${root}.retained` : foreign.root, root, "dir");
    const answer = await runGateCheckTool(args, binding, new AbortController().signal);
    expect(answer.success).toBe(false);
    expect(answer.contentItems[0].text).toContain("root identity changed");
    expect(wait).not.toHaveBeenCalled();
  } finally { wait.mockRestore(); }
});

test("a root replaced after the asynchronous wait refuses the result", async () => {
  const f = fixture(); finish(f.dir, 0);
  const original = gateWait.waitForGateCompletion;
  const wait = spyOn(gateWait, "waitForGateCompletion").mockImplementation(async (...args) => {
    const result = await original(...args);
    fs.renameSync(f.root, `${f.root}.retained`); roots.push(`${f.root}.retained`);
    fs.mkdirSync(f.root);
    return result;
  });
  try {
    const answer = await f.call();
    expect(answer.success).toBe(false);
    expect(answer.contentItems[0].text).toContain("root identity changed");
  } finally { wait.mockRestore(); }
});

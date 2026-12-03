import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { captureProcessIdentity, processIdentityStatus } from "../src/lib/processIdentity";
import { fixtureReport, stopFixtureIdentity, stopFixtureProcess } from "../src/lib/testing/fixtureProcess";
import { withoutInheritedGate } from "../src/lib/testing/inheritedGateEnv";

// Drive the real guardian in a fresh process with a frozen clock. Kernel
// identity checks and signals stay real; only supervision time is advanced.
const clockPreload = `
import fs from "node:fs";
import { createInterface } from "node:readline";
const ledger = process.argv[2];
const input = createInterface({ input: process.stdin });
const commands = input[Symbol.asyncIterator]();
const nativeNow = Date.now, nativeSleep = Bun.sleep;
let now = 2_000_000, nextId = 0;
const timers = new Map();
Date.now = () => now;
globalThis.setTimeout = (callback, ms) => {
  const id = ++nextId; timers.set(id, { callback, at: now + ms }); return id;
};
globalThis.clearTimeout = id => timers.delete(id);
Bun.sleep = async () => {
  console.log("poll");
  const { value, done } = await commands.next();
  if (done) throw new Error("clock controller closed before cleanup");
  const command = JSON.parse(value);
  now += command.advance ?? 0;
  if (command.wait !== undefined) {
    for (const root of JSON.parse(process.env.LLV_CPU_WAIT_ROOTS ?? "[]"))
      fs.writeFileSync(root + "/wait.json", JSON.stringify({ start: 2_000_000, end: 2_000_000 + command.wait }));
  }
  for (const [id, timer] of [...timers]) if (timer.at <= now) {
    timers.delete(id); timer.callback();
  }
  if (command.done) fs.writeFileSync(ledger + ".done", "done");
  if (command.cleanup || timers.size === 0) {
    Date.now = nativeNow; Bun.sleep = nativeSleep; input.close();
  }
};
`;

async function fixture(priorWait = 0, runnerTimeout?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-budget-"));
  const waitRoot = path.join(root, "wait"); fs.mkdirSync(waitRoot);
  fs.writeFileSync(path.join(waitRoot, "prior.json"), JSON.stringify({ start: 1_000_000, end: 1_000_000 + priorWait }));
  const preload = path.join(root, "clock.ts"); fs.writeFileSync(preload, clockPreload);
  const owned = spawn(process.execPath, ["-e", `
    import { captureProcessIdentity } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/processIdentity.ts"))};
    const child = Bun.spawn(["/bin/sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] });
    console.log(JSON.stringify(captureProcessIdentity(child.pid)));
    setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "pipe", "pipe"] });
  const descendant = await fixtureReport<ReturnType<typeof captureProcessIdentity>>(owned, "owned descendant", []);
  const bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const ledger = path.join(root, "children.jsonl");
  fs.writeFileSync(ledger, JSON.stringify(captureProcessIdentity(owned.pid!)) + "\n");
  const env = withoutInheritedGate({ ...process.env });
  for (const key of Object.keys(env)) if (key.startsWith("LLV_RECORDED_CHECK_")) delete env[key];
  env.LLV_CPU_WAIT_ROOTS = JSON.stringify([waitRoot]);
  const guardian = spawn(process.execPath, ["--preload", preload, path.join(import.meta.dir, "test-child-guardian.ts"), ledger, JSON.stringify(captureProcessIdentity(process.pid)),
    ...(runnerTimeout === undefined ? [] : [runnerTimeout])], {
    env, stdio: ["pipe", "pipe", "pipe"],
  });
  let diagnostic = ""; guardian.stderr!.on("data", chunk => { diagnostic += String(chunk); });
  const lines = createInterface({ input: guardian.stdout! });
  const output = lines[Symbol.asyncIterator]();
  const exited = new Promise<number | null>(resolve => guardian.once("exit", resolve));
  const poll = async () => (await output.next()).value;
  expect(await poll()).toBe("poll");
  return {
    guardian, owned, descendant, bystander, exited, poll, diagnostic: () => diagnostic,
    tick: (command: { advance?: number; wait?: number; done?: boolean; cleanup?: boolean }) => guardian.stdin!.write(JSON.stringify(command) + "\n"),
    async close() {
      await stopFixtureProcess(guardian);
      await stopFixtureProcess(owned); await stopFixtureIdentity(descendant);
      await stopFixtureProcess(bystander);
      lines.close(); fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("twenty minutes of CPU admission wait leaves short child execution within the fifteen-minute limit", async () => {
  const f = await fixture();
  try {
    f.tick({ advance: 1_200_000, wait: 1_200_000 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    expect(processIdentityStatus(f.descendant)).toBe("alive");
    await stopFixtureProcess(f.owned); await stopFixtureIdentity(f.descendant);
    f.tick({ advance: 1_000, done: true, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(0);
    expect(f.diagnostic()).not.toContain("limit exceeded");
    expect(processIdentityStatus(captureProcessIdentity(f.bystander.pid!))).toBe("alive");
  } finally { await f.close(); }
}, 15_000);

for (const priorWait of [0, 600_000]) test(`execution still expires after fifteen minutes and cleans up owned descendants (prior wait ${priorWait})`, async () => {
  const f = await fixture(priorWait);
  try {
    f.tick({ advance: 900_000, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(1);
    expect(f.diagnostic()).toContain("900000 ms execution limit exceeded during child execution");
    expect(processIdentityStatus(captureProcessIdentity(f.owned.pid!))).toBe("dead");
    expect(processIdentityStatus(f.descendant)).toBe("dead");
    expect(processIdentityStatus(captureProcessIdentity(f.bystander.pid!))).toBe("alive");
  } finally { await f.close(); }
}, 15_000);

test("execution after an excluded CPU wait remains bounded", async () => {
  const f = await fixture();
  try {
    f.tick({ advance: 1_200_000, wait: 1_200_000 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    f.tick({ advance: 900_000, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(1);
    expect(f.diagnostic()).toContain("900000 ms execution limit exceeded during child execution");
    expect(processIdentityStatus(f.descendant)).toBe("dead");
  } finally { await f.close(); }
}, 15_000);

test("a runner deadline past fifteen minutes lets separate phases finish and still expires with cleanup", async () => {
  // A 24-minute hook: head and baseline together outlast fifteen minutes.
  const f = await fixture(0, "1500000");
  try {
    f.tick({ advance: 900_000 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    f.tick({ advance: 629_999 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    expect(processIdentityStatus(f.descendant)).toBe("alive");
    expect(f.diagnostic()).not.toContain("limit exceeded");
    f.tick({ advance: 1, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(1);
    expect(f.diagnostic()).toContain("1530000 ms execution limit exceeded during child execution");
    expect(processIdentityStatus(captureProcessIdentity(f.owned.pid!))).toBe("dead");
    expect(processIdentityStatus(f.descendant)).toBe("dead");
    expect(processIdentityStatus(captureProcessIdentity(f.bystander.pid!))).toBe("alive");
  } finally { await f.close(); }
}, 15_000);

test("a runner deadline past fifteen minutes completes normally and still excludes CPU admission wait", async () => {
  const f = await fixture(0, "1500000");
  try {
    f.tick({ advance: 2_700_000, wait: 1_200_000 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    expect(processIdentityStatus(f.descendant)).toBe("alive");
    await stopFixtureProcess(f.owned); await stopFixtureIdentity(f.descendant);
    f.tick({ advance: 29_999, done: true, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(0);
    expect(f.diagnostic()).not.toContain("limit exceeded");
    expect(processIdentityStatus(captureProcessIdentity(f.bystander.pid!))).toBe("alive");
  } finally { await f.close(); }
}, 15_000);

test("a runner deadline beyond the longest publication budget is capped", async () => {
  const f = await fixture(0, "86400000");
  try {
    f.tick({ advance: 1_859_999 });
    expect(await f.poll(), f.diagnostic()).toBe("poll");
    expect(processIdentityStatus(f.descendant)).toBe("alive");
    f.tick({ advance: 1, cleanup: true });
    expect(await f.exited, f.diagnostic()).toBe(1);
    expect(f.diagnostic()).toContain("1860000 ms execution limit exceeded during child execution");
    expect(processIdentityStatus(f.descendant)).toBe("dead");
  } finally { await f.close(); }
}, 15_000);

// Short caller caps stay with the runner's own timer; the guardian never
// tightens below fifteen minutes, and malformed values fall back to it.
for (const value of ["60000", "abc", "-1", "0", "1e12", "Infinity", "", "1500000.5", " 1500000", "99999999999999999999"]) {
  test(`guardian argument ${JSON.stringify(value)} keeps the fifteen-minute limit`, async () => {
    const f = await fixture(0, value);
    try {
      f.tick({ advance: 899_999 });
      expect(await f.poll(), f.diagnostic()).toBe("poll");
      expect(processIdentityStatus(f.descendant)).toBe("alive");
      f.tick({ advance: 1, cleanup: true });
      expect(await f.exited, f.diagnostic()).toBe(1);
      expect(f.diagnostic()).toContain("900000 ms execution limit exceeded during child execution");
      expect(processIdentityStatus(f.descendant)).toBe("dead");
      expect(processIdentityStatus(captureProcessIdentity(f.bystander.pid!))).toBe("alive");
    } finally { await f.close(); }
  }, 15_000);
}

for (const timeout of [undefined, "1440000"]) test(`portable runner passes its own deadline to the guardian (${timeout ?? "default"})`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-deadline-"));
  const observed = path.join(root, "observed.json");
  const observer = path.join(root, "observer.ts"), preload = path.join(root, "runner-preload.ts");
  fs.writeFileSync(observer, `require("node:fs").writeFileSync(${JSON.stringify(observed)}, JSON.stringify(process.argv.slice(2)));`);
  fs.writeFileSync(preload, `
    const original = Bun.spawn;
    Bun.spawn = (command, options) => original(
      Array.isArray(command) && command[1]?.endsWith("/test-child-guardian.ts")
        ? [command[0], "--preload", ${JSON.stringify(observer)}, ...command.slice(1)] : command, options);
  `);
  const env = withoutInheritedGate({ ...process.env });
  for (const key of Object.keys(env)) if (key.startsWith("LLV_RECORDED_CHECK_")) delete env[key];
  delete env.LLV_OWNED_RUN_TIMEOUT_MS;
  if (timeout) env.LLV_OWNED_RUN_TIMEOUT_MS = timeout;
  env.LLV_GATE_LOCK_DIR = path.join(root, "locks");
  const runner = spawn(process.execPath, ["--preload", preload, path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e", "0"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; runner.stderr!.on("data", chunk => { diagnostic += String(chunk); });
  try {
    expect(await new Promise<number | null>(resolve => runner.once("exit", code => resolve(code))), diagnostic).toBe(0);
    expect(JSON.parse(fs.readFileSync(observed, "utf8"))[2]).toBe(timeout ?? "900000");
  } finally { await stopFixtureProcess(runner); fs.rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("portable runner shares its check's wait ledger with the guardian until cleanup finishes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-handoff-"));
  const observed = path.join(root, "observed.json"), reported = path.join(root, "reported.json");
  const observer = path.join(root, "observer.ts"), preload = path.join(root, "runner-preload.ts");
  const budgetModule = path.resolve(import.meta.dir, "../src/lib/runtime/cpuAdmissionBudget.ts");
  fs.writeFileSync(observer, `
    import fs from "node:fs";
    import { cpuInheritedWaitMs } from ${JSON.stringify(budgetModule)};
    process.on("beforeExit", () => fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
      roots: JSON.parse(process.env.LLV_CPU_WAIT_ROOTS ?? "[]"), elapsed: cpuInheritedWaitMs()
    })));
  `);
  fs.writeFileSync(preload, `
    const original = Bun.spawn;
    Bun.spawn = (command, options) => original(
      Array.isArray(command) && command[1]?.endsWith("/test-child-guardian.ts")
        ? [command[0], "--preload", ${JSON.stringify(observer)}, ...command.slice(1)] : command, options);
  `);
  const command = `
    import fs from "node:fs";
    import { reportCpuWait } from ${JSON.stringify(budgetModule)};
    Date.now = () => 100; const end = reportCpuWait(); Date.now = () => 200; end();
    fs.writeFileSync(${JSON.stringify(reported)}, process.env.LLV_CPU_WAIT_ROOTS);
  `;
  const env = withoutInheritedGate({ ...process.env });
  for (const key of Object.keys(env)) if (key.startsWith("LLV_RECORDED_CHECK_")) delete env[key];
  env.LLV_GATE_LOCK_DIR = path.join(root, "locks");
  const runner = spawn(process.execPath, ["--preload", preload, path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e", command], { env, stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; runner.stderr!.on("data", chunk => { diagnostic += String(chunk); });
  try {
    const code = await new Promise(resolve => runner.once("exit", resolve));
    expect(code, diagnostic).toBe(0);
    const roots = JSON.parse(fs.readFileSync(reported, "utf8"));
    expect(JSON.parse(fs.readFileSync(observed, "utf8"))).toEqual({ roots, elapsed: 100 });
    expect(fs.existsSync(roots.at(-1))).toBe(false);
  } finally { await stopFixtureProcess(runner); fs.rmSync(root, { recursive: true, force: true }); }
}, 15_000);

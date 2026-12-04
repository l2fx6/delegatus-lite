import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import * as fsNamespace from "node:fs";
import os from "node:os";
import path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-configdir-test-"));
const REAL_XDG = process.env.XDG_CONFIG_HOME;
const REAL_CACHE = process.env.XDG_CACHE_HOME;
const REAL_STATE = process.env.LLV_STATE_DIR;

const { cacheEntryPath, configFilePath, inboxDir, migrateLegacyDir, resetAppDirForTests, stateDir, statePath } = await import("./configDir");
const { closeStateMutationActivationForTests, openStateMutationActivation } = await import("@/lib/state/stateMutationBarrier");
const { appDirIn, resetAppDirWarningsForTests } = await import("../../bin/appDir.mjs");

afterAll(() => {
  if (REAL_XDG !== undefined) process.env.XDG_CONFIG_HOME = REAL_XDG;
  else delete process.env.XDG_CONFIG_HOME;
  if (REAL_CACHE !== undefined) process.env.XDG_CACHE_HOME = REAL_CACHE;
  else delete process.env.XDG_CACHE_HOME;
  if (REAL_STATE !== undefined) process.env.LLV_STATE_DIR = REAL_STATE;
  else delete process.env.LLV_STATE_DIR;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("LLV_STATE_DIR overrides the state dir wholesale", () => {
  process.env.LLV_STATE_DIR = path.join(SANDBOX, "custom-state");
  expect(stateDir()).toBe(path.join(SANDBOX, "custom-state"));
  expect(statePath("flows", "artifact.md")).toBe(path.join(SANDBOX, "custom-state", "flows", "artifact.md"));
  delete process.env.LLV_STATE_DIR;
});

test("state and inbox never resolve into a Delegatus or agent-log-viewer install beside it", () => {
  const xdg = path.join(SANDBOX, "xdg");
  process.env.XDG_CONFIG_HOME = xdg;
  delete process.env.LLV_STATE_DIR;
  resetAppDirForTests();
  /* Pre-settled targets (sentinel planted): the resolution is under test
     here, and a settled dir keeps the migration from touching the machine's
     real legacy state. */
  for (const app of ["agent-log-viewer", "delegatus", "delegatus-lite"]) {
    for (const name of ["state", "inbox"]) {
      fs.mkdirSync(path.join(xdg, app, name), { recursive: true });
      fs.writeFileSync(path.join(xdg, app, name, ".migrated-from-legacy"), "test\n");
    }
  }
  expect(stateDir()).toBe(path.join(xdg, "delegatus-lite", "state"));
  expect(inboxDir()).toBe(path.join(xdg, "delegatus-lite", "inbox"));
});

test("live-log-viewer and Delegatus config and cache entries are never read", () => {
  const configRoot = path.join(SANDBOX, "legacy-paths-config");
  const cacheRoot = path.join(SANDBOX, "legacy-paths-cache");
  process.env.XDG_CONFIG_HOME = configRoot;
  process.env.XDG_CACHE_HOME = cacheRoot;
  for (const app of ["live-log-viewer", "delegatus"]) {
    fs.mkdirSync(path.join(configRoot, app), { recursive: true });
    fs.writeFileSync(path.join(configRoot, app, "openai-api-key"), "other\n");
    fs.mkdirSync(path.join(cacheRoot, app, "scan-cache"), { recursive: true });
  }

  expect(configFilePath("openai-api-key")).toBe(path.join(configRoot, "delegatus-lite", "openai-api-key"));
  expect(cacheEntryPath("scan-cache")).toBe(path.join(cacheRoot, "delegatus-lite", "scan-cache"));
});

test("migration copies the legacy tree once, marks completion, leaves the source in place", () => {
  const legacy = path.join(SANDBOX, "legacy-state");
  const target = path.join(SANDBOX, "new-state");
  fs.mkdirSync(path.join(legacy, "flows"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "flows.json"), '{"flows":[]}');
  fs.writeFileSync(path.join(legacy, "flows", "artifact.md"), "round");

  migrateLegacyDir(target, legacy);
  expect(fs.readFileSync(path.join(target, "flows.json"), "utf8")).toBe('{"flows":[]}');
  expect(fs.readFileSync(path.join(target, "flows", "artifact.md"), "utf8")).toBe("round");
  expect(fs.existsSync(path.join(target, ".migrated-from-legacy"))).toBe(true);
  expect(fs.existsSync(path.join(legacy, "flows.json"))).toBe(true);
  /* No leftover temp dirs from the atomic copy. */
  expect(fs.readdirSync(SANDBOX).filter((name) => name.includes(".migrating."))).toEqual([]);
});

test("existing target files are never overwritten; missing legacy entries heal in", () => {
  const legacy = path.join(SANDBOX, "legacy-2");
  const target = path.join(SANDBOX, "target-2");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "flows.json"), "OLD");
  fs.writeFileSync(path.join(legacy, "tasks.json"), "LEGACY-TASKS");
  /* The partial-migration shape: state writes created the target and one
     file, no sentinel — an interrupted pre-sentinel run looked exactly so. */
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "flows.json"), "NEW");

  migrateLegacyDir(target, legacy);
  expect(fs.readFileSync(path.join(target, "flows.json"), "utf8")).toBe("NEW");
  expect(fs.readFileSync(path.join(target, "tasks.json"), "utf8")).toBe("LEGACY-TASKS");
  expect(fs.existsSync(path.join(target, ".migrated-from-legacy"))).toBe(true);
});

test("a missing legacy dir marks the fresh target as settled", () => {
  const target = path.join(SANDBOX, "target-3");
  migrateLegacyDir(target, path.join(SANDBOX, "no-such-legacy"));
  expect(fs.existsSync(path.join(target, ".migrated-from-legacy"))).toBe(true);
});

test("a failed copy leaves no target and the next attempt succeeds", () => {
  const legacy = path.join(SANDBOX, "legacy-4");
  const target = path.join(SANDBOX, "target-4");
  const locked = path.join(legacy, "locked");
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, "secret.json"), "data");
  fs.writeFileSync(path.join(legacy, "flows.json"), "FLOWS");
  fs.chmodSync(locked, 0o000); // unreadable subdir makes cpSync throw mid-tree
  try {
    migrateLegacyDir(target, legacy);
    /* The atomic rename never ran: no half-filled target, no temp leftovers,
       and the failure stayed un-memoized. */
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(SANDBOX).filter((name) => name.startsWith("target-4.migrating"))).toEqual([]);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
  migrateLegacyDir(target, legacy);
  expect(fs.readFileSync(path.join(target, "flows.json"), "utf8")).toBe("FLOWS");
  expect(fs.readFileSync(path.join(target, "locked", "secret.json"), "utf8")).toBe("data");
  expect(fs.existsSync(path.join(target, ".migrated-from-legacy"))).toBe(true);
});

test("a completed migration never reruns even when new files land in legacy", () => {
  const legacy = path.join(SANDBOX, "legacy-5");
  const target = path.join(SANDBOX, "target-5");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "flows.json"), "V1");
  migrateLegacyDir(target, legacy);
  fs.writeFileSync(path.join(legacy, "late.json"), "LATE");
  migrateLegacyDir(target, legacy);
  expect(fs.existsSync(path.join(target, "late.json"))).toBe(false);
});

/* ── The app dir (bin/appDir.mjs): `delegatus-lite`, with no link step ─── */

function useConfigRoot(root: string): void {
  process.env.XDG_CONFIG_HOME = root;
  delete process.env.LLV_STATE_DIR;
  resetAppDirForTests();
}

test("a fresh home resolves ~/.config/delegatus-lite, and its first write makes it a real directory", () => {
  const root = path.join(SANDBOX, "fresh-home-config");
  useConfigRoot(root);
  expect(stateDir()).toBe(path.join(root, "delegatus-lite", "state"));
  expect(inboxDir()).toBe(path.join(root, "delegatus-lite", "inbox"));
  fs.mkdirSync(stateDir(), { recursive: true });
  const stat = fs.lstatSync(path.join(root, "delegatus-lite"));
  expect(stat.isDirectory() && !stat.isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(root, "agent-log-viewer"))).toBe(false);
  expect(fs.existsSync(path.join(root, "delegatus"))).toBe(false);
});

test("an activated Viewer beside an existing Delegatus install makes no link and touches nothing of it", () => {
  const root = path.join(SANDBOX, "existing-home-config");
  fs.mkdirSync(path.join(root, "agent-log-viewer", "state"), { recursive: true });
  fs.mkdirSync(path.join(root, "delegatus", "state"), { recursive: true });
  useConfigRoot(root);
  resetAppDirWarningsForTests();
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  openStateMutationActivation();
  try {
    expect(appDirIn(root)).toBe(path.join(root, "delegatus-lite"));
    expect(stateDir()).toBe(path.join(root, "delegatus-lite", "state"));
  } finally {
    closeStateMutationActivationForTests();
    console.warn = warn;
  }
  expect(warnings).toEqual([]);
  expect(fs.lstatSync(path.join(root, "delegatus")).isSymbolicLink()).toBe(false);
  expect(fs.readdirSync(path.join(root, "delegatus"))).toEqual(["state"]);
  expect(fs.readdirSync(path.join(root, "agent-log-viewer"))).toEqual(["state"]);
  expect(fs.readdirSync(path.join(root, "delegatus", "state"))).toEqual([]);
});

test("a statePath() after the first pays no lstat (#1987)", () => {
  const root = path.join(SANDBOX, "no-owner-hot-path-config");
  fs.mkdirSync(path.join(root, "delegatus-lite", "state"), { recursive: true });
  fs.writeFileSync(path.join(root, "delegatus-lite", "state", ".migrated-from-legacy"), "test\n");
  useConfigRoot(root);
  expect(stateDir()).toBe(path.join(root, "delegatus-lite", "state"));
  const lstat = spyOn(fsNamespace, "lstatSync");
  try {
    for (let call = 0; call < 5; call += 1) statePath("tasks.json");
    expect(lstat).toHaveBeenCalledTimes(0);
  } finally {
    lstat.mockRestore();
  }
});

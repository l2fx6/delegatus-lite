import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";

import { usesLinkedLegacyState } from "./legacyState";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-linked-state-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

/* delegatus-lite never links or reads an earlier install (bin/appDir.mjs),
   so the linked-state notice has nothing to report. */
test("an agent-log-viewer install and a Delegatus dir beside lite are never reported as its state", () => {
  const root = path.join(sandbox, "beside");
  fs.mkdirSync(path.join(root, "agent-log-viewer", "state"), { recursive: true });
  fs.symlinkSync("agent-log-viewer", path.join(root, "delegatus"), "dir");
  const active = path.join(root, "delegatus-lite", "state");
  fs.mkdirSync(active, { recursive: true });
  expect(usesLinkedLegacyState(root, active)).toBe(false);
  expect(usesLinkedLegacyState(root, path.join(root, "agent-log-viewer", "state"))).toBe(false);
});

/* Every startup source an earlier install used is seeded with state, and a
   Viewer-shaped start must not take any of it in. The starts run in a child
   whose HOME is the sandbox, since `os.homedir()` is fixed at launch and the
   legacy sources live under it. */
const repoRoot = path.resolve(import.meta.dir, "../../..");
const startupScript = `
const { openStateMutationActivation } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/state/stateMutationBarrier.ts"))});
const { configFilePath, inboxDir, stateDir } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/configDir.ts"))});
const { usesLinkedLegacyState } = await import(${JSON.stringify(path.join(repoRoot, "src/lib/onboarding/legacyState.ts"))});
openStateMutationActivation();
const state = stateDir();
console.log(JSON.stringify({ state, inbox: inboxDir(), setting: configFilePath("tts-backend"), linked: usesLinkedLegacyState() }));
`;

function start(home: string): { state: string; inbox: string; setting: string; linked: boolean } {
  /* The same temp root as this run, so the sandbox home is admitted as one. */
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), TMPDIR: os.tmpdir() };
  const child = Bun.spawnSync([process.execPath, "-e", startupScript], { cwd: repoRoot, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(`startup child failed: ${child.stderr.toString()}`);
  return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
}

function seedEarlierInstall(home: string): void {
  const config = path.join(home, ".config");
  fs.mkdirSync(path.join(home, ".claude", "viewer-state"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "viewer-state", "tasks.json"), "[\"earlier task\"]\n");
  fs.mkdirSync(path.join(home, ".claude", "viewer-inbox"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "viewer-inbox", "pasted.png"), "earlier image");
  fs.mkdirSync(path.join(config, "live-log-viewer"), { recursive: true });
  fs.writeFileSync(path.join(config, "live-log-viewer", "tts-backend"), "openai\n");
  fs.mkdirSync(path.join(config, "agent-log-viewer"), { recursive: true });
}

test("a first start beside every earlier install's sources comes up empty and leaves them untouched", () => {
  const home = path.join(sandbox, "earlier-sources-home");
  seedEarlierInstall(home);
  const first = start(home);
  expect(first.linked).toBe(false);
  expect(first.state).toBe(path.join(home, ".config", "delegatus-lite", "state"));
  expect(first.inbox).toBe(path.join(home, ".config", "delegatus-lite", "inbox"));
  expect(first.setting).toBe(path.join(home, ".config", "delegatus-lite", "tts-backend"));
  expect(fs.existsSync(path.join(first.state, "tasks.json"))).toBe(false);
  expect(fs.existsSync(path.join(first.inbox, "pasted.png"))).toBe(false);
  expect(fs.existsSync(first.setting)).toBe(false);
  expect(fs.existsSync(path.join(home, ".config", "delegatus"))).toBe(false);
  expect(fs.readFileSync(path.join(home, ".claude", "viewer-state", "tasks.json"), "utf8")).toBe("[\"earlier task\"]\n");
  expect(fs.readdirSync(path.join(home, ".config", "agent-log-viewer"))).toEqual([]);
});

test("both translations of the clean-start instructions name every startup source", async () => {
  const { en } = await import("@/lib/i18n/en");
  const { uk } = await import("@/lib/i18n/uk");
  for (const text of [en["onboarding.legacy.instructions"], uk["onboarding.legacy.instructions"]]) {
    for (const source of ["agent-log-viewer", "~/.claude/viewer-state", "~/.claude/viewer-inbox", "live-log-viewer"]) expect(String(text)).toContain(source);
  }
});

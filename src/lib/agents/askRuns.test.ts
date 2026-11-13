import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* A private state directory per test, and an "outside" folder the links point at. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-ask-runs-"));
let n = 0;
let outside = "";
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  outside = path.join(sandbox, `outside-${n}`);
  fs.mkdirSync(outside);
});
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const { AskRunDirectoryError, askRunDirectory, ensureAskRunDirectory } = await import("./askRuns");
const { agentIdFromHomePath } = await import("./key");

const AGENT = `agent-${"e".repeat(32)}`;
const RUN = "ask_00000000000000000000000a";
const agentDir = () => path.join(process.env.LLV_STATE_DIR!, "agents", AGENT);

test("the run folder is created 0700 under the agent home and groups under the agent by path", () => {
  const created = ensureAskRunDirectory(AGENT, RUN);
  expect(created).toBe(path.join(agentDir(), "home", "runs", RUN));
  expect(fs.statSync(created).mode & 0o777).toBe(0o700);
  expect(agentIdFromHomePath(created)).toBe(AGENT);
  /* Again is the same folder. */
  expect(ensureAskRunDirectory(AGENT, RUN)).toBe(created);
});

for (const planted of ["home", "runs", RUN] as const) {
  test(`a link planted at ${planted} is refused and nothing is created outside`, () => {
    const parents = { home: agentDir(), runs: path.join(agentDir(), "home"), [RUN]: path.join(agentDir(), "home", "runs") } as Record<string, string>;
    fs.mkdirSync(parents[planted]!, { recursive: true });
    fs.symlinkSync(outside, path.join(parents[planted]!, planted));
    expect(() => ensureAskRunDirectory(AGENT, RUN)).toThrow(AskRunDirectoryError);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
}

test("a plain file where a folder belongs is refused", () => {
  fs.mkdirSync(path.join(agentDir(), "home"), { recursive: true });
  fs.writeFileSync(path.join(agentDir(), "home", "runs"), "not a folder");
  expect(() => ensureAskRunDirectory(AGENT, RUN)).toThrow(AskRunDirectoryError);
});

test("only agent keys and ask run ids make a path", () => {
  expect(() => askRunDirectory("repo-abc", RUN)).toThrow(AskRunDirectoryError);
  expect(() => askRunDirectory(AGENT, "../../escape")).toThrow(AskRunDirectoryError);
});

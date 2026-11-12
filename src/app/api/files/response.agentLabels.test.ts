import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { setAgentRegistryForTests, AgentRegistry } from "@/lib/agent/registry";
import { setStateFreeBytesProbeForTests } from "@/lib/state/diskFull";
import type { FileEntry } from "@/lib/types";

/* The state directory is private to this file; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-agent-labels-"));
let n = 0;
const previousState = process.env.LLV_STATE_DIR;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  setStateFreeBytesProbeForTests(() => 1024 ** 3);
  setAgentRegistryForTests(new AgentRegistry(path.join(sandbox, `registry-${n}.json`)));
});
afterEach(() => {
  setStateFreeBytesProbeForTests(null);
  setAgentRegistryForTests(null);
});
afterAll(() => {
  store.closeAgentStoreForTests();
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const store = await import("@/lib/agents/store");
const { buildFilesResponse } = await import("./response");

const T0 = "2026-11-12T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const AGENT = `agent-${"0b".repeat(16)}`;

function transcript(project: string, projectName: string): FileEntry {
  return {
    path: "/sessions/agent/rollout-1.jsonl", root: "codex-sessions", name: "rollout-1.jsonl", project, projectName,
    title: "", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1,
    activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
  };
}

/* The catalog and transcript caches hand back the label an agent had when they
   were built: the same stale objects are served again after a rename. */
async function project(label: string) {
  const dependencies = {
    listFilesWithProjectCatalog: async () => ({
      files: [transcript(AGENT, label)],
      projectCatalog: [{ project: AGENT, displayName: label, smt: 1, conversations: 1 }],
      complete: true,
    }),
  };
  const response = await buildFilesResponse(new Request("http://127.0.0.1/api/files"), dependencies);
  expect(response.status).toBe(200);
  return await response.json() as {
    files: { project: string; projectName?: string }[];
    projectCatalog: { project: string; displayName?: string }[];
    projectDisplayNames: Record<string, string>;
  };
}

function labels(body: Awaited<ReturnType<typeof project>>) {
  return {
    file: body.files.find(file => file.project === AGENT)?.projectName,
    catalog: body.projectCatalog.find(entry => entry.project === AGENT)?.displayName,
    names: body.projectDisplayNames[AGENT],
  };
}

test("a rename and a delete reach the files, the catalog and the display names served from stale caches", async () => {
  const agent = store.createAgent({ fields: { name: "Game Designer" }, now: T0, mintId: () => AGENT }).agent;
  expect(labels(await project("Game Designer"))).toEqual({ file: "Game Designer", catalog: "Game Designer", names: "Game Designer" });

  /* The caches still carry "Game Designer"; the projection must not. */
  const renamed = store.updateAgent(AGENT, agent.revision, { name: "Level Designer" }, at(1));
  expect(labels(await project("Game Designer"))).toEqual({ file: "Level Designer", catalog: "Level Designer", names: "Level Designer" });

  const archived = store.archiveAgent(AGENT, renamed.revision, at(2));
  store.deleteAgent(AGENT, archived.revision, "Level Designer", at(3));
  expect(labels(await project("Level Designer"))).toEqual({ file: "Deleted agent", catalog: "Deleted agent", names: "Deleted agent" });
});

test("a project key is left to the project label rules, and an unreadable store labels an agent generically", async () => {
  const dependencies = {
    listFilesWithProjectCatalog: async () => ({
      files: [transcript("some-project", "Some Project")],
      projectCatalog: [{ project: "some-project", displayName: "Some Project", smt: 1, conversations: 1 }],
      complete: true,
    }),
  };
  const body = await (await buildFilesResponse(new Request("http://127.0.0.1/api/files"), dependencies)).json() as Awaited<ReturnType<typeof project>>;
  expect(body.files[0]?.projectName).toBe("Some Project");
  expect(body.projectDisplayNames["some-project"]).toBe("Some Project");
  /* No agents collection exists in this state directory: an agent key still labels. */
  expect(labels(await project("Stale"))).toEqual({ file: "Agent", catalog: "Agent", names: "Agent" });
});

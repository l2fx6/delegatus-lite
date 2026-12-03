/**
 * Task keys wherever a task id is accepted (docs/design/task-keys.md §5),
 * through the published MCP surface: `get_task` and `update_task` take a key
 * as `taskId`, `list_tasks` takes keys in `ids` and a whole key as its query,
 * compact rows carry the key, and an unknown key refuses without naming any
 * task. The list fields of `create_pipeline` and `spawn_agent` go through the
 * same dispatcher step, pinned below on the step itself.
 */
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { TaskWithRevision } from "@/lib/tasks/revision";
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";

// Establish every state root before importing production bindings.
const preloadState = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "task-keys-mcp-"));
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) {
  const dir = path.join(sandbox, key);
  fs.mkdirSync(dir, { recursive: true });
  process.env[key] = dir;
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "runtime.sock");
process.env.LLV_RUNTIME_HOST_CONTROL_SOCKET = path.join(sandbox, "absent.sock");
const { persistProjectAliases } = await import("@/lib/projects/aliases");
expect(persistProjectAliases([{ source: "keys-project-fixture-old", target: "keys-project", displayName: "Delegatus-own" }])).toBe(true);
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
beginOrchestratorSeatIntent({ project: "keys-project", mandate: "own the board", clientRequestId: "keys-seat", mode: "existing", conversationId: "conversation-keys" });
completeOrchestratorSeatIntent({ project: "keys-project", clientRequestId: "keys-seat", conversationId: "conversation-keys", path: null });
const { viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, createViewerMcpServer, SqliteMcpReceiptStore } = await import("./server");
const { normalizeTaskKeyArgs, TaskKeyRefusal } = await import("./shortIdArgs");
const { TASKS_FILE, loadTasks } = await import("@/lib/tasks/store");
// The preload may have pinned the store's path first; either root is throw-away.
expect([sandbox, preloadState].some(root => !!root && TASKS_FILE.startsWith(root + path.sep))).toBe(true);

type Answer = { ok?: boolean; code?: string; error?: string; task: TaskWithRevision & { key?: string }; tasks?: Array<{ id: string; key?: string; text: string }> };

let protocolSequence = 0;
async function protocol() {
  const run = ++protocolSequence;
  const receipts = new SqliteMcpReceiptStore(path.join(sandbox, `receipts-${run}.sqlite`));
  const server = createViewerMcpServer(createMcpToolService(viewerMcpBindings(), receipts));
  const client = new Client({ name: "task-keys-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  let sequence = 0;
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: { clientRequestId: `keys-${run}-${++sequence}`, ...args } })).structuredContent as Answer;
  return { call, close: async () => { await client.close(); await server.close(); receipts.close(); } };
}

test("a key names its task in get_task, update_task and list_tasks, in any case", async () => {
  const p = await protocol();
  try {
    const first = await p.call("create_task", withTaskDue({ project: "keys-project", text: "First task", full: true }));
    const second = await p.call("create_task", withTaskDue({ project: "keys-project", text: "Second task", full: true }));
    expect(first.task.key).toBe("DLG-1");
    expect(second.task.key).toBe("DLG-2");

    expect((await p.call("get_task", { taskId: "DLG-2" })).task.id).toBe(second.task.id);
    expect((await p.call("get_task", { taskId: "dlg-002" })).task.id).toBe(second.task.id);

    const updated = await p.call("update_task", { taskId: "dlg-1", text: "First task, renamed" });
    expect(updated.ok).toBe(true);
    expect(loadTasks().find(row => row.id === first.task.id)!.text).toBe("First task, renamed");
    expect(loadTasks().find(row => row.id === second.task.id)!.text).toBe("Second task");

    const byQuery = await p.call("list_tasks", { project: "keys-project", query: "DLG-2" });
    expect(byQuery.tasks!.map(row => [row.id, row.key])).toEqual([[second.task.id, "DLG-2"]]);
    expect((await p.call("list_tasks", { query: "dlg-1" })).tasks!.map(row => row.id)).toEqual([first.task.id]);
    expect((await p.call("list_tasks", { project: "keys-project", query: "DLG-9" })).tasks).toEqual([]);
    expect((await p.call("list_tasks", { ids: ["DLG-1"] })).tasks!.map(row => row.id)).toEqual([first.task.id]);
    expect((await p.call("list_tasks", { ids: "DLG-2, " + first.task.id })).tasks!.map(row => row.id).sort()).toEqual([first.task.id, second.task.id].sort());
  } finally {
    await p.close();
  }
});

test("an unknown key refuses without naming any task, and an id still works as before", async () => {
  const p = await protocol();
  try {
    const created = await p.call("create_task", withTaskDue({ project: "keys-project", text: "Private title stays out", full: true }));
    const refused = await p.call("get_task", { taskId: "DLG-404" });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe("unknown_task_key");
    expect(JSON.stringify(refused)).not.toContain("Private title");
    expect((await p.call("update_task", { taskId: "ZZZ-1", text: "never" })).code).toBe("unknown_task_key");
    expect((await p.call("get_task", { taskId: created.task.id })).task.id).toBe(created.task.id);
  } finally {
    await p.close();
  }
});

test("the dispatcher step rewrites every task-id field, keeps a real id that looks like a key, and reads nothing otherwise", async () => {
  const rows = [
    { id: "a-uuid", key: "DLG-1", project: "p", createdAt: "2026-11-01T00:00:00.000Z" },
    { id: "b-uuid", key: "DLG-2", project: "p", createdAt: "2026-11-02T00:00:00.000Z" },
    { id: "TASK-7", project: "p", createdAt: "2026-11-03T00:00:00.000Z" },
  ];
  let reads = 0;
  const read = () => { reads++; return rows; };
  expect(await normalizeTaskKeyArgs("create_pipeline", { taskIds: ["dlg-2", "a-uuid"], finishesTask: ["DLG-1"], ids: ["DLG-1"] }, read))
    .toEqual({ taskIds: ["b-uuid", "a-uuid"], finishesTask: ["a-uuid"], ids: ["DLG-1"] });
  expect(await normalizeTaskKeyArgs("spawn_agent", { taskId: " DLG-1 " }, read)).toEqual({ taskId: "a-uuid" });
  expect(await normalizeTaskKeyArgs("get_task", { taskId: "TASK-7" }, read)).toEqual({ taskId: "TASK-7" });
  expect(await normalizeTaskKeyArgs("list_tasks", { ids: "DLG-2,a-uuid" }, read)).toEqual({ ids: "b-uuid,a-uuid" });
  expect(await normalizeTaskKeyArgs("create_pipeline", { finishesTask: true, taskIds: ["a-uuid"] }, read)).toEqual({ finishesTask: true, taskIds: ["a-uuid"] });
  const before = reads;
  expect(await normalizeTaskKeyArgs("get_task", { taskId: "a-uuid" }, read)).toEqual({ taskId: "a-uuid" });
  expect(reads).toBe(before);
  const refusal = await normalizeTaskKeyArgs("create_pipeline", { taskIds: ["DLG-3"] }, read).catch(error => error);
  expect(refusal).toBeInstanceOf(TaskKeyRefusal);
  expect(refusal.details).toEqual({ code: "unknown_task_key", field: "taskIds", key: "DLG-3", retryable: false });
});

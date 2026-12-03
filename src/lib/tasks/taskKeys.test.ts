import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { encodeTask } from "@/lib/links/taskWire";

import { loadTasks, loadTasksFile, mutateTasks, mutateTasksFile, saveTasksFile } from "./store";
import { persistedTaskRows } from "./storeFixture";
import { backfillTaskKeys } from "./taskKeyBackfill";
import { readTaskKeyMarker } from "./taskKey";
import type { BoardTask } from "./types";

/* Task keys through the real store (docs/design/task-keys.md §3, §4). Every
   case uses its own mkdtemp directory; the preload isolates the state root. */

const CHILD = path.join(import.meta.dir, "store.sqliteChild.ts");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function sandbox(): { dir: string; file: string; db: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-keys-"));
  dirs.push(dir);
  return { dir, file: path.join(dir, "tasks.json"), db: path.join(dir, "state.sqlite") };
}

function task(id: string, createdAt: string, overrides: Partial<BoardTask> = {}): BoardTask {
  return { id, project: "proj", status: "inbox", text: `task ${id}`, placement: "unplaced", assignments: [], createdAt, updatedAt: createdAt, ...overrides };
}

const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const keys = (file: string) => Object.fromEntries(loadTasks(file).map(row => [row.id, row.key ?? null]));
const marker = (file: string, project = "proj") => readTaskKeyMarker(loadTasksFile(file).migrations?.[`taskKey:${project}`]);
const add = (file: string, row: BoardTask) => mutateTasks(tasks => ({ tasks: [...tasks, row], result: undefined }), file);

describe("backfill of tasks written before keys", () => {
  test("numbers keyless tasks per project by createdAt, writes one marker per project, and runs once", () => {
    const { file } = sandbox();
    fs.writeFileSync(file, JSON.stringify({ tasks: [
      task("late", day(3)), task("other", day(1), { project: "other" }), task("early", day(1)), task("mid", day(2)),
    ], migrations: { kept: day(1) } }));
    expect(keys(file)).toEqual({ late: null, other: null, early: null, mid: null });

    expect(backfillTaskKeys(file)).toEqual({ written: true });
    expect(keys(file)).toEqual({ late: "PRJ-3", other: "OTH-1", early: "PRJ-1", mid: "PRJ-2" });
    expect(marker(file)).toEqual({ prefix: "PRJ", last: 3 });
    expect(marker(file, "other")).toEqual({ prefix: "OTH", last: 1 });
    expect(loadTasksFile(file).migrations?.kept).toBe(day(1));

    const before = JSON.stringify(persistedTaskRows(file));
    expect(backfillTaskKeys(file)).toEqual({ written: false });
    expect(JSON.stringify(persistedTaskRows(file))).toBe(before);
  });

  test("an old row without a key loads; an invalid stored key loads without one and is renumbered on the next write", () => {
    const { file } = sandbox();
    fs.writeFileSync(file, JSON.stringify({ tasks: [task("a", day(1)), task("b", day(2), { key: "not-a-key" }), task("c", day(3), { key: 12 as unknown as string })] }));
    expect(keys(file)).toEqual({ a: null, b: null, c: null });
    backfillTaskKeys(file);
    expect(keys(file)).toEqual({ a: "PRJ-1", b: "PRJ-2", c: "PRJ-3" });
  });

  test("duplicate keys name only the oldest task on read and are repaired on write", () => {
    const { file } = sandbox();
    fs.writeFileSync(file, JSON.stringify({ tasks: [task("young", day(2), { key: "PRJ-1" }), task("old", day(1), { key: "PRJ-1" })] }));
    expect(keys(file)).toEqual({ young: null, old: "PRJ-1" });
    expect(backfillTaskKeys(file)).toEqual({ written: true });
    expect(keys(file)).toEqual({ young: "PRJ-2", old: "PRJ-1" });
  });
});

describe("keys on writes", () => {
  test("a create takes the next number, and deleting the top task never frees its number", () => {
    const { file } = sandbox();
    add(file, task("a", day(1)));
    add(file, task("b", day(2)));
    expect(keys(file)).toEqual({ a: "PRJ-1", b: "PRJ-2" });
    mutateTasks(tasks => ({ tasks: tasks.filter(row => row.id !== "b"), result: undefined }), file);
    add(file, task("c", day(3)));
    expect(keys(file)).toEqual({ a: "PRJ-1", c: "PRJ-3" });
    expect(marker(file)).toEqual({ prefix: "PRJ", last: 3 });
  });

  test("a writer that drops or changes a key gets the committed key back", () => {
    const { file } = sandbox();
    add(file, task("a", day(1)));
    add(file, task("b", day(2)));
    mutateTasks(tasks => {
      delete tasks[0]!.key;
      tasks[1]!.key = "PRJ-99";
      tasks[1]!.text = "edited";
      return { tasks, result: undefined };
    }, file);
    expect(keys(file)).toEqual({ a: "PRJ-1", b: "PRJ-2" });
    expect(loadTasks(file).find(row => row.id === "b")?.text).toBe("edited");
    saveTasksFile({ tasks: loadTasks(file).map(row => ({ ...row, key: "PRJ-1" })), recentCreates: [] }, file);
    expect(keys(file)).toEqual({ a: "PRJ-1", b: "PRJ-2" });
  });

  test("a copy under a new id gets a fresh key, and a recreated id after deletion gets a new number", () => {
    const { file } = sandbox();
    add(file, task("a", day(1)));
    mutateTasks(tasks => ({ tasks: [...tasks, { ...tasks[0]!, id: "copy" }], result: undefined }), file);
    expect(keys(file)).toEqual({ a: "PRJ-1", copy: "PRJ-2" });
    mutateTasks(tasks => ({ tasks: tasks.filter(row => row.id !== "a"), result: undefined }), file);
    add(file, task("a", day(1), { key: "PRJ-1" }));
    expect(keys(file)).toEqual({ copy: "PRJ-2", a: "PRJ-3" });
  });

  test("a write that omits or empties migrations keeps the key markers", () => {
    const { file } = sandbox();
    add(file, task("a", day(1)));
    mutateTasksFile(state => ({ state: { tasks: state.tasks, recentCreates: state.recentCreates }, result: undefined }), file);
    expect(marker(file)).toEqual({ prefix: "PRJ", last: 1 });
    saveTasksFile({ tasks: [], recentCreates: [], migrations: {} }, file);
    expect(marker(file)).toEqual({ prefix: "PRJ", last: 1 });
    add(file, task("b", day(2)));
    expect(keys(file)).toEqual({ b: "PRJ-2" });
  });

  test("a key does not reach a linked peer", () => {
    const { file } = sandbox();
    add(file, task("a", day(1)));
    const stored = loadTasks(file)[0]!;
    expect(stored.key).toBe("PRJ-1");
    const { row } = encodeTask(stored, { id: "self", prefix: "s1" });
    expect(row).not.toHaveProperty("key");
  });

  test("the marker is an ordinary migration row an older release carries", () => {
    const { file, db } = sandbox();
    add(file, task("a", day(1)));
    const connection = new Database(db, { readonly: true });
    try {
      const rows = connection.query("SELECT row_key AS key, value_json FROM state_rows WHERE collection='tasks' AND row_key LIKE 'm:%'").all() as { key: string; value_json: string }[];
      expect(rows.map(row => [row.key, JSON.parse(row.value_json)])).toEqual([
        ["m:taskKey:proj", { name: "taskKey:proj", appliedAt: JSON.stringify({ prefix: "PRJ", last: 1 }) }],
      ]);
    } finally { connection.close(); }
  });
});

describe("concurrent writers", () => {
  test("two processes creating 20 tasks each get 40 distinct consecutive keys", async () => {
    const { dir, file } = sandbox();
    fs.writeFileSync(file, JSON.stringify({ tasks: [] }));
    loadTasks(file);
    const gate = path.join(dir, "go");
    const children = [0, 1].map(() => Bun.spawn([process.execPath, CHILD, "append", file, "20", gate], { stdout: "pipe", stderr: "pipe", env: { ...process.env } }));
    await Bun.sleep(100);
    fs.writeFileSync(gate, "go");
    for (const child of children) expect(await child.exited).toBe(0);
    const assigned = loadTasks(file).map(row => row.key!);
    expect(assigned).toHaveLength(40);
    expect([...assigned].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))).toEqual(Array.from({ length: 40 }, (_, i) => `PRJ-${i + 1}`));
    expect(marker(file)).toEqual({ prefix: "PRJ", last: 40 });
  });
});

import { describe, expect, test } from "bun:test";
import { finishedReaderKeys, withoutExpired, type CleanupContext } from "./listCleanup";
import type { OpenReader } from "@/components/kanban/readerMemory";
import type { FileEntry } from "@/lib/types";

function reader(key: string): OpenReader {
  return { key, path: `/fake/${key}`, folded: false };
}

function file(overrides: Partial<FileEntry> = {}): FileEntry {
  return { path: "/fake", root: "claude" as any, name: "f", project: "p", title: "t", engine: "claude", kind: "claude", fmt: "jsonl", parent: null, mtime: Date.now() / 1000 - 3600, size: 100, activity: "idle", proc: null, model: null, pendingQuestion: null, ...overrides } as FileEntry;
}

function ctx(files: Record<string, Partial<FileEntry>>, doneTasks: Set<string>): CleanupContext {
  const map = new Map(Object.entries(files).map(([k, v]) => [k, file(v)]));
  return {
    fileOf: (key) => map.get(key),
    taskDone: (key) => doneTasks.has(key),
  };
}

describe("finishedReaderKeys", () => {
  test("returns keys of inactive done-task agents", () => {
    const readers = [reader("a"), reader("b"), reader("c")];
    const c = ctx(
      { a: { proc: null, activity: "idle" }, b: { proc: "running", activity: "live" }, c: { proc: null, activity: "idle" } },
      new Set(["a", "c"]),
    );
    expect(finishedReaderKeys(readers, c)).toEqual(["a", "c"]);
  });

  test("keeps running agents even if task is done", () => {
    const readers = [reader("a")];
    const c = ctx({ a: { proc: "running", activity: "live" } }, new Set(["a"]));
    expect(finishedReaderKeys(readers, c)).toEqual([]);
  });

  test("includes gone-from-catalog readers", () => {
    const readers = [reader("gone")];
    const c = ctx({}, new Set());
    expect(finishedReaderKeys(readers, c)).toEqual(["gone"]);
  });
});

describe("withoutExpired", () => {
  const now = Date.now();
  const old = (now / 1000) - 25 * 3600; // 25 hours ago
  const recent = (now / 1000) - 1 * 3600; // 1 hour ago

  test("removes 24h-old inactive done-task readers", () => {
    const readers = [reader("old"), reader("fresh")];
    const c = ctx(
      { old: { mtime: old, proc: null, activity: "idle" }, fresh: { mtime: recent, proc: null, activity: "idle" } },
      new Set(["old", "fresh"]),
    );
    const result = withoutExpired(readers, c, now);
    expect(result.map((r) => r.key)).toEqual(["fresh"]);
  });

  test("keeps old readers when task is not done", () => {
    const readers = [reader("a")];
    const c = ctx({ a: { mtime: old, proc: null, activity: "idle" } }, new Set());
    expect(withoutExpired(readers, c, now)).toBe(readers);
  });

  test("returns same array when nothing removed", () => {
    const readers = [reader("a")];
    const c = ctx({ a: { mtime: recent, proc: null, activity: "idle" } }, new Set(["a"]));
    expect(withoutExpired(readers, c, now)).toBe(readers);
  });
});

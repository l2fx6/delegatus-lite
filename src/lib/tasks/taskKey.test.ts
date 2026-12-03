import { describe, expect, test } from "bun:test";

import { assignTaskKeys, basePrefix, parseTaskKey, prefixFor, readTaskKeyMarker, taskIdForKey } from "./taskKey";
import type { BoardTask } from "./types";

function task(id: string, createdAt: string, overrides: Partial<BoardTask> = {}): BoardTask {
  return { id, project: "proj", status: "inbox", text: id, placement: "unplaced", assignments: [], createdAt, updatedAt: createdAt, ...overrides };
}

describe("prefix from a project name", () => {
  test.each([
    ["Delegatus-own", "DLG"],
    ["rings-sand-puzzle", "RSP"],
    ["RingSandPuzzle", "RSP"],
    ["rings-sand-editor-tool", "RSE"],
    ["tmp", "TMP"],
    ["home-admin", "HMA"],
    ["Проєкт", "TSK"],
    ["", "TSK"],
    [null, "TSK"],
  ])("%p gives %p", (name, prefix) => {
    expect(basePrefix(name)).toBe(prefix);
  });

  test("a taken base takes the next letter of the name, then the alphabet", () => {
    expect(prefixFor("Delegatus-own", new Set())).toBe("DLG");
    expect(prefixFor("Delegatus-own", new Set(["DLG"]))).toBe("DLGD");
    expect(prefixFor("Delegatus-own", new Set(["DLG", "DLGD"]))).toBe("DLGE");
    expect(prefixFor(null, new Set(["TSK"]))).toBe("TSKA");
  });
});

describe("parsing a typed key", () => {
  test("normalizes case, padding and leading zeros", () => {
    expect(parseTaskKey("dlg-012")).toBe("DLG-12");
    expect(parseTaskKey("  DLG-7 ")).toBe("DLG-7");
  });

  test.each(["DLG-0", "DLGXYZW1-2", "D-1", "DLG12", "DLG-", "", ["3f2b1c4e", "1111", "4222", "8333", "944445555666"].join("-"), "telegram-task:ab12cd34", 12])(
    "refuses %p", (value) => {
      expect(parseTaskKey(value)).toBeNull();
    });
});

describe("assignment", () => {
  const nameOf = (project: string) => ({ proj: "Delegatus-own", rings: "rings-sand-puzzle" })[project] ?? null;

  test("keyless rows are numbered per project by createdAt, then id, with one marker each", () => {
    const tasks = [
      task("b", "2026-11-02T00:00:00.000Z"),
      task("r1", "2026-11-01T00:00:00.000Z", { project: "rings" }),
      task("a", "2026-11-02T00:00:00.000Z"),
      task("c", "2026-11-01T00:00:00.000Z"),
    ];
    const markers = assignTaskKeys(tasks, { tasks: [], migrations: {} }, { kept: "2026-11-01T00:00:00.000Z" }, nameOf);
    expect(tasks.map(row => [row.id, row.key])).toEqual([["b", "DLG-3"], ["r1", "RSP-1"], ["a", "DLG-2"], ["c", "DLG-1"]]);
    expect(markers).toEqual({
      kept: "2026-11-01T00:00:00.000Z",
      "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 3 }),
      "taskKey:rings": JSON.stringify({ prefix: "RSP", last: 1 }),
    });
  });

  test("an existing row keeps its committed key whatever the draft did; a new id always gets a fresh one", () => {
    const committed = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-1" }), task("b", "2026-11-02T00:00:00.000Z", { key: "DLG-2" })];
    const migrations = { "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 2 }) };
    const draft = [
      task("a", "2026-11-01T00:00:00.000Z"),
      task("b", "2026-11-02T00:00:00.000Z", { key: "DLG-9" }),
      task("copy", "2026-11-03T00:00:00.000Z", { key: "DLG-1" }),
    ];
    const next = assignTaskKeys(draft, { tasks: committed, migrations }, migrations, nameOf);
    expect(draft.map(row => row.key)).toEqual(["DLG-1", "DLG-2", "DLG-3"]);
    expect(readTaskKeyMarker(next["taskKey:proj"])).toEqual({ prefix: "DLG", last: 3 });
  });

  test("numbers are never reused: the counter outlives the deleted top task", () => {
    const committed = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-1" }), task("b", "2026-11-02T00:00:00.000Z", { key: "DLG-2" })];
    const migrations = { "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 2 }) };
    const draft = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-1" }), task("new", "2026-11-03T00:00:00.000Z")];
    assignTaskKeys(draft, { tasks: committed, migrations }, migrations, nameOf);
    expect(draft[1]!.key).toBe("DLG-3");
  });

  test("a writer that drops the markers or lowers a counter cannot move it backwards", () => {
    const committed = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-5" })];
    const baseline = { "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 7 }) };
    const lowered = { "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 1 }) };
    const draft = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-5" }), task("n", "2026-11-02T00:00:00.000Z")];
    const next = assignTaskKeys(draft, { tasks: committed, migrations: baseline }, lowered, nameOf);
    expect(draft[1]!.key).toBe("DLG-8");
    expect(readTaskKeyMarker(next["taskKey:proj"])).toEqual({ prefix: "DLG", last: 8 });
    const dropped = assignTaskKeys([task("a", "2026-11-01T00:00:00.000Z")], { tasks: committed, migrations: baseline }, {}, nameOf);
    expect(readTaskKeyMarker(dropped["taskKey:proj"])).toEqual({ prefix: "DLG", last: 7 });
  });

  test("a duplicated stored key stays with its oldest holder; the other row is renumbered", () => {
    const committed = [task("young", "2026-11-02T00:00:00.000Z", { key: "DLG-1" }), task("old", "2026-11-01T00:00:00.000Z", { key: "DLG-1" })];
    const draft = committed.map(row => ({ ...row }));
    assignTaskKeys(draft, { tasks: committed, migrations: {} }, {}, nameOf);
    expect(draft.map(row => [row.id, row.key])).toEqual([["young", "DLG-2"], ["old", "DLG-1"]]);
  });

  test("a prefix bound to another project stays reserved after its project's tasks move", () => {
    const committed = [task("moved", "2026-11-01T00:00:00.000Z", { project: "rings", key: "DLG-1" })];
    const migrations = { "taskKey:old": JSON.stringify({ prefix: "DLG", last: 1 }) };
    const draft = [{ ...committed[0]! }, task("n", "2026-11-02T00:00:00.000Z")];
    const next = assignTaskKeys(draft, { tasks: committed, migrations }, migrations, nameOf);
    expect(draft.map(row => row.key)).toEqual(["DLG-1", "DLGD-1"]);
    expect(next["taskKey:old"]).toBe(migrations["taskKey:old"]);
  });

  test("an unreadable marker is ignored and replaced", () => {
    const draft = [task("a", "2026-11-01T00:00:00.000Z")];
    const next = assignTaskKeys(draft, { tasks: [], migrations: { "taskKey:proj": "not json" } }, { "taskKey:proj": "{\"prefix\":\"x\",\"last\":-1}" }, nameOf);
    expect(draft[0]!.key).toBe("DLG-1");
    expect(readTaskKeyMarker(next["taskKey:proj"])).toEqual({ prefix: "DLG", last: 1 });
  });

  test("an exhausted sequence refuses instead of producing a key the reader rejects", () => {
    const migrations = { "taskKey:proj": JSON.stringify({ prefix: "DLG", last: 9_999_999 }) };
    const draft = [task("a", "2026-11-01T00:00:00.000Z")];
    expect(() => assignTaskKeys(draft, { tasks: [], migrations }, migrations, nameOf)).toThrow("task key sequence exhausted");
    expect(draft[0]!.key).toBeUndefined();
    expect(readTaskKeyMarker(migrations["taskKey:proj"])?.last).toBe(9_999_999);
  });
});

describe("lookup", () => {
  const tasks = [task("a", "2026-11-01T00:00:00.000Z", { key: "DLG-1" }), task("b", "2026-11-02T00:00:00.000Z", { key: "DLG-12" })];

  test("a typed key in any case names its one task", () => {
    expect(taskIdForKey(tasks, "dlg-012")).toBe("b");
    expect(taskIdForKey(tasks, "DLG-1")).toBe("a");
  });

  test("an unknown or malformed key names nothing", () => {
    expect(taskIdForKey(tasks, "DLG-2")).toBeNull();
    expect(taskIdForKey(tasks, "b")).toBeNull();
  });
});

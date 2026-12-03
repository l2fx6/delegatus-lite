import { expect, test } from "bun:test";

import { translate, type Locale, type TFunction } from "@/lib/i18n/core";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { filterItems, goTargets, paletteItems, searchItem, type PaletteInput } from "./items";

const NOW = 1_800_000_000;
const tFor = (locale: Locale): TFunction => ((key, params) => translate(locale, key, params)) as TFunction;

function task(id: string, over: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project: "repo-alpha", status: "assigned", text: `Task ${id}`, placement: "unplaced",
    assignments: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  } as BoardTask;
}

function file(name: string, over: Partial<FileEntry> = {}): FileEntry {
  return {
    path: `/fixture/${name}.jsonl`, conversationId: `conversation_${name}`, title: name, project: "repo-alpha", cwd: "/work/alpha",
    root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 5, size: 100, activity: "live", proc: "running",
    pid: 1, parent: null, model: null, pendingQuestion: null, waitingInput: null, ...over,
  } as FileEntry;
}

function input(over: Partial<PaletteInput> = {}): PaletteInput {
  return {
    project: "repo-alpha", loaded: true, catalog: [], names: { "repo-alpha": "Alpha", "repo-beta": "Beta" },
    order: ["repo-alpha", "repo-beta"], archived: new Set(), tasks: [], files: [], needsYou: [], now: NOW, locale: "en",
    railHidden: false, panelOpen: false, board: { project: "repo-alpha", newPipeline: true, newTask: true, newAgent: true, toggleSeat: true }, ...over,
  };
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

test("the overview and every project are listed, the open one marked", () => {
  const rows = paletteItems(input(), tFor("en"));
  expect(ids(rows)).toContain("overview");
  const alpha = rows.find((row) => row.id === "project:repo-alpha")!;
  expect(alpha.label).toBe("Alpha");
  expect(alpha.current).toBe(true);
  expect(rows.find((row) => row.id === "project:repo-beta")!.current).toBeFalsy();
});

test("an archived project says so", () => {
  const rows = paletteItems(input({ archived: new Set(["repo-beta"]) }), tFor("en"));
  expect(rows.find((row) => row.id === "project:repo-beta")!.detail).toBe("archived");
});

test("tasks of every project are listed, the open project's first", () => {
  const rows = paletteItems(input({ tasks: [task("b", { project: "repo-beta", updatedAt: "2026-03-01T00:00:00.000Z" }), task("a")] }), tFor("en"));
  const order = ids(rows.filter((row) => row.kind === "task"));
  expect(order).toEqual(["task:a", "task:b"]);
  const beta = rows.find((row) => row.id === "task:b")!;
  expect(beta.run).toEqual({ type: "task", id: "b", project: "repo-beta" });
  expect(beta.detail).toContain("Beta");
});

test("a task the board hides, with nothing on it, is not listed", () => {
  const rows = paletteItems(input({ tasks: [task("gone", { board: "hidden" })] }), tFor("en"));
  expect(ids(rows)).not.toContain("task:gone");
});

test("working and recent agents are listed, shell and sub-agent rows are not", () => {
  const rows = paletteItems(input({ files: [file("live-one"), file("shell", { engine: "shell" } as Partial<FileEntry>), file("old", { activity: "idle", proc: null, pid: null } as Partial<FileEntry>)] }), tFor("en"));
  const agents = rows.filter((row) => row.kind === "agent");
  expect(agents.map((row) => row.label)).toEqual(["live-one"]);
  expect(agents[0]!.run).toEqual({ type: "agent", project: "repo-alpha", path: "/fixture/live-one.jsonl" });
});

test("what waits for you comes first, as a decision when it asks one", () => {
  const entry = { kind: "update", id: "auto-update:1", decision: { id: "1", project: "repo-alpha" } } as unknown as MobileAttentionEntry;
  const rows = paletteItems(input({ needsYou: [entry] }), tFor("en"));
  expect(rows[0]!.kind).toBe("decision");
  expect(rows[0]!.detail).toContain("Alpha");
  expect(rows[0]!.run).toEqual({ type: "entry", entry });
});

test("actions follow the state: the rail word flips, + Task needs a board, the seat needs a seat", () => {
  const shown = paletteItems(input(), tFor("en"));
  expect(shown.find((row) => row.id === "action:rail")!.label).toBe("Hide the rail");
  expect(ids(shown)).toEqual(expect.arrayContaining(["action:newTask", "action:newAgent", "action:seat", "action:panel", "action:language", "action:activity", "action:update", "action:guide", "action:keys"]));
  const hidden = paletteItems(input({ railHidden: true, board: null }), tFor("en"));
  expect(hidden.find((row) => row.id === "action:rail")!.label).toBe("Show the rail");
  expect(ids(hidden)).not.toContain("action:newTask");
  expect(ids(hidden)).not.toContain("action:seat");
  expect(ids(paletteItems(input({ project: "__overview__" }), tFor("en")))).not.toContain("action:newTask");
});

test("the language action names the language it switches to", () => {
  expect(paletteItems(input(), tFor("en")).find((row) => row.id === "action:language")!.label).toContain("Українська");
  expect(paletteItems(input({ locale: "uk" }), tFor("uk")).find((row) => row.id === "action:language")!.label).toContain("English");
});

test("every settings row of the menu is reachable, the project-only ones only inside a project", () => {
  const rows = paletteItems(input(), tFor("en"), "settings");
  expect(rows.every((row) => row.kind === "setting")).toBe(true);
  expect(ids(rows)).toEqual(expect.arrayContaining(["setting:page", "setting:push", "setting:memory", "setting:key", "setting:mapping", "setting:workers", "setting:enter"]));
  const overview = paletteItems(input({ project: "__overview__" }), tFor("en"), "settings");
  expect(ids(overview)).not.toContain("setting:memory");
});

test("the settings mode lists nothing but settings, and the full list carries them too", () => {
  expect(ids(paletteItems(input(), tFor("en"))).some((id) => id.startsWith("setting:"))).toBe(true);
  expect(paletteItems(input(), tFor("en"), "settings").every((row) => row.kind === "setting")).toBe(true);
});

test("an empty query keeps the order; a query ranks and filters in either language", () => {
  const rows = paletteItems(input({ tasks: [task("1", { text: "Fix the login bug" }), task("2", { text: "Write docs" })] }), tFor("en"));
  expect(filterItems(rows, "")).toEqual(rows);
  expect(filterItems(rows, "login").map((row) => row.id)).toEqual(["task:1"]);
  expect(filterItems(rows, "задача").some((row) => row.kind === "task")).toBe(true);
  expect(filterItems(rows, "task").some((row) => row.kind === "task")).toBe(true);
  expect(filterItems(rows, "zzzzqq")).toEqual([]);
});

test("a Ukrainian query finds an English-labelled action by its Ukrainian name", () => {
  const rows = paletteItems(input(), tFor("en"));
  expect(filterItems(rows, "оновлення").map((row) => row.id)).toContain("action:update");
});

test("the message-search row carries the query", () => {
  expect(searchItem("  hello ", tFor("en")).label).toContain("hello");
  expect(searchItem("", tFor("en")).run).toEqual({ type: "search" });
});

test("G 1…9 targets the first nine projects of the rail, archived and the overview left out", () => {
  const order = ["__overview__", ...Array.from({ length: 12 }, (_, i) => `repo-${i}`)];
  const targets = goTargets({ order, archived: new Set(["repo-1"]) });
  expect(targets).toHaveLength(9);
  expect(targets[0]).toBe("repo-0");
  expect(targets).not.toContain("repo-1");
  expect(targets).not.toContain("__overview__");
});

test("an empty query lists tasks last, and a settings row carries its page name only", () => {
  const rows = paletteItems(input({ tasks: [task("a")] }), tFor("en"));
  expect(rows.at(-1)!.kind).toBe("task");
  expect(rows.findIndex((row) => row.kind === "action")).toBeLessThan(rows.findIndex((row) => row.kind === "task"));
  const settings = rows.filter((row) => row.kind === "setting");
  expect(settings.some((row) => row.label.includes("→") || row.label.toLowerCase().includes("settings"))).toBe(false);
  expect(filterItems(rows, "settings").filter((row) => row.kind === "setting")).toHaveLength(settings.length);
});

test("a decision row repeats neither the chip nor its title in the detail", () => {
  const entry = { kind: "update", id: "auto-update:1", decision: { id: "1", project: "repo-alpha" } } as unknown as MobileAttentionEntry;
  const row = paletteItems(input({ needsYou: [entry] }), tFor("en"))[0]!;
  expect(row.detail).toBe("Alpha");
});

function decision(project: string, id: string): MobileAttentionEntry {
  const notice = { id: `prototype:${id}`, project, taskId: null, reviewId: id, title: id, createdAt: "2026-01-01T00:00:00Z", target: { kind: "seat-decision", project, reviewId: id } };
  return { kind: "prototype", id: notice.id, notice } as unknown as MobileAttentionEntry;
}

test("the oldest-decision row carries A and shows only when a decision stands in scope: the project, or any on the overview", () => {
  const needsYou = [decision("repo-beta", "pr_b")];
  for (const locale of ["en", "uk"] as const) {
    const row = (over: Partial<PaletteInput>) => paletteItems(input({ locale, ...over }), tFor(locale)).find((item) => item.id === "action:oldestDecision");
    expect(row({ needsYou, project: "repo-alpha" })).toBeUndefined();
    expect(row({ needsYou, project: "repo-beta" })?.hint).toBe("A");
    expect(row({ needsYou, project: "__overview__" })?.run).toEqual({ type: "command", id: "oldestDecision" });
    expect(row({ needsYou: [], project: "__overview__" })).toBeUndefined();
  }
  expect(paletteItems(input({ needsYou, project: "repo-beta", locale: "uk" }), tFor("uk")).find((item) => item.id === "action:oldestDecision")!.label).toBe("Відкрити найстаріше рішення");
});

test("the panel row carries P in both states", () => {
  for (const panelOpen of [false, true]) {
    expect(paletteItems(input({ panelOpen }), tFor("en")).find((item) => item.id === "action:panel")!.hint).toBe("P");
  }
});

test("the focus row carries \\ in both states and is found by its English and Ukrainian name", () => {
  for (const locale of ["en", "uk"] as const) {
    for (const focusActive of [false, true]) {
      const rows = paletteItems(input({ locale, focusActive }), tFor(locale));
      const row = rows.find((item) => item.id === "action:focus")!;
      expect(row.hint).toBe("\\");
      expect(row.run).toEqual({ type: "command", id: "focus" });
      const expected = { en: ["Focus mode", "Leave focus mode"], uk: ["Режим фокусу", "Вийти з режиму фокусу"] }[locale][focusActive ? 1 : 0];
      expect(row.label).toBe(expected);
      for (const query of ["focus", "фокус"]) expect(filterItems(rows, query).map((item) => item.id)).toContain("action:focus");
    }
  }
  expect(paletteItems(input(), tFor("en")).find((item) => item.id === "action:focus")!.label).toBe("Focus mode");
});

test("a contributed page action opens its page and is found by name and translated keywords", () => {
  for (const locale of ["en", "uk"] as const) {
    expect(ids(paletteItems(input({ locale }), tFor(locale)))).not.toContain("action:page:buildstation");
    expect(ids(paletteItems(input({ locale, pages: [] }), tFor(locale)))).not.toContain("action:page:buildstation");
    const rows = paletteItems(input({ locale, pages: [{ id: "buildstation", label: "BuildStation", haystacks: ["BuildStation", translate(locale, "fork.buildstation.builds")] }] }), tFor(locale));
    const row = rows.find((item) => item.id === "action:page:buildstation")!;
    expect(row.run).toEqual({ type: "openPage", page: "buildstation" });
    for (const query of ["buildstation", translate(locale, "fork.buildstation.builds")]) {
      expect(filterItems(rows, query).map((item) => item.id)).toContain("action:page:buildstation");
    }
  }
});


test("New pipeline is localized, searchable and offered only by the current project board", () => {
  for (const locale of ["en", "uk"] as const) {
    const rows = paletteItems(input({ locale }), tFor(locale));
    const row = rows.find(item => item.id === "action:newPipeline")!;
    expect(row.label).toBe(translate(locale, "fork.pipeline.new"));
    expect(row.run).toEqual({ type: "command", id: "newPipeline" });
    for (const query of ["new pipeline", "новий пайплайн"]) expect(ids(filterItems(rows, query))).toContain(row.id);
    expect(ids(paletteItems(input({ project: "__overview__", locale }), tFor(locale)))).not.toContain(row.id);
    expect(ids(paletteItems(input({ board: null, locale }), tFor(locale)))).not.toContain(row.id);
  }
});

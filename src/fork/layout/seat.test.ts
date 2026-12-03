import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

import { clampSeatHeight, kanbanSeatChoice, SEAT_HEIGHT_VERSION, SEAT_SHORT_WINDOW, SEAT_STORAGE_KEY, seatCollapsed, seatMaxHeight, setKanbanSeatChoice } from "@/components/kanban/kanbanSeatStore";

import { FORK_SEAT_SHORT_WINDOW } from "./seat";

const dom = new Window({ url: "http://localhost/" });
const G = globalThis as Record<string, unknown>;
let hadWindow = false;
let savedWindow: unknown;
beforeAll(() => { hadWindow = "window" in G; savedWindow = G.window; G.window = dom; });
afterAll(() => { if (hadWindow) G.window = savedWindow; else delete G.window; });
beforeEach(() => { dom.localStorage.clear(); });

test("the short-window threshold is the fork's 900 and the seat store uses it", () => {
  expect(FORK_SEAT_SHORT_WINDOW).toBe(900);
  expect(SEAT_SHORT_WINDOW).toBe(900);
});

test("with no choice of its own a project starts collapsed under 900 px and expanded from 900", () => {
  for (const height of [806, 899]) expect(seatCollapsed({ collapsed: {} }, "p", height)).toBe(true);
  for (const height of [900, 1000]) expect(seatCollapsed({ collapsed: {} }, "p", height)).toBe(false);
});

test("a stored choice wins over the window height both ways", () => {
  expect(seatCollapsed({ collapsed: { p: false } }, "p", 806)).toBe(false);
  expect(seatCollapsed({ collapsed: { p: true } }, "p", 1000)).toBe(true);
  expect(seatCollapsed({ collapsed: { q: false } }, "p", 806)).toBe(true);
});

test("a stored choice is read and put back; undefined clears it and keeps the dragged height", () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 410, collapsed: { other: true }, placement: "top", heightV: SEAT_HEIGHT_VERSION }));
  expect(kanbanSeatChoice("p")).toBeUndefined();
  setKanbanSeatChoice("p", true);
  expect(kanbanSeatChoice("p")).toBe(true);
  setKanbanSeatChoice("p", false);
  expect(kanbanSeatChoice("p")).toBe(false);
  setKanbanSeatChoice("p", undefined);
  expect(kanbanSeatChoice("p")).toBeUndefined();
  const stored = JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}");
  expect("p" in stored.collapsed).toBe(false);
  expect(stored.collapsed.other).toBe(true);
  expect(stored.height).toBe(410);
  expect(stored.heightV).toBe(SEAT_HEIGHT_VERSION);
});

test("the dragged height limit and version are upstream's", () => {
  expect(SEAT_HEIGHT_VERSION).toBe(2);
  expect(seatMaxHeight(806)).toBe(Math.round(806 * 0.75));
  expect(clampSeatHeight(5_000, 806)).toBe(seatMaxHeight(806));
});

test("the fork's stylesheet sets the default height to 45dvh with a 340 px floor, after the board's", () => {
  const css = readFileSync(new URL("./seat.css", import.meta.url), "utf8");
  expect(/\.kb\s*\{\s*--seat-default-h:\s*max\(45dvh,\s*340px\);\s*\}/.test(css)).toBe(true);
  const globals = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
  const board = globals.indexOf('@import "../components/kanban/kanbanBoard.css";');
  const fork = globals.indexOf('@import "../fork/layout/seat.css";');
  expect(board).toBeGreaterThan(-1);
  expect(fork).toBeGreaterThan(board);
});

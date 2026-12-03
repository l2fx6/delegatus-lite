import { expect, test } from "bun:test";

import type { BoardFocusController, ShellNavigator } from "@/components/attention/focusHandoffBus";
import { BOARD_WAIT_MS } from "@/components/attention/navigate";

import { revealEntity, type RevealClock } from "./reveal";

function virtualClock() {
  let at = 0;
  const clock: RevealClock = { now: () => at, sleep: async (ms) => { at += ms; } };
  return { clock, elapsed: () => at };
}

interface Rig {
  opened: (string | null)[][];
  moves: { anchorKeys: readonly string[]; intent?: string }[];
  bus: { shell: () => ShellNavigator | null; board: () => BoardFocusController | null };
}

/** The board of `boardProject` appears after `appearsAt` virtual ms; its cards after `cardsAt`. */
function rig(clock: { elapsed: () => number }, options: { shellProject?: string | null; boardProject: string; appearsAt?: number; cardsAt?: number; keys: string[] }): Rig {
  const opened: (string | null)[][] = [];
  const moves: Rig["moves"] = [];
  const shell = { project: options.shellProject ?? null, openConversation: (project: string | null, path: string | null) => { opened.push([project, path]); } } as unknown as ShellNavigator;
  const board = {
    project: options.boardProject,
    index: {
      rectFor: (key: string) => (clock.elapsed() >= (options.cardsAt ?? 0) && options.keys.includes(key) ? { x: 0, y: 0, width: 1, height: 1 } : null),
      pulseSelectorFor: (key: string) => `[data-card="${key}"]`,
    },
    moveTo: (destination: { anchorKeys: readonly string[]; intent?: string }) => { moves.push(destination); return true; },
  } as unknown as BoardFocusController;
  return { opened, moves, bus: { shell: () => shell, board: () => (clock.elapsed() >= (options.appearsAt ?? 0) ? board : null) } };
}

test("a task on another project's board: the project opens without a record, then the card is framed and focused", async () => {
  const v = virtualClock();
  const r = rig(v, { shellProject: "-a", boardProject: "-b", appearsAt: 300, cardsAt: 500, keys: ["task::t1"] });
  const focused: string[] = [];
  const result = await revealEntity({ kind: "task", id: "t1" }, "-b", { bus: r.bus, clock: v.clock, current: () => true, focusCard: (selector) => { focused.push(selector); return true; } });
  expect(result).toBe("revealed");
  expect(r.opened).toEqual([["-b", null]]);
  expect(r.moves).toEqual([expect.objectContaining({ anchorKeys: ["task::t1"], intent: "show" })]);
  expect(focused).toEqual(['[data-card="task::t1"]']);
});

test("a pipeline is framed under its lane key, and a project already open is not reopened", async () => {
  const v = virtualClock();
  const r = rig(v, { shellProject: "-a", boardProject: "-a", keys: ["group::pipeline::p1"] });
  const result = await revealEntity({ kind: "pipeline", id: "p1" }, "-a", { bus: r.bus, clock: v.clock, current: () => true, focusCard: () => true });
  expect(result).toBe("revealed");
  expect(r.opened).toEqual([]);
  expect(r.moves[0]?.anchorKeys).toEqual(["group::pipeline::p1"]);
});

test("a card the board never places is missing, within the board's own wait", async () => {
  const v = virtualClock();
  const r = rig(v, { shellProject: "-a", boardProject: "-a", keys: [] });
  const result = await revealEntity({ kind: "task", id: "gone" }, "-a", { bus: r.bus, clock: v.clock, current: () => true });
  expect(result).toBe("missing");
  expect(r.moves).toEqual([]);
  expect(v.elapsed()).toBeLessThanOrEqual(BOARD_WAIT_MS);
});

test("a board that never publishes is missing, and a newer address cancels the wait", async () => {
  const never = virtualClock();
  const r = rig(never, { shellProject: "-a", boardProject: "-b", appearsAt: Number.MAX_SAFE_INTEGER, keys: ["task::t"] });
  expect(await revealEntity({ kind: "task", id: "t" }, "-b", { bus: r.bus, clock: never.clock, current: () => true })).toBe("missing");
  expect(never.elapsed()).toBeGreaterThanOrEqual(BOARD_WAIT_MS);
  const cancelled = virtualClock();
  const r2 = rig(cancelled, { shellProject: "-a", boardProject: "-b", appearsAt: 1_000, keys: ["task::t"] });
  expect(await revealEntity({ kind: "task", id: "t" }, "-b", { bus: r2.bus, clock: cancelled.clock, current: () => false })).toBe("cancelled");
  expect(r2.moves).toEqual([]);
});

test("with no shell to open the project the address is missing", async () => {
  const v = virtualClock();
  expect(await revealEntity({ kind: "task", id: "t" }, "-a", { bus: { shell: () => null, board: () => null }, clock: v.clock, current: () => true })).toBe("missing");
});

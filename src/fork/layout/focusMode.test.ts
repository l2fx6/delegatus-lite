import { afterEach, expect, test } from "bun:test";

import { configureFocusStorage, FOCUS_MODE_KEY, focusActive, focusStep, parseFocusRecord, readFocusRecord, writeFocusRecord, type FocusRecord, type FocusSnapshot } from "./focusMode";

afterEach(() => configureFocusStorage(undefined));

/* A tiny world: the rail, the panel and one project's seat choice. */
function world(start: Partial<FocusSnapshot> & { choice?: boolean } = {}) {
  const w = {
    railHidden: start.railHidden ?? false,
    panelOpen: start.panelOpen ?? true,
    choice: start.choice as boolean | undefined,
    seatHere: start.seat !== null,
    collapsedByHeight: false,
    record: null as FocusRecord | null,
    choiceOf(project: string) { return project === "p" ? w.choice : undefined; },
    snapshot(): FocusSnapshot {
      return { railHidden: w.railHidden, panelOpen: w.panelOpen, seat: w.seatHere ? { project: "p", choice: w.choice, collapsed: w.choice ?? w.collapsedByHeight } : null };
    },
    press() {
      const step = focusStep(w.record, w.snapshot(), w.choiceOf);
      w.record = step.record;
      if (step.rail !== undefined) w.railHidden = step.rail;
      if (step.panel !== undefined) w.panelOpen = step.panel;
      if (step.seat) w.choice = step.seat.choice;
      return step;
    },
    active() { return focusActive(w.record, w.snapshot(), w.choiceOf); },
  };
  return w;
}

test("entering hides the rail, closes the panel and collapses the seat; leaving puts all three back", () => {
  const w = world();
  w.press();
  expect(w).toMatchObject({ railHidden: true, panelOpen: false, choice: true });
  expect(w.active()).toBe(true);
  w.press();
  expect(w).toMatchObject({ railHidden: false, panelOpen: true });
  expect(w.record).toBeNull();
  expect(w.active()).toBe(false);
});

test("a project that followed the window height goes back to following it, not to `false`", () => {
  const w = world();
  w.press();
  expect(w.choice).toBe(true);
  w.press();
  expect(w.choice).toBeUndefined();
  expect("choice" in focusStep(null, world().snapshot(), () => undefined).seat!).toBe(true);
});

test("an earlier explicit choice is put back as it was", () => {
  const w = world({ choice: false });
  w.press();
  expect(w.choice).toBe(true);
  w.press();
  expect(w.choice).toBe(false);
});

test("what was already in the mode's state is left alone, and a press that changes nothing leaves no record", () => {
  const w = world({ railHidden: true, panelOpen: false, choice: true });
  const step = w.press();
  expect(step).toEqual({ record: null, rail: undefined, panel: undefined, seat: undefined });
  expect(w).toMatchObject({ railHidden: true, panelOpen: false, choice: true });
  w.press();
  expect(w).toMatchObject({ railHidden: true, panelOpen: false, choice: true });
});

test("a seat collapsed by a short window needs no stored choice, and leaving does not store one", () => {
  const w = world({ railHidden: true, panelOpen: false });
  w.collapsedByHeight = true;
  w.press();
  expect(w.choice).toBeUndefined();
  expect(w.record).toBeNull();
});

test("a rail the operator brought back by hand stays alone on leaving; the panel and the seat still return", () => {
  const w = world();
  w.press();
  w.railHidden = false;
  expect(w.active()).toBe(true);
  const step = w.press();
  expect(step.rail).toBeUndefined();
  expect(w).toMatchObject({ railHidden: false, panelOpen: true });
  expect(w.choice).toBeUndefined();
});

test("a panel or a seat brought back by hand is not touched either, and with nothing left the mode is over", () => {
  const w = world();
  w.press();
  w.panelOpen = true;
  w.choice = false;
  const step = focusStep(w.record, w.snapshot(), w.choiceOf);
  expect(step.seat).toBeUndefined();
  expect(step.panel).toBeUndefined();
  expect(step.rail).toBe(false);
  w.railHidden = false;
  expect(w.active()).toBe(false);
  const again = w.press();
  expect(again.record?.railHidden).toBe(false);
  expect(w).toMatchObject({ railHidden: true, panelOpen: false, choice: true });
});

test("after a project switch leaving still restores the project the mode was entered on", () => {
  const w = world();
  w.press();
  w.seatHere = false;
  const writes: Array<[string, boolean | undefined]> = [];
  const step = focusStep(w.record, w.snapshot(), w.choiceOf);
  if (step.seat) writes.push([step.seat.project, step.seat.choice]);
  expect(writes).toEqual([["p", undefined]]);
  expect(step.rail).toBe(false);
  expect(step.panel).toBe(true);
});

test("on the overview there is no seat and the mode moves the rail and the panel only", () => {
  const w = world({ seat: null });
  expect(w.snapshot().seat).toBeNull();
  const step = w.press();
  expect(step.seat).toBeUndefined();
  expect(step.record?.seat).toBeNull();
  expect(w).toMatchObject({ railHidden: true, panelOpen: false });
  const out = w.press();
  expect(out.seat).toBeUndefined();
  expect(w).toMatchObject({ railHidden: false, panelOpen: true });
});

test("a stored record reads back only when it is whole", () => {
  const record: FocusRecord = { v: 1, railHidden: false, panelOpen: true, seat: { project: "p", collapsed: false, choice: null } };
  expect(parseFocusRecord(JSON.stringify(record))).toEqual(record);
  expect(parseFocusRecord(JSON.stringify({ ...record, seat: null }))).toEqual({ ...record, seat: null });
  for (const bad of [null, "", "{", "[]", "7", JSON.stringify({ ...record, v: 2 }), JSON.stringify({ ...record, railHidden: "no" }), JSON.stringify({ ...record, seat: { project: 3, collapsed: true, choice: null } }), JSON.stringify({ ...record, seat: { project: "p", collapsed: true, choice: "x" } }), JSON.stringify({ v: 1, railHidden: true, panelOpen: true })]) {
    expect(parseFocusRecord(bad)).toBeNull();
  }
});

test("the record survives in storage under its key, and broken storage content reads as none", () => {
  const data = new Map<string, string>();
  configureFocusStorage({ getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); }, removeItem: (k) => { data.delete(k); } });
  const record: FocusRecord = { v: 1, railHidden: false, panelOpen: false, seat: null };
  writeFocusRecord(record);
  expect(JSON.parse(data.get(FOCUS_MODE_KEY) ?? "null")).toEqual(record);
  expect(readFocusRecord()).toEqual(record);
  data.set(FOCUS_MODE_KEY, "not json");
  expect(readFocusRecord()).toBeNull();
  writeFocusRecord(null);
  expect(data.has(FOCUS_MODE_KEY)).toBe(false);
});

test("without storage, or when a write is refused, the record lasts in memory for the page", () => {
  const record: FocusRecord = { v: 1, railHidden: true, panelOpen: false, seat: null };
  configureFocusStorage(null);
  writeFocusRecord(record);
  expect(readFocusRecord()).toEqual(record);
  writeFocusRecord(null);
  expect(readFocusRecord()).toBeNull();
  configureFocusStorage({ getItem: () => null, setItem: () => { throw new Error("quota"); }, removeItem: () => { throw new Error("quota"); } });
  writeFocusRecord(record);
  expect(readFocusRecord()).toEqual(record);
});

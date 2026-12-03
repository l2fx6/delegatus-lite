import { beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { OVERVIEW } from "@/components/projectModel";
import { currentFocusEntry } from "@/lib/navigation/focusHistory";

import { attachWindowBack, closesWindowOnTraversal, recordWindowOpen } from "./windowHistory";

let dom: Window;
beforeEach(() => {
  dom = new Window({ url: "http://localhost:3000/" });
  for (const [k, v] of Object.entries({ window: dom, document: dom.document, location: dom.location, history: dom.history })) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
});

const fileA = { conversationId: "conv-a", path: "/logs/a.jsonl" };
const fileB = { conversationId: "conv-b", path: "/logs/b.jsonl" };
const typed = (conversationId: string, path: string) => ({ llvFocus: { v: 1, conversationId, path, project: "-p" } });
const popstate = (state: unknown) => dom.dispatchEvent(new dom.PopStateEvent("popstate", { state: state as object }));

test("an agent opened from the board takes one typed step; opening the same agent again adds none", () => {
  const before = dom.history.length;
  recordWindowOpen(fileA, "-p");
  expect(dom.history.length).toBe(before + 1);
  const length = dom.history.length;
  recordWindowOpen(fileA, "-p");
  expect(dom.history.length).toBe(length);
  expect(currentFocusEntry()?.conversationId).toBe("conv-a");
});

test("a tab with no fragment names its board before the window's step, so Back lands on that board", () => {
  expect(dom.location.hash).toBe("");
  recordWindowOpen(fileA, "-p");
  expect(dom.location.hash).toBe("#c=conv-a");
  dom.history.back();
  expect(dom.location.hash).toBe("#p=-p");
  expect(currentFocusEntry()).toBeNull();
});

test("a tab already on a board's fragment takes exactly one step, and the overview keeps an empty one", () => {
  dom.history.replaceState(null, "", "#p=-p");
  const before = dom.history.length;
  recordWindowOpen(fileA, "-p");
  expect(dom.history.length).toBe(before + 1);
  const overview = new Window({ url: "http://localhost:3000/" });
  for (const [k, v] of Object.entries({ window: overview, document: overview.document, location: overview.location, history: overview.history })) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  recordWindowOpen(fileA, OVERVIEW);
  expect(overview.location.hash).toBe("#c=conv-a");
  expect(overview.history.length).toBe(2);
});

test("a second agent is a second step, and Back from it lands on the first agent's entry", () => {
  dom.history.replaceState(null, "", "#p=-p");
  recordWindowOpen(fileA, "-p");
  const length = dom.history.length;
  recordWindowOpen(fileB, "-p");
  expect(dom.history.length).toBe(length + 1);
  dom.history.back();
  expect(currentFocusEntry()?.conversationId).toBe("conv-a");
});

test("a traversal onto a board entry closes an open window; onto a typed entry it does not", () => {
  expect(closesWindowOnTraversal(null, true)).toBe(true);
  expect(closesWindowOnTraversal({}, true)).toBe(true);
  expect(closesWindowOnTraversal(null, false)).toBe(false);
  expect(closesWindowOnTraversal(typed("conv-a", "/logs/a.jsonl"), true)).toBe(false);
});

test("the listener closes the window once for a board entry, never for a typed one, and detaches", () => {
  let open = true;
  let closed = 0;
  const detach = attachWindowBack(() => open, () => { closed += 1; open = false; });
  popstate(typed("conv-a", "/logs/a.jsonl"));
  expect(closed).toBe(0);
  popstate(null);
  expect(closed).toBe(1);
  popstate(null);
  expect(closed).toBe(1);
  open = true;
  detach();
  popstate(null);
  expect(closed).toBe(1);
});

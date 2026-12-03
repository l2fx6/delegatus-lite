import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { BoardFocusController, ShellNavigator } from "@/components/attention/focusHandoffBus";
import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost/", width: 800, height: 600 });
installActEnv();
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, location: dom.location, history: dom.history, MutationObserver: dom.MutationObserver, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
};
const SAVED = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { SAVED.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: OVERRIDES[key] }); } });
afterAll(() => { for (const [key, descriptor] of SAVED) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });

const { EntityFragmentHost } = await import("./EntityFragmentHost");
type Props = Parameters<typeof EntityFragmentHost>[0];

let root: Root | null = null;
beforeEach(() => { dom.location.hash = ""; });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  dom.document.body.innerHTML = "";
});

function bus(project: string, keys: string[]) {
  const moves: string[][] = [];
  const opened: (string | null)[][] = [];
  const shell = { project, openConversation: (p: string | null, path: string | null) => { opened.push([p, path]); } } as unknown as ShellNavigator;
  const board = {
    project,
    index: { rectFor: (key: string) => (keys.includes(key) ? { x: 0, y: 0, width: 1, height: 1 } : null) },
    moveTo: (d: { anchorKeys: readonly string[] }) => { moves.push([...d.anchorKeys]); return true; },
  } as unknown as BoardFocusController;
  return { moves, opened, bus: { shell: () => shell, board: () => board } };
}

/* Virtual time: a sleep advances the clock and yields one macrotask, so the host's wait budgets run out in milliseconds of real time. */
let virtualNow = 0;
beforeEach(() => { virtualNow = 0; });
const clock = { now: () => virtualNow, sleep: (ms: number) => new Promise<void>((r) => setTimeout(() => { virtualNow += ms; r(); }, 1)) };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const waitFor = async (ready: () => boolean) => {
  for (let turn = 0; turn < 400 && !ready(); turn += 1) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
};
const go = async (hash: string) => { await act(async () => { dom.location.hash = hash; }); await settle(); };
const notice = () => dom.document.querySelector("[data-entity-fragment-notice]");

async function mount(props: Omit<Props, "clock">, withClock: Props["clock"] = clock) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(<EntityFragmentHost {...props} clock={withClock} />); });
  await settle();
}

test("a task link on load shows its card and writes no history entry of its own", async () => {
  const rig = bus("-p", ["task::t1"]);
  dom.history.replaceState(null, "", "#task=t1");
  const length = dom.history.length;
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [], bus: rig.bus });
  expect(rig.moves).toEqual([["task::t1"]]);
  expect(dom.history.length).toBe(length);
  expect(notice()).toBeNull();
});

test("a fragment edit opens the card; another address and back to it opens it again", async () => {
  const rig = bus("-p", ["task::t1", "group::pipeline::p1"]);
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [{ id: "p1", project: "-p" }], bus: rig.bus });
  await go("#pipeline=p1");
  expect(rig.moves).toEqual([["group::pipeline::p1"]]);
  await go("#task=t1");
  await go("#pipeline=p1");
  expect(rig.moves).toEqual([["group::pipeline::p1"], ["task::t1"], ["group::pipeline::p1"]]);
});

test("a card on another project selects that project quietly first", async () => {
  const rig = bus("-other", ["task::t1"]);
  const shellProject = { ...rig.bus.shell()!, project: "-here" } as ShellNavigator;
  const opened: (string | null)[][] = [];
  shellProject.openConversation = (p, path) => { opened.push([p, path]); };
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-other" }], pipelines: [], bus: { shell: () => shellProject, board: rig.bus.board } });
  await go("#task=t1");
  expect(opened).toEqual([["-other", null]]);
  expect(rig.moves).toEqual([["task::t1"]]);
});

test("an id the board does not hold is said so once the poll has loaded, and the notice can be dismissed", async () => {
  const rig = bus("-p", []);
  await mount({ loaded: false, tasks: [], pipelines: [], bus: rig.bus });
  await go("#task=ghost");
  expect(notice()).toBeNull();
  await act(async () => { root!.render(<EntityFragmentHost loaded tasks={[]} pipelines={[]} bus={rig.bus} clock={clock} />); });
  expect(notice()?.getAttribute("data-entity-fragment-notice")).toBe("task");
  await act(async () => { (dom.document.querySelector("[data-entity-fragment-dismiss]") as unknown as HTMLElement).click(); });
  expect(notice()).toBeNull();
  expect(rig.moves).toEqual([]);
});

test("a known card its board never places is said missing too", async () => {
  const rig = bus("-p", []);
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [], bus: rig.bus });
  await go("#task=t1");
  await waitFor(() => notice() !== null);
  expect(notice()).not.toBeNull();
});

test("fragments of other kinds are left alone", async () => {
  const rig = bus("-p", ["task::t1"]);
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [], bus: rig.bus });
  await go("#c=conv-1");
  await go("#p=-p");
  expect(rig.moves).toEqual([]);
  expect(notice()).toBeNull();
});

test("an address that cannot be opened does not stop the one before it opening again", async () => {
  const rig = bus("-p", ["task::t1"]);
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [], bus: rig.bus });
  await go("#task=t1");
  await go("#task=ghost");
  expect(notice()).not.toBeNull();
  await act(async () => { (dom.document.querySelector("[data-entity-fragment-dismiss]") as unknown as HTMLElement).click(); });
  await go("#task=t1");
  expect(rig.moves).toEqual([["task::t1"], ["task::t1"]]);
  expect(notice()).toBeNull();
  await go("#task=ghost");
  expect(notice()).not.toBeNull();
});

test("a reveal still waiting is dropped when the address moves on", async () => {
  const rig = bus("-p", []);
  let release: (() => void) | null = null;
  const gated = { now: () => virtualNow, sleep: () => new Promise<void>((resolve) => { release = () => { virtualNow += 50; resolve(); }; }) };
  await mount({ loaded: true, tasks: [{ id: "t1", project: "-p" }], pipelines: [], bus: rig.bus }, gated);
  await go("#task=t1");
  expect(release).not.toBeNull();
  const board = rig.bus.board() as unknown as { index: { rectFor: (key: string) => unknown } };
  board.index.rectFor = (key) => (key === "task::t1" ? { x: 0, y: 0, width: 1, height: 1 } : null);
  await go("#c=conversation-1");
  await act(async () => { release!(); });
  await settle();
  expect(rig.moves).toEqual([]);
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import type { BoardFocusController, ShellNavigator } from "@/components/attention/focusHandoffBus";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

const dom = new Window({ url: "http://localhost/", width: 1502, height: 806 });
installActEnv();
const fetched: string[] = [];
const buildStationCalls: string[] = [];
const BS_PROJECT = { id: "p1", name: "Sand Fall", slug: "sand-fall", description: null, framework: "unity", repoOwner: null, repoName: "sand-fall", defaultBranch: "main", isFavorite: false, _count: { members: 1, builds: 2 } };
const BS_PRESET = { id: "s1", name: "Nightly", description: null, isTemplate: false, settings: { platform: "android", branch: "dev" } };
const BS_BUILDS = [
  { id: "b2", projectId: "p1", buildNumber: 2, status: "running", platform: "android", branch: "dev", createdAt: "2027-01-15T07:59:00.000Z" },
  { id: "b1", projectId: "p1", buildNumber: 1, status: "success", platform: "ios", branch: "main", createdAt: "2027-01-15T06:00:00.000Z" },
];
let buildStationFailure: string | null = null;
const buildStationKeys: (string | null)[] = [];
let buildStationFetch: ((path: string) => Promise<Response> | null) | null = null;
function buildStationAnswer(path: string, method: string): { status: number; body: unknown } {
  if (buildStationFailure) return { status: 500, body: { error: buildStationFailure } };
  if (method === "POST" && path.endsWith("/presets/s1/trigger")) return { status: 200, body: { data: { ...BS_BUILDS[0], id: "b3", buildNumber: 3, status: "queued" } } };
  if (path === "/api/projects") return { status: 200, body: { data: [BS_PROJECT] } };
  if (path === "/api/builds") return { status: 200, body: { data: [BS_BUILDS[0]] } };
  if (path.startsWith("/api/projects/p1/builds")) return { status: 200, body: { data: BS_BUILDS } };
  if (path === "/api/projects/p1/presets") return { status: 200, body: { data: [BS_PRESET] } };
  return { status: 404, body: {} };
}
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  innerHeight: 806,
  fetch: (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetched.push(url);
    /* The page reaches BuildStation only through the Delegatus server's proxy, with its key in a header. */
    if (url.startsWith("/api/fork/buildstation/proxy/api/")) {
      const path = url.slice("/api/fork/buildstation/proxy".length);
      buildStationCalls.push(`${init?.method ?? "GET"} ${path}`);
      buildStationKeys.push(new Headers(init?.headers).get("x-buildstation-key"));
      const pending = buildStationFetch?.(path);
      if (pending) return pending;
      const answer = buildStationAnswer(path, init?.method ?? "GET");
      return Promise.resolve(Response.json(answer.body, { status: answer.status }));
    }
    if (url.endsWith("/api/keys")) return Promise.resolve(Response.json({ staging: false, owner: true, keys: [] }));
    if (url.includes("/api/memory/settings")) return Promise.resolve(Response.json({ enabled: true, reasons: [], keySource: "file", capUsd: 5, spentUsd: 0, month: "2026-10", counts: { decisions: 0, delivered: 0, prepared: 0, noCandidates: 0, noMatches: 0, skipped: 0, failed: 0 } }));
    if (url.includes("/api/memory/source")) return Promise.resolve(Response.json({ choice: null, phase: null }));
    if (url.includes("/api/operator/worker-limit")) return Promise.resolve(Response.json({ machine: { value: 8 }, project: { key: "repo-alpha", value: null, effective: 8, source: "machine" }, running: { here: 1, machine: 1 } }));
    return Promise.resolve(Response.json({}, { status: 404 }));
  },
  matchMedia: (q: string) => ({ matches: false, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const SAVED = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { SAVED.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: OVERRIDES[key] }); } });
afterAll(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  for (const [key, descriptor] of SAVED) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});

const { CommandPalette } = await import("./CommandPalette");
const { ForkKeysHost } = await import("../keys/ForkKeysHost");
const { useForkBoardActions } = await import("./boardActions");
const { PALETTE_EVENT } = await import("./events");
const { paletteClock } = await import("./waits");
const { BOARD_WAIT_MS } = await import("@/components/attention/navigate");
const { takeSearchSeed } = await import("./searchSeed");
const { useDecisionSurface, resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");
const { focusHandoffBus } = await import("@/components/attention/focusHandoffBus");
const { resetLocaleForTests, setLocale } = await import("@/lib/i18n");

const NOW = 1_800_000_000;
const body = () => dom.document.body as unknown as HTMLElement;
const palette = () => dom.document.querySelector("[data-fork-palette]") as HTMLElement | null;
const input = () => dom.document.querySelector("[data-palette-input]") as unknown as HTMLInputElement | null;
const options = () => [...dom.document.querySelectorAll("[role='option']")] as unknown as HTMLElement[];
const opener = () => dom.document.getElementById("opener") as unknown as HTMLElement;
const field = () => dom.document.getElementById("field") as unknown as HTMLElement;
const labels = () => options().map((row) => row.textContent ?? "");

function task(id: string, over: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project: "repo-alpha", status: "assigned", text: `Task ${id}`, placement: "unplaced",
    assignments: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
  } as BoardTask;
}
function file(name: string): FileEntry {
  return {
    path: `/fixture/${name}.jsonl`, conversationId: `conversation_${name}`, title: name, project: "repo-alpha", cwd: "/work/alpha",
    root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 5, size: 100, activity: "live", proc: "running",
    pid: 1, parent: null, model: null, pendingQuestion: null, waitingInput: null,
  } as FileEntry;
}

const calls: string[] = [];
let shellProject: string | null = "repo-alpha";
let tasks: BoardTask[] = [];
let files: FileEntry[] = [];
let needsYou: MobileAttentionEntry[] = [];
let railHidden = false;
const boardCalls: string[] = [];

function Board() {
  useForkBoardActions({ project: "repo-alpha", newTask: () => boardCalls.push("newTask"), newAgent: () => boardCalls.push("newAgent"), toggleSeat: () => boardCalls.push("seat") });
  return null;
}

let treeProject = "repo-alpha";
let surfaceProject: string | null = null;
const surfaced: string[] = [];
/* A seat panel: it draws a decision form with one answer only once the request reaches it. */
function SeatPanel({ project }: { project: string }) {
  const [review, setReview] = useState<string | null>(null);
  useDecisionSurface(project, true, (request) => { surfaced.push(`${request.project}:${request.reviewId}`); setReview(request.reviewId ?? null); });
  return review ? (
    <div data-decision-card="open" data-decision-review={review}>
      <fieldset data-prototype-question="q"><button id="first-answer" data-prototype-option="q:0" tabIndex={0}>A</button><button data-prototype-option="q:1" tabIndex={-1}>B</button></fieldset>
    </div>
  ) : null;
}

function Tree({ withPalette = true }: { withPalette?: boolean }) {
  return (
    <>
      <button id="opener">open</button>
      <textarea id="field" />
      <Board />
      {surfaceProject ? <SeatPanel project={surfaceProject} /> : null}
      <ForkKeysHost />
      {withPalette ? (
        <CommandPalette
          project={treeProject} loaded catalog={[]} names={{ "repo-alpha": "Alpha", "repo-beta": "Beta" }} order={["repo-alpha", "repo-beta"]} archived={new Set()}
          tasks={tasks} files={files} needsYou={needsYou} now={NOW} railHidden={railHidden} panelOpen={false}
          onOpenEntry={(entry) => calls.push(`entry:${entry.id}`)} onToggleRail={() => calls.push("rail")} onTogglePanel={() => calls.push("panel")} onOpenSearch={() => calls.push("search")}
        />
      ) : null}
    </>
  );
}

let root: Root | null = null;
let host: HTMLElement;
let releaseShell = () => {};
let releaseBoard = () => {};
const realClock = { now: paletteClock.now, sleep: paletteClock.sleep };

/* The palette's waits run on virtual time: a sleep advances it at once, so no test lasts as long as a wait budget. */
function useVirtualClock() {
  let virtual = 0;
  paletteClock.now = () => 1_000_000 + virtual;
  paletteClock.sleep = async (ms: number) => { virtual += ms; await Promise.resolve(); };
}

async function mount(withPalette = true) {
  host = dom.document.createElement("div") as unknown as HTMLElement;
  body().appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Tree withPalette={withPalette} />); });
}

beforeEach(async () => {
  resetLocaleForTests();
  buildStationFetch = null;
  body().replaceChildren();
  calls.length = 0; boardCalls.length = 0; fetched.length = 0;
  tasks = []; files = []; needsYou = []; railHidden = false; shellProject = "repo-alpha";
  surfaceProject = null; surfaced.length = 0; treeProject = "repo-alpha";
  const shell = {
    get project() { return shellProject; },
    openProject: (p: string) => { calls.push(`project:${p}`); shellProject = p; },
    openOverview: () => calls.push("overview"),
    openConversation: (p: string | null, path: string | null) => calls.push(`agent:${p}:${path}`),
  } as unknown as ShellNavigator;
  releaseShell = focusHandoffBus.setShell(shell);
  takeSearchSeed();
  useVirtualClock();
});
afterEach(async () => {
  dom.innerHeight = 806;
  await act(async () => { root?.unmount(); });
  root = null;
  releaseShell(); releaseBoard();
  releaseShell = () => {}; releaseBoard = () => {};
  resetDecisionSurfacesForTests();
  paletteClock.now = realClock.now; paletteClock.sleep = realClock.sleep;
});

async function press(target: EventTarget, init: ConstructorParameters<typeof dom.KeyboardEvent>[1]) {
  const event = new dom.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event as unknown as Event); });
  return event;
}
const tick = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function type(text: string) {
  const el = input()!;
  await act(async () => {
    /* react-dom may fall back to its focus/keydown polyfill for onChange when it was imported before any window existed. */
    el.focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    el.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "a", bubbles: true }) as unknown as Event);
  });
}
const open = async () => { await press(opener() as unknown as EventTarget, { key: "k", code: "KeyK" }); };
async function enter() { await press(input() as unknown as EventTarget, { key: "Enter" }); await tick(); }

test("K opens the palette from the page, on the Latin and the Ukrainian layout, and focuses the field", async () => {
  await mount();
  await press(opener() as unknown as EventTarget, { key: "k", code: "KeyK" });
  expect(palette()).not.toBeNull();
  expect(dom.document.activeElement as unknown).toBe(input());
  await press(input() as unknown as EventTarget, { key: "Escape" });
  expect(palette()).toBeNull();
  await press(opener() as unknown as EventTarget, { key: "л", code: "KeyK" });
  expect(palette()).not.toBeNull();
});

test("bare K is silent in a field, with Alt held, in a menu and over another dialog", async () => {
  await mount();
  await press(field() as unknown as EventTarget, { key: "k", code: "KeyK" });
  await press(opener() as unknown as EventTarget, { key: "k", code: "KeyK", altKey: true });
  expect(palette()).toBeNull();
  const menu = dom.document.createElement("div");
  menu.setAttribute("role", "menu");
  const item = dom.document.createElement("button");
  menu.appendChild(item);
  body().appendChild(menu as unknown as Node);
  await press(item as unknown as EventTarget, { key: "k", code: "KeyK" });
  expect(palette()).toBeNull();
  menu.remove();
  const dialog = dom.document.createElement("div");
  dialog.setAttribute("aria-modal", "true");
  body().appendChild(dialog as unknown as Node);
  await press(opener() as unknown as EventTarget, { key: "k", code: "KeyK" });
  expect(palette()).toBeNull();
});

test("Cmd+K and Ctrl+K open it from inside a text field and close it again", async () => {
  await mount();
  const meta = await press(field() as unknown as EventTarget, { key: "k", code: "KeyK", metaKey: true });
  expect(palette()).not.toBeNull();
  expect(meta.defaultPrevented).toBe(true);
  await press(input() as unknown as EventTarget, { key: "k", code: "KeyK", metaKey: true });
  expect(palette()).toBeNull();
  await press(field() as unknown as EventTarget, { key: "k", code: "KeyK", ctrlKey: true });
  expect(palette()).not.toBeNull();
  await press(input() as unknown as EventTarget, { key: "л", code: "KeyK", ctrlKey: true });
  expect(palette()).toBeNull();
});

test("Cmd+K does nothing while the message search is up, and a held key does not toggle twice", async () => {
  await mount();
  const search = dom.document.createElement("div");
  search.setAttribute("data-global-search", "");
  body().appendChild(search as unknown as Node);
  const event = await press(field() as unknown as EventTarget, { key: "k", code: "KeyK", metaKey: true });
  expect(palette()).toBeNull();
  expect(event.defaultPrevented).toBe(false);
  search.remove();
  await press(field() as unknown as EventTarget, { key: "k", code: "KeyK", metaKey: true });
  await press(input() as unknown as EventTarget, { key: "k", code: "KeyK", metaKey: true, repeat: true });
  expect(palette()).not.toBeNull();
});

test("typing filters in Ukrainian and English, arrows move, Home and End jump, Enter runs the active row", async () => {
  tasks = [task("1", { text: "Fix the login bug" }), task("2", { text: "Виправити вхід" })];
  await mount();
  await open();
  expect(options().length).toBeGreaterThan(5);
  await type("login");
  expect(labels().some((text) => text.includes("Fix the login bug"))).toBe(true);
  expect(labels().some((text) => text.includes("Виправити"))).toBe(false);
  await type("вхід");
  expect(labels().some((text) => text.includes("Виправити вхід"))).toBe(true);
  await type("");
  const first = input()!.getAttribute("aria-activedescendant");
  await press(input() as unknown as EventTarget, { key: "ArrowDown" });
  expect(input()!.getAttribute("aria-activedescendant")).not.toBe(first);
  await press(input() as unknown as EventTarget, { key: "End" });
  expect(options().at(-1)!.getAttribute("aria-selected")).toBe("true");
  await press(input() as unknown as EventTarget, { key: "Home" });
  expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
  await press(input() as unknown as EventTarget, { key: "ArrowUp" });
  expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
});

test("Escape closes only the palette, returns the focus to the opener and is not seen by the window", async () => {
  await mount();
  opener().focus();
  await open();
  const seen: string[] = [];
  const listener = (event: Event) => seen.push((event as KeyboardEvent).key);
  dom.window.addEventListener("keydown", listener as never);
  await press(input() as unknown as EventTarget, { key: "Escape" });
  dom.window.removeEventListener("keydown", listener as never);
  expect(palette()).toBeNull();
  expect(seen).toEqual([]);
  expect(dom.document.activeElement as unknown).toBe(opener());
});

test("Enter on a project opens it; on the overview, the overview", async () => {
  await mount();
  await open();
  await type("beta");
  await enter();
  expect(calls).toEqual(["project:repo-beta"]);
  expect(palette()).toBeNull();
  await open();
  await type("overview");
  await enter();
  expect(calls).toEqual(["project:repo-beta", "overview"]);
});

test("a click on a row runs it", async () => {
  await mount();
  await open();
  await type("beta");
  await act(async () => { options()[0]!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await tick();
  expect(calls).toEqual(["project:repo-beta"]);
});

test("an agent row opens its conversation", async () => {
  files = [file("research")];
  await mount();
  await open();
  await type("research");
  await enter();
  expect(calls).toEqual(["agent:repo-alpha:/fixture/research.jsonl"]);
});

test("a row that waits for you opens through the shell's own entry handler", async () => {
  needsYou = [{ kind: "update", id: "auto-update:1", decision: { id: "1", project: "repo-alpha" } } as unknown as MobileAttentionEntry];
  await mount();
  await open();
  expect(options()[0]!.getAttribute("data-palette-kind")).toBe("decision");
  await enter();
  expect(calls).toEqual(["entry:auto-update:1"]);
});

test("a task on another project opens that project, then frames the card and focuses it", async () => {
  tasks = [task("t9", { project: "repo-beta", text: "Ship the beta" })];
  const moves: string[] = [];
  const card = dom.document.createElement("button");
  card.setAttribute("data-card", "t9");
  await mount();
  releaseBoard = focusHandoffBus.setBoard({
    get project() { return shellProject ?? ""; },
    index: {
      rectFor: (key: string) => (shellProject === "repo-beta" && key === "task::t9" ? { x: 0, y: 0, w: 10, h: 10 } : null),
      pulseSelectorFor: () => "[data-card='t9']",
    },
    moveTo: (destination: { anchorKeys?: string[] }) => { moves.push(String(destination.anchorKeys)); body().appendChild(card as unknown as Node); return true; },
    restoreCamera: () => true,
  } as unknown as BoardFocusController);
  await open();
  await type("ship the beta");
  await enter();
  await tick();
  expect(calls).toEqual(["project:repo-beta"]);
  expect(moves).toEqual(["task::t9"]);
  expect(dom.document.activeElement as unknown).toBe(card);
});

test("a task the board does not show brings the palette back with a notice and the same query", async () => {
  tasks = [task("t1", { text: "Lost task" })];
  await mount();
  releaseBoard = focusHandoffBus.setBoard({ project: "repo-alpha", index: { rectFor: () => null }, moveTo: () => true, restoreCamera: () => true } as unknown as BoardFocusController);
  await open();
  await type("lost task");
  await enter();
  await tick();
  expect(palette()).not.toBeNull();
  expect(dom.document.querySelector("[role='alert']")).not.toBeNull();
  expect(input()!.value).toBe("lost task");
});

test("actions: the rail flips with the state and runs the shell's toggle; + Task, + Agent and the seat reach the board", async () => {
  await mount();
  await open();
  await type("rail");
  expect(labels()[0]).toContain("Hide the rail");
  await enter();
  expect(calls).toEqual(["rail"]);
  for (const [query, expected] of [["new task", "newTask"], ["new agent", "newAgent"], ["orchestrator seat", "seat"]] as const) {
    await open();
    await type(query);
    await enter();
    expect(boardCalls.at(-1)).toBe(expected);
  }
});

test("the language action switches the interface and tells the server", async () => {
  await mount();
  await open();
  await type("language");
  await enter();
  expect(fetched.some((url) => url.includes("/api/operator/settings"))).toBe(true);
  await act(async () => { setLocale("en"); });
});

test("the keys action opens the shortcut list, which names the palette keys", async () => {
  await mount();
  await open();
  await type("shortcuts");
  await enter();
  const help = dom.document.querySelector("[data-fork-keys-help]")!;
  expect(help).not.toBeNull();
  for (const id of ["palette.open", "go.overview", "go.project", "go.activity", "go.settings"]) expect(help.querySelector(`[data-fork-key-id="${id}"]`)).not.toBeNull();
});

test("the message search row hands the query over", async () => {
  await mount();
  await open();
  await type("heliotrope");
  expect(options().at(-1)!.textContent).toContain("heliotrope");
  await press(input() as unknown as EventTarget, { key: "End" });
  await enter();
  expect(calls).toEqual(["search"]);
  expect(takeSearchSeed()).toBe("heliotrope");
});

test("a settings row opens the settings in a dialog, over a hidden rail", async () => {
  railHidden = true;
  await mount();
  await open();
  await type("settings notifications");
  expect(options()[0]!.querySelector("span.truncate")!.textContent).toBe("Notifications on this device");
  expect(labels()[0]).toBe("SettingsNotifications on this device");
  await enter();
  await tick(200);
  expect(dom.document.querySelector("[data-fork-settings-dialog]")).not.toBeNull();
});

test("a long list is capped at fifty rows, the message search among them, and says how many more", async () => {
  tasks = Array.from({ length: 2000 }, (_, index) => task(String(index), { text: `Bulk item ${index}` }));
  await mount();
  await open();
  expect(options().length).toBeLessThanOrEqual(50);
  expect(options().at(-1)!.textContent).toContain("Search");
  expect(dom.document.querySelector("[data-palette-more]")).not.toBeNull();
  await type("bulk");
  expect(options().length).toBeLessThanOrEqual(50);
});

test("an empty query keeps every action and settings page whatever the number of tasks, and holds back only tasks", async () => {
  tasks = Array.from({ length: 2000 }, (_, index) => task(String(index), { text: `Bulk item ${index}` }));
  await mount();
  await open();
  const rows = options();
  const kinds = (kind: string) => rows.filter((row) => row.getAttribute("data-palette-kind") === kind).length;
  expect(kinds("task")).toBe(8);
  expect(kinds("action")).toBeGreaterThanOrEqual(9);
  expect(kinds("setting")).toBeGreaterThanOrEqual(8);
  expect(rows.some((row) => row.getAttribute("data-palette-id") === "setting:enter")).toBe(true);
  expect(dom.document.querySelector("[data-palette-more]")!.textContent).toContain("1992");
});

test("the settings mode names its list once: no kind chip on the rows, a placeholder for pages", async () => {
  await mount();
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "s", code: "KeyS" });
  expect(input()!.getAttribute("placeholder")).toBe("Find a settings page…");
  expect(dom.document.querySelectorAll("[data-palette-mode]")).toHaveLength(1);
  expect(options().length).toBeGreaterThan(5);
  expect(options().some((row) => row.querySelector("span.rounded-full"))).toBe(false);
});

test("nothing found says so, and the search row stays", async () => {
  await mount();
  await open();
  await type("qqqzzzxxx");
  expect(dom.document.querySelector("[data-palette-notice='empty']")!.textContent).toContain("qqqzzzxxx");
  expect(options()).toHaveLength(1);
});

test("the palette follows the interface language", async () => {
  await mount();
  await act(async () => { setLocale("uk"); });
  await open();
  expect(input()!.getAttribute("placeholder")).toContain("Перейти");
  expect(palette()!.getAttribute("aria-label")).toBe("Палітра команд");
});

test("G then O, 1, S go to the overview, the first project and the settings; G then A announces Activity", async () => {
  await mount(false);
  const seen: string[] = [];
  const record = (event: Event) => seen.push(JSON.stringify((event as CustomEvent).detail));
  dom.window.addEventListener(PALETTE_EVENT, record as never);
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  const second = await press(body() as unknown as EventTarget, { key: "o", code: "KeyO" });
  expect(second.defaultPrevented).toBe(true);
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "1", code: "Digit1" });
  await press(body() as unknown as EventTarget, { key: "п", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "і", code: "KeyS" });
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "a", code: "KeyA" });
  dom.window.removeEventListener(PALETTE_EVENT, record as never);
  expect(seen).toEqual([
    '{"action":"go","to":{"kind":"overview"}}',
    '{"action":"go","to":{"kind":"project","index":0}}',
    '{"action":"open","mode":"settings"}',
    '{"action":"go","to":{"kind":"activity"}}',
  ]);
});

test("the sequence keys reach the shell: G 1 opens project one, G O the overview, G S the settings mode", async () => {
  await mount();
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "2", code: "Digit2" });
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "o", code: "KeyO" });
  expect(calls).toEqual(["project:repo-beta", "overview"]);
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "s", code: "KeyS" });
  expect(dom.document.querySelector("[data-palette-mode='settings']")).not.toBeNull();
  expect(options().slice(0, -1).every((row) => row.getAttribute("data-palette-kind") === "setting")).toBe(true);
});

test("a pause after G disarms it, and another key after G is not swallowed", async () => {
  await mount(false);
  const seen: string[] = [];
  const record = (event: Event) => seen.push(JSON.stringify((event as CustomEvent).detail));
  dom.window.addEventListener(PALETTE_EVENT, record as never);
  const real = Date.now;
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  const base = real();
  Date.now = () => base + 1600;
  try {
    const late = await press(body() as unknown as EventTarget, { key: "o", code: "KeyO" });
    expect(late.defaultPrevented).toBe(false);
  } finally {
    Date.now = real;
  }
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  const seenKeys: string[] = [];
  const listener = (event: Event) => seenKeys.push((event as KeyboardEvent).key);
  dom.window.addEventListener("keydown", listener as never);
  const other = await press(body() as unknown as EventTarget, { key: "x", code: "KeyX" });
  dom.window.removeEventListener("keydown", listener as never);
  dom.window.removeEventListener(PALETTE_EVENT, record as never);
  expect(other.defaultPrevented).toBe(false);
  expect(seenKeys).toEqual(["x"]);
  expect(seen).toEqual([]);
});

test("a modifier pressed between G and the letter keeps the sequence alive; a field cancels it", async () => {
  await mount(false);
  const seen: string[] = [];
  const record = (event: Event) => seen.push(JSON.stringify((event as CustomEvent).detail));
  dom.window.addEventListener(PALETTE_EVENT, record as never);
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "Shift", code: "ShiftLeft", shiftKey: true });
  await press(body() as unknown as EventTarget, { key: "o", code: "KeyO" });
  expect(seen).toHaveLength(1);
  await press(body() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(field() as unknown as EventTarget, { key: "o", code: "KeyO" });
  dom.window.removeEventListener(PALETTE_EVENT, record as never);
  expect(seen).toHaveLength(1);
});

test("G is silent in a field", async () => {
  await mount(false);
  const seen: string[] = [];
  const record = () => seen.push("event");
  dom.window.addEventListener(PALETTE_EVENT, record as never);
  await press(field() as unknown as EventTarget, { key: "g", code: "KeyG" });
  await press(body() as unknown as EventTarget, { key: "o", code: "KeyO" });
  dom.window.removeEventListener(PALETTE_EVENT, record as never);
  expect(seen).toEqual([]);
});

function decision(project: string, id: string, createdAt: string): MobileAttentionEntry {
  const notice = { id: `prototype:${id}`, project, taskId: null, reviewId: id, title: id, createdAt, target: { kind: "seat-decision", project, reviewId: id } };
  return { kind: "prototype", id: notice.id, notice } as unknown as MobileAttentionEntry;
}

test("P toggles the needs-you panel, on the Latin and the Ukrainian layout, and is silent in a field", async () => {
  await mount();
  await press(opener() as unknown as EventTarget, { key: "p", code: "KeyP" });
  await press(opener() as unknown as EventTarget, { key: "з", code: "KeyP" });
  expect(calls).toEqual(["panel", "panel"]);
  await press(field() as unknown as EventTarget, { key: "p", code: "KeyP" });
  expect(calls).toEqual(["panel", "panel"]);
});

test("A opens the oldest decision of the project and puts the focus on its first answer", async () => {
  surfaceProject = "repo-alpha";
  needsYou = [decision("repo-alpha", "pr_new", "2026-10-12T10:00:00Z"), decision("repo-beta", "pr_other", "2026-10-01T10:00:00Z"), decision("repo-alpha", "pr_old", "2026-10-10T10:00:00Z")];
  await mount();
  await press(opener() as unknown as EventTarget, { key: "a", code: "KeyA" });
  await tick();
  expect(surfaced).toEqual(["repo-alpha:pr_old"]);
  expect(dom.document.activeElement as unknown).toBe(dom.document.getElementById("first-answer"));
});

test("A on the overview opens the oldest decision of any project", async () => {
  surfaceProject = "repo-beta";
  treeProject = "__overview__";
  needsYou = [decision("repo-alpha", "pr_new", "2026-10-12T10:00:00Z"), decision("repo-beta", "pr_old", "2026-10-01T10:00:00Z")];
  await mount();
  await press(opener() as unknown as EventTarget, { key: "ф", code: "KeyA" });
  await tick();
  expect(surfaced).toEqual(["repo-beta:pr_old"]);
  expect(dom.document.activeElement as unknown).toBe(dom.document.getElementById("first-answer"));
});

test("the palette row opens the oldest decision of any project and the focus survives the palette closing", async () => {
  surfaceProject = "repo-beta";
  treeProject = "__overview__";
  needsYou = [decision("repo-alpha", "pr_new", "2026-10-12T10:00:00Z"), decision("repo-beta", "pr_old", "2026-10-01T10:00:00Z")];
  await mount();
  /* The run starts from a frame callback outside act: the wait must give React a task to draw the form in. */
  let virtual = 0;
  paletteClock.now = () => 1_000_000 + virtual;
  paletteClock.sleep = async (ms: number) => { virtual += ms; await new Promise((r) => setTimeout(r, 0)); };
  await open();
  await type("найстаріше");
  expect(labels().some((row) => row.includes("Відкрити найстаріше рішення"))).toBe(true);
  await enter();
  await tick();
  expect(palette()).toBeNull();
  expect(surfaced).toEqual(["repo-beta:pr_old"]);
  expect(dom.document.activeElement as unknown).toBe(dom.document.getElementById("first-answer"));
});

test("A with no decision waiting does nothing", async () => {
  surfaceProject = "repo-alpha";
  needsYou = [decision("repo-beta", "pr_other", "2026-10-01T10:00:00Z")];
  await mount();
  const event = await press(opener() as unknown as EventTarget, { key: "a", code: "KeyA" });
  await tick();
  expect(event.defaultPrevented).toBe(true);
  expect(surfaced).toEqual([]);
});

test("a form that never appears ends the wait on the budget", async () => {
  needsYou = [decision("repo-alpha", "pr_old", "2026-10-10T10:00:00Z")];
  await mount();
  /* The form turns up only after the budget: a wait that ran past it would find the form and focus it. */
  let virtual = 0;
  let late: HTMLElement | null = null;
  paletteClock.now = () => 1_000_000 + virtual;
  paletteClock.sleep = async (ms: number) => {
    virtual += ms;
    if (virtual > BOARD_WAIT_MS && !late) {
      late = dom.document.createElement("div") as unknown as HTMLElement;
      late.setAttribute("data-decision-card", "open");
      late.setAttribute("data-decision-review", "pr_old");
      late.innerHTML = '<fieldset data-prototype-question="q"><button id="first-answer" data-prototype-option="q:0" tabindex="0">A</button></fieldset>';
      body().appendChild(late);
    }
    await Promise.resolve();
  };
  await press(opener() as unknown as EventTarget, { key: "a", code: "KeyA" });
  await tick();
  expect(late).toBeNull();
  expect(virtual).toBeLessThanOrEqual(BOARD_WAIT_MS + 50);
  expect(dom.document.activeElement as unknown).not.toBe(dom.document.getElementById("first-answer"));
});

/* Focus mode: the rail and the panel are real state here, the seat's choice is the real store. */
const { OVERVIEW } = await import("@/components/projectModel");
const { kanbanSeatChoice, setKanbanSeatChoice } = await import("@/components/kanban/kanbanSeatStore");
const { FOCUS_MODE_KEY } = await import("../layout/focusMode");
const seatNow = { rail: false, panel: false };

function FocusTree({ project, panelStart }: { project: string; panelStart: boolean }) {
  const [rail, setRail] = useState(false);
  const [panel, setPanel] = useState(panelStart);
  useEffect(() => { seatNow.rail = rail; seatNow.panel = panel; }, [rail, panel]);
  return (
    <>
      <button id="opener">open</button>
      <Board />
      <ForkKeysHost />
      <CommandPalette
        project={project} loaded catalog={[]} names={{ "repo-alpha": "Alpha", "repo-beta": "Beta" }} order={["repo-alpha", "repo-beta"]} archived={new Set()}
        tasks={[]} files={[]} needsYou={[]} now={NOW} railHidden={rail} panelOpen={panel}
        onOpenEntry={() => {}} onToggleRail={() => setRail((v) => !v)} onTogglePanel={() => setPanel((v) => !v)} onOpenSearch={() => {}}
      />
    </>
  );
}
async function mountFocus(project: string, panelStart = true) {
  dom.localStorage.clear();
  host = dom.document.createElement("div") as unknown as HTMLElement;
  body().appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<FocusTree project={project} panelStart={panelStart} />); });
}
const backslash = () => press(opener() as unknown as EventTarget, { key: "\\", code: "Backslash" });

test("\\ twice hides the rail and the panel and collapses the seat, then puts back exactly what it changed", async () => {
  dom.innerHeight = 1_000;
  await mountFocus("repo-alpha");
  expect(seatNow).toEqual({ rail: false, panel: true });
  expect(kanbanSeatChoice("repo-alpha")).toBeUndefined();
  await backslash();
  expect(seatNow).toEqual({ rail: true, panel: false });
  expect(kanbanSeatChoice("repo-alpha")).toBe(true);
  expect(dom.localStorage.getItem(FOCUS_MODE_KEY)).not.toBeNull();
  await backslash();
  expect(seatNow).toEqual({ rail: false, panel: true });
  expect(kanbanSeatChoice("repo-alpha")).toBeUndefined();
  expect(dom.localStorage.getItem(FOCUS_MODE_KEY)).toBeNull();
});

test("a seat that the short window already collapses is left alone: no choice is stored and none is cleared", async () => {
  expect(dom.innerHeight).toBe(806);
  await mountFocus("repo-alpha");
  await backslash();
  expect(seatNow).toEqual({ rail: true, panel: false });
  expect(kanbanSeatChoice("repo-alpha")).toBeUndefined();
  await backslash();
  expect(seatNow).toEqual({ rail: false, panel: true });
  expect(kanbanSeatChoice("repo-alpha")).toBeUndefined();
});

test("an explicit seat choice from before the mode comes back, and a rail shown by hand stays shown", async () => {
  await mountFocus("repo-alpha");
  setKanbanSeatChoice("repo-alpha", false);
  await backslash();
  expect(kanbanSeatChoice("repo-alpha")).toBe(true);
  await open();
  await type("rail");
  await enter();
  expect(seatNow.rail).toBe(false);
  await backslash();
  expect(seatNow).toEqual({ rail: false, panel: true });
  expect(kanbanSeatChoice("repo-alpha")).toBe(false);
});

test("on the overview the mode moves the rail and the panel and leaves every seat alone", async () => {
  await mountFocus(OVERVIEW, false);
  setKanbanSeatChoice("repo-alpha", false);
  await backslash();
  expect(seatNow).toEqual({ rail: true, panel: false });
  expect(kanbanSeatChoice("repo-alpha")).toBe(false);
  await backslash();
  expect(seatNow).toEqual({ rail: false, panel: false });
  expect(kanbanSeatChoice("repo-alpha")).toBe(false);
});

test("the palette row reads Focus mode, then Leave focus mode, with \\ as its hint, in both languages, and runs the same toggle", async () => {
  await mountFocus("repo-alpha");
  await open();
  await type("focus");
  expect(labels()[0]).toContain("Focus mode");
  expect(labels()[0]).not.toContain("Leave");
  expect(labels()[0]).toContain("\\");
  await enter();
  expect(seatNow).toEqual({ rail: true, panel: false });
  await open();
  await type("focus");
  expect(labels()[0]).toContain("Leave focus mode");
  await enter();
  expect(seatNow).toEqual({ rail: false, panel: true });
  setLocale("uk");
  await open();
  await type("фокус");
  expect(labels()[0]).toContain("Режим фокусу");
  expect(labels()[0]).toContain("\\");
  await enter();
  await open();
  await type("фокус");
  expect(labels()[0]).toContain("Вийти з режиму фокусу");
  await act(async () => { setLocale("en"); });
});

const { registerBuildStation } = await import("../buildstation/bootstrap");
let unregisterBuildStation = registerBuildStation();
afterAll(() => unregisterBuildStation());

const BS_KEY = "fork-buildstation-api-key";
const bsRow = () => dom.document.querySelector('[data-palette-id="action:page:buildstation"]') as unknown as HTMLElement | null;
const notices = () => [...dom.document.querySelectorAll("[data-palette-notice]")].map((el) => el.textContent ?? "");
const clickRow = (el: HTMLElement) => act(async () => { el.click(); await new Promise((r) => setTimeout(r, 0)); });
const key = (name: string) => press(input() as unknown as EventTarget, { key: name });

async function withBuildStationKey(run: () => Promise<void>) {
  dom.localStorage.setItem(BS_KEY, "rk_test");
  buildStationCalls.length = 0;
  buildStationKeys.length = 0;
  buildStationFailure = null;
  try { await run(); } finally { dom.localStorage.removeItem(BS_KEY); buildStationFailure = null; }
}

test("the BuildStation action is offered only when an API key is configured", async () => {
  await mount();
  await open();
  await type("buildstation");
  expect(bsRow()).toBeNull();
  await press(input() as unknown as EventTarget, { key: "Escape" });
  await withBuildStationKey(async () => {
    await open();
    await type("buildstation");
    expect(bsRow()).not.toBeNull();
    await type("збірки");
    expect(bsRow()).not.toBeNull();
  });
});

test("the BuildStation page walks from the projects into one project's presets and builds, and Backspace walks back", async () => {
  await mount();
  await withBuildStationKey(async () => {
    await open();
    await type("buildstation");
    await clickRow(bsRow()!);
    await tick();
    expect(dom.document.querySelector('[data-palette-mode="page:buildstation"]')).not.toBeNull();
    expect(input()!.getAttribute("placeholder")).toBe("Find a BuildStation project…");
    expect(labels()).toEqual(["Sand Fall" + "sand-fall"]);
    expect(buildStationCalls).toEqual(["GET /api/projects"]);

    await key("Enter");
    await tick();
    expect(dom.document.querySelector("[data-palette-chip]")?.textContent).toBe("Sand Fall");
    expect(labels()).toEqual([
      "Trigger build: Nightlyandroid · dev",
      "#2 Runningandroid · dev · 1m ago",
      "#1 Successios · main · 2h ago",
    ]);
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(buildStationCalls).toContain("GET /api/projects/p1/presets");
    expect(buildStationCalls).toContain("GET /api/projects/p1/builds?limit=20");

    await type("ios");
    expect(labels()).toEqual(["#1 Successios · main · 2h ago"]);
    await key("Enter");
    expect(palette()).not.toBeNull();
    expect(buildStationCalls.some((call) => call.startsWith("POST"))).toBe(false);

    await type("");
    await key("Backspace");
    expect(dom.document.querySelector("[data-palette-chip]")).toBeNull();
    expect(labels()).toEqual(["Sand Fall" + "sand-fall"]);
    await key("Backspace");
    expect(dom.document.querySelector('[data-palette-mode="page:buildstation"]')).toBeNull();
    expect(labels().length).toBeGreaterThan(5);
  });
});

test("choosing a preset starts its build and says so in a toast", async () => {
  await mount();
  const toastHost = dom.document.createElement("div");
  body().appendChild(toastHost as unknown as Node);
  const toastRoot = createRoot(toastHost as unknown as HTMLElement);
  const { TaskToastHost } = await import("@/components/tasks/taskToast");
  await act(async () => { toastRoot.render(<TaskToastHost />); });
  await withBuildStationKey(async () => {
    await open();
    await type("buildstation");
    await clickRow(bsRow()!);
    await tick();
    await key("Enter");
    await tick();
    await key("Enter");
    await tick(50);
    expect(palette()).toBeNull();
    expect(buildStationCalls.filter((call) => call.startsWith("POST"))).toEqual(["POST /api/projects/p1/presets/s1/trigger"]);
    expect(new Set(buildStationKeys)).toEqual(new Set(["rk_test"]));
    expect(body().textContent).toContain("Build #3 started: Nightly");
  });
  await act(async () => { toastRoot.unmount(); });
});

test("a BuildStation answer that fails is said on the page, with the rows it could not fill left out", async () => {
  await mount();
  await withBuildStationKey(async () => {
    buildStationFailure = "denied";
    await open();
    await type("buildstation");
    await clickRow(bsRow()!);
    await tick();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("Could not load from BuildStation");
    expect(options()).toHaveLength(0);
    await key("Enter");
    await key("End");
    expect(palette()).not.toBeNull();
    expect(input()!.hasAttribute("aria-activedescendant")).toBe(false);
  });
});


test("an optional page registered after the palette opens appears immediately and is removed on disposal", async () => {
  unregisterBuildStation();
  await mount();
  await withBuildStationKey(async () => {
    await open();
    await type("buildstation");
    expect(bsRow()).toBeNull();
    await act(async () => { unregisterBuildStation = registerBuildStation(); });
    expect(bsRow()).not.toBeNull();
    await act(async () => { unregisterBuildStation(); });
    expect(bsRow()).toBeNull();
  });
  unregisterBuildStation = registerBuildStation();
});


const { saveApiKey, clearApiKey } = await import("../buildstation/client");
async function changeBuildStationKey(source: "same-tab" | "storage", value: string | null) {
  await act(async () => {
    if (source === "same-tab") {
      if (value === null) clearApiKey(); else saveApiKey(value);
    } else {
      if (value === null) dom.localStorage.removeItem(BS_KEY); else dom.localStorage.setItem(BS_KEY, value);
      dom.dispatchEvent(new dom.StorageEvent("storage", { key: BS_KEY }));
    }
  });
}
async function openBuildStationProject() {
  await open();
  await type("buildstation");
  await clickRow(bsRow()!);
  await tick();
  await key("Enter");
  await tick();
}

for (const source of ["same-tab", "storage"] as const) {
  test(`${source} key removal hides the entry immediately, and saving restores it without typing`, async () => {
    await mount();
    await withBuildStationKey(async () => {
      await open();
      await type("buildstation");
      expect(bsRow()).not.toBeNull();
      await changeBuildStationKey(source, null);
      expect(bsRow()).toBeNull();
      await changeBuildStationKey(source, "replacement");
      expect(bsRow()).not.toBeNull();
    });
  });

  test(`${source} key removal revokes an open project's rows and chips`, async () => {
    await mount();
    await withBuildStationKey(async () => {
      await openBuildStationProject();
      expect(labels().some(label => label.includes("Nightly"))).toBe(true);
      await changeBuildStationKey(source, null);
      expect(dom.document.querySelector('[data-palette-mode="page:buildstation"]')).toBeNull();
      expect(dom.document.querySelector("[data-palette-chip]")).toBeNull();
      expect(dom.document.querySelector('[data-palette-id^="bs:"]')).toBeNull();
      expect(bsRow()).toBeNull();
      await changeBuildStationKey(source, "replacement");
      await type("buildstation");
      await clickRow(bsRow()!);
      await tick();
      expect(labels()).toEqual(["Sand Fallsand-fall"]);
    });
  });

  for (const oldOutcome of ["success", "error"] as const) {
    test(`${source} key replacement resets the project and drops pending ${oldOutcome} answers from the old key`, async () => {
      await mount();
      await withBuildStationKey(async () => {
        const pending: ((response: Response) => void)[] = [];
        buildStationFetch = path => path.includes("/p1/") ? new Promise(resolve => pending.push(resolve)) : null;
        await openBuildStationProject();
        expect(pending).toHaveLength(2);
        expect(notices()).toHaveLength(2);
        let resolveProjects!: (response: Response) => void;
        buildStationFetch = path => path === "/api/projects" ? new Promise(resolve => { resolveProjects = resolve; }) : null;
        await changeBuildStationKey(source, "replacement");
        expect(dom.document.querySelector("[data-palette-chip]")).toBeNull();
        expect(options()).toHaveLength(0);
        expect(notices()).toEqual(["Still loading — more will appear"]);
        await act(async () => {
          for (const resolve of pending) resolve(oldOutcome === "success" ? Response.json({ data: BS_BUILDS }) : Response.json({ error: "Old key denied" }, { status: 403 }));
        });
        expect(options()).toHaveLength(0);
        expect(notices()).toEqual(["Still loading — more will appear"]);
        await act(async () => { resolveProjects(Response.json({ data: [{ ...BS_PROJECT, id: "p2", name: "Replacement project" }] })); });
        expect(labels()).toEqual(["Replacement projectsand-fall"]);
      });
    });
  }
}

for (const source of ["same-tab", "storage"] as const) {
  for (const level of ["projects", "project"] as const) {
    test(`${source} removal invalidates pending ${level} responses even after another key is saved`, async () => {
      await mount();
      await withBuildStationKey(async () => {
        const pending: ((response: Response) => void)[] = [];
        buildStationFetch = path => (level === "projects" ? path === "/api/projects" : path.includes("/p1/"))
          ? new Promise(resolve => pending.push(resolve)) : null;
        await open();
        await type("buildstation");
        await clickRow(bsRow()!);
        if (level === "project") { await tick(); await key("Enter"); }
        expect(pending).toHaveLength(level === "projects" ? 1 : 2);
        await changeBuildStationKey(source, null);
        expect(dom.document.querySelector('[data-palette-id^="bs:"]')).toBeNull();
        buildStationFetch = null;
        await changeBuildStationKey(source, "replacement");
        await type("buildstation");
        await clickRow(bsRow()!);
        await tick();
        expect(labels()).toEqual(["Sand Fallsand-fall"]);
        await act(async () => { for (const resolve of pending) resolve(Response.json({ data: [] })); });
        expect(labels()).toEqual(["Sand Fallsand-fall"]);
        expect(notices()).toEqual([]);
      });
    });
  }
}

test("the generic page availability subscription updates entries and revokes an open page, then disposes", async () => {
  const { registerPalettePage } = await import("./pages");
  let available = true;
  const listeners = new Set<() => void>();
  const dispose = registerPalettePage({
    id: "fixture", title: () => "Fixture page", keywords: [], available: () => available,
    subscribeAvailability: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    enter: () => () => {}, subscribe: () => () => {}, getSnapshot: () => null,
    render: () => ({ items: [], notices: [], chips: [], placeholder: "Fixture", legend: "Fixture", scope: "" }),
    back: () => false, choose: () => "none", execute: () => {},
  });
  try {
    await mount(); await open(); await type("Fixture page");
    const entry = () => dom.document.querySelector('[data-palette-id="action:page:fixture"]') as unknown as HTMLElement | null;
    expect(entry()).not.toBeNull(); expect(listeners.size).toBe(1);
    await act(async () => { available = false; for (const listener of listeners) listener(); });
    expect(entry()).toBeNull();
    await act(async () => { available = true; for (const listener of listeners) listener(); });
    await clickRow(entry()!);
    expect(dom.document.querySelector('[data-palette-mode="page:fixture"]')).not.toBeNull();
    await act(async () => { available = false; for (const listener of listeners) listener(); });
    expect(dom.document.querySelector('[data-palette-mode="page:fixture"]')).toBeNull();
    await act(async () => { dispose(); });
    expect(listeners.size).toBe(0);
  } finally { dispose(); }
});

test("a floating toast stack leaves whole palette rows and the footer above its top edge", async () => {
  tasks = Array.from({ length: 30 }, (_, i) => task(`t${i}`));
  await mount(); await open(); await type("task"); await tick();
  const list = dom.document.querySelector<InstanceType<typeof dom.HTMLElement>>("[data-palette-list]")!;
  expect(list.style.height).toBe("504px");
  const toast = dom.document.createElement("div");
  toast.setAttribute("data-task-toasts", "");
  const card = dom.document.createElement("div");
  card.getBoundingClientRect = () => new dom.DOMRect(300, 400, 200, 40);
  toast.appendChild(card); body().appendChild(toast as unknown as Node);
  await tick();
  expect(list.style.height).toBe("216px");
  toast.remove(); await tick();
  expect(list.style.height).toBe("504px");
});

for (const source of ["same-tab", "storage"] as const) {
  test(`${source} replacement immediately removes the previous key's loaded preset and build rows`, async () => {
    await mount();
    await withBuildStationKey(async () => {
      await openBuildStationProject();
      expect(labels().some(label => label.includes("Nightly"))).toBe(true);
      let resolveProjects!: (response: Response) => void;
      buildStationFetch = path => path === "/api/projects" ? new Promise(resolve => { resolveProjects = resolve; }) : null;
      await changeBuildStationKey(source, "replacement");
      expect(dom.document.querySelector('[data-palette-id^="bs:preset:"]')).toBeNull();
      expect(dom.document.querySelector('[data-palette-id^="bs:build:"]')).toBeNull();
      expect(dom.document.querySelector("[data-palette-chip]")).toBeNull();
      await act(async () => { resolveProjects(Response.json({ data: [{ ...BS_PROJECT, name: "New key project" }] })); });
      expect(labels()).toEqual(["New key projectsand-fall"]);
    });
  });
}

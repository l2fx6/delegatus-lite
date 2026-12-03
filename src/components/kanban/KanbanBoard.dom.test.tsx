import type { BoardColumnKey } from "@/fork/board/boardColumns";
import { afterEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

import { KanbanBoard, kanbanColumnTracks, kanbanLayoutMode, kanbanLayoutModeBeside, type KanbanBoardProps } from "./KanbanBoard";
import type { TaskMutationPorts } from "./useTaskMutations";
import { parsePinned } from "./kanbanWideStore";
import { DWELL_MS } from "./useColumnDwell";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";
import { timelineStorageKey } from "./boardTimelineStore";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* The board rendered by React against invented tasks and scripted task ports.
   No route, no store, no state directory is touched. */

const dom = new Window({ url: "http://localhost/" });
// These interaction tests commit synchronously; animation timing has its own suite.
Object.defineProperty(dom.HTMLElement.prototype, "animate", { configurable: true, writable: true, value: undefined });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function task(id: string, status: TaskStatus, text: string, extra: Partial<BoardTask> & { revision?: string } = {}): BoardTask {
  return {
    id,
    project: "fixture",
    text,
    status,
    ...(status === "done" ? { doneAt: new Date(1_800_000_000 * 1000).toISOString() } : {}),
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-09-14T10:00:00.000Z",
    updatedAt: "2026-09-14T10:00:00.000Z",
    revision: REV(1),
    ...extra,
  } as BoardTask;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function mount(tasks: BoardTask[], ports: TaskMutationPorts, extra: Partial<KanbanBoardProps> = {}, wrap: (node: React.ReactElement) => React.ReactElement = (node) => node) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (next: BoardTask[]) => flushSync(() => root.render(wrap(
    <KanbanBoard
      project="fixture"
      groups={[]}
      manual={[]}
      files={[]}
      flows={[]}
      pipelines={[]}
      tasks={[]}
      allTasks={next}
      drafts={[]}
      now={1_800_000_000}
      loaded
      catalogFailures={0}
      selection={new Set()}
      onOpenConversations={() => {}}
      seatRefs={null}
      mutationPorts={ports}
      barTrail={testTrail}
      {...extra}
    />,
  )));
  render(tasks);
  return { host, render };
}

const columnOf = (host: HTMLElement, id: string) => host.querySelector(`.card[data-id="task:${id}"]`)?.closest<HTMLElement>(".column")?.dataset.status ?? null;
const receiptTexts = (host: HTMLElement) => [...host.querySelectorAll("[data-kanban-receipt] .msg")].map((node) => node.textContent);
/* The project's ⋯, as far as the board needs one: the control the Hidden tray opens under, and the board's own rows of it. */
const testTrail: NonNullable<React.ComponentProps<typeof KanbanBoard>["barTrail"]> = (_accountsInMenu, extra) => (
  <span><button type="button" data-bar-more="" />{extra.menuRows(() => {})}</span>
);
/* How many things Hidden counts: the count on its row of ⋯, or none when the row is not drawn. */
const hiddenCount = (host: HTMLElement) => host.querySelector("[data-bar-more-hidden]")?.lastElementChild?.textContent ?? null;
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
};

test.each(["completed", "needs_decision"] as const)("Timeline expands resumed work from a %s stage and keeps its completed bar", async state => {
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const { staleWorkingFixture } = await import("@/lib/agent/spawnProjection.fixture");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "timeline-mount-"));
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  try {
    const now = 1_800_000_000, stamp = (ago: number) => new Date((now - ago) * 1000).toISOString();
    const file = { ...staleWorkingFixture(directory, now * 1000).live, project: "fixture" };
    const owner = task("resumed", "assigned", "Resume the build");
    const role = { roleId: "builder" as const };
    const resolved = resolvePipelineRole({ role, engine: "codex", model: null, effort: "high", access: "read-write" }, "run", pipelineRoleLookup);
    if (!resolved.role) throw new Error(resolved.error);
    const lane = buildPipeline({ id: "resumed-lane", task: owner.text, project: "fixture", taskIds: [owner.id], repoDir: "/fixture",
      srcPath: null, srcConversationId: null, now: stamp(3600), stages: [{ id: "build", kind: "run", next: null, prompt: "Build", role, effectiveRole: resolved.role }] });
    lane.state = state;
    lane.cursor = state === "completed" ? null : { stageId: "build", state: "running", input: null, activatedBy: null };
    lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: resolved.role, launchId: null, conversationId: file.conversationId!, sessionId: null,
      agentPath: file.path, paneId: null, flowId: null, startedAt: stamp(1800), completedAt: stamp(600), input: null, output: null, activatedBy: null, verdict: null, error: null });
    const { host } = mount([owner], { patch: async () => { throw new Error("unexpected write"); }, read: async () => null, changed: () => {} }, { files: [file], pipelines: [lane], barTrail: undefined });
    click(host.querySelector("[data-board-timeline-toggle]"));
    expect(host.querySelector('[data-timeline-task="resumed"]')?.getAttribute("data-expanded")).toBe("1");
    expect(host.querySelectorAll('[data-live="1"] [data-timeline-bar]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-live="0"] [data-timeline-bar]')).toHaveLength(1);
    expect(host.querySelectorAll('[data-timeline-strip]')).toHaveLength(2);
  } finally { dom.localStorage.removeItem(timelineStorageKey("fixture")); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the layout mode follows the board's own width, tabbed from 640 px up to 767 px", () => {
  expect(kanbanLayoutMode(640)).toBe("tabs");
  expect(kanbanLayoutMode(767)).toBe("tabs");
  expect(kanbanLayoutMode(768)).toBe("scroll");
  expect(kanbanLayoutMode(1185)).toBe("scroll");
  expect(kanbanLayoutMode(1186)).toBe("narrow");
  expect(kanbanLayoutMode(1192)).toBe("narrow");
  expect(kanbanLayoutMode(1399)).toBe("narrow");
  expect(kanbanLayoutMode(1400)).toBe("wide");
});

test("remote agents stay on their own project while a different board loads or fails", async () => {
  const first = `repo-${"a".repeat(32)}`;
  const second = `repo-${"b".repeat(32)}`;
  const row = (project: string) => ({ k: `a:${(project === first ? "1" : "2").repeat(16)}`, p: project, t: "claude agent", e: "claude", m: "model", st: "working", at: Date.now(), peer: "Machine B", asOf: Date.now(), stale: false });
  const originalFetch = globalThis.fetch;
  let failSecond: (() => void) | undefined;
  globalThis.fetch = (async (input) => {
    const project = new URL(String(input), "http://localhost").searchParams.get("project");
    if (project === first) return Response.json({ agents: [row(first), row(second)] });
    if (project === second) return new Promise<Response>((resolve) => { failSecond = () => resolve(new Response(null, { status: 503 })); });
    throw new Error(`Unexpected agent request for ${project}`);
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (project: string) => flushSync(() => root.render(
    <KanbanBoard project={project} groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[]} drafts={[]}
      now={1_800_000_000} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}}
      seatRefs={null} mutationPorts={NO_PORTS} />,
  ));
  try {
    render(first);
    await tick();
    expect(host.querySelectorAll("[data-remote-agent]")).toHaveLength(1);
    render("dir-local");
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
    render(first);
    expect(host.querySelectorAll("[data-remote-agent]")).toHaveLength(1);
    render(second);
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
    expect(failSecond).toBeDefined();
    failSecond!();
    await tick();
    expect(host.querySelectorAll("[data-remote-agents]")).toHaveLength(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a seat docked at the side never costs the columns: what it leaves scrolls instead of folding into tabs (#1841)", () => {
  /* 1280 window: 1032 px of board, a 380 px seat leaves 652. */
  expect(kanbanLayoutModeBeside(1032, 380)).toBe("scroll");
  expect(kanbanLayoutModeBeside(1192, 380)).toBe("scroll");
  expect(kanbanLayoutModeBeside(1880, 380)).toBe("wide");
  expect(kanbanLayoutModeBeside(1032, 0)).toBe("scroll");
  /* A board already too narrow for columns stays tabbed. */
  expect(kanbanLayoutModeBeside(700, 380)).toBe("tabs");
  expect(kanbanLayoutModeBeside(700, 0)).toBe("tabs");
});

test("four columns hold every task; an empty task taken off the board is counted, never dropped", () => {
  const { host } = mount([
    task("a", "inbox", "Write the release notes"),
    task("b", "assigned", "Repair old links"),
    task("c", "done", "Merge the approved queue adapter"),
    task("d", "done", "An old empty task", { board: "hidden" }),
  ], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  expect([...host.querySelectorAll(".column")].map((column) => (column as HTMLElement).dataset.status)).toEqual(["inbox", "assigned", "ready", "done"]);
  expect(columnOf(host, "a")).toBe("inbox");
  expect(columnOf(host, "b")).toBe("assigned");
  expect(columnOf(host, "c")).toBe("done");
  expect(columnOf(host, "d")).toBeNull();
  expect(hiddenCount(host)).toBe("1");
  expect(host.querySelector(".column[data-status=ready] .empty")?.textContent).toContain("Nothing to merge");
});

test("choosing a status moves the card at once, writes it with the guard, and offers Undo", async () => {
  const patches: unknown[] = [];
  let answer!: (value: Awaited<ReturnType<TaskMutationPorts["patch"]>>) => void;
  const ports: TaskMutationPorts = {
    patch: (id, body) => {
      patches.push({ id, body });
      return new Promise((resolve) => { answer = resolve; });
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Write the release notes")], ports);
  /* The column names the status; the card's ⋯ opens with the columns to move to first. */
  click(host.querySelector('.card[data-id="task:a"] [data-menu]'));
  expect(host.querySelector(".menu [data-cm-shown]")?.firstElementChild?.querySelector("[data-cm-segments]")?.getAttribute("aria-label")).toBe("Move to");
  const done = [...host.querySelectorAll('.menu [role="menuitemradio"]')].find((item) => item.textContent?.includes("Done"));
  click(done);
  expect(columnOf(host, "a")).toBe("done");
  expect(host.querySelector('.card[data-id="task:a"]')?.getAttribute("data-pending")).toBe("1");
  expect(receiptTexts(host)).toContain("Moved «Write the release notes» to Done");
  await tick();
  /* Focus follows the card into its new column, on the card itself. */
  expect(document.activeElement?.closest(".column")?.getAttribute("data-status")).toBe("done");
  expect(document.activeElement?.getAttribute("data-id")).toBe("task:a");
  expect(patches).toEqual([{ id: "a", body: { status: "done", expectedProject: "fixture", expectedRevision: REV(1) } }]);
  answer({ ok: true, task: task("a", "done", "Write the release notes", { revision: REV(2) }) });
  await tick();
  expect(columnOf(host, "a")).toBe("done");
  expect(host.querySelector('.card[data-id="task:a"]')?.getAttribute("data-pending")).toBe("0");
  expect([...host.querySelectorAll("[data-kanban-receipt] .act")].map((node) => node.textContent)).toContain("Undo");
});

test("a column names its cards' status, so a card draws no status pill; S opens the status menu from the card's ⋯ (#2148)", async () => {
  const patches: unknown[] = [];
  const ports: TaskMutationPorts = {
    patch: async (id, body) => {
      patches.push({ id, body });
      return { ok: true, task: task("a", "done", "Repair old links", { revision: REV(2) }) };
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "assigned", "Repair old links"), task("b", "done", "Merge the queue adapter")], ports);
  expect(host.querySelectorAll(".card .pill")).toHaveLength(0);
  /* The status is still said: by the column, and in the card's own name. */
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  expect(card.getAttribute("aria-label")).toContain("In Progress");

  card.focus();
  flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event));
  const menu = host.querySelector<HTMLElement>(".menu");
  expect(menu?.getAttribute("aria-label")).toBe("Status of «Repair old links»");
  expect([...menu!.querySelectorAll('[role="menuitemradio"]')].map((item) => item.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
  click([...menu!.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent?.includes("Done")));
  expect(columnOf(host, "a")).toBe("done");
  await tick();
  expect(patches).toEqual([{ id: "a", body: { status: "done", expectedProject: "fixture", expectedRevision: REV(1) } }]);
  expect(document.activeElement?.getAttribute("data-id")).toBe("task:a");
});

test("a refused write returns the card to its column with an error receipt and Retry", async () => {
  const ports: TaskMutationPorts = {
    patch: async () => ({ ok: false, status: 500, error: "disk full" }),
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "assigned", "Repair old links")], ports);
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  card.focus();
  flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "]", bubbles: true }) as unknown as Event));
  expect(columnOf(host, "a")).toBe("done");
  await tick();
  await tick();
  expect(columnOf(host, "a")).toBe("assigned");
  expect(receiptTexts(host)).toContain("Couldn't save the status of «Repair old links»: disk full");
  expect(receiptTexts(host)).not.toContain("Moved «Repair old links» to Done");
  expect([...host.querySelectorAll("[data-kanban-receipt].error .act")].map((node) => node.textContent)).toEqual(["Retry"]);
});

test("a status changed elsewhere puts the card where the server has it and offers Move anyway", async () => {
  const ports: TaskMutationPorts = {
    patch: async () => ({ ok: false, status: 409, error: "expectedRevision is stale" }),
    read: async () => task("a", "blocked", "Repair old links", { revision: REV(5) }),
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Repair old links")], ports);
  click(host.querySelector('.card[data-id="task:a"] [data-menu]'));
  click([...host.querySelectorAll('.menu [role="menuitemradio"]')].find((item) => item.textContent?.includes("In Progress")));
  await tick();
  await tick();
  expect(columnOf(host, "a")).toBe("assigned");
  expect(receiptTexts(host)).toContain("«Repair old links» was changed elsewhere to In Progress");
  expect([...host.querySelectorAll("[data-kanban-receipt] .act")].map((node) => node.textContent)).toContain("Move anyway");
});

test("find narrows each column and says how many of how many it shows", () => {
  const { host } = mount([
    task("a", "inbox", "Write the release notes"),
    task("b", "inbox", "Repair old links"),
  ], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  const input = host.querySelector<HTMLInputElement>("[data-kanban-search]")!;
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, "links");
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event);
  });
  expect(host.querySelector(".column[data-status=inbox] .col-head .n")?.textContent).toBe("1 of 2");
  expect(columnOf(host, "a")).toBeNull();
  expect(columnOf(host, "b")).toBe("inbox");
});

test("/ inside the board finds a task and never reaches the Viewer's global search; outside the board it is left alone", () => {
  const { host } = mount([task("a", "inbox", "Write the release notes")], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  let globalSearch = 0;
  const viewerListener = (event: Event) => { if ((event as KeyboardEvent).key === "/") globalSearch += 1; };
  window.addEventListener("keydown", viewerListener);
  try {
    const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
    card.focus();
    flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "/", bubbles: true }) as unknown as Event));
    expect(document.activeElement?.hasAttribute("data-kanban-search")).toBe(true);
    expect(globalSearch).toBe(0);
    (document.activeElement as HTMLElement).blur();
    const outside = new dom.KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    document.body.dispatchEvent(outside as unknown as Event);
    expect(globalSearch).toBe(1);
    expect(outside.defaultPrevented).toBe(false);
  } finally {
    window.removeEventListener("keydown", viewerListener);
  }
});

test("the board's keys work on the Ukrainian layout: . finds a task, ї moves the card on", async () => {
  const { host } = mount([task("a", "assigned", "Repair old links")], { patch: async () => ({ ok: true, task: task("a", "done", "Repair old links", { revision: REV(2) }) }), read: async () => null, changed: () => {} });
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  card.focus();
  flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ї", code: "BracketRight", bubbles: true }) as unknown as Event));
  expect(columnOf(host, "a")).toBe("done");
  await tick();
  const moved = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  moved.focus();
  flushSync(() => moved.dispatchEvent(new dom.KeyboardEvent("keydown", { key: ".", code: "Slash", bubbles: true }) as unknown as Event));
  expect(document.activeElement?.hasAttribute("data-kanban-search")).toBe(true);
});

test("/ from a button inside a dialog on the board leaves the board's find field alone", () => {
  const { host } = mount([task("a", "inbox", "Write the release notes")], { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} });
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const button = document.createElement("button");
  dialog.appendChild(button);
  host.appendChild(dialog);
  button.focus();
  const event = new dom.KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
  flushSync(() => button.dispatchEvent(event as unknown as Event));
  expect(document.activeElement).toBe(button);
  expect(document.activeElement?.hasAttribute("data-kanban-search")).toBe(false);
  expect(event.defaultPrevented).toBe(false);
});

test("U undoes the last edit after its receipt has closed (#1856)", async () => {
  const patches: unknown[] = [];
  const ports: TaskMutationPorts = {
    patch: async (id, body) => {
      patches.push({ id, body });
      return { ok: true, task: task(id, (body as { status: TaskStatus }).status, "Write the release notes", { revision: REV(patches.length + 1) }) };
    },
    read: async () => null,
    changed: () => {},
  };
  const { host } = mount([task("a", "inbox", "Write the release notes")], ports);
  const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
  card.focus();
  flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "]", bubbles: true }) as unknown as Event));
  await tick();
  expect(columnOf(host, "a")).toBe("assigned");
  /* The receipt is closed by hand: the edit stays in the board's history. */
  click([...host.querySelectorAll("[data-kanban-receipt] .close")].at(-1));
  expect(host.querySelector("[data-kanban-receipt]")).toBeNull();
  flushSync(() => document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "u", bubbles: true }) as unknown as Event));
  await tick();
  expect(patches).toEqual([
    { id: "a", body: { status: "assigned", expectedProject: "fixture", expectedRevision: REV(1) } },
    { id: "a", body: { status: "inbox", restoreHold: null, expectedProject: "fixture", expectedRevision: REV(2) } },
  ]);
  expect(columnOf(host, "a")).toBe("inbox");
  expect(receiptTexts(host)).toEqual(["«Write the release notes» is back in Inbox"]);
});

/* ── #1841: a column can take the wide share; `O` folds the seat ─────────── */

const NO_PORTS: TaskMutationPorts = { patch: async () => ({ ok: false, status: 500, error: "unused" }), read: async () => null, changed: () => {} };
const column = (host: HTMLElement, status: BoardColumnKey) => host.querySelector<HTMLElement>(`.column[data-status="${status}"]`)!;
const widthButton = (host: HTMLElement, status: BoardColumnKey) => host.querySelector<HTMLElement>(`[data-col-width="${status}"]`);
const wideColumns = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.column[data-wide="1"]')].map((node) => node.dataset.status);

/* happy-dom lays nothing out; the board is given a 1440 px desktop so it
   takes its four-column grid instead of tabs. */
function atBoardWidth<T>(width: number, run: () => T): T {
  const prototype = dom.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
  const original = prototype.getBoundingClientRect;
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    const board = this.classList?.contains("kb");
    return { x: 0, y: 0, top: 0, left: 0, bottom: 900, right: board ? width : 0, width: board ? width : 0, height: 900, toJSON() {} } as DOMRect;
  };
  try { return run(); } finally { prototype.getBoundingClientRect = original; }
}
const atDesktopWidth = <T,>(run: () => T): T => atBoardWidth(1440, run);

test("a shelf takes the wide share, one at a time, and gives it back when work resumes in Assigned unless pinned", () => atDesktopWidth(() => {
  localStorage.clear();
  const tasks = [task("a", "assigned", "Repair old links"), task("d", "done", "Merge the approved queue adapter"), task("b", "blocked", "Waiting on a review")];
  const { host } = mount(tasks, NO_PORTS);
  /* Assigned already is the wide one: no button draws on it. */
  expect(widthButton(host, "assigned")).toBeNull();
  expect(wideColumns(host)).toEqual(["assigned"]);
  expect(widthButton(host, "done")?.getAttribute("aria-label")).toBe("Widen Done");

  click(widthButton(host, "done"));
  expect(wideColumns(host)).toEqual(["done"]);
  expect(column(host, "done").className).toContain("wide");
  expect(column(host, "assigned").className).toContain("shelf");
  expect(host.querySelector<HTMLElement>("[data-board]")!.style.getPropertyValue("--c-done")).toContain("1fr");
  expect(widthButton(host, "done")?.getAttribute("aria-label")).toBe("Back to narrow");
  expect(widthButton(host, "assigned")?.getAttribute("data-col-width-action")).toBe("widen");

  /* Widening another narrows the previous one. */
  click(widthButton(host, "ready"));
  expect(wideColumns(host)).toEqual(["ready"]);

  /* Reading inside the wide column keeps it wide; a focus on a card in Assigned gives the space back. */
  flushSync(() => host.querySelector<HTMLElement>('.column[data-status="ready"] .col-body')!.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
  expect(wideColumns(host)).toEqual(["ready"]);
  flushSync(() => host.querySelector<HTMLElement>('.card[data-id="task:a"]')!.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
  expect(wideColumns(host)).toEqual(["assigned"]);

  /* Pinned, it stays wide through work in Assigned and across a remount. */
  click(widthButton(host, "done"));
  const pin = () => host.querySelector<HTMLElement>('[data-col-pin="done"]');
  expect(pin()?.getAttribute("aria-pressed")).toBe("false");
  click(pin());
  expect(pin()?.getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem("llv:kanban-wide:v1")).toBe("done");
  flushSync(() => {
    const card = host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
    card.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", buttons: 1 }) as unknown as Event);
    card.dispatchEvent(new dom.PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse", buttons: 0 }) as unknown as Event);
  });
  expect(wideColumns(host)).toEqual(["done"]);
  // Complete the pointer gesture before remounting; a held pointer suppresses later clicks.
  flushSync(() => document.dispatchEvent(new dom.PointerEvent("pointerup", { bubbles: true }) as unknown as Event));

  const again = mount(tasks, NO_PORTS);
  expect(wideColumns(again.host)).toEqual(["done"]);

  /* Back to narrow unpins. */
  click(widthButton(again.host, "done"));
  expect(localStorage.getItem("llv:kanban-wide:v1")).toBeNull();
  expect(wideColumns(again.host)).toEqual(["assigned"]);
  localStorage.clear();
}));

test("the mouse resting in a narrow column widens it after the dwell, with the cue on the way; a menu or a pin holds it", () => atDesktopWidth(() => {
  localStorage.clear();
  jest.useFakeTimers();
  try {
    const tasks = [task("a", "assigned", "Repair old links"), task("d", "done", "Merge the approved queue adapter"), task("b", "blocked", "Waiting on a review")];
    const { host } = mount(tasks, NO_PORTS);
    const rest = (status: BoardColumnKey, x: number) => flushSync(() => column(host, status).querySelector(".col-body")!.dispatchEvent(new dom.PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: 300, pointerType: "mouse" }) as unknown as Event));
    const wait = (ms: number) => flushSync(() => jest.advanceTimersByTime(ms));

    /* The wide column never counts. */
    rest("assigned", 500);
    wait(DWELL_MS * 2);
    expect(column(host, "assigned").hasAttribute("data-dwell")).toBe(false);
    expect(wideColumns(host)).toEqual(["assigned"]);

    rest("done", 1200);
    wait(DWELL_MS / 2);
    expect(column(host, "done").hasAttribute("data-dwell")).toBe(true);
    wait(DWELL_MS / 2);
    expect(wideColumns(host)).toEqual(["done"]);
    expect(column(host, "done").hasAttribute("data-dwell")).toBe(false);
    /* Exactly the Widen button's result: not pinned, and the button now narrows. */
    expect(localStorage.getItem("llv:kanban-wide:v1")).toBeNull();
    expect(widthButton(host, "done")?.getAttribute("data-col-width-action")).toBe("narrow");

    /* A column menu open over the board: Blocked stays narrow under the resting pointer. */
    click(host.querySelector('[data-colmenu="inbox"]'));
    expect(host.querySelector(".menu")).toBeTruthy();
    rest("ready", 900);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    flushSync(() => document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
    expect(host.querySelector(".menu")).toBeNull();

    /* A reader composer's menu (model, mic, account) portals to the body, outside
       the board's own menu state: Blocked still stays narrow while it is open. */
    const composerMenu = document.createElement("div");
    composerMenu.setAttribute("role", "menu");
    composerMenu.setAttribute("data-runtime-popover", "");
    document.body.appendChild(composerMenu);
    rest("ready", 940);
    wait(DWELL_MS / 2);
    expect(column(host, "ready").hasAttribute("data-dwell")).toBe(false);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    composerMenu.remove();

    /* Pinned, the wide shelf keeps its share against any dwell. */
    click(host.querySelector('[data-col-pin="done"]'));
    rest("ready", 910);
    wait(DWELL_MS / 2);
    expect(column(host, "ready").hasAttribute("data-dwell")).toBe(false);
    wait(DWELL_MS * 2);
    expect(wideColumns(host)).toEqual(["done"]);
    expect(localStorage.getItem("llv:kanban-wide:v1")).toBe("done");
  } finally {
    jest.advanceTimersByTime(50);
    jest.useRealTimers();
    localStorage.clear();
  }
}));

test("the Overview keeps its fixed shares: no width control and no read of a project's pin", () => atDesktopWidth(() => {
  localStorage.clear();
  localStorage.setItem("llv:kanban-wide:v1", "ready");
  const tasks = [task("a", "assigned", "Repair old links"), task("b", "blocked", "Waiting on a review")];
  const { host } = mount(tasks, NO_PORTS, { project: "__overview__", overview: { names: { fixture: "fixture" }, onOpenProject: () => {}, keep: () => true } });
  expect(host.querySelector("[data-board]")?.getAttribute("data-mode")).toBe("wide");
  expect(host.querySelector("[data-col-width], [data-col-pin]")).toBeNull();
  expect(host.querySelector('.column[data-wide]')).toBeNull();
  /* Its shelves keep the 264 px cap a project board gave up on large screens. */
  expect(host.querySelector<HTMLElement>("[data-board]")!.style.getPropertyValue("--c-ready")).toBe("minmax(232px, var(--shelf-w))");
  /* The project board still reads the pin. */
  const project = mount(tasks, NO_PORTS);
  expect(wideColumns(project.host)).toEqual(["ready"]);
  localStorage.clear();
}));

/* The board's own column template, as the board writes it in each mode. The
   balanced shelf track is `--shelf-balanced`, a third of 35 % of Assigned's
   old width on top of 264 px; the browser driver measures what it resolves to. */
const tracks = (host: HTMLElement) => {
  const style = host.querySelector<HTMLElement>("[data-board]")!.style;
  return Object.fromEntries(STATUSES.map((status) => [status, style.getPropertyValue(`--c-${status}`)]));
};
const STATUSES: BoardColumnKey[] = ["inbox", "assigned", "ready", "done"];
const BALANCED = "minmax(232px, var(--shelf-balanced))";
const CAPPED = "minmax(232px, var(--shelf-w))";
const WORK = "minmax(var(--work-min), 1fr)";

test("on a large screen a project board balances its columns; narrow, scroll, tabs and the Overview keep theirs", () => {
  localStorage.clear();
  /* Every column holds a card: an empty one folds to a strip. */
  const tasks = [task("i", "inbox", "Sort the intake"), task("a", "assigned", "Repair old links"), task("b", "blocked", "Waiting on a review"), task("d", "done", "Ship the adapter")];
  const overview = { project: "__overview__", overview: { names: { fixture: "fixture" }, onOpenProject: () => {}, keep: () => true } };
  const at = (width: number, extra: Partial<KanbanBoardProps> = {}) => atBoardWidth(width, () => {
    const { host } = mount(tasks, NO_PORTS, extra);
    return { mode: host.querySelector("[data-board]")?.getAttribute("data-mode"), tracks: tracks(host), host };
  });

  for (const width of [1440, 1920, 2560]) {
    const wide = at(width);
    expect(wide.mode).toBe("wide");
    expect(wide.tracks).toEqual({ inbox: BALANCED, assigned: WORK, ready: BALANCED, done: BALANCED });
    /* The Overview keeps the capped shelves it had. */
    const cross = at(width, overview);
    expect(cross.mode).toBe("wide");
    expect(cross.tracks).toEqual({ inbox: CAPPED, assigned: WORK, ready: CAPPED, done: CAPPED });
  }
  /* 1186–1399: 196 px shelves, a 264 px Ready To Merge and a 440 px floor, on a project board and the Overview alike. */
  for (const extra of [{}, overview]) {
    const narrow = at(1300, extra);
    expect(narrow.mode).toBe("narrow");
    expect(narrow.tracks).toEqual({ inbox: "196px", assigned: "minmax(440px, 1fr)", ready: "264px", done: "196px" });
  }
  /* The scroller and the tabs are flex rows: no grid tracks at all. */
  for (const [width, mode] of [[1000, "scroll"], [700, "tabs"]] as const) {
    const flex = at(width);
    expect(flex.mode).toBe(mode);
    expect(flex.tracks).toEqual({ inbox: "", assigned: "", ready: "", done: "" });
  }

  /* The wide share (#1841) swaps onto the widened shelf, and Assigned takes a balanced shelf's track. */
  atBoardWidth(1920, () => {
    const { host } = mount(tasks, NO_PORTS);
    click(widthButton(host, "done"));
    expect(tracks(host)).toEqual({ inbox: BALANCED, assigned: BALANCED, ready: BALANCED, done: WORK });
  });
  localStorage.clear();
});

test("the column template function holds the reading width and the wide share in every grid mode", () => {
  const none = new Set<BoardColumnKey>();
  const reading = new Set<BoardColumnKey>(["ready"]);
  expect(kanbanColumnTracks("scroll", { overview: false, wide: null, reading })).toBeNull();
  expect(kanbanColumnTracks("tabs", { overview: false, wide: "done", reading: none })).toBeNull();
  /* Reading: at least 420–460 px, never narrower than a balanced shelf beside it. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": "minmax(440px, 1fr)", "--c-ready": "minmax(420px, max(460px, var(--shelf-balanced)))", "--c-done": BALANCED,
  });
  /* Narrow and the Overview read exactly as before. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading })).toEqual({
    "--c-inbox": "196px", "--c-assigned": "minmax(440px, 1fr)", "--c-ready": "minmax(420px, 460px)", "--c-done": "196px",
  });
  expect(kanbanColumnTracks("wide", { overview: true, wide: null, reading })).toEqual({
    "--c-inbox": CAPPED, "--c-assigned": "minmax(440px, 1fr)", "--c-ready": "minmax(420px, 460px)", "--c-done": CAPPED,
  });
  expect(kanbanColumnTracks("narrow", { overview: false, wide: "inbox", reading: none })).toEqual({
    "--c-inbox": "minmax(440px, 1fr)", "--c-assigned": "196px", "--c-ready": "264px", "--c-done": "196px",
  });
  /* A widened shelf that also holds reading keeps the wide share. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: "ready", reading })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": BALANCED, "--c-ready": WORK, "--c-done": BALANCED,
  });
});

test("an open agent keeps its minimum width and an empty column folds to a strip in every grid mode", () => {
  const none = new Set<BoardColumnKey>();
  const assigned = new Set<BoardColumnKey>(["assigned"]);
  const ready = new Set<BoardColumnKey>(["ready"]);
  expect(kanbanColumnTracks("scroll", { overview: false, wide: null, reading: none, agents: assigned, strips: ready })).toBeNull();
  /* An agent open in Assigned: the workspace never goes under the agent minimum. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading: none, agents: assigned })).toEqual({
    "--c-inbox": "196px", "--c-assigned": "minmax(var(--agent-min), 1fr)", "--c-ready": "264px", "--c-done": "196px",
  });
  /* One open in a shelf holds the same minimum, balanced beside the others. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading: ready, agents: ready })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": "minmax(440px, 1fr)", "--c-ready": "minmax(var(--agent-min), max(460px, var(--shelf-balanced)))", "--c-done": BALANCED,
  });
  /* An empty shelf is a strip that opens to the track it would have had. */
  expect(kanbanColumnTracks("narrow", { overview: false, wide: null, reading: none, agents: assigned, strips: ready })).toEqual({
    "--c-inbox": "196px", "--c-assigned": "minmax(var(--agent-min), 1fr)", "--c-ready": "var(--kb-open-ready, var(--strip-w))", "--c-done": "196px",
    "--kb-track-ready": "264px",
  });
  /* The wide share and reading are never folded. */
  expect(kanbanColumnTracks("wide", { overview: false, wide: "ready", reading: none, strips: ready })).toEqual({
    "--c-inbox": BALANCED, "--c-assigned": BALANCED, "--c-ready": WORK, "--c-done": BALANCED,
  });
  expect(kanbanColumnTracks("wide", { overview: false, wide: null, reading: ready, strips: ready })?.["--c-ready"]).toBe("minmax(420px, max(460px, var(--shelf-balanced)))");
});

test("empty columns retain their shelf width beside a filled workspace", () => {
  localStorage.clear();
  atBoardWidth(1440, () => {
    const { host } = mount([task("a", "assigned", "Merge the approved queue adapter")], NO_PORTS);
    const column = (status: string) => host.querySelector(`.column[data-status="${status}"]`)!;
    expect(column("ready").classList.contains("strip")).toBe(false);
    expect(column("done").classList.contains("strip")).toBe(false);
    expect(column("assigned").classList.contains("strip")).toBe(false);
    expect(tracks(host).ready).toBe(BALANCED);
  });
  localStorage.clear();
});

test("in tabs every column is already full width, so no column draws the control", () => {
  const { host } = mount([task("d", "done", "Merge the approved queue adapter")], NO_PORTS);
  expect(host.querySelector("[data-board]")?.getAttribute("data-mode")).toBe("tabs");
  expect(host.querySelector("[data-col-width]")).toBeNull();
});

test("O folds and unfolds the orchestrator seat while no field holds the keys", () => {
  localStorage.clear();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(
    <KanbanBoard
      project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]} allTasks={[]} drafts={[]}
      now={1_800_000_000} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}}
      seatRefs={null} mutationPorts={NO_PORTS}
      seat={() => <section data-fake-seat="" />}
    />,
  ));
  const folded = () => JSON.parse(localStorage.getItem("llv:kanban-seat:v2") ?? "{}").collapsed?.fixture;
  const press = (target: EventTarget) => flushSync(() => target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "o", bubbles: true }) as unknown as Event));
  /* A short test window starts the seat folded; each press flips it. */
  press(document.body);
  const first = folded();
  expect(typeof first).toBe("boolean");
  press(document.body);
  expect(folded()).toBe(!first);
  /* «щ» sits on the physical O key of the Ukrainian layout. */
  flushSync(() => document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "щ", code: "KeyO", bubbles: true }) as unknown as Event));
  expect(folded()).toBe(first);
  press(document.body);
  /* Typing an «o» into the find field is typing. */
  press(host.querySelector("[data-kanban-search]")!);
  expect(folded()).toBe(!first);
  localStorage.clear();
});


test("an old Waiting pin is ignored and Ready To Merge can be pinned", () => {
  expect(parsePinned("blocked")).toBeNull();
  expect(parsePinned("ready")).toBe("ready");
});

test("a Ready card opens its review and a keyboard move writes In Progress or Done", async () => {
  for (const [key, status] of [["[", "assigned"], ["]", "done"]] as const) {
    const writes: unknown[] = [];
    const lane = { id: "ready-lane", project: "fixture", task: "Review the export queue", taskIds: ["ready"], state: "completed", closedAt: new Date((1_800_000_000 - 600) * 1000).toISOString(),
      createdAt: "2026-09-14T10:00:00.000Z", stages: [], runs: [], cursor: null,
      merge: { state: "queued", repository: "acme/atlas", prNumber: 24, requestedAt: "2026-09-14T11:00:00.000Z" } } as unknown as import("@/lib/pipelines/types").Pipeline;
    const { host } = mount([task("ready", "assigned", "Review the export queue")], {
      patch: async (_id, body) => {
        writes.push(body);
        return { ok: true, task: task("ready", status, "Review the export queue", { revision: REV(2), statusBy: { actor: { kind: "operator" }, from: "assigned", at: new Date(1_800_000_000 * 1000).toISOString() } }) };
      }, read: async () => null, changed: () => {},
    }, { pipelines: [lane] });
    expect(columnOf(host, "ready")).toBe("ready");
    const card = host.querySelector<HTMLElement>('[data-id="task:ready"]')!;
    click(card.querySelector(".title-trigger"));
    expect(document.querySelector("[data-merge-review=ready-lane] [role=dialog]")).not.toBeNull();
    flushSync(() => window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
    await tick();
    expect(document.querySelector("[data-merge-review=ready-lane]")).toBeNull();
    card.focus();
    flushSync(() => card.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event));
    await tick();
    expect(columnOf(host, "ready")).toBe(status);
    expect(writes).toEqual([{ status, expectedProject: "fixture", expectedRevision: REV(1) }]);
  }
});

test.each(["en", "uk"] as const)("a Ready To Merge card never carries the Done column's word, in its line or its dot (%s)", async (language) => {
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const { WorkLinksProvider } = await import("@/components/workLinks/workLinksContext");
  const { setLocale, translate } = await import("@/lib/i18n");
  setLocale(language);
  try {
    const now = 1_800_000_000, stamp = (ago: number) => new Date((now - ago) * 1000).toISOString();
    const role = { roleId: "builder" as const };
    const resolved = resolvePipelineRole({ role, engine: "codex", model: null, effort: "high", access: "read-write" }, "run", pipelineRoleLookup);
    if (!resolved.role) throw new Error(resolved.error);
    const lane = buildPipeline({ id: "ready-lane", task: "Keep the receipt", project: "fixture", taskIds: ["finished"], repoDir: "/fixture",
      srcPath: null, srcConversationId: null, now: stamp(3600), stages: [{ id: "build", kind: "run", next: null, prompt: "Build", role, effectiveRole: resolved.role }] });
    lane.state = "completed";
    lane.cursor = null;
    lane.closedAt = stamp(300);
    lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: resolved.role, launchId: null, conversationId: null, sessionId: null,
      agentPath: null, paneId: null, flowId: null, startedAt: stamp(1800), completedAt: stamp(300), input: null, output: null, activatedBy: null, verdict: null, error: null });
    const links = { pipelines: { "ready-lane": { noPr: false, links: [{ key: "acme/atlas#2400", kind: "pr" as const, repository: "acme/atlas", number: 2400, url: "https://github.com/acme/atlas/pull/2400", source: "auto" as const, via: ["delivery-pr" as const], state: "open" as const, checkedAt: stamp(60) }] } }, tasks: {} };
    const { host } = mount([task("finished", "assigned", "Keep the receipt"), task("merged", "done", "Merge the adapter")], { patch: async () => { throw new Error("unexpected write"); }, read: async () => null, changed: () => {} },
      { pipelines: [lane] }, (node) => <WorkLinksProvider value={links}>{node}</WorkLinksProvider>);
    expect(columnOf(host, "finished")).toBe("ready");
    const ready = host.querySelector<HTMLElement>('.card[data-id="task:finished"]')!;
    const line = ready.querySelector("[data-card-state-text]")!.textContent!;
    expect(line).toContain(translate(language, "fork.board.cardReady"));
    const done = translate(language, "fork.board.column.done"), plain = translate(language, "cardState.done.plain");
    expect(line.split(" · ")[0]).not.toBe(plain);
    expect(line).not.toContain(done);
    const dot = ready.querySelector("[data-card-state-dot]");
    expect(dot?.getAttribute("aria-label")).toContain(language === "en" ? "Ready to merge for" : "Готово до мерджу вже");
    expect(dot?.getAttribute("aria-label")).not.toMatch(language === "en" ? /Done \d/ : /Готово \d/);
  } finally { setLocale("en"); }
});

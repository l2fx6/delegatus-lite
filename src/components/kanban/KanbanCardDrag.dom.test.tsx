import type { BoardColumnKey } from "@/fork/board/boardColumns";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { EDGE_MAX_STEP_PX, EDGE_ZONE_PX, edgeScrollStep, isCardHandle } from "./cardDrag";
import { KanbanBoard } from "./KanbanBoard";
import type { TaskMutationPorts } from "./useTaskMutations";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/* The whole card is the drag handle (operator, 2026-10-02). Mounted over the
   real board, driven with pointer events. happy-dom lays nothing out and has no
   frame clock, so the columns are given rectangles and `requestAnimationFrame`
   is a queue the test runs by hand: what a browser makes of the movement
   (frame times, layouts) is `kanbanBoard.browser.test.tsx`'s whole-card-drag
   case; this suite holds the contract of the gesture. */

const dom = new Window({ url: "http://localhost/" });
const frames: FrameRequestCallback[] = [];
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
  requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
  cancelAnimationFrame: () => {},
});
const runFrames = () => { for (const callback of frames.splice(0)) callback(0); };

const COLUMN_X: Record<BoardColumnKey, number> = { inbox: 0, assigned: 300, ready: 600, done: 900 };
const prototype = dom.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
const originalRect = prototype.getBoundingClientRect;
let rectReads = 0;
/* The board's page, the one scroller, as a window the test gives it: a gesture that reads it sees these edges. */
let pageWindow: { top: number; bottom: number } | null = null;
beforeEach(() => {
  rectReads = 0;
  pageWindow = null;
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    rectReads += 1;
    const status = this.classList?.contains("column") ? (this.dataset.status as BoardColumnKey) : null;
    const board = this.classList?.contains("kb");
    if (pageWindow && this.classList?.contains("kb-page")) return { x: 0, y: pageWindow.top, top: pageWindow.top, left: 0, bottom: pageWindow.bottom, right: 1440, width: 1440, height: pageWindow.bottom - pageWindow.top, toJSON() {} } as DOMRect;
    const x = status ? COLUMN_X[status] : 0;
    const width = board ? 1440 : status ? 290 : 100;
    return { x, y: 0, top: 0, left: x, bottom: 900, right: x + width, width, height: board || status ? 900 : 120, toJSON() {} } as DOMRect;
  };
});

const roots: Root[] = [];
afterEach(() => {
  /* A test that stops mid-gesture must not leave its listeners on the document for the next. */
  document.dispatchEvent(new dom.PointerEvent("pointercancel", { pointerId: 1, bubbles: true }) as unknown as Event);
  prototype.getBoundingClientRect = originalRect;
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  frames.length = 0;
});

const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const worker = {
  path: "/fixture/worker.jsonl", conversationId: "conversation_worker", title: "Worker", project: "fixture", root: "claude-projects", kind: "session", fmt: "claude",
  engine: "claude", mtime: 1_799_999_000, size: 10, activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: "worker.jsonl",
} as unknown as FileEntry;

function task(id: string, status: TaskStatus, text: string, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project: "fixture", text, status, placement: "unplaced", assignments: [], createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T10:00:00.000Z", revision: REV(1), ...extra,
  } as BoardTask;
}

const patches: Array<{ id: string; status: TaskStatus }> = [];
const ports: TaskMutationPorts = {
  patch: async (id, body) => {
    patches.push({ id, status: (body as { status: TaskStatus }).status });
    return { ok: true, task: { ...task(id, (body as { status: TaskStatus }).status, "Repair old links"), revision: REV(2) } };
  },
  read: async () => null,
  changed: () => {},
};

/** The board as a poll leaves it: `blockedText` is what the second task says, `now` the wall clock in seconds. */
function mountLive() {
  patches.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (blockedText: string, now: number) => {
    const allTasks = [
      task("a", "assigned", "Repair old links in the release notes\nTwo anchors point at pages that moved.", {
        assignments: [{ path: worker.path, conversationId: worker.conversationId, panePid: null, state: "delivered", error: null, at: "2026-09-14T10:00:00.000Z" }],
      } as Partial<BoardTask>),
      task("b", "blocked", blockedText),
    ];
    flushSync(() => root.render(
      <KanbanBoard project="fixture" groups={[]} manual={[worker]} files={[worker]} allTasks={allTasks} drafts={[]}
        now={now} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null} mutationPorts={ports} />,
    ));
  };
  render("Waiting on a review", 1_800_000_000);
  return { host, render };
}
const mount = () => mountLive().host;

const point = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
  new dom.PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", button: 0, buttons: type === "pointerup" ? 0 : 1, ...extra }) as unknown as Event;
const fire = (target: Element, event: Event) => flushSync(() => { target.dispatchEvent(event); });
const cardOf = (host: HTMLElement) => host.querySelector<HTMLElement>('.card[data-id="task:a"]')!;
const ghost = (host: HTMLElement) => host.querySelector<HTMLElement>(".card.ghost");
const nudge = (target: Element, from: [number, number], to: [number, number]) => {
  fire(target, point("pointerdown", ...from));
  fire(target, point("pointermove", ...to));
  runFrames();
};

/** The handles a hand lands on, none of which is the card's padding. */
const handles = (card: HTMLElement) => ({
  "title button": card.querySelector<HTMLElement>("[data-rename]")!,
  "description button": card.querySelector<HTMLElement>("[data-describe]")!,
  "conversation tile": card.querySelector<HTMLElement>(".tile")!,
  "card itself": card,
});

test("a click without movement renames the task, and so does one that moves less than 8 px", () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  fire(title, point("pointerdown", 100, 40));
  fire(title, point("pointerup", 100, 40));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')).not.toBeNull();
  expect(ghost(host)).toBeNull();

  const second = mount();
  const again = cardOf(second).querySelector<HTMLElement>("[data-rename]")!;
  fire(again, point("pointerdown", 100, 40));
  fire(again, point("pointermove", 105, 44));
  runFrames();
  expect(ghost(second)).toBeNull();
  fire(again, point("pointerup", 105, 44));
  fire(again, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(second.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')).not.toBeNull();
});

test("8 px of movement starts the drag from the title, the description, a conversation tile or the card itself", () => {
  for (const [name] of Object.entries(handles(cardOf(mount())))) {
    const host = mount();
    const target = handles(cardOf(host))[name as keyof ReturnType<typeof handles>];
    expect(target, `${name} exists`).toBeTruthy();
    fire(target, point("pointerdown", 100, 40));
    fire(target, point("pointermove", 106, 40));
    runFrames();
    expect(ghost(host), `${name}: 6 px is not a drag`).toBeNull();
    fire(target, point("pointermove", 108, 40));
    runFrames();
    expect(ghost(host), `${name}: 8 px is`).not.toBeNull();
    expect(cardOf(host).classList.contains("dragging")).toBe(true);
    fire(target, point("pointerup", 108, 40));
    expect(ghost(host)).toBeNull();
    expect(cardOf(host).classList.contains("dragging")).toBe(false);
  }
});

test("the click that ends a drag is swallowed, and the next one is not", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  /* Released over no column, so the card stays where it is. */
  nudge(title, [400, 40], [1300, 90]);
  fire(title, point("pointerup", 1300, 90));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 5));
  fire(title, point("pointerdown", 100, 40));
  fire(title, point("pointerup", 100, 40));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')).not.toBeNull();
});

test("the click after a drag that Escape cancelled is swallowed too, once the button is released", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  const editing = () => host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]');
  nudge(title, [400, 40], [700, 90]);
  flushSync(() => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  expect(ghost(host)).toBeNull();
  /* The button is still down; the hand comes back to the title and lets go. */
  await new Promise((resolve) => setTimeout(resolve, 5));
  fire(title, point("pointermove", 100, 40));
  fire(title, point("pointerup", 100, 40));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(editing(), "the release's click opens nothing").toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 5));
  fire(title, point("pointerdown", 100, 40));
  fire(title, point("pointerup", 100, 40));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(editing(), "the next click is the operator's").not.toBeNull();
});

test("a press after an Escape whose release never came is not swallowed", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 40], [700, 90]);
  flushSync(() => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  fire(title, point("pointerdown", 100, 40));
  fire(title, point("pointerup", 100, 40));
  fire(title, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')).not.toBeNull();
});

test("a strip that opens under the dragged card moves its neighbours, and the drop goes where the pointer is", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  /* Inbox and Assigned are 280 wide; Blocked and Done are strips of 48 until one is under the card and opens to 280. */
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    const column = this.classList?.contains("column") ? this.dataset.status as BoardColumnKey : null;
    if (!column) return { x: 0, y: 0, top: 0, left: 0, bottom: 120, right: 100, width: 100, height: 120, toJSON() {} } as DOMRect;
    const open = (status: BoardColumnKey) => status === "inbox" || status === "assigned" || host.querySelector(`.column[data-status="${status}"]`)!.hasAttribute("data-drop");
    const order: BoardColumnKey[] = ["inbox", "assigned", "ready", "done"];
    let left = 0;
    for (const status of order) {
      const width = open(status) ? 280 : 48;
      if (status === column) return { x: left, y: 0, top: 0, left, bottom: 900, right: left + width, width, height: 900, toJSON() {} } as DOMRect;
      left += width;
    }
    throw new Error("unreachable");
  };
  /* Blocked is 560-608 and Done 608-656 while both are strips; opened, Blocked is 560-840 and Done 840-888. */
  nudge(title, [400, 40], [650, 90]);
  expect(host.querySelector('.column[data-status="done"]')!.hasAttribute("data-drop")).toBe(true);
  fire(title, point("pointermove", 650, 90));
  runFrames();
  expect(host.querySelector('.column[data-status="done"]')!.hasAttribute("data-drop"), "620 is inside the opened Blocked").toBe(true);
  expect(host.querySelector('.column[data-status="ready"]')!.hasAttribute("data-drop")).toBe(false);
  fire(title, point("pointerup", 650, 90));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(patches).toEqual([{ id: "a", status: "done" }]);
});

test("nothing is selected while a card is dragged, and selecting works again afterwards", () => {
  const host = mount();
  const card = cardOf(host);
  const title = card.querySelector<HTMLElement>("[data-rename]")!;
  const selectstart = () => { const event = new dom.Event("selectstart", { bubbles: true, cancelable: true }) as unknown as Event; title.dispatchEvent(event); return event.defaultPrevented; };
  expect(selectstart()).toBe(false);
  nudge(title, [100, 40], [160, 90]);
  expect(selectstart()).toBe(true);
  expect(host.querySelector(".kb")!.hasAttribute("data-card-drag")).toBe(true);
  expect(dom.getSelection()?.toString() ?? "").toBe("");
  fire(title, point("pointerup", 160, 90));
  expect(selectstart()).toBe(false);
  expect(host.querySelector(".kb")!.hasAttribute("data-card-drag")).toBe(false);
});

test("the move path writes one transform per frame: no layout read, no left/top, no hit test", () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  /* In Assigned, the card's own column: no strip opens, so no rectangle changes. */
  nudge(title, [400, 40], [430, 40]);
  const moving = ghost(host)!;
  const left = moving.style.left;
  const top = moving.style.top;
  let hitTests = 0;
  const hit = dom.document.elementFromPoint.bind(dom.document);
  (dom.document as unknown as { elementFromPoint: unknown }).elementFromPoint = (x: number, y: number) => { hitTests += 1; return hit(x, y); };
  const reads = rectReads;
  const queued = frames.length;
  for (let step = 1; step <= 20; step += 1) fire(title, point("pointermove", 430 + step * 5, 40 + step * 2));
  expect(frames.length - queued, "twenty moves in one frame ask for one frame").toBeLessThanOrEqual(1);
  runFrames();
  expect(moving.style.transform).toContain("translate3d(");
  expect(moving.style.transform).toContain("translate3d(130px, 40px, 0)");
  expect(moving.style.left).toBe(left);
  expect(moving.style.top).toBe(top);
  expect(rectReads, "no getBoundingClientRect between pointer start and the last frame").toBe(reads);
  expect(hitTests, "no elementFromPoint").toBe(0);
});

test("dropping over another column moves the task; over nothing, or after Escape, moves nothing", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 40], [1000, 90]);
  expect(host.querySelector('.column[data-status="done"]')!.hasAttribute("data-drop")).toBe(true);
  expect(host.querySelector('.column[data-status="assigned"]')!.hasAttribute("data-drop")).toBe(false);
  fire(title, point("pointerup", 1000, 90));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(patches).toEqual([{ id: "a", status: "done" }]);
  expect(host.querySelector(".column[data-drop]")).toBeNull();

  const other = mount();
  const handle = cardOf(other).querySelector<HTMLElement>("[data-rename]")!;
  nudge(handle, [400, 40], [1000, 90]);
  flushSync(() => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  fire(handle, point("pointerup", 1000, 90));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(patches).toEqual([]);
  expect(ghost(other)).toBeNull();
});

test("a text field is never a drag handle", () => {
  const host = mount();
  const card = cardOf(host);
  fire(card.querySelector<HTMLElement>("[data-rename]")!, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  const field = host.querySelector<HTMLElement>('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]')!;
  expect(field).toBeTruthy();
  nudge(field, [100, 40], [200, 90]);
  expect(ghost(host)).toBeNull();
});

test("a press on a scrollbar belongs to the scroller, and a press beside it does not", () => {
  const scroller = document.createElement("button");
  Object.defineProperties(scroller, { scrollHeight: { value: 400 }, clientHeight: { value: 120 }, clientWidth: { value: 90 } });
  expect(isCardHandle({ target: scroller, offsetX: 95 })).toBe(false);
  expect(isCardHandle({ target: scroller, offsetX: 40 })).toBe(true);
  const flat = document.createElement("button");
  Object.defineProperties(flat, { scrollHeight: { value: 120 }, clientHeight: { value: 120 }, clientWidth: { value: 90 } });
  expect(isCardHandle({ target: flat, offsetX: 95 })).toBe(true);
});

test("only a strip carries the class that opens it: the board is restyled once for a strip, and a column that is already open takes an attribute nothing else names (2026-10-16)", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  const column = (status: BoardColumnKey) => host.querySelector<HTMLElement>(`.column[data-status="${status}"]`)!;
  const state = (status: BoardColumnKey) => [column(status).hasAttribute("data-drop"), column(status).classList.contains("drop-open")];
  /* Blocked holds a card; Done holds none and is a strip. */
  expect(column("ready").classList.contains("strip")).toBe(false);
  expect(column("done").classList.contains("strip")).toBe(false);
  nudge(title, [400, 40], [700, 90]);
  expect(state("ready")).toEqual([false, false]);
  expect(column("ready").classList.contains("drop")).toBe(false);
  fire(title, point("pointermove", 1000, 90));
  runFrames();
  expect(state("ready")).toEqual([false, false]);
  expect(state("done")).toEqual([true, false]);
  fire(title, point("pointerup", 1000, 90));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(host.querySelector(".column[data-drop], .column.drop-open")).toBeNull();
});

test("a board held by a pointer does not render a poll or a clock tick, and catches up when the card is let go", async () => {
  const { host, render } = mountLive();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  const blocked = () => host.querySelector('.column[data-status="assigned"]')!.textContent ?? "";
  expect(blocked()).toContain("Waiting on a review");
  nudge(title, [400, 40], [430, 40]);
  /* A poll and a 30 s clock tick, in the middle of the drag. */
  render("Waiting on legal", 1_800_000_045);
  expect(blocked(), "the held board keeps what it drew").toContain("Waiting on a review");
  expect(blocked()).not.toContain("Waiting on legal");
  expect(ghost(host)).not.toBeNull();
  fire(title, point("pointerup", 430, 40));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(blocked(), "the drop shows the board as it is now").toContain("Waiting on legal");
  expect(ghost(host)).toBeNull();
  /* No drag, no hold: the next poll renders at once. */
  render("Waiting on legal and tax", 1_800_000_050);
  expect(blocked()).toContain("Waiting on legal and tax");
});

test("a drag cancelled with Escape releases the held board too", async () => {
  const { host, render } = mountLive();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 40], [430, 40]);
  render("Waiting on legal", 1_800_000_000);
  expect(host.querySelector('.column[data-status="assigned"]')!.textContent).toContain("Waiting on a review");
  flushSync(() => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  fire(title, point("pointerup", 430, 40));
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(host.querySelector('.column[data-status="assigned"]')!.textContent).toContain("Waiting on legal");
  expect(patches).toEqual([]);
});


test("Ready To Merge takes no drop and writes no status", async () => {
  const host = mount();
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 40], [700, 90]);
  expect(host.querySelector('.column[data-status="ready"]')!.hasAttribute("data-drop")).toBe(false);
  fire(title, point("pointerup", 700, 90));
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(patches).toEqual([]);
});

/* The board has one scroller, its page, so a card held near the top or the bottom of the page scrolls it. The
   steps are pure; the gesture below drives them over the real board, with the page given a window and a scroll
   position the test reads. */
test("the edge scroll grows with the depth into a zone, is zero outside both, and never exceeds its cap", () => {
  expect(edgeScrollStep(400, 100, 700)).toBe(0);
  expect(edgeScrollStep(100 + EDGE_ZONE_PX, 100, 700)).toBe(0);
  expect(edgeScrollStep(700 - EDGE_ZONE_PX, 100, 700)).toBe(0);
  const shallow = edgeScrollStep(700 - 40, 100, 700);
  const deep = edgeScrollStep(700 - 10, 100, 700);
  expect(shallow).toBeGreaterThan(0);
  expect(deep).toBeGreaterThan(shallow);
  expect(edgeScrollStep(700 + 300, 100, 700)).toBe(EDGE_MAX_STEP_PX);
  expect(edgeScrollStep(100 + 10, 100, 700)).toBeLessThan(0);
  expect(edgeScrollStep(100 - 300, 100, 700)).toBe(-EDGE_MAX_STEP_PX);
  /* A window shorter than two zones splits its height rather than scrolling at every point. */
  expect(edgeScrollStep(110, 100, 150)).toBeLessThan(0);
  expect(edgeScrollStep(140, 100, 150)).toBeGreaterThan(0);
  expect(edgeScrollStep(125, 100, 150)).toBe(0);
  expect(edgeScrollStep(150, 100, 100)).toBe(0);
});

test("a card held in the page's bottom or top zone scrolls the page every frame, and stops when it leaves, is released or is cancelled", () => {
  pageWindow = { top: 100, bottom: 700 };
  const host = mount();
  const page = host.querySelector<HTMLElement>(".kb-page")!;
  let scroll = 500;
  Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scroll, set: (value: number) => { scroll = Math.max(0, Math.min(1000, value)); } });
  (page as unknown as { scrollBy: (x: number, y: number) => void }).scrollBy = (_x, y) => { scroll = Math.max(0, Math.min(1000, scroll + y)); };
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 300], [430, 330]);
  expect(ghost(host)).not.toBeNull();
  /* The middle of the page: nothing moves. */
  fire(title, point("pointermove", 430, 400));
  runFrames();
  expect(scroll).toBe(500);
  /* 20 px above the foot: each frame scrolls further, and the frame asks for the next on its own. */
  fire(title, point("pointermove", 430, 680));
  const readings: number[] = [];
  for (let frame = 0; frame < 4; frame += 1) { runFrames(); readings.push(scroll); }
  expect(readings.every((value, index) => value > (index ? readings[index - 1]! : 500))).toBe(true);
  expect(frames.length, "the zone keeps asking for frames").toBeGreaterThan(0);
  /* In the top zone it falls. */
  fire(title, point("pointermove", 430, 120));
  const before = scroll;
  runFrames(); runFrames();
  expect(scroll).toBeLessThan(before);
  /* Out of the zone it stops asking. */
  fire(title, point("pointermove", 430, 400));
  runFrames();
  const rest = scroll;
  runFrames(); runFrames();
  expect(scroll).toBe(rest);
  expect(frames.length).toBe(0);
  /* Escape ends the drag, and the scroll with it. */
  fire(title, point("pointermove", 430, 680));
  runFrames();
  flushSync(() => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  const cancelled = scroll;
  runFrames(); runFrames();
  expect(scroll).toBe(cancelled);
  expect(ghost(host)).toBeNull();
  fire(title, point("pointerup", 430, 680));
});

test("a page at its end asks for no more frames at the edge", () => {
  pageWindow = { top: 100, bottom: 700 };
  const host = mount();
  const page = host.querySelector<HTMLElement>(".kb-page")!;
  let scroll = 1000;
  Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scroll, set: (value: number) => { scroll = Math.min(1000, value); } });
  (page as unknown as { scrollBy: (x: number, y: number) => void }).scrollBy = (_x, y) => { scroll = Math.min(1000, scroll + y); };
  const title = cardOf(host).querySelector<HTMLElement>("[data-rename]")!;
  nudge(title, [400, 300], [430, 330]);
  fire(title, point("pointermove", 430, 690));
  runFrames();
  runFrames();
  expect(scroll).toBe(1000);
  expect(frames.length).toBe(0);
  document.dispatchEvent(new dom.PointerEvent("pointercancel", { pointerId: 1, bubbles: true }) as unknown as Event);
});

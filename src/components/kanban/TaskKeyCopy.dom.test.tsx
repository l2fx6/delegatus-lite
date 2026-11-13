import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";
import { KanbanBoard } from "./KanbanBoard";
import { TASK_KEY_NOTE_MS } from "./TaskKeyButton";
import type { TaskMutationPorts } from "./useTaskMutations";

setKanbanCardsOpenByDefault(true);

/* The task code on a board card copies itself (operator, 2026-11-13). Mounted
   over the real board; the clipboard is a stub, and the confirmation's timer is
   a queue the test runs by hand, so no wall-clock time is waited on. */

const dom = new Window({ url: "http://localhost/" });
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
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
});
const { setLocale, translate } = await import("@/lib/i18n");

const written: string[] = [];
let writeResult: "ok" | "reject" = "ok";
Object.defineProperty(dom.navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text: string) => { written.push(text); if (writeResult === "reject") throw new Error("denied"); } },
});

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let timers: Array<{ id: number; ms: number; run: () => void }> = [];
let nextTimer = 1;
beforeEach(() => {
  written.length = 0;
  writeResult = "ok";
  timers = [];
  /* Only the confirmation's own delay is held back; React's scheduler keeps the real clock. */
  globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== TASK_KEY_NOTE_MS) return realSetTimeout(run, ms, ...rest);
    const id = -nextTimer++;
    timers.push({ id, ms, run });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    if (typeof id === "number" && id < 0) timers = timers.filter((timer) => timer.id !== id);
    else realClearTimeout(id);
  }) as unknown as typeof clearTimeout;
});
const roots: Root[] = [];
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  setLocale("en");
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});
/** The confirmation's own timer, run as the browser would at its delay. */
const runNoteTimer = () => {
  const due = timers.filter((timer) => timer.ms === TASK_KEY_NOTE_MS);
  expect(due.length).toBe(1);
  timers = timers.filter((timer) => timer !== due[0]);
  flushSync(() => due[0].run());
};

const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const worker = {
  path: "/fixture/worker.jsonl", conversationId: "conversation_worker", title: "Worker", project: "fixture", root: "claude-projects", kind: "session", fmt: "claude",
  engine: "claude", mtime: 1_799_999_000, size: 10, activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: "worker.jsonl",
} as unknown as FileEntry;
const task = {
  id: "a", project: "fixture", text: "Repair old links in the release notes", status: "assigned", placement: "unplaced", key: "DLG-4",
  assignments: [{ path: worker.path, conversationId: worker.conversationId, panePid: null, state: "delivered", error: null, at: "2026-09-14T10:00:00.000Z" }],
  createdAt: "2026-09-14T10:00:00.000Z", updatedAt: "2026-09-14T10:00:00.000Z", revision: REV(1),
} as unknown as BoardTask;
const ports: TaskMutationPorts = { patch: async () => ({ ok: false } as never), read: async () => null, changed: () => {} };

let parentClicks = 0;
function mount() {
  parentClicks = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  flushSync(() => root.render(
    <div onClick={() => { parentClicks += 1; }}><KanbanBoard project="fixture" groups={[]} manual={[worker]} files={[worker]} allTasks={[task]} drafts={[]}
      now={1_800_000_000} loaded catalogFailures={0} selection={new Set()} onOpenConversations={() => {}} seatRefs={null} mutationPorts={ports} /></div>,
  ));
  return host;
}
const card = (host: HTMLElement) => host.querySelector<HTMLElement>(".card[data-kanban-card]")!;
const code = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("button[data-task-key]")!;
const note = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-task-key-note]");
const editing = (host: HTMLElement) => host.querySelector('[data-kanban-board] textarea, [data-kanban-board] input[type="text"]');
/** A click, with the awaited clipboard write and the state it sets settled before it returns. */
const click = async (target: Element) => {
  flushSync(() => { target.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event); });
  await new Promise((resolve) => realSetTimeout(resolve, 20));
};
const press = (target: Element, key: string) => flushSync(() => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); });

test("a click on the code copies exactly the code, leaves the card alone, confirms, and the confirmation goes", async () => {
  const host = mount();
  const before = card(host).outerHTML.replace(/<span class="task-key-wrap">.*?<\/span><\/span>/, "");
  const folded = card(host).dataset.collapsed;
  expect(note(host)).toBeNull();
  await click(code(host));
  expect(written).toEqual(["DLG-4"]);
  expect(editing(host)).toBeNull();
  expect(card(host).dataset.collapsed).toBe(folded);
  expect(host.querySelector(".card.ghost")).toBeNull();
  expect(note(host)?.dataset.taskKeyNote).toBe("copied");
  expect(note(host)?.textContent).toBe(translate("en", "kanban.taskKeyCopied"));
  runNoteTimer();
  expect(note(host)).toBeNull();
  expect(card(host).outerHTML.replace(/<span class="task-key-wrap">.*?<\/span><\/span>/, "")).toBe(before);
});

test("the click reaches no React handler on a parent of the card", async () => {
  const host = mount();
  expect(parentClicks).toBe(0);
  await click(code(host));
  expect(parentClicks).toBe(0);
  await click(card(host));
  expect(parentClicks).toBe(1);
});

/* Enter and Space activating a button is the browser's own, which happy-dom does not do:
   the keyboard copies are pressed in real Chromium (kanbanBoard.browser.test.tsx, "task keys on cards"). */
test("the code is a focusable native button named for what it does, and a key press on it renames nothing", async () => {
  const host = mount();
  const button = code(host);
  expect(button.tagName).toBe("BUTTON");
  expect(button.tabIndex).toBeGreaterThanOrEqual(0);
  expect(button.getAttribute("aria-label")).toBe(translate("en", "kanban.copyTaskKey", { key: "DLG-4" }));
  expect(button.getAttribute("aria-label")).toContain("DLG-4");
  press(button, "Enter");
  expect(editing(host)).toBeNull();
  expect(written).toEqual([]);
});

test("the confirmation is a mark on the key's own box and its words are in the status", async () => {
  const host = mount();
  await click(code(host));
  expect(host.querySelector('.task-key-wrap > [data-task-key-mark="copied"]')).not.toBeNull();
  expect(note(host)?.getAttribute("role")).toBe("status");
  runNoteTimer();
  expect(host.querySelector("[data-task-key-mark]")).toBeNull();
  writeResult = "reject";
  await click(code(host));
  expect(host.querySelector('.task-key-wrap > [data-task-key-mark="failed"]')).not.toBeNull();
});

test("a refused clipboard write shows the failure text, which goes too, and the next click can succeed", async () => {
  const host = mount();
  writeResult = "reject";
  await click(code(host));
  /* The textarea fallback finds no execCommand in the DOM stub: the copy failed. */
  expect(note(host)?.dataset.taskKeyNote).toBe("failed");
  expect(note(host)?.textContent).toBe(translate("en", "kanban.taskKeyNotCopied"));
  expect(note(host)?.textContent).not.toBe(translate("en", "kanban.taskKeyCopied"));
  runNoteTimer();
  expect(note(host)).toBeNull();
});

test("a second click restarts the confirmation instead of stacking timers", async () => {
  const host = mount();
  await click(code(host));
  await click(code(host));
  expect(written).toEqual(["DLG-4", "DLG-4"]);
  expect(timers.filter((timer) => timer.ms === TASK_KEY_NOTE_MS).length).toBe(1);
  runNoteTimer();
  expect(note(host)).toBeNull();
});

test("the label and the confirmation read in Ukrainian too", async () => {
  setLocale("uk");
  const host = mount();
  expect(code(host).getAttribute("aria-label")).toBe(translate("uk", "kanban.copyTaskKey", { key: "DLG-4" }));
  expect(translate("uk", "kanban.copyTaskKey", { key: "DLG-4" })).not.toBe(translate("en", "kanban.copyTaskKey", { key: "DLG-4" }));
  await click(code(host));
  expect(note(host)?.textContent).toBe(translate("uk", "kanban.taskKeyCopied"));
  expect(translate("uk", "kanban.taskKeyCopied")).not.toBe(translate("en", "kanban.taskKeyCopied"));
  expect(translate("uk", "kanban.taskKeyNotCopied")).not.toBe(translate("en", "kanban.taskKeyNotCopied"));
});

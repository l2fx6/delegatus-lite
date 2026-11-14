/**
 * A message the operator sent long ago renders at its own place in the
 * conversation, never among the rows written minutes ago.
 *
 * The transcript is a Claude one with an early user message, many later
 * records, a later user message and `last-prompt` bookkeeping records. Two
 * things are asserted through the real `LogFeed`, parser and outbox store:
 * the transcript alone never shows the early message twice or from a
 * bookkeeping record, and a submission that is still unresolved long after it
 * was sent — its acknowledgement lost, so nothing in the loaded window can
 * name it — is painted by its own time, not after every newer row. Every id,
 * path and body is invented.
 */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { LogTailState } from "@/hooks/useLogTail";
import type { FileEntry } from "@/lib/types";

const dom = new Window({ width: 1200, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
});
const previousFetch = globalThis.fetch;
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
const { LogFeed } = await import("./LogFeed");
const { setLogFeedDependenciesForTests } = await import("./logFeedDependencies");
const { enqueueOutbox, resetOutboxForTests, updateOutbox } = await import("./conversation/outbox");

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-13T23:59:38.022Z");
/** The moment the reader looks, a long night after the early message. */
const NOW = T0 + 15.6 * HOUR + 60_000;
const EARLY = "an early message from the operator";
const LATER = "later message from the operator";
const at = (ms: number) => new Date(T0 + ms).toISOString();
let serial = 0;
const user = (ms: number, text: string) => JSON.stringify({ type: "user", timestamp: at(ms), uuid: `u${serial++}`, message: { role: "user", content: text } });
const lastPrompt = (text: string) => JSON.stringify({ type: "last-prompt", lastPrompt: text, sessionId: "fixture" });
const toolUse = (ms: number, id: string) => JSON.stringify({ type: "assistant", timestamp: at(ms), message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "mcp__viewer__probe", input: {} }] } });
const toolResult = (ms: number, id: string) => JSON.stringify({ type: "user", timestamp: at(ms), uuid: `r-${id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

/** Line 0 is a first message, line 1 the early one, two bookkeeping records
    repeat its text, then forty tool calls a few seconds apart, the later user
    message 15.6 hours on, and ten more tool calls. */
const lines: string[] = [user(0, "first message"), user(1000, EARLY), lastPrompt(EARLY), lastPrompt(EARLY)];
for (let i = 0; i < 40; i += 1) lines.push(toolUse(10_000 + i * 100, `early-${i}`), toolResult(10_050 + i * 100, `early-${i}`));
lines.push(user(15.6 * HOUR, LATER));
for (let i = 0; i < 10; i += 1) lines.push(toolUse(15.6 * HOUR + 1000 + i * 100, `late-${i}`), toolResult(15.6 * HOUR + 1050 + i * 100, `late-${i}`));
lines.push(lastPrompt(LATER));
const WINDOW_START = 10;

let root: Root | undefined;
let host: HTMLDivElement;
const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
const clock = spyOn(Date, "now");
beforeEach(() => { clock.mockReturnValue(NOW); resetOutboxForTests(); });
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; host?.remove(); setLogFeedDependenciesForTests(null); resetOutboxForTests();
});
afterAll(() => { clock.mockRestore(); globalThis.fetch = previousFetch; });

async function mount(start: number, seed?: (path: string) => void): Promise<void> {
  const tail = {
    lines: lines.slice(start), linesStart: start, size: 1000, loading: false, error: null, tickTime: null, paused: false,
    setPaused() {}, clear() {}, hasMore: start > 0, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  } as LogTailState;
  setLogFeedDependenciesForTests({ useLogTail: () => tail });
  const file = { path: `/fixture/stale-outbox-${serial++}`, name: "fixture", root: "fixture", engine: "claude", fmt: "claude", kind: "session", size: 1000, mtime: 0, activity: "idle" } as unknown as FileEntry;
  seed?.(file.path);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const render = () => flushSync(() => root!.render(<LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => {}} paused={false} follow={false} setFollow={() => {}} />));
  render(); await wait(); render(); await wait();
}

/** The feed's rows in document order: transcript rows by key, the operator's
    submissions as `msg:` rows, each with its text. */
function feedRows(): { key: string; own: boolean; text: string }[] {
  const scroller = host.querySelector("[data-log-feed-scroller]")!;
  return [...scroller.querySelectorAll("[data-own-message], [data-feed-key]")].map((row) => ({
    key: row.getAttribute("data-feed-key") ?? "submission",
    own: row.hasAttribute("data-own-message"),
    text: (row.textContent ?? "").replace(/\s+/g, " ").trim(),
  }));
}
const rowsWith = (text: string) => feedRows().filter((row) => row.text.includes(text));
const submissionRows = () => feedRows().filter((row) => row.key === "submission");

/** A send whose acknowledgement was lost: it left the browser, nothing named
    its delivery, and no transcript record in the window can settle it. */
const uncertain = (id: string, text: string, sentAt: number) => (path: string) => {
  enqueueOutbox(path, { id, text, images: 0, at: sentAt, echoBaseline: 0 });
  updateOutbox(path, id, { state: "delivering", deliveryUncertain: true, dispatchedAt: sentAt });
};

test("the transcript alone shows the early message once, in place, and no bookkeeping record as a message", async () => {
  await mount(0);
  const rows = feedRows();
  expect(rowsWith(EARLY)).toHaveLength(1);
  expect(rows.findIndex((row) => row.text.includes(EARLY))).toBe(rows.findIndex((row) => row.key === "row:1:0"));
  expect(rows.filter((row) => row.own).map((row) => row.text)).toEqual(["first message", EARLY, LATER]);
  expect(rows.filter((row) => row.key.startsWith("row:2:") || row.key.startsWith("row:3:"))).toEqual([]);
  expect(rows.findIndex((row) => row.text.includes(EARLY))).toBeLessThan(rows.findIndex((row) => row.text.includes(LATER)));
  /* A window that starts past the early message does not show it either. */
  flushSync(() => root!.unmount()); host.remove();
  await mount(WINDOW_START);
  expect(rowsWith(EARLY)).toHaveLength(0);
});

test("an unresolved send from hours ago is painted above the window, not after the newest rows", async () => {
  await mount(WINDOW_START, uncertain("sub-early", EARLY, T0 + 1000));
  const rows = feedRows();
  expect(submissionRows()).toHaveLength(1);
  const index = rows.findIndex((row) => row.key === "submission");
  expect(index).toBe(0);
  expect(rows[1]!.key).toBe(`row:${WINDOW_START}:0`);
  expect(rows.findIndex((row) => row.text.includes(LATER))).toBeGreaterThan(1);
  expect(rows.at(-1)!.key).not.toBe("submission");
});

test("a delivered send whose receipt time is unknown is painted by its own time, with no spinner", async () => {
  await mount(WINDOW_START, (path) => {
    enqueueOutbox(path, { id: "sub-delivered", text: EARLY, images: 0, at: T0 + 1000, echoBaseline: 0 });
    updateOutbox(path, "sub-delivered", { state: "delivered", receiptSettlement: "unknown", settledAt: undefined });
  });
  const rows = feedRows();
  expect(submissionRows()).toHaveLength(1);
  expect(rows.findIndex((row) => row.key === "submission")).toBe(0);
  expect(rows[1]!.key).toBe(`row:${WINDOW_START}:0`);
  expect(rows.at(-1)!.key).not.toBe("submission");
  expect(host.querySelector("[data-outbox-progress]")).toBeNull();
});

test("an unresolved send from the middle of the window sits between the rows dated either side of it", async () => {
  const sentAt = T0 + 10_000 + 20 * 100 + 25;
  await mount(0, uncertain("sub-middle", EARLY, sentAt));
  const rows = feedRows();
  const index = rows.findIndex((row) => row.key === "submission");
  expect(index).toBeGreaterThan(0);
  expect(rows.at(-1)!.key).not.toBe("submission");
  const stamp = (key: string) => Number(key.split(":")[1]);
  expect(stamp(rows[index - 1]!.key)).toBeLessThan(stamp(rows[index + 1]!.key));
  expect(Date.parse(JSON.parse(lines[stamp(rows[index + 1]!.key)]!).timestamp)).toBeGreaterThan(sentAt);
  expect(Date.parse(JSON.parse(lines[stamp(rows[index - 1]!.key)]!).timestamp)).toBeLessThanOrEqual(sentAt);
});

test("a stale send is not hoisted ahead of a later send's record", async () => {
  await mount(WINDOW_START, (path) => {
    uncertain("sub-early", EARLY, T0 + 1000)(path);
    enqueueOutbox(path, { id: "sub-later", text: LATER, images: 0, at: T0 + 15.6 * HOUR - 500, echoBaseline: 0 });
    updateOutbox(path, "sub-later", { state: "delivered", settledAt: T0 + 15.6 * HOUR, receiptSettlement: "known" });
  });
  const rows = feedRows();
  const early = rows.findIndex((row) => row.text.includes(EARLY));
  const later = rows.findIndex((row) => row.text.includes(LATER));
  expect(early).toBe(0);
  expect(later).toBeGreaterThan(early + 1);
  expect(rowsWith(EARLY)).toHaveLength(1);
});

test("a send that is only minutes old and unresolved still waits at the tail", async () => {
  await mount(WINDOW_START, uncertain("sub-fresh", "a message sent a moment ago", NOW - 60_000));
  const rows = feedRows();
  expect(rows.at(-1)!.key).toBe("submission");
  expect(rows.at(-1)!.text).toContain("a message sent a moment ago");
  expect(submissionRows()).toHaveLength(1);
});

test("a send older than every row stays at the tail, which is also its true place", async () => {
  clock.mockReturnValue(T0 + 17 * HOUR);
  await mount(WINDOW_START, uncertain("sub-newest", "sent after the whole transcript", T0 + 16.5 * HOUR));
  const rows = feedRows();
  expect(rows.at(-1)?.key).toBe("submission");
});

test("a send parked for the turn boundary or by the account-switch fence stays at the tail however long it waits", async () => {
  const sentAt = T0 + 15.6 * HOUR + 500;
  for (const parked of [{ awaitingTurn: true }, { heldForSwitch: true }] as const) {
    clock.mockReturnValue(sentAt + 11 * 60_000);
    await mount(WINDOW_START, (path) => {
      enqueueOutbox(path, { id: "sub-parked", text: "parked message", images: 0, at: sentAt, echoBaseline: 0 });
      updateOutbox(path, "sub-parked", { state: "delivering", dispatchedAt: sentAt, ...parked });
    });
    const rows = feedRows();
    expect(submissionRows()).toHaveLength(1);
    expect(rows.at(-1)!.key).toBe("submission");
    expect(rows.at(-1)!.text).toContain("parked message");
    flushSync(() => root!.unmount()); host.remove(); root = undefined;
  }
});

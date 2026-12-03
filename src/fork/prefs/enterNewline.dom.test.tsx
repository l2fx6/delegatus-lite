import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { ComposerBar } from "@/components/ComposerBar";
import { useComposer } from "@/hooks/useComposer";

import { configureEnterNewlineStorage, ENTER_NEWLINE_KEY, enterInsertsNewline, setEnterInsertsNewline } from "./enterNewline";
import { EnterNewlineRow } from "./EnterNewlineRow";

const dom = new Window({ url: "http://localhost/", width: 1502, height: 806 });
const G = globalThis as Record<string, unknown>;

const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  StorageEvent: dom.StorageEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  matchMedia: (q: string) => ({ matches: false, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
  (dom as unknown as { matchMedia: unknown }).matchMedia = OVERRIDES.matchMedia;
});
const tick = async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
afterAll(async () => {
  await tick();
  configureEnterNewlineStorage(undefined);
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

const submits: string[] = [];
function Harness() {
  const composer = useComposer({ initialText: () => "hello agent", persistText: () => {}, submit: () => { submits.push("submit"); } });
  return (
    <ComposerBar
      composer={composer}
      placeholder="Prompt"
      textareaAriaLabel="Prompt"
      imageAriaLabel="Add images"
      leftSlot={null}
      sendLabelIdle="Send"
      sendLabelRecording="Stop"
      sendIdleClassName="bg-accent"
    />
  );
}

let roots: Root[] = [];
beforeEach(() => {
  dom.document.body.replaceChildren();
  dom.localStorage.clear();
  configureEnterNewlineStorage(undefined);
  roots = [];
  submits.length = 0;
});
afterEach(async () => { for (const root of roots) flushSync(() => root.unmount()); roots = []; await tick(); });

function mount(node: React.ReactNode): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(node));
  roots.push(root);
  return host as unknown as HTMLElement;
}

function pressKey(host: HTMLElement, init: { key: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; isComposing?: boolean }) {
  const textarea = host.querySelector("textarea")!;
  const reactKey = Object.keys(textarea).find((k) => k.startsWith("__reactProps$"))!;
  const props = (textarea as unknown as Record<string, { onKeyDown(event: unknown): void }>)[reactKey]!;
  let prevented = false;
  flushSync(() => props.onKeyDown({
    shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...init,
    nativeEvent: { isComposing: init.isComposing ?? false },
    preventDefault() { prevented = true; },
  }));
  return prevented;
}

test("the setting is off by default, persists as one key and clears the key when turned off", () => {
  expect(enterInsertsNewline()).toBe(false);
  setEnterInsertsNewline(true);
  expect(enterInsertsNewline()).toBe(true);
  expect(dom.localStorage.getItem(ENTER_NEWLINE_KEY)).toBe("1");
  setEnterInsertsNewline(false);
  expect(dom.localStorage.getItem(ENTER_NEWLINE_KEY)).toBeNull();
});

test("a stored value is read on first use and a storage event from another tab refreshes it", () => {
  dom.localStorage.setItem(ENTER_NEWLINE_KEY, "1");
  configureEnterNewlineStorage(undefined);
  expect(enterInsertsNewline()).toBe(true);
  const host = mount(<EnterNewlineRow variant="inline" />);
  expect(host.querySelector("[data-fork-enter-newline]")!.getAttribute("data-fork-enter-newline")).toBe("on");
  dom.localStorage.removeItem(ENTER_NEWLINE_KEY);
  flushSync(() => { dom.dispatchEvent(new dom.StorageEvent("storage", { key: ENTER_NEWLINE_KEY })); });
  expect(enterInsertsNewline()).toBe(false);
  expect(host.querySelector("[data-fork-enter-newline]")!.getAttribute("data-fork-enter-newline")).toBe("off");
});

test("unavailable storage neither throws nor loses the choice for the session", () => {
  configureEnterNewlineStorage(null);
  expect(enterInsertsNewline()).toBe(false);
  expect(() => setEnterInsertsNewline(true)).not.toThrow();
  expect(enterInsertsNewline()).toBe(true);
  configureEnterNewlineStorage({
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
    removeItem() { throw new Error("denied"); },
  });
  expect(enterInsertsNewline()).toBe(false);
  expect(() => setEnterInsertsNewline(true)).not.toThrow();
  expect(enterInsertsNewline()).toBe(true);
});

test("the row's switch flips the setting and its hint names the send chord", () => {
  const host = mount(<EnterNewlineRow variant="inline" />);
  expect(host.textContent).toContain("Enter inserts a new line");
  expect(host.textContent).toContain("Off: Enter sends");
  flushSync(() => { (host.querySelector("[data-fork-enter-newline-switch]") as unknown as HTMLElement).click(); });
  expect(enterInsertsNewline()).toBe(true);
  expect(host.textContent).toContain("On: Enter adds a line");
});

test("off: Enter sends, Shift+Enter is a new line, Cmd or Ctrl+Enter sends", () => {
  const host = mount(<Harness />);
  expect(pressKey(host, { key: "Enter" })).toBe(true);
  expect(submits).toHaveLength(1);
  expect(pressKey(host, { key: "Enter", shiftKey: true })).toBe(false);
  expect(submits).toHaveLength(1);
  expect(pressKey(host, { key: "Enter", metaKey: true })).toBe(true);
  expect(pressKey(host, { key: "Enter", ctrlKey: true })).toBe(true);
  expect(submits).toHaveLength(3);
  expect(pressKey(host, { key: "Enter", isComposing: true })).toBe(false);
  expect(submits).toHaveLength(3);
});

test("on: Enter is left to the textarea, Cmd or Ctrl+Enter still sends", () => {
  setEnterInsertsNewline(true);
  const host = mount(<Harness />);
  expect(pressKey(host, { key: "Enter" })).toBe(false);
  expect(submits).toHaveLength(0);
  expect(pressKey(host, { key: "Enter", shiftKey: true })).toBe(false);
  expect(submits).toHaveLength(0);
  expect(pressKey(host, { key: "Enter", metaKey: true })).toBe(true);
  expect(pressKey(host, { key: "Enter", ctrlKey: true })).toBe(true);
  expect(submits).toHaveLength(2);
});

test("the send button advertises the keys of the current setting", () => {
  const host = mount(<Harness />);
  const send = () => host.querySelector('button[aria-label="Send"]')!;
  expect(send().getAttribute("aria-keyshortcuts")).toBe("Enter Meta+Enter Control+Enter");
  flushSync(() => setEnterInsertsNewline(true));
  expect(send().getAttribute("aria-keyshortcuts")).toBe("Meta+Enter Control+Enter");
});

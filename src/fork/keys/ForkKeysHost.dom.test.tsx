import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost/", width: 1502, height: 806 });
installActEnv();
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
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

const { ForkKeysHost, openForkKeysHelp } = await import("./ForkKeysHost");
const { FORK_KEYS, listedKeys, upstreamKeys } = await import("./registry");
const { chordText } = await import("./registry");
const { setLocale, resetLocaleForTests } = await import("@/lib/i18n");

let root: Root | null = null;
let host: HTMLElement;
const body = () => dom.document.body as unknown as HTMLElement;
const overlay = () => dom.document.querySelector("[data-fork-keys-help]") as HTMLElement | null;

beforeEach(async () => {
  resetLocaleForTests();
  body().replaceChildren();
  host = dom.document.createElement("div") as unknown as HTMLElement;
  body().appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<><button id="opener">open</button><textarea id="field" /><ForkKeysHost /></>); });
});
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; });

async function press(target: EventTarget, init: ConstructorParameters<typeof dom.KeyboardEvent>[1]) {
  await act(async () => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }) as unknown as Event); });
}
const opener = () => dom.document.getElementById("opener") as unknown as HTMLElement;

test("? closes the overlay on the Ukrainian layout too, where Shift+/ types a comma", async () => {
  await press(body() as unknown as EventTarget, { key: ",", code: "Slash", shiftKey: true });
  expect(overlay()).not.toBeNull();
  await act(async () => { overlay()!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: ",", code: "Slash", shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event); });
  expect(overlay()).toBeNull();
});

test("? opens the overlay from a focused button, on the US and the Ukrainian layout", async () => {
  await press(opener() as unknown as EventTarget, { key: "?", code: "Slash", shiftKey: true });
  expect(overlay()).not.toBeNull();
  await act(async () => { overlay()!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }) as unknown as Event); });
  expect(overlay()).toBeNull();
  await press(body() as unknown as EventTarget, { key: ",", code: "Slash", shiftKey: true });
  expect(overlay()).not.toBeNull();
});

test("Escape closes the overlay and the focus returns to the opener", async () => {
  opener().focus();
  await press(opener() as unknown as EventTarget, { key: "?", code: "Slash", shiftKey: true });
  expect(overlay()).not.toBeNull();
  await act(async () => { overlay()!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  expect(overlay()).toBeNull();
  expect(dom.document.activeElement as unknown).toBe(opener());
});

test("? is silent inside a text field, with Alt held and while another dialog is open", async () => {
  await press(dom.document.getElementById("field") as unknown as EventTarget, { key: "?", code: "Slash", shiftKey: true });
  expect(overlay()).toBeNull();
  await press(opener() as unknown as EventTarget, { key: "?", code: "Slash", shiftKey: true, altKey: true });
  expect(overlay()).toBeNull();
  const dialog = dom.document.createElement("div");
  dialog.setAttribute("aria-modal", "true");
  body().appendChild(dialog as unknown as Node);
  await press(opener() as unknown as EventTarget, { key: "?", code: "Slash", shiftKey: true });
  expect(overlay()).toBeNull();
  dialog.remove();
});

test("the menu's event opens the overlay", async () => {
  await act(async () => { openForkKeysHelp(); });
  expect(overlay()).not.toBeNull();
});

test("the overlay lists the fork keys and every upstream key, in both languages", async () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    await act(async () => { openForkKeysHelp(); });
    const rows = overlay()!;
    for (const entry of listedKeys(false)) {
      const row = rows.querySelector(`[data-fork-key-id="${entry.id}"]`);
      expect(row).not.toBeNull();
      expect((row!.textContent ?? "").trim().length).toBeGreaterThan(0);
      for (const chord of entry.keys) expect(row!.textContent).toContain(chordText(chord));
    }
    expect(FORK_KEYS.map((entry) => entry.id)).toContain("help.toggle");
    expect(rows.querySelector("[data-fork-enter-newline]")).not.toBeNull();
    await act(async () => { overlay()!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event); });
  }
});

test("the composer rows follow the Enter setting", () => {
  const on = Object.fromEntries(upstreamKeys(true).map((entry) => [entry.id, entry.keys.map((chord) => chordText(chord, "⌘"))]));
  const off = Object.fromEntries(upstreamKeys(false).map((entry) => [entry.id, entry.keys.map((chord) => chordText(chord, "⌘"))]));
  expect(off["composer.send"]).toEqual(["↩", "⌘↩"]);
  expect(off["composer.newline"]).toEqual(["⇧↩"]);
  expect(on["composer.send"]).toEqual(["⌘↩"]);
  expect(on["composer.newline"]).toEqual(["↩"]);
});

const { PALETTE_EVENT } = await import("../palette/events");

function listen() {
  const seen: unknown[] = [];
  const on = (event: Event) => seen.push((event as CustomEvent).detail);
  dom.addEventListener(PALETTE_EVENT, on as never);
  return { seen, stop: () => dom.removeEventListener(PALETTE_EVENT, on as never) };
}

test("P asks the palette for the waiting panel and A for the oldest decision, on the US and the Ukrainian layout, from the page and from a button", async () => {
  const { seen, stop } = listen();
  await press(body() as unknown as EventTarget, { key: "p", code: "KeyP" });
  await press(opener() as unknown as EventTarget, { key: "з", code: "KeyP" });
  await press(body() as unknown as EventTarget, { key: "a", code: "KeyA" });
  await press(opener() as unknown as EventTarget, { key: "ф", code: "KeyA" });
  stop();
  expect(seen).toEqual([
    { action: "command", id: "panel" }, { action: "command", id: "panel" },
    { action: "command", id: "oldestDecision" }, { action: "command", id: "oldestDecision" },
  ]);
});

test("P and A are silent in a field, with Alt held, on a held key and while a dialog is open", async () => {
  const { seen, stop } = listen();
  const field = dom.document.getElementById("field") as unknown as EventTarget;
  for (const key of ["p", "a"]) {
    await press(field, { key });
    await press(opener() as unknown as EventTarget, { key, altKey: true });
    await press(opener() as unknown as EventTarget, { key, repeat: true });
  }
  const dialog = dom.document.createElement("div");
  dialog.setAttribute("aria-modal", "true");
  body().appendChild(dialog as unknown as Node);
  await press(opener() as unknown as EventTarget, { key: "p" });
  await press(opener() as unknown as EventTarget, { key: "a" });
  dialog.remove();
  stop();
  expect(seen).toEqual([]);
});

test("G then A goes to Activity, not to the oldest decision", async () => {
  const { seen, stop } = listen();
  await press(body() as unknown as EventTarget, { key: "g" });
  await press(body() as unknown as EventTarget, { key: "a" });
  stop();
  expect(seen).toEqual([{ action: "go", to: { kind: "activity" } }]);
});

test("\\ asks the palette for focus mode on the US, Ukrainian and German layout, from the page and from a button", async () => {
  const { seen, stop } = listen();
  await press(body() as unknown as EventTarget, { key: "\\", code: "Backslash" });
  await press(opener() as unknown as EventTarget, { key: "ґ", code: "Backslash" });
  await press(opener() as unknown as EventTarget, { key: "#", code: "Backslash" });
  stop();
  expect(seen).toEqual([{ action: "command", id: "focus" }, { action: "command", id: "focus" }, { action: "command", id: "focus" }]);
});

test("\\ is silent in a field, with Alt, Meta or Shift held, on a held key and while a dialog is open", async () => {
  const { seen, stop } = listen();
  const field = dom.document.getElementById("field") as unknown as EventTarget;
  await press(field, { key: "\\", code: "Backslash" });
  await press(opener() as unknown as EventTarget, { key: "\\", code: "Backslash", altKey: true });
  await press(opener() as unknown as EventTarget, { key: "\\", code: "Backslash", metaKey: true });
  await press(opener() as unknown as EventTarget, { key: "|", code: "Backslash", shiftKey: true });
  await press(opener() as unknown as EventTarget, { key: "\\", code: "Backslash", repeat: true });
  const dialog = dom.document.createElement("div");
  dialog.setAttribute("aria-modal", "true");
  body().appendChild(dialog as unknown as Node);
  await press(opener() as unknown as EventTarget, { key: "\\", code: "Backslash" });
  dialog.remove();
  stop();
  expect(seen).toEqual([]);
});

test("the overlay lists the focus key as \\ in both languages", async () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    await act(async () => { openForkKeysHelp(); });
    const row = overlay()!.querySelector('[data-fork-key-id="focus.toggle"]') as HTMLElement | null;
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("\\");
    expect(row!.textContent).toContain(locale === "en" ? "Focus mode" : "Режим фокусу");
    await act(async () => { overlay()!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event); });
  }
});

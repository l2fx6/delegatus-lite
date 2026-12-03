import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost/", width: 1200, height: 800 });
installActEnv();

/** The Delegatus server's answer to a key check. */
let verifyAnswer: { status?: number; body: unknown } | "offline" = { body: { state: "valid" } };
const sent: { url: string; key: string | null }[] = [];

const KEY_STORAGE = "fork-buildstation-api-key";

const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, StorageEvent: dom.StorageEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  matchMedia: (q: string) => ({ matches: false, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  fetch: (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, key: new Headers(init?.headers).get("x-buildstation-key") });
    if (url !== "/api/fork/buildstation/verify") return Promise.resolve(Response.json({}, { status: 404 }));
    if (verifyAnswer === "offline") return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(Response.json(verifyAnswer.body, { status: verifyAnswer.status ?? 200 }));
  },
};
const SAVED = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { SAVED.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: OVERRIDES[key] }); } });
afterAll(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  for (const [key, descriptor] of SAVED) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});

const { BuildStationRow } = await import("./BuildStationRow");
const { clearApiKey, saveApiKey } = await import("./client");
const { resetLocaleForTests, setLocale } = await import("@/lib/i18n");

let root: Root | undefined;
const body = () => dom.document.body as unknown as HTMLElement;

/** Resolves once `ready()` holds, checked now and after every change to the page; no timer. */
function until(ready: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (ready()) return resolve();
    const observer = new dom.MutationObserver(() => { if (ready()) { observer.disconnect(); resolve(); } });
    observer.observe(dom.document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

async function mount() {
  const host = dom.document.createElement("div");
  body().appendChild(host as unknown as Node);
  root = createRoot(host as unknown as Element);
  await act(async () => { root!.render(<BuildStationRow variant="inline" />); });
}

async function openEditor() {
  await act(async () => { (body().querySelector("[data-fork-buildstation-switch]") as HTMLElement).click(); });
  expect(body().querySelector("[data-fork-buildstation-setup]")).not.toBeNull();
}

/** Types a key as the page does and presses Save; resolves once the answer has landed. */
async function typeAndSave(value: string) {
  const input = body().querySelector("[data-fork-buildstation-key-input]") as unknown as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  const save = [...body().querySelectorAll("button")].find((b) => b.textContent === currentSave)!;
  /* The click commits the verifying state inside act; the answer then lands on its own, and React commits it outside act. */
  await act(async () => { (save as unknown as HTMLElement).click(); });
  const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = flag.IS_REACT_ACT_ENVIRONMENT;
  flag.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await until(() => ![...body().querySelectorAll("button")].some((b) => b.disabled) && (errorText() !== null || setup() === null));
  } finally {
    flag.IS_REACT_ACT_ENVIRONMENT = before;
  }
}
/** The Save button's label in the locale under test. */
let currentSave = "Save";

const setup = () => body().querySelector("[data-fork-buildstation-setup]") as HTMLElement | null;
const errorText = () => setup()?.querySelector(".text-danger")?.textContent ?? null;

beforeEach(async () => {
  verifyAnswer = { body: { state: "valid" } };
  sent.length = 0;
  currentSave = "Save";
  resetLocaleForTests();
  setLocale("en");
  clearApiKey();
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  body().innerHTML = "";
  setLocale("en");
  resetLocaleForTests();
  dom.localStorage.clear();
});

const LOCALES = [
  { locale: "en", save: "Save", rejected: "BuildStation rejected this key. Check that you copied the whole key.", unreachable: "Could not reach BuildStation, so the key was not checked or saved. Try again later.", failed: "The Delegatus server could not check the key. Try again." },
  { locale: "uk", save: "Зберегти", rejected: "BuildStation відхилив цей ключ. Перевірте, чи скопійовано ключ повністю.", unreachable: "Не вдалося зв’язатися з BuildStation, тому ключ не перевірено й не збережено. Спробуйте пізніше.", failed: "Сервер Delegatus не зміг перевірити ключ. Спробуйте ще раз." },
] as const;

for (const text of LOCALES) {
  test(`${text.locale}: a rejected key, an unreachable BuildStation and a failed check each get their own message, and nothing is saved`, async () => {
    setLocale(text.locale);
    currentSave = text.save;
    await mount();
    await openEditor();

    verifyAnswer = { body: { state: "rejected" } };
    await typeAndSave("rk_one");
    expect(errorText()).toBe(text.rejected);

    verifyAnswer = { body: { state: "unreachable" } };
    await typeAndSave("rk_two");
    expect(errorText()).toBe(text.unreachable);

    verifyAnswer = { status: 500, body: { error: "failed", code: "failed" } };
    await typeAndSave("rk_three");
    expect(errorText()).toBe(text.failed);

    verifyAnswer = "offline";
    await typeAndSave("rk_four");
    expect(errorText()).toBe(text.failed);

    expect(new Set([text.rejected, text.unreachable, text.failed]).size).toBe(3);
    expect(setup()).not.toBeNull();
    expect(body().querySelector("[data-fork-buildstation]")).toBeNull();
    expect(dom.localStorage.getItem(KEY_STORAGE)).toBeNull();
    expect(sent.map((call) => call.key)).toEqual(["rk_one", "rk_two", "rk_three", "rk_four"]);
  });
}

test("the unreachable message does not say the key is wrong", () => {
  for (const text of LOCALES) {
    expect(text.unreachable.toLowerCase()).not.toContain(text.locale === "en" ? "invalid" : "недійсн");
    expect(text.unreachable).not.toBe(text.rejected);
  }
});

test("a valid key is kept in the browser, closes the editor and shows the row as connected; Remove takes it out of the browser", async () => {
  await mount();
  await openEditor();
  await typeAndSave("rk_good");
  expect(setup()).toBeNull();
  expect(body().querySelector("[data-fork-buildstation]")?.getAttribute("data-fork-buildstation")).toBe("on");
  expect(dom.localStorage.getItem(KEY_STORAGE)).toBe("rk_good");
  expect(sent.filter((call) => call.url.endsWith("/verify"))).toEqual([{ url: "/api/fork/buildstation/verify", key: "rk_good" }]);

  await openEditor();
  const remove = [...body().querySelectorAll("button")].find((b) => b.textContent === "Remove")!;
  await act(async () => { (remove as unknown as HTMLElement).click(); });
  expect(dom.localStorage.getItem(KEY_STORAGE)).toBeNull();
  expect(setup()).toBeNull();
  expect(body().querySelector("[data-fork-buildstation]")?.getAttribute("data-fork-buildstation")).toBe("off");
});

test("a key already in the browser shows the row as connected and is never re-verified", async () => {
  await act(async () => { saveApiKey("rk_kept"); });
  await mount();
  expect(body().querySelector("[data-fork-buildstation]")?.getAttribute("data-fork-buildstation")).toBe("on");
  expect(sent.filter((call) => call.url.endsWith("/verify"))).toEqual([]);
  /* Only the active-builds badge asks, through the proxy, and with the key. */
  expect(sent.every((call) => call.url.startsWith("/api/fork/buildstation/proxy/") && call.key === "rk_kept")).toBe(true);
});

test("a key changed in another tab updates the open row", async () => {
  await mount();
  expect(body().querySelector("[data-fork-buildstation]")?.getAttribute("data-fork-buildstation")).toBe("off");
  dom.localStorage.setItem(KEY_STORAGE, "rk_other");
  await act(async () => { dom.dispatchEvent(new dom.StorageEvent("storage", { key: KEY_STORAGE })); });
  expect(body().querySelector("[data-fork-buildstation]")?.getAttribute("data-fork-buildstation")).toBe("on");
});

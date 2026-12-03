import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
const KEYS = ["document", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element"] as const;
const VALS: Record<string, unknown> = { document: dom.document, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, Element: dom.Element };
const SAVED = new Map<string, PropertyDescriptor | undefined>();
for (const key of KEYS) { SAVED.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: VALS[key] }); }
afterAll(() => { for (const [key, descriptor] of SAVED) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });

const { formKeyBlocked, holdsText, singleKeyBlocked } = await import("./guard");

const body = dom.document.body as unknown as HTMLElement;
afterEach(() => { body.replaceChildren(); });

function put(html: string): HTMLElement {
  body.innerHTML = html;
  return body.firstElementChild as unknown as HTMLElement;
}
function press(target: EventTarget, init: ConstructorParameters<typeof dom.KeyboardEvent>[1] = { key: "n" }): KeyboardEvent {
  let seen!: KeyboardEvent;
  target.addEventListener("keydown", (event) => { seen = event as KeyboardEvent; }, { once: true });
  target.dispatchEvent(new dom.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }) as unknown as Event);
  return seen;
}
const blocked = (target: Element, init?: ConstructorParameters<typeof dom.KeyboardEvent>[1]) => singleKeyBlocked(press(target, init));

test("a focused button does not silence a single key", () => {
  const button = put("<button>go</button>");
  expect(blocked(button)).toBe(false);
  expect(blocked(button, { key: "N", shiftKey: true })).toBe(false);
  expect(blocked(button, { key: "?", shiftKey: true })).toBe(false);
  expect(blocked(body)).toBe(false);
});

test("text fields, selects and editable regions silence it", () => {
  for (const html of [
    "<input />", "<textarea></textarea>", "<select><option>a</option></select>",
    "<div contenteditable='true'>x</div>", "<div contenteditable>x</div>", "<div role='combobox'>x</div>", "<div role='textbox'>x</div>",
  ]) expect(blocked(put(html))).toBe(true);
  expect(blocked(put("<div contenteditable='false'>x</div>"))).toBe(false);
});

test("a dialog, a menu or a list box that holds the target silences it", () => {
  for (const role of ["dialog", "alertdialog", "menu", "listbox"]) {
    const holder = put(`<div role="${role}"><button>x</button></div>`);
    expect(blocked(holder.firstElementChild as HTMLElement)).toBe(true);
  }
  expect(blocked(put("<dialog><button>x</button></dialog>").firstElementChild as HTMLElement)).toBe(true);
});

test("an open modal or menu elsewhere silences it while the focus is on the page", () => {
  body.innerHTML = "<button id='b'>x</button><div aria-modal='true'></div>";
  expect(blocked(body)).toBe(true);
  body.innerHTML = "<button id='b'>x</button><div role='menu'></div>";
  expect(blocked(body.firstElementChild as HTMLElement)).toBe(true);
});

test("Alt, Ctrl, Meta, a handled event and an IME composition silence it", () => {
  const button = put("<button>go</button>");
  expect(blocked(button, { key: "n", altKey: true })).toBe(true);
  expect(blocked(button, { key: "n", ctrlKey: true })).toBe(true);
  expect(blocked(button, { key: "n", metaKey: true })).toBe(true);
  expect(blocked(button, { key: "n", isComposing: true })).toBe(true);
  button.addEventListener("keydown", (event) => event.preventDefault());
  expect(blocked(button)).toBe(true);
});

test("holdsText is true only for a field with something typed", () => {
  const area = put("<textarea></textarea>") as unknown as HTMLTextAreaElement;
  expect(holdsText(area)).toBe(false);
  area.value = "hello";
  expect(holdsText(area)).toBe(true);
  const input = put("<input type='text' />") as unknown as HTMLInputElement;
  expect(holdsText(input)).toBe(false);
  input.value = "x";
  expect(holdsText(input)).toBe(true);
  const check = put("<input type='checkbox' />") as unknown as HTMLInputElement;
  check.value = "on";
  expect(holdsText(check)).toBe(false);
  expect(holdsText(put("<button>x</button>"))).toBe(false);
  expect(holdsText(null)).toBe(false);
});

test("the bar's filter menu lists F only: F passes with it open, every other single key stays silent", () => {
  body.innerHTML = "<div role='menu' data-bar-filter-menu><button>x</button></div><button id='page'>p</button>";
  const inside = body.firstElementChild!.firstElementChild as HTMLElement;
  const page = body.lastElementChild as HTMLElement;
  for (const key of ["n", "N", "b", "/", "?", "u", "o", "["]) {
    expect(singleKeyBlocked(press(inside, { key })), `${key} inside the menu`).toBe(true);
    expect(singleKeyBlocked(press(page, { key })), `${key} on the page behind the menu`).toBe(true);
    expect(singleKeyBlocked(press(body, { key })), `${key} on the body behind the menu`).toBe(true);
  }
  for (const target of [inside, page, body]) expect(singleKeyBlocked(press(target, { key: "f" }), true)).toBe(false);
});

test("F is still silenced by any other open menu, and by the filter menu's text fields", () => {
  body.innerHTML = "<div role='menu' data-bar-filter-menu></div><div role='menu'><button>y</button></div>";
  expect(singleKeyBlocked(press(body, { key: "f" }), true)).toBe(true);
  body.innerHTML = "<div role='menu' data-bar-filter-menu><input /></div>";
  expect(singleKeyBlocked(press(body.querySelector("input")!, { key: "f" }), true)).toBe(true);
});

test("popovers without a menu role silence it: the rail menu, the access QR and the token filter", () => {
  for (const marker of ["data-rail-menu-panel", "data-qr-popover", "data-token-member-menu"]) {
    const holder = put(`<div ${marker}=""><button>x</button></div>`);
    expect(blocked(holder.firstElementChild as HTMLElement)).toBe(true);
    body.innerHTML = `<button id='b'>x</button><div ${marker}=""></div>`;
    expect(blocked(body.firstElementChild as HTMLElement)).toBe(true);
  }
});

const formBlocked = (target: Element, init?: ConstructorParameters<typeof dom.KeyboardEvent>[1]) => formKeyBlocked(press(target, init ?? { key: "1" }));

test("the form guard lets a key through inside the dialog that holds the focus, where the single-key guard is silent", () => {
  const holder = put("<div role='dialog' aria-modal='true'><fieldset><button>x</button></fieldset></div>");
  const button = holder.querySelector("button")!;
  expect(blocked(button, { key: "1" })).toBe(true);
  expect(formBlocked(button)).toBe(false);
});

test("the form guard is silent in a field, during an IME composition, with Ctrl or Meta and for a handled event", () => {
  expect(formBlocked(put("<textarea></textarea>"))).toBe(true);
  expect(formBlocked(put("<input />"))).toBe(true);
  expect(formBlocked(put("<div contenteditable='true'>x</div>"))).toBe(true);
  const button = put("<button>go</button>");
  expect(formBlocked(button, { key: "1", isComposing: true })).toBe(true);
  expect(formBlocked(button, { key: "1", ctrlKey: true })).toBe(true);
  expect(formBlocked(button, { key: "1", metaKey: true })).toBe(true);
  button.addEventListener("keydown", (event) => event.preventDefault());
  expect(formBlocked(button)).toBe(true);
});

test("the form guard does not block on Alt: the caller decides it", () => {
  expect(formBlocked(put("<button>go</button>"), { key: "1", altKey: true })).toBe(false);
});

test("an overlay that does not hold the target silences the form guard: the palette, the key list or a menu above the column", () => {
  body.innerHTML = "<section><button id='b'>x</button></section><div role='dialog' aria-modal='true' data-fork-palette></div>";
  expect(formBlocked(body.querySelector("#b")!)).toBe(true);
  body.innerHTML = "<section><button id='b'>x</button></section><div role='menu'></div>";
  expect(formBlocked(body.querySelector("#b")!)).toBe(true);
  body.innerHTML = "<div role='dialog' aria-modal='true'><button id='b'>x</button></div>";
  expect(formBlocked(body.querySelector("#b")!)).toBe(false);
});

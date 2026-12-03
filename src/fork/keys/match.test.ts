import { expect, test } from "bun:test";

import { isKey, isModEnter, isModKey, type KeyName } from "./match";

type Init = { key: string; code?: string; shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean };
const ev = (init: Init) => ({ code: "", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...init });
const is = (init: Init, name: KeyName) => isKey(ev(init), name);

test("a Latin key value matches in either case", () => {
  expect(is({ key: "n", code: "KeyN" }, "n")).toBe(true);
  expect(is({ key: "N", code: "KeyN", shiftKey: true }, "n")).toBe(true);
  expect(is({ key: "b", code: "KeyB" }, "n")).toBe(false);
});

test("the Ukrainian layout matches by the physical code", () => {
  expect(is({ key: "т", code: "KeyN" }, "n")).toBe(true);
  expect(is({ key: "и", code: "KeyB" }, "b")).toBe(true);
  expect(is({ key: "а", code: "KeyF" }, "f")).toBe(true);
  expect(is({ key: "щ", code: "KeyO" }, "o")).toBe(true);
  expect(is({ key: "г", code: "KeyU" }, "u")).toBe(true);
  expect(is({ key: "у", code: "KeyE" }, "e")).toBe(true);
  expect(is({ key: "р", code: "KeyH" }, "h")).toBe(true);
  expect(is({ key: "с", code: "KeyC" }, "c")).toBe(true);
  expect(is({ key: "ш", code: "KeyI" }, "i")).toBe(true);
  expect(is({ key: "і", code: "KeyS" }, "s")).toBe(true);
  expect(is({ key: "ь", code: "KeyM" }, "m")).toBe(true);
  expect(is({ key: "т", code: "KeyN" }, "b")).toBe(false);
});

test("punctuation: Latin by value, Ukrainian by code and Shift", () => {
  expect(is({ key: "/", code: "Slash" }, "/")).toBe(true);
  expect(is({ key: ".", code: "Slash" }, "/")).toBe(true);
  expect(is({ key: "х", code: "BracketLeft" }, "[")).toBe(true);
  expect(is({ key: "ї", code: "BracketRight" }, "]")).toBe(true);
  expect(is({ key: "[", code: "BracketLeft" }, "[")).toBe(true);
  expect(is({ key: ",", code: "Slash", shiftKey: true }, "?")).toBe(true);
  expect(is({ key: ",", code: "Slash", shiftKey: true }, "/")).toBe(false);
  expect(is({ key: ".", code: "Slash" }, "?")).toBe(false);
});

test("a US Shift+/ is the question mark and never the slash", () => {
  expect(is({ key: "?", code: "Slash", shiftKey: true }, "?")).toBe(true);
  expect(is({ key: "?", code: "Slash", shiftKey: true }, "/")).toBe(false);
});

test("Alt, Ctrl and Meta never make a bare key", () => {
  expect(is({ key: "´", code: "KeyE", altKey: true }, "e")).toBe(false);
  expect(is({ key: "c", code: "KeyC", metaKey: true }, "c")).toBe(false);
  expect(is({ key: "c", code: "KeyC", ctrlKey: true }, "c")).toBe(false);
  expect(is({ key: "/", code: "Slash", altKey: true }, "/")).toBe(false);
});

test("a Latin letter on another physical key stays that letter (Dvorak)", () => {
  expect(is({ key: "b", code: "KeyN" }, "n")).toBe(false);
  expect(is({ key: "n", code: "KeyL" }, "n")).toBe(true);
});

test("a modifier key press never matches", () => {
  expect(is({ key: "Shift", code: "ShiftLeft", shiftKey: true }, "n")).toBe(false);
});

test("Cmd/Ctrl+Enter is the send chord, without Shift, Alt or composition", () => {
  expect(isModEnter(ev({ key: "Enter", metaKey: true }))).toBe(true);
  expect(isModEnter(ev({ key: "Enter", ctrlKey: true }))).toBe(true);
  expect(isModEnter(ev({ key: "Enter" }))).toBe(false);
  expect(isModEnter(ev({ key: "Enter", metaKey: true, shiftKey: true }))).toBe(false);
  expect(isModEnter(ev({ key: "Enter", metaKey: true, altKey: true }))).toBe(false);
  expect(isModEnter(ev({ key: "Enter", metaKey: true, isComposing: true }))).toBe(false);
});

test("a punctuation value on a letter's physical key is not that letter (Dvorak, AZERTY)", () => {
  expect(is({ key: ".", code: "KeyE" }, "e")).toBe(false);
  expect(is({ key: ",", code: "KeyM" }, "m")).toBe(false);
  expect(is({ key: "1", code: "KeyN" }, "n")).toBe(false);
  expect(is({ key: "у", code: "KeyE" }, "e")).toBe(true);
});

test("Cmd+K and Ctrl+K match on either layout, and only without Shift, Alt or composition", () => {
  const mod = (init: Init) => isModKey(ev(init), "k");
  expect(mod({ key: "k", code: "KeyK", metaKey: true })).toBe(true);
  expect(mod({ key: "K", code: "KeyK", ctrlKey: true })).toBe(true);
  expect(mod({ key: "л", code: "KeyK", metaKey: true })).toBe(true);
  expect(mod({ key: "k", code: "KeyK" })).toBe(false);
  expect(mod({ key: "k", code: "KeyK", metaKey: true, shiftKey: true })).toBe(false);
  expect(mod({ key: "k", code: "KeyK", ctrlKey: true, altKey: true })).toBe(false);
  expect(mod({ key: "k", code: "KeyK", metaKey: true, isComposing: true })).toBe(false);
  expect(mod({ key: "j", code: "KeyJ", metaKey: true })).toBe(false);
  expect(mod({ key: ".", code: "KeyK", metaKey: true })).toBe(false);
});

test("Backslash: US by value, Ukrainian and German by the physical key, never with Shift or a modifier", () => {
  expect(is({ key: "\\", code: "Backslash" }, "\\")).toBe(true);
  expect(is({ key: "ґ", code: "Backslash" }, "\\")).toBe(true);
  expect(is({ key: "#", code: "Backslash" }, "\\")).toBe(true);
  expect(is({ key: "|", code: "Backslash", shiftKey: true }, "\\")).toBe(false);
  expect(is({ key: "\\", code: "Backslash", altKey: true }, "\\")).toBe(false);
  expect(is({ key: "\\", code: "Backslash", metaKey: true }, "\\")).toBe(false);
  expect(is({ key: "\\", code: "Backslash", ctrlKey: true }, "\\")).toBe(false);
  expect(is({ key: "a", code: "Backslash" }, "\\")).toBe(false);
});

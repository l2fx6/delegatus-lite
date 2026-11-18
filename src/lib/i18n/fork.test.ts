import { expect, test } from "bun:test";

import { en } from "./en";
import { forkEn } from "./fork.en";
import { forkUk } from "./fork.uk";
import { translate } from "./core";

test("both fork dictionaries carry the same keys", () => {
  expect(Object.keys(forkUk).sort()).toEqual(Object.keys(forkEn).sort());
});

test("every fork key is prefixed and none shadows an upstream key", () => {
  for (const key of Object.keys(forkEn)) {
    expect(key.startsWith("fork.")).toBe(true);
    expect(key in en).toBe(false);
  }
});

test("fork strings resolve in both languages, with their parameters", () => {
  expect(translate("uk", "fork.keys.title")).toBe("Клавіші");
  expect(translate("en", "fork.keys.title")).toBe("Keyboard shortcuts");
  expect(translate("en", "fork.composer.sendKeys.enter", { label: "Send", mod: "⌘" })).toBe("Send · Enter or ⌘↩");
  expect(translate("uk", "fork.form.sendKeys", { mod: "Ctrl" })).toBe("Ctrl↩ — надіслати");
});

test("no fork string is empty", () => {
  for (const dict of [forkEn, forkUk] as Record<string, unknown>[]) {
    for (const value of Object.values(dict)) expect(String(value).trim().length).toBeGreaterThan(0);
  }
});


test("Reports file counts interpolate in both languages", () => {
  expect(translate("en", "fork.reports.files", { count: 3 })).toBe("Files · 3");
  expect(translate("uk", "fork.reports.files", { count: 3 })).toBe("Файли · 3");
});

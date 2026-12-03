import { expect, test } from "bun:test";

import { en } from "@/lib/i18n/en";
import { forkEn } from "@/lib/i18n/fork.en";
import type { TFunction } from "@/lib/i18n/core";

import { copyLinkItem } from "./linkItem";

const t: TFunction = (key) => String((en as Record<string, unknown>)[key] ?? (forkEn as Record<string, unknown>)[key] ?? key);
const where = { origin: "http://host:3000", pathname: "/" };

function item(ref: Parameters<typeof copyLinkItem>[0], deps: Partial<Parameters<typeof copyLinkItem>[1]>) {
  const shown: { text: string; error: boolean }[] = [];
  const built = copyLinkItem(ref, { t, where, show: (text, _undo, options) => { shown.push({ text, error: Boolean(options?.error) }); }, ...deps });
  if (built.type !== "item") throw new Error("not an item");
  return { built, shown };
}

test("copying a task's link writes its address and says so", async () => {
  const written: string[] = [];
  const { built, shown } = item({ kind: "task", id: "t 1" }, { clipboard: { writeText: async (text) => { written.push(text); } } });
  built.onSelect();
  await Promise.resolve();
  await Promise.resolve();
  expect(written).toEqual(["http://host:3000/#task=t%201"]);
  expect(shown).toEqual([{ text: t("fork.addresses.linkCopied"), error: false }]);
});

test("a refused or missing clipboard is an error, not a silent success", async () => {
  const missing = item({ kind: "pipeline", id: "p1" }, { clipboard: null });
  missing.built.onSelect();
  expect(missing.shown).toEqual([{ text: t("fork.addresses.linkNotCopied"), error: true }]);
  const refused = item({ kind: "pipeline", id: "p1" }, { clipboard: { writeText: () => Promise.reject(new Error("denied")) } });
  refused.built.onSelect();
  await Promise.resolve();
  await Promise.resolve();
  expect(refused.shown).toEqual([{ text: t("fork.addresses.linkNotCopied"), error: true }]);
});

test("the pipeline item and the task item are told apart by label", () => {
  const task = item({ kind: "task", id: "a" }, {}).built;
  const lane = item({ kind: "pipeline", id: "a" }, {}).built;
  expect(task.label).not.toBe(lane.label);
});

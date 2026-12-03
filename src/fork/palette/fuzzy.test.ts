import { expect, test } from "bun:test";

import { normalize, score } from "./fuzzy";

test("case, accents and the Ukrainian й/ї do not matter", () => {
  expect(normalize("Йога Їжак Café")).toBe("иога іжак cafe");
  expect(score("ІЖАК", ["їжак"])).not.toBeNull();
  expect(score("cafe", ["Café"])).not.toBeNull();
});

test("an empty query matches everything at zero", () => {
  expect(score("   ", ["anything"])).toBe(0);
});

test("exact beats prefix beats word start beats fragment beats scattered letters", () => {
  const exact = score("task", ["task"])!;
  const prefix = score("task", ["tasks list"])!;
  const word = score("task", ["new task"])!;
  const fragment = score("task", ["subtask"])!;
  const scattered = score("tsk", ["task"])!;
  expect(exact).toBeGreaterThan(prefix);
  expect(prefix).toBeGreaterThan(word);
  expect(word).toBeGreaterThan(fragment);
  expect(fragment).toBeGreaterThan(scattered);
  expect(scattered).toBeGreaterThan(0);
});

test("every word of the query must match, in any order", () => {
  expect(score("open board", ["Board of the open tasks"])).not.toBeNull();
  expect(score("open missing", ["Board of the open tasks"])).toBeNull();
});

test("letters out of order do not match", () => {
  expect(score("kst", ["task"])).toBeNull();
});

test("Ukrainian text matches in the Ukrainian layout and the Latin one does not leak into it", () => {
  expect(score("нова зад", ["Нова задача"])).not.toBeNull();
  expect(score("nova", ["Нова задача"])).toBeNull();
});

test("the best haystack counts", () => {
  expect(score("zeta", ["alpha", "zeta"])).toBe(1000);
});

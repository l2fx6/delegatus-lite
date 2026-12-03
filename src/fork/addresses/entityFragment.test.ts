import { expect, test } from "bun:test";

import { entityBoardKey, entityFragment, entityLink, parseEntityFragment } from "./entityFragment";

test("a task and a pipeline address parse to their id", () => {
  expect(parseEntityFragment("#task=t-1")).toEqual({ kind: "task", id: "t-1" });
  expect(parseEntityFragment("#pipeline=lane%2F1")).toEqual({ kind: "pipeline", id: "lane/1" });
});

test("anything that is not a whole address is refused", () => {
  for (const hash of ["", "#", "#task=", "#task=%20", "#task=%E0%A4%A", "#pipelines", "#c=1", "#taskx=1", `#task=${"a".repeat(257)}`]) {
    expect(parseEntityFragment(hash)).toBeNull();
  }
});

test("what is written reads back as the same address, ids with separators included", () => {
  for (const ref of [{ kind: "task", id: "t-1" }, { kind: "pipeline", id: "a b/c#d?e" }] as const) {
    expect(parseEntityFragment(entityFragment(ref))).toEqual(ref);
  }
  expect(entityLink({ kind: "task", id: "t 1" }, { origin: "http://host:1", pathname: "/" })).toBe("http://host:1/#task=t%201");
});

test("the board keys are the ones the focus index anchors cards under", () => {
  expect(entityBoardKey({ kind: "task", id: "x" })).toBe("task::x");
  expect(entityBoardKey({ kind: "pipeline", id: "x" })).toBe("group::pipeline::x");
});

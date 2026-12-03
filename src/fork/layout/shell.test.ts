import { expect, test } from "bun:test";

import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";

import { evaluateShellQuery } from "./evaluateQuery";
import { FORK_FINE_MIN_HEIGHT, FORK_FINE_MIN_WIDTH, forkMobileLayout, forkMobileLayoutQuery, readPrimaryPointer, type PrimaryPointer } from "./shell";

const layout = (width: number, height: number, pointer: PrimaryPointer) => forkMobileLayout({ width, height, pointer }, 640, 600);

test("a fine pointer keeps the desktop shell down to 560 × 420", () => {
  expect(FORK_FINE_MIN_WIDTH).toBe(560);
  expect(FORK_FINE_MIN_HEIGHT).toBe(420);
  for (const [w, h] of [[1502, 1000], [1502, 806], [1250, 760], [1000, 700], [800, 600], [600, 500], [844, 450], [560, 420]]) {
    expect(layout(w, h, "fine")).toBe(false);
  }
  expect(layout(559, 800, "fine")).toBe(true);
  expect(layout(800, 419, "fine")).toBe(true);
});

test("a coarse or absent pointer keeps upstream's 640 × 600 on both axes", () => {
  for (const pointer of ["coarse", "none"] as const) {
    expect(layout(390, 844, pointer)).toBe(true);
    expect(layout(430, 932, pointer)).toBe(true);
    expect(layout(844, 390, pointer)).toBe(true);
    expect(layout(600, 500, pointer)).toBe(true);
    expect(layout(639, 600, pointer)).toBe(true);
    expect(layout(640, 599, pointer)).toBe(true);
    expect(layout(640, 600, pointer)).toBe(false);
    expect(layout(1280, 800, pointer)).toBe(false);
  }
});

test("the query spells the five-part rule with no `not (…)`", () => {
  const query = forkMobileLayoutQuery(640, 600);
  expect(query).toBe(MOBILE_LAYOUT_QUERY);
  expect(query).toBe(
    "(max-width: 559px), (max-height: 419px), (pointer: coarse) and (max-width: 639px), (pointer: coarse) and (max-height: 599px), (pointer: none) and (max-width: 639px), (pointer: none) and (max-height: 599px)",
  );
  expect(query).not.toContain("not ");
});

test("the query and the predicate agree on a 300–1600 × 300–1000 grid for every pointer", () => {
  const query = forkMobileLayoutQuery(640, 600);
  let cells = 0;
  for (const pointer of ["fine", "coarse", "none"] as const) {
    for (let width = 300; width <= 1600; width += 20) {
      for (let height = 300; height <= 1000; height += 20) {
        expect(evaluateShellQuery(query, { width, height, pointer })).toBe(forkMobileLayout({ width, height, pointer }, 640, 600));
        cells += 1;
      }
    }
  }
  expect(cells).toBe(3 * 66 * 36);
  for (const [width, height] of [[559, 420], [560, 419], [560, 420], [639, 599]]) {
    for (const pointer of ["fine", "coarse"] as const) expect(evaluateShellQuery(query, { width, height, pointer })).toBe(forkMobileLayout({ width, height, pointer }, 640, 600));
  }
});

test("the primary pointer is read from the same three media queries the shell asks", () => {
  const answers = (pointer: PrimaryPointer | null) => (query: string) => query === `(pointer: ${pointer})`;
  expect(readPrimaryPointer(answers("fine"))).toBe("fine");
  expect(readPrimaryPointer(answers("coarse"))).toBe("coarse");
  expect(readPrimaryPointer(answers("none"))).toBe("none");
  expect(readPrimaryPointer(answers(null))).toBeUndefined();
});

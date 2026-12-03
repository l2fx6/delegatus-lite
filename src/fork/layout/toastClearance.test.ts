import { describe, expect, test } from "bun:test";

import { toastRoom } from "./toastClearance";

describe("toastRoom", () => {
  test("reaches from the page's top to 8 px under the toast, rounding up", () => {
    expect(toastRoom(116, 48)).toBe(76);
    expect(toastRoom(116.2, 48)).toBe(77);
  });
  test("is nothing when the toast ends above the page", () => {
    expect(toastRoom(30, 48)).toBe(0);
    expect(toastRoom(Number.NaN, 48)).toBe(0);
    expect(toastRoom(116, Number.NaN)).toBe(0);
  });
});

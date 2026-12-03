import { expect, test } from "bun:test";

import type { PresencePayloadV1 } from "./types";
import { validatePresence, ViewValidationError } from "./validation";

function presence(overrides: Record<string, unknown> = {}): PresencePayloadV1 {
  return {
    schemaVersion: 1, viewSessionId: "view-a", deviceId: "desktop", device: { kind: "desktop", browser: "chrome" }, visibility: "visible",
    sequence: 1, inputSequence: 1, project: "viewer", mode: "scheme", viewport: { width: 100, height: 100, dpr: 1 }, camera: null,
    focusedPath: null, selectedPaths: [], visiblePaths: [], board: { renderedRevision: 1, durableRevision: 1, sync: "current" }, ...overrides,
  } as PresencePayloadV1;
}

test("a heartbeat may carry the primary pointer, and an unknown pointer is refused", () => {
  for (const pointer of ["fine", "coarse", "none"] as const) expect(validatePresence(presence({ pointer })).pointer).toBe(pointer);
  expect(() => validatePresence(presence({ pointer: "stylus" }))).toThrow(ViewValidationError);
});

test("an old heartbeat without the field stays valid and gains none", () => {
  expect("pointer" in validatePresence(presence())).toBe(false);
});

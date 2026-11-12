import { describe, expect, test } from "bun:test";

import { formatAgentFragment, isAgentKey, parseAgentFragment } from "./agentFragment";

const ID = `agent-${"0123456789abcdef".repeat(2)}`;

describe("agent fragments", () => {
  test("format and parse round-trip", () => {
    expect(formatAgentFragment(ID)).toBe(`#a=${ID}`);
    expect(parseAgentFragment(formatAgentFragment(ID))).toBe(ID);
    expect(isAgentKey(ID)).toBe(true);
  });

  test("an artifact payload, a short key and a trailing path are not agents", () => {
    for (const hash of ["#a=/tmp/x.html", "#a=agent-short", `#a=${ID}/x`, `#a=${ID}0`, `#p=${ID}`, "#a=", ""]) {
      expect(parseAgentFragment(hash)).toBeNull();
    }
    expect(isAgentKey("agent-short")).toBe(false);
    expect(isAgentKey(null)).toBe(false);
  });
});

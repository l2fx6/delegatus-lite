import { describe, expect, test } from "bun:test";

import { matchAllowed } from "./allowlist";

const match = (method: string, path: string, query = "") => matchAllowed(method, path.split("/").filter(Boolean), new URLSearchParams(query));

describe("BuildStation proxy allowlist", () => {
  test("every call the client makes is allowed, with its method and body", () => {
    const calls: Array<[string, string, boolean]> = [
      ["GET", "/api/projects", false],
      ["GET", "/api/projects/p1", false],
      ["GET", "/api/projects/p1/presets", false],
      ["GET", "/api/projects/p1/builds", false],
      ["GET", "/api/projects/p1/builds/b1", false],
      ["GET", "/api/builds", false],
      ["POST", "/api/projects/p1/builds", true],
      ["POST", "/api/projects/p1/presets/s1/trigger", true],
      ["POST", "/api/projects/p1/builds/b1/cancel", false],
      ["POST", "/api/projects/p1/builds/b1/retry", false],
    ];
    for (const [method, path, body] of calls) {
      expect(match(method, path)).toEqual({ path, method: method as "GET" | "POST", body, query: "" });
    }
  });

  test("anything else is refused: other paths, other methods, odd identifiers", () => {
    const refused: Array<[string, string]> = [
      ["GET", "/"],
      ["GET", "/api"],
      ["GET", "/api/users"],
      ["GET", "/api/me"],
      ["GET", "/api/projects/p1/members"],
      ["GET", "/api/projects/p1/builds/b1/cancel"],
      ["GET", "/api/projects/p1/builds/b1/retry"],
      ["GET", "/api/projects/p1/presets/s1/trigger"],
      ["POST", "/api/projects"],
      ["POST", "/api/builds"],
      ["POST", "/api/projects/p1"],
      ["PUT", "/api/projects/p1"],
      ["DELETE", "/api/projects/p1"],
      ["DELETE", "/api/projects/p1/builds/b1"],
      ["PATCH", "/api/projects/p1/builds/b1"],
      ["GET", "/admin/projects"],
      ["GET", "/api/projects/p1/builds/b1/extra/deeper"],
    ];
    for (const [method, path] of refused) expect(match(method, path)).toBeNull();
    for (const id of ["..", ".", "a/b", "a b", "a?x=1", "a#b", "", "a%2Fb", "x".repeat(129), "é"]) {
      expect(matchAllowed("GET", ["api", "projects", id], new URLSearchParams())).toBeNull();
      expect(matchAllowed("POST", ["api", "projects", id, "builds"], new URLSearchParams())).toBeNull();
    }
  });

  test("only the documented query parameters are forwarded, and only valid ones", () => {
    expect(match("GET", "/api/projects", "q=sand&evil=1&limit=5")?.query).toBe("?q=sand");
    expect(match("GET", "/api/projects", "q=a%26b%3D1")?.query).toBe("?q=a%26b%3D1");
    expect(match("GET", "/api/projects", `q=${"x".repeat(201)}`)?.query).toBe("");
    expect(match("GET", "/api/projects/p1/builds", "limit=20&q=x")?.query).toBe("?limit=20");
    for (const limit of ["0", "101", "-1", "1e2", "abc", "20abc", ""]) expect(match("GET", "/api/projects/p1/builds", `limit=${limit}`)?.query).toBe("");
    expect(match("GET", "/api/projects/p1", "q=x&limit=5")?.query).toBe("");
    expect(match("GET", "/api/builds", "q=x")?.query).toBe("");
  });
});

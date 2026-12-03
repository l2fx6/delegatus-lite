import { afterEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import type { MergeReadinessReader } from "@/lib/forge/mergeReadiness";

mock.module("@/lib/pipelines/engine", () => ({ getPipeline: (id: string) => id === "lane" ? { id } : null }));
const { GET } = await import("./route");
const host = globalThis as typeof globalThis & { __llvMergeReadiness?: MergeReadinessReader };
const original = host.__llvMergeReadiness;
afterEach(() => { host.__llvMergeReadiness = original; });
const context = (id = "lane") => ({ params: Promise.resolve({ id }) });
const request = (headers: Record<string, string> = {}) => new NextRequest("http://127.0.0.1/api/pipelines/lane/merge-readiness", { headers: { host: "127.0.0.1", ...headers } });

test("only a direct operator session reads readiness; no refused caller reaches GitHub", async () => {
  let reads = 0;
  host.__llvMergeReadiness = { read: async () => { reads++; return { error: "fixture" } as never; } };
  for (const headers of [{}, internalServiceHeaders("mcp"), { [VIEWER_SPAWN_CAPABILITY_HEADER]: "invalid-agent" }, { origin: "https://foreign.invalid" }]) {
    expect((await GET(request(headers), context())).status).toBe(403);
  }
  expect(reads).toBe(0);
  const browser = { cookie: `llv_operator=${soloBrowserSession()}` };
  expect((await GET(request(browser), context("missing"))).status).toBe(404);
  const response = await GET(request(browser), context());
  expect(response.status).toBe(200); expect(reads).toBe(1);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

test("revoking a session during the forge read withholds its answer", async () => {
  const previous = process.env.LLV_TOKEN;
  const req = request({ cookie: `llv_operator=${soloBrowserSession()}` });
  host.__llvMergeReadiness = { read: async () => { process.env.LLV_TOKEN = "changed-fixture-generation"; return { error: "private response" } as never; } };
  try { expect((await GET(req, context())).status).toBe(403); }
  finally { if (previous === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = previous; }
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { NextRequest } from "next/server";

setDefaultTimeout(60_000);

/* `ask_agent` through the MCP service, the real control transport and the real
   Viewer route (docs/design/agents-entity.md §6.1). Only the engine launch is a
   stand-in. A refusal made before an ask is admitted starts nothing and leaves no
   receipt, so the same key asks again once its cause is gone. Every id and name
   here is invented. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-agent-ask-refusals-"));
const environment: Record<string, string> = {
  LLV_STATE_DIR: path.join(sandbox, "state"),
  LLV_VIEWER_CONTROL_TOKEN: "fixture-control-token",
};
const previous = Object.fromEntries(Object.keys({ ...environment, LLV_VIEWER_CONTROL_URL: 1 }).map(key => [key, process.env[key]]));
fs.mkdirSync(environment.LLV_STATE_DIR!, { recursive: true });
Object.assign(process.env, environment);

const { viewerMcpBindings, viewerMcpToolPolicy, productionViewerControlDependencies } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");
const { archiveAgent, closeAgentStoreForTests, createAgent, restoreAgent } = await import("@/lib/agents/store");
const { closeAskStoreForTests, settleAsk, AGENT_ASK_CALLER_OPEN_MAX } = await import("@/lib/agents/asks");
const { askAgentResponse } = await import("@/lib/agents/askHttp");
const { AgentRegistry } = await import("@/lib/agent/registry");
type Domain = import("./bindings").ViewerMcpDomainDependencies;
type AskDependencies = import("@/lib/agents/ask").AskDependencies;

const AGENT = `agent-${"4".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const SEAT = { kind: "manager" as const, conversationId: "conversation_puzzle-seat", role: "orchestrator" };
createAgent({ fields: { name: "Game Designer", description: "Designs puzzle mechanics.", level: "analyse", concurrency: 1 }, now: T0, mintId: () => AGENT });

let mint = 0;
const spawns: Record<string, unknown>[] = [];
const askDependencies: AskDependencies = {
  now: () => T0,
  mintRunId: () => `ask_${(++mint).toString(16).padStart(24, "0")}`,
  callerConversation: id => id === SEAT.conversationId ? { project: "repo-puzzle", memberships: [{ kind: "orchestrator", containerId: "repo-puzzle", role: "orchestrator", slot: "seat" }] } : null,
  spawn: async (body) => {
    spawns.push(body);
    return { status: 201, body: { ok: true, conversationId: `conversation_run-${spawns.length}` } };
  },
  conversationForAttempt: () => null,
  attachments: {},
};

let hits = 0;
const viewer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    hits += 1;
    const url = new URL(request.url);
    if (url.pathname !== "/api/agents/ask") return new Response("not found", { status: 404 });
    const forwarded = new NextRequest(request.url, { method: request.method, headers: request.headers, body: await request.text() });
    return askAgentResponse(forwarded, async () => askDependencies);
  },
});
const origin = `http://127.0.0.1:${viewer.port}`;
process.env.LLV_VIEWER_CONTROL_URL = origin;

afterAll(() => {
  viewer.stop(true);
  closeAgentStoreForTests();
  closeAskStoreForTests();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const emptyRegistry = new AgentRegistry(path.join(sandbox, "registry.json"));
function service(caller: { kind: "manager" | "agent"; conversationId: string; role: string | null }) {
  const domain = {
    callerAttribution: () => caller,
    attentionAuthority: () => ({ kind: "worker", conversationId: caller.conversationId, role: caller.role }),
    conversationMemberships: () => [],
    registrySnapshot: () => emptyRegistry.readOnlySnapshot(),
    authorizedSeats: () => [],
  } as unknown as Domain;
  const bindings = viewerMcpBindings(undefined, productionViewerControlDependencies(), domain);
  return createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
}

const question = "Which mechanic fits a cozy puzzle?";

test("a refused ask names its reason at the top level, leaves no receipt, and the same key asks again once the cause is gone", async () => {
  const call = service(SEAT);
  const args = { clientRequestId: "refused-then-ok-1", agent: AGENT, question };
  archiveAgent(AGENT, 1, T0);
  const refused = await call.callTool("ask_agent", args);
  expect(refused).toMatchObject({ ok: false, code: "agent_archived", retryable: false });
  expect(hits).toBe(1);
  expect(spawns).toEqual([]);

  restoreAgent(AGENT, 2, T0);
  const admitted = await call.callTool("ask_agent", args);
  expect(admitted).toMatchObject({ ok: true, replayed: false, state: "running" });
  expect(hits).toBe(2);
  expect(spawns).toHaveLength(1);

  /* The admitted ask is receipted: the same key replays and reaches nothing. */
  const again = await call.callTool("ask_agent", args);
  expect(again).toMatchObject({ ok: true, replayed: true });
  expect(hits).toBe(2);
  expect(spawns).toHaveLength(1);
});

test("an over-quota caller is refused retryably with a named code, and the same key is let in once one of its asks ends", async () => {
  const call = service(SEAT);
  const admitted: string[] = [];
  let refused: Record<string, unknown> | null = null;
  const over = { clientRequestId: "over-quota-0001", agent: AGENT, question };
  for (let index = 0; index <= AGENT_ASK_CALLER_OPEN_MAX && !refused; index += 1) {
    const result = await call.callTool("ask_agent", { clientRequestId: `fill-${String(index).padStart(6, "0")}`, agent: AGENT, question }) as unknown as Record<string, unknown>;
    if (result.ok === true) admitted.push(result.runId as string);
    else refused = result;
  }
  expect(refused).toMatchObject({ ok: false, code: "agent_ask_quota", retryable: true });
  const launched = spawns.length;
  expect(await call.callTool("ask_agent", over)).toMatchObject({ ok: false, code: "agent_ask_quota", retryable: true });
  expect(spawns.length).toBe(launched);

  /* One of the caller's asks ends: its slot is free, and the refused key was never spent. */
  settleAsk(admitted[0]!, { state: "answered", now: T0, deliver: false });
  expect(await call.callTool("ask_agent", over)).toMatchObject({ ok: true, replayed: false });
});

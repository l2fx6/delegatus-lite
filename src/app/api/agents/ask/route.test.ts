import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { RuntimeHostClient } from "@/lib/runtime/client";

/**
 * Asking an agent through the Viewer route, the real spawn command and a real
 * registry (docs/design/agents-entity.md §6.1–§6.4). Only the engine process
 * is a stand-in. Every id, name and account here is invented.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-ask-route-"));
const environment = {
  LLV_STATE_DIR: path.join(sandbox, "state"),
  LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
  LLV_SPAWN_TRANSPORT: "structured",
  LLV_STRUCTURED_HOSTS: "1",
  LLV_RUNTIME_EVENTS: "1",
  LLV_RUNTIME_HOST_SOCKET: path.join(sandbox, "runtime.sock"),
  NEXT_PUBLIC_RUNTIME_UI: "1",
};
const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
Object.assign(process.env, environment);

const { AgentRegistry } = await import("@/lib/agent/registry");
const { rotateOperatorSpawnCapability } = await import("@/lib/agent/operatorCapability");
const { internalServiceHeaders, INTERNAL_SERVICE_HEADER } = await import("@/lib/agent/callerClaims");
const { conversationProjectKey } = await import("@/lib/accounts/conversationProject");
const { createAgent, closeAgentStoreForTests } = await import("@/lib/agents/store");
const { closeAskStoreForTests, getAsk, agentAskQueue } = await import("@/lib/agents/asks");
const { agentEngineAccessForConversation } = await import("@/lib/agents/engineAccess");
const { askAgentResponse } = await import("@/lib/agents/askHttp");
const { askCallerFromSnapshot, askSpawnSeams, drainHeld, pumpAgentAsks } = await import("@/lib/agents/ask");
const { drainFile, releaseDrain, writeDrain } = await import("@/lib/selfUpdate/drain");
const { projectInfoFromCwd } = await import("@/lib/scanner/describe");
const { POST: spawnPost } = await import("../../spawn/route");
type SpawnDependencies = NonNullable<Parameters<typeof spawnPost.withDependencies>[1]>;
type AskDependencies = import("@/lib/agents/ask").AskDependencies;
type ViewerConversationId = import("@/lib/accounts/migration/contracts").ViewerConversationId;

afterAll(() => {
  closeAgentStoreForTests();
  closeAskStoreForTests();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const AGENT = `agent-${"5".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const project = path.join(sandbox, "puzzle-project");
fs.mkdirSync(project, { recursive: true });

let mint = 0;
function harness() {
  const store = new AgentRegistry(path.join(fs.mkdtempSync(path.join(sandbox, "registry-")), "registry.json"));
  const account = { engine: "claude" as const, accountId: "account-fixture", kind: "managed" as const,
    home: path.join(sandbox, "account"), transcriptRoot: path.join(sandbox, "projects"), env: { NODE_ENV: "test" as const } };
  const launched: { cwd: string; project: string | null | undefined; conversationId: string }[] = [];
  const dependencies: SpawnDependencies = {
    ...spawnPost.productionDependencies,
    registry: () => store, assertStructuredRuntime: () => {}, engineReadiness: () => "connected",
    resolveHealthySpawnAccount: async () => account, resolveSpawnAccount: () => account,
    runtimeHostClient: () => ({} as RuntimeHostClient), defer: work => { void work(); }, storeImages: () => [],
    preflightProtocol: async () => {},
    spawnStructuredConversation: async input => {
      launched.push({ cwd: input.spec.cwd, project: input.spec.launchProfile?.project, conversationId: input.receipt.conversationId });
      return { ok: true, target: null, path: null, effectivePermissionMode: "default", launchId: input.receipt.launchId,
        conversationId: input.receipt.conversationId, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
    },
  };
  const capability = rotateOperatorSpawnCapability();
  const post = async (body: Record<string, unknown>, seams: Partial<SpawnDependencies> = {}) => {
    const response = await spawnPost.withDependencies(new NextRequest("http://127.0.0.1/api/spawn", {
      method: "POST",
      headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin", "x-llv-spawn-capability": capability },
      body: JSON.stringify(body),
    }), { ...dependencies, ...seams });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const ask: AskDependencies = {
    now: () => T0,
    mintRunId: () => `ask_${(++mint).toString(16).padStart(24, "0")}`,
    callerConversation: id => askCallerFromSnapshot(store.curatorConversationSnapshot(id), id, conversationProjectKey),
    drainHeld,
    spawn: (body, launch) => post(body, askSpawnSeams(launch)),
    conversationForAttempt: attempt => store.spawnReceiptForClientAttempt(attempt)?.conversationId ?? null,
  };
  const request = (body: unknown, headers: Record<string, string> = internalServiceHeaders("mcp")) => askAgentResponse(new NextRequest("http://127.0.0.1/api/agents/ask", {
    method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers },
    body: JSON.stringify(body),
  }), async () => ask);
  return { store, launched, post, request, ask };
}

let created = false;
function ensureAgent() {
  if (created) return;
  createAgent({ fields: { name: "Game Designer", description: "Designs puzzle mechanics.", level: "work", concurrency: 2 }, now: T0, mintId: () => AGENT });
  created = true;
}

async function seatConversation(run: ReturnType<typeof harness>, attempt: string): Promise<string> {
  const response = await run.post({ title: "Seat", engine: "claude", model: "sonnet", prompt: "orchestrate", cwd: project, clientAttemptId: attempt });
  expect(response.status).toBeLessThan(400);
  return response.body.conversationId as string;
}

test("a request without the MCP server's claim is refused as forged, whatever caller it states, and launches nothing", async () => {
  ensureAgent();
  const run = harness();
  const seat = await seatConversation(run, "seat-forged-0001");
  run.launched.length = 0;
  const body = { clientRequestId: "forged-request-1", agent: AGENT, question: "Hello?", level: "answer", caller: { kind: "manager", conversationId: seat } };
  for (const headers of [{}, { [INTERNAL_SERVICE_HEADER]: `mcp.${"0".repeat(64)}` }, internalServiceHeaders("controller")]) {
    const response = await run.request(body, headers);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "agent_caller_forged" });
  }
  /* A malformed caller from the server itself is refused too. */
  const malformed = await run.request({ ...body, caller: { kind: "root", conversationId: seat } });
  expect((await malformed.json()).code).toBe("agent_caller_forged");
  expect(run.launched).toEqual([]);
  expect(agentAskQueue(AGENT)).toEqual({ running: [], queued: [] });
});

test("an orchestrator's ask runs as a fresh session in the agent home, groups under the agent and never under the project", async () => {
  ensureAgent();
  const run = harness();
  const seat = await seatConversation(run, "seat-ask-0001");
  run.launched.length = 0;
  const response = await run.request({ clientRequestId: "seat-request-01", agent: "game designer", question: "Which mechanic fits?", level: "answer", caller: { kind: "manager", conversationId: seat } });
  const answer = await response.json() as Record<string, unknown>;
  expect({ status: response.status, code: answer.code }).toEqual({ status: 201, code: undefined });
  expect(answer).toMatchObject({ ok: true, agentId: AGENT, level: "answer", state: "running", queuePosition: 0 });
  const runId = answer.runId as string;
  const conversationId = answer.conversationId as ViewerConversationId;

  /* The run's durable records make it the agent's, at the level it was admitted at. */
  expect(run.store.conversationMemberships(conversationId)).toEqual([expect.objectContaining({ kind: "agent", containerId: AGENT, role: "ask", slot: `ask:answer:${runId}` })]);
  expect(run.store.spawnReceiptForClientAttempt(`agentask_${runId.slice(4)}`)).toMatchObject({ explicitProject: AGENT, launchProfile: { project: AGENT, sandbox: "restricted" } });
  expect(agentEngineAccessForConversation(run.store, conversationId)?.claudeTools).toEqual(["Read", "Grep", "Glob", "ToolSearch", "WebSearch"]);
  /* Its caller and the caller's project are on the ask's record. */
  const seatProject = askCallerFromSnapshot(run.store.curatorConversationSnapshot(seat), seat, conversationProjectKey)?.project;
  expect(seatProject).toMatch(/^(dir|repo)-/);
  expect(getAsk(runId)).toMatchObject({ caller: { kind: "manager", conversationId: seat }, project: seatProject });

  /* It groups under the agent by path, live and after its folder is deleted, never under the asking project. */
  const runDirectory = path.join(environment.LLV_STATE_DIR, "agents", AGENT, "home", "runs", runId);
  expect(run.launched).toEqual([{ cwd: runDirectory, project: AGENT, conversationId }]);
  expect(projectInfoFromCwd(runDirectory, "ask-live")?.project).toBe(AGENT);
  fs.rmSync(runDirectory, { recursive: true });
  expect(projectInfoFromCwd(runDirectory, "ask-deleted")?.project).toBe(AGENT);

  /* A replay of the same request answers the same run and launches nothing. */
  const replay = await run.request({ clientRequestId: "seat-request-01", agent: "game designer", question: "Which mechanic fits?", level: "answer", caller: { kind: "manager", conversationId: seat } });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ runId, replayed: true });
  expect(run.launched).toHaveLength(1);
});

test("two asks at once run as two sessions within the cap; the third waits in the queue with nothing launched", async () => {
  ensureAgent();
  const run = harness();
  const seat = await seatConversation(run, "seat-cap-0001");
  const worker = await seatConversation(run, "worker-cap-0001");
  run.launched.length = 0;
  for (const { runId } of [...agentAskQueue(AGENT).running.map(runId => ({ runId }))]) expect(getAsk(runId)).not.toBeNull();
  const before = agentAskQueue(AGENT).running.length;
  const free = 2 - before;
  const responses = await Promise.all([seat, worker, seat].slice(0, free + 1).map((caller, index) => run.request({
    clientRequestId: `cap-request-${index}`, agent: AGENT, question: `Question ${index}`, level: "analyse", caller: { kind: index === 1 ? "agent" : "manager", conversationId: caller },
  })));
  const bodies = await Promise.all(responses.map(async (response): Promise<Record<string, unknown>> => ({ status: response.status, ...(await response.json() as Record<string, unknown>) })));
  expect(bodies.filter(body => body.state === "running")).toHaveLength(free);
  expect(bodies.filter(body => body.state === "queued")).toEqual([expect.objectContaining({ status: 202, queuePosition: 1, conversationId: null })]);
  expect(run.launched).toHaveLength(free);
  expect(new Set(run.launched.map(launch => launch.conversationId)).size).toBe(free);
});

test("during an automatic-update drain the real spawn command holds an ask: admitted, nothing launched, no failure; after the drain lifts the next pump launches it once", async () => {
  /* An agent of its own, so no earlier test's run holds one of its slots. */
  const drained = `agent-${"6".repeat(32)}`;
  createAgent({ fields: { name: "Drain Designer", level: "analyse", concurrency: 2 }, now: T0, mintId: () => drained });
  const run = harness();
  const seat = await seatConversation(run, "seat-drain-0001");
  run.launched.length = 0;
  const lease = { id: "drain-fixture", target: "a".repeat(40), since: T0, until: 0, persistent: true };
  const body = (index: number) => ({ clientRequestId: `drain-request-${index}`, agent: drained, question: `Question ${index}`, level: "answer", caller: { kind: "manager", conversationId: seat } });
  const post = (payload: unknown, dependencies: () => Promise<AskDependencies>) => askAgentResponse(new NextRequest("http://127.0.0.1/api/agents/ask", {
    method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin", ...internalServiceHeaders("mcp") },
    body: JSON.stringify(payload),
  }), dependencies);
  writeDrain(drainFile(), lease);
  try {
    /* The Viewer's own check holds the first; the second gets past it, so the spawn command alone refuses it. */
    const held = await run.request(body(1));
    expect(held.status).toBe(202);
    expect(await held.json()).toMatchObject({ ok: true, state: "queued", queuePosition: 1, conversationId: null });
    const late = await post(body(2), async () => ({ ...run.ask, drainHeld: () => false }));
    expect(late.status).toBe(202);
    expect(await late.json()).toMatchObject({ ok: true, state: "queued", error: null });
    expect(run.launched).toEqual([]);
    expect(agentAskQueue(drained).running).toEqual([]);
    const queued = agentAskQueue(drained).queued;
    expect(queued).toHaveLength(2);
    for (const runId of queued) expect(getAsk(runId)).toMatchObject({ state: "queued", error: null, conversationId: null });
    await pumpAgentAsks(pumpDependencies(run.ask));
    expect(run.launched).toEqual([]);
  } finally {
    releaseDrain(drainFile(), lease.id);
  }
  await pumpAgentAsks(pumpDependencies(run.ask));
  await pumpAgentAsks(pumpDependencies(run.ask));
  expect(run.launched).toHaveLength(2);
  expect(new Set(run.launched.map(launch => launch.conversationId)).size).toBe(2);
  expect(agentAskQueue(drained)).toMatchObject({ queued: [] });
  for (const runId of agentAskQueue(drained).running) expect(getAsk(runId)).toMatchObject({ state: "running", error: null });
});

function pumpDependencies(ask: AskDependencies) {
  return { ...ask, facts: async () => ({ runtime: { host: "hosted", turn: "running" }, answer: { text: null, error: null } }),
    recipient: () => ({ kind: "skip", reason: "test" }) as const, origin: () => ({ kind: "agent" }) as never, deliver: async () => ({ ok: true }) as const };
}

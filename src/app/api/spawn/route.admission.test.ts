import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { spawnDispatchBody } from "@/lib/mcp/bindings";
import type { OperatorMcpServerRegistry } from "@/lib/agent/spawnPolicy";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-spawn-admission-route-"));
const codexBinary = path.join(sandbox, "codex-fixture");
fs.writeFileSync(codexBinary, "#!/bin/sh\nprintf '[]'\n", { mode: 0o700 });
const STRUCTURED_ENV = {
  LLV_STATE_DIR: path.join(sandbox, "state"),
  LLV_SPAWN_TRANSPORT: "structured",
  LLV_STRUCTURED_HOSTS: "1",
  LLV_RUNTIME_EVENTS: "1",
  LLV_RUNTIME_HOST_SOCKET: path.join(sandbox, "runtime.sock"),
  NEXT_PUBLIC_RUNTIME_UI: "1",
  LLV_CODEX_BINARY: codexBinary,
} as const;
const previousEnv = Object.fromEntries(Object.keys(STRUCTURED_ENV).map((key) => [key, process.env[key]]));
Object.assign(process.env, STRUCTURED_ENV);

const { agentRegistry } = await import("@/lib/agent/registry");
const { rotateOperatorSpawnCapability } = await import("@/lib/agent/operatorCapability");
const { POST } = await import("./route");

afterAll(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

type SpawnRouteTestDependencies = NonNullable<Parameters<typeof POST.withDependencies>[1]>;

function dependencies(cwd: string): SpawnRouteTestDependencies {
  return {
    registry: agentRegistry,
    assertStructuredRuntime: () => {},
    resolveHealthySpawnAccount: async () => ({
      engine: "claude",
      accountId: "claude-test",
      kind: "managed",
      home: path.join(cwd, "account"),
      transcriptRoot: path.join(cwd, "projects"),
      env: { NODE_ENV: "test" },
    }),
    resolveSpawnAccount: (_engine, accountId) => ({
      engine: "claude",
      accountId: accountId ?? "claude-test",
      kind: "managed",
      home: path.join(cwd, "account"),
      transcriptRoot: path.join(cwd, "projects"),
      env: { NODE_ENV: "test" },
    }),
    runtimeHostClient: () => ({} as RuntimeHostClient),
    defer: (work) => { void work(); },
    storeImages: () => [],
    spawnStructuredConversation: async (input) => ({
      ok: true,
      target: null,
      path: null,
      launchId: input.receipt.launchId,
      conversationId: input.receipt.conversationId,
      launched: true,
      retrySafe: false,
      initialMessage: "delivered",
      state: "settled",
    }),
  };
}

function settleCaller(store: ReturnType<typeof agentRegistry>, launchId: string): { conversationId: ViewerConversationId; path: string } {
  const sessionId = crypto.randomUUID();
  const artifactPath = `/sessions/caller-${sessionId}.jsonl`;
  const settled = store.settleSpawn(launchId, {
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: "/repo",
    accountId: "terra",
    status: "live",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  if (settled.kind !== "settled") throw new Error(`settlement conflict: ${settled.code}`);
  return { conversationId: settled.conversation.id, path: artifactPath };
}

function seedCaller(role: string | null, origin?: { kind: "agent"; conversationId: ViewerConversationId }): { capability: string; conversationId: ViewerConversationId; path: string } {
  const store = agentRegistry();
  const capability = crypto.randomBytes(32).toString("base64url");
  const reviews = role === "reviewer"
    ? store.ensureConversation("codex", `/sessions/reviewed-${crypto.randomUUID()}.jsonl`, "terra").id
    : null;
  const begun = beginLegacySpawnFixture(store, {
    engine: "codex",
    cwd: "/repo",
    role,
    reviewsConversationId: reviews,
    parentConversationId: reviews,
    origin: origin ?? { kind: "operator" },
    spawnCapabilityDigest: crypto.createHash("sha256").update(capability).digest("hex"),
  });
  if (begun.kind !== "created") throw new Error("expected create");
  const settled = settleCaller(store, begun.receipt.launchId);
  return { capability, ...settled };
}

function agentRequest(capability: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://127.0.0.1:8898/api/spawn", {
    method: "POST",
    headers: {
      host: "127.0.0.1:8898",
      "content-type": "application/json",
      "x-llv-spawn-capability": capability,
    },
    body: JSON.stringify({ title: "Exercise spawn route admission", mcpServers: [], ...body }),
  });
}

test("an authenticated reviewer caller receives a typed 403 with a durable terminal receipt and zero child artifacts", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "reviewer-caller-"));
  const caller = seedCaller("reviewer");
  const response = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "spawn a helper",
    src: caller.path,
    role: "builder",
  }), dependencies(cwd));

  expect(response.status).toBe(403);
  const body = await response.json() as { error: string; code: string; launchId: string; conversationId: string; rejection: { code: string; origin: { role: string } } };
  expect(body.code).toBe("reviewer_origin_spawn");
  expect(body.error).toContain("in-session");
  expect(body.rejection.origin).toMatchObject({ role: "reviewer", conversationId: caller.conversationId });

  const snapshot = agentRegistry().snapshot();
  expect(snapshot.receipts[body.launchId]).toMatchObject({ state: "failed", rejection: { code: "reviewer_origin_spawn" } });
  expect(snapshot.conversations[body.conversationId]).toBeUndefined();
  expect(snapshot.lineageEdges[body.conversationId]).toBeUndefined();
  expect(snapshot.memberships[body.conversationId]).toBeUndefined();
});

test("a verifier caller is rejected identically", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "verifier-caller-"));
  const caller = seedCaller("verifier");
  const response = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "spawn a helper",
    src: caller.path,
    role: "builder",
  }), dependencies(cwd));

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "reviewer_origin_spawn" });
});

test("a caller at the depth ceiling receives a typed nesting 403 before any child transcript", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "depth-caller-"));
  const rootCaller = seedCaller("orchestrator");
  const depth1 = seedCaller("builder", { kind: "agent", conversationId: rootCaller.conversationId });
  const depth2 = seedCaller("builder", { kind: "agent", conversationId: depth1.conversationId });

  const allowedResponse = await POST.withDependencies(agentRequest(depth1.capability, {
    cwd,
    ["prompt"]: "one more helper",
    src: depth1.path,
    role: "builder",
  }), dependencies(cwd));
  expect(allowedResponse.status).toBe(202);

  const response = await POST.withDependencies(agentRequest(depth2.capability, {
    cwd,
    ["prompt"]: "too deep",
    src: depth2.path,
    role: "builder",
  }), dependencies(cwd));

  expect(response.status).toBe(403);
  const body = await response.json() as { code: string; rejection: { childDepth: number; maxDepth: number } };
  expect(body.code).toBe("nesting_depth_exceeded");
  expect(body.rejection).toMatchObject({ childDepth: 3, maxDepth: 2 });
});

test("reviewer and verifier launches cannot enable subagents on any lane", async () => {
  const operator = rotateOperatorSpawnCapability();
  const operatorResponse = await POST(agentRequest(operator, {
    cwd: "/repo",
    ["prompt"]: "review",
    src: "/caller.jsonl",
    role: "reviewer",
    roleParams: { diffSource: "PR #1" },
    reviews: "/implementer.jsonl",
    allowSubagents: true,
  }));
  expect(operatorResponse.status).toBe(400);
  expect(await operatorResponse.json()).toEqual({ error: expect.stringContaining("cannot enable subagents") });

  const browserResponse = await POST(new NextRequest("http://127.0.0.1:8898/api/spawn", {
    method: "POST",
    headers: {
      host: "127.0.0.1:8898",
      origin: "http://127.0.0.1:8898",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({ cwd: "/repo", prompt: "verify", role: "verifier", roleParams: { claims: "the fix holds" }, allowSubagents: true }),
  }));
  expect(browserResponse.status).toBe(400);
  expect(await browserResponse.json()).toEqual({ error: expect.stringContaining("cannot enable subagents") });
});

test("a non-reviewer agent caller keeps spawning normally", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "builder-caller-"));
  const caller = seedCaller("builder");
  const response = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "delegate",
    src: caller.path,
    role: "builder",
  }), dependencies(cwd));

  expect(response.status).toBe(202);
  const body = await response.json() as { launchId: string };
  expect(agentRegistry().snapshot().receipts[body.launchId]).toMatchObject({
    agentRole: "builder",
    delegationDepth: 1,
    rejection: null,
  });
});

test("an agent capability caller without src spawns with an inferred durable parent (#341)", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "inferred-parent-"));
  const caller = seedCaller("builder");
  const response = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "delegate without src",
    role: "builder",
    clientAttemptId: "inferred_parent_20260719_a1",
  }), dependencies(cwd));

  const body = await response.json() as { launchId: string; conversationId: string; parent: unknown };
  expect({ status: response.status, body }).toMatchObject({ status: 202 });
  expect(body.parent).toEqual({ conversationId: caller.conversationId, source: "inferred-caller" });

  const snapshot = agentRegistry().snapshot();
  expect(snapshot.receipts[body.launchId]).toMatchObject({
    parentConversationId: caller.conversationId,
    parentSource: "inferred-caller",
  });
  expect(snapshot.lineageEdges[body.conversationId]).toMatchObject({
    childConversationId: body.conversationId,
    parentConversationId: caller.conversationId,
    evidence: { launchId: body.launchId, parentSource: "inferred-caller" },
  });

  /* A replay of the same gesture folds onto the same receipt with the same
     inferred parent — the digest keys on the resolved parent selector. */
  const replay = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "delegate without src",
    role: "builder",
    clientAttemptId: "inferred_parent_20260719_a1",
  }), dependencies(cwd));
  expect([200, 202]).toContain(replay.status);
  expect(await replay.json()).toMatchObject({
    launchId: body.launchId,
    parent: { conversationId: caller.conversationId, source: "inferred-caller" },
  });
});

test("an explicit src is recorded explicit and a mismatched src stays rejected (#341)", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "explicit-parent-"));
  const caller = seedCaller("builder");
  const explicit = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "delegate with src",
    src: caller.path,
    role: "builder",
  }), dependencies(cwd));
  expect(explicit.status).toBe(202);
  expect(await explicit.json()).toMatchObject({
    parent: { conversationId: caller.conversationId, source: "explicit" },
  });

  const other = seedCaller("builder");
  const mismatched = await POST.withDependencies(agentRequest(caller.capability, {
    cwd,
    ["prompt"]: "spoofed parent",
    src: other.path,
    role: "builder",
  }), dependencies(cwd));
  expect(mismatched.status).toBe(403);
  expect(await mismatched.json()).toEqual({ error: "src must identify the authenticated caller conversation" });
});

test("an operator capability caller without src proceeds as a silent root (#341)", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "operator-root-"));
  const operator = rotateOperatorSpawnCapability();
  const response = await POST.withDependencies(agentRequest(operator, {
    cwd,
    ["prompt"]: "pipeline launch without src",
    clientAttemptId: "operator-root-attempt",
    role: "builder",
  }), dependencies(cwd));

  const body = await response.json() as { launchId: string; conversationId: string; parent: unknown };
  expect({ status: response.status, body }).toMatchObject({ status: 202 });
  expect(body.parent).toBeNull();

  const snapshot = agentRegistry().snapshot();
  expect(snapshot.receipts[body.launchId]).toMatchObject({
    parentConversationId: null,
    parentSource: null,
  });
  expect(snapshot.lineageEdges[body.conversationId]).toBeUndefined();
});


test("owner relay authorization is rechecked under actual spawn admission after account resolution", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "owner-admission-"));
  let authorized = true, launches = 0;
  const deps = dependencies(cwd);
  const resolve = deps.resolveHealthySpawnAccount;
  deps.resolveHealthySpawnAccount = async (...args) => { const account = await resolve!(...args); authorized = false; return account; };
  deps.authorizeAutonomousLaunch = () => { if (!authorized) throw Error("owner relay revoked"); };
  deps.spawnStructuredConversation = async () => { launches++; throw Error("revoked launch ran"); };
  const attempt = `relay-owner-${crypto.randomUUID()}`;
  const request = agentRequest(rotateOperatorSpawnCapability(), {
    engine: "claude", model: "sonnet", cwd, prompt: "Owner instruction", clientAttemptId: attempt,
  });
  request.headers.set("sec-fetch-site", "same-origin"); request.headers.set("origin", "http://127.0.0.1:8898");
  const response = await POST.withDependencies(request, deps);
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(launches).toBe(0);
  expect(agentRegistry().spawnReceiptForClientAttempt(attempt)).toBeNull();
});

test("owner relay cutoff fences accepted deferred admission before host start", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "owner-deferred-"));
  let authorized = true, launches = 0;
  const work: (() => void | Promise<void>)[] = [];
  const deps = dependencies(cwd);
  deps.authorizeAutonomousLaunch = () => { if (!authorized) throw Error("owner relay revoked"); };
  deps.defer = fn => { work.push(fn); };
  deps.spawnStructuredConversation = async () => { launches++; throw Error("revoked launch ran"); };
  const attempt = `relay-owner-${crypto.randomUUID()}`;
  const request = agentRequest(rotateOperatorSpawnCapability(), {
    engine: "claude", model: "sonnet", cwd, prompt: "Owner instruction", clientAttemptId: attempt,
  });
  request.headers.set("sec-fetch-site", "same-origin"); request.headers.set("origin", "http://127.0.0.1:8898");
  const response = await POST.withDependencies(request, deps);
  expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 202 }); expect(work).toHaveLength(1);
  authorized = false; await work[0]!();
  expect(launches).toBe(0);
  expect(agentRegistry().spawnReceiptForClientAttempt(attempt)?.state).toBe("failed");
});

/* Operator user-level MCP servers (DLG-10). The operator's registry is a
   synthetic list handed to admission; nothing here reads a real config. */
const OPERATOR_SERVERS = ["github", "trello"] as const;

function operatorDependencies(
  cwd: string,
  servers: readonly string[] = OPERATOR_SERVERS,
  extra: Omit<OperatorMcpServerRegistry, "names"> & { deputySeatFor?: (id: string) => string | null } = {},
): SpawnRouteTestDependencies {
  const { deputySeatFor, ...registry } = extra;
  /* No designation is injected: admission asks the real seat store. */
  return { ...dependencies(cwd), operatorMcpServers: () => ({ names: servers, ...registry }),
    ...(deputySeatFor ? { deputySeatFor } : {}) };
}

let designations = 0;

/** Designate a settled orchestrator the way the seat designation does: the
    seat store records it as its project's seat (replacing any seat before it,
    which a rotation revokes), and the registry stamps it, naming the seat it
    took over from. Every seat here works in /repo, so they share a project. */
async function designate(conversationId: ViewerConversationId, predecessor: ViewerConversationId | null = null): Promise<void> {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatIdentityForConversation } = await import("@/lib/orchestrator/seats");
  /* A fixture conversation records no project; the seat store keys this one. */
  const project = agentRegistry().conversationAuthorityFacts(conversationId)?.project ?? "repo-seat-test";
  const clientRequestId = `designation-${++designations}`;
  const at = new Date().toISOString();
  beginOrchestratorSeatIntent({ project, conversationId, mandate: "Own this board", clientRequestId, mode: "existing", now: at });
  const done = completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, preparedAuthCredentialBaseline: null, now: at });
  if (done.kind !== "activated") throw new Error(`designation: ${done.kind}`);
  const seatEpoch = orchestratorSeatIdentityForConversation(conversationId)!.seatEpoch;
  agentRegistry().stampOrchestratorSeatIdentity({ project, seatEpoch, conversationId,
    predecessorConversationId: predecessor, designatedAt: at, activatedAt: at });
}

async function seedSeat(mcpServers: string[], options: { predecessor?: ViewerConversationId; designated?: boolean } = {}): Promise<{ capability: string; conversationId: ViewerConversationId; path: string }> {
  const store = agentRegistry();
  const capability = crypto.randomBytes(32).toString("base64url");
  const begun = beginLegacySpawnFixture(store, {
    /* settleCaller settles onto a Codex session key; the parent's engine does
       not enter the child's grant. */
    engine: "codex",
    cwd: "/repo",
    role: "orchestrator",
    origin: { kind: "operator" },
    launchProfile: { mcpServers },
    spawnCapabilityDigest: crypto.createHash("sha256").update(capability).digest("hex"),
  });
  if (begun.kind !== "created") throw new Error("expected create");
  const settled = settleCaller(store, begun.receipt.launchId);
  if (options.designated !== false) await designate(settled.conversationId, options.predecessor ?? null);
  return { capability, ...settled };
}

function seatChild(seat: { capability: string; conversationId: ViewerConversationId; path: string }, body: Record<string, unknown>): Promise<{ launchId?: string; conversationId?: string; error?: string; status: number }> {
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-child-"));
  return POST.withDependencies(agentRequest(seat.capability, {
    cwd, ["prompt"]: "delegate", src: seat.path, role: "builder", engine: "claude", model: "opus", ...body,
  }), operatorDependencies(cwd)).then(async (response) => ({
    ...await response.json() as { launchId?: string; conversationId?: string; error?: string },
    status: response.status,
  }));
}

test("an operator seat launch receives every operator user-level server by default", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-launch-"));
  const operator = rotateOperatorSpawnCapability();
  const response = await POST.withDependencies(agentRequest(operator, {
    cwd, ["prompt"]: "seat", role: "orchestrator", engine: "claude", mcpServers: undefined,
  }), operatorDependencies(cwd));
  const body = await response.json() as { launchId: string };
  expect(response.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[body.launchId]!.launchProfile.mcpServers).toEqual(["viewer", "github", "trello"]);
});

test("a seat launch whose server was removed from the operator's config no longer receives it", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-launch-revoked-"));
  const operator = rotateOperatorSpawnCapability();
  const response = await POST.withDependencies(agentRequest(operator, {
    cwd, ["prompt"]: "seat", role: "orchestrator", engine: "claude", mcpServers: undefined,
  }), operatorDependencies(cwd, ["github"]));
  const body = await response.json() as { launchId: string };
  expect(response.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[body.launchId]!.launchProfile.mcpServers).toEqual(["viewer", "github"]);
});

test("a seat's worker holds only viewer unless the seat names a server", async () => {
  const seat = await seedSeat(["viewer", "trello", "github"]);
  const plain = await seatChild(seat, { mcpServers: ["viewer"] });
  expect(plain.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[plain.launchId!]!.launchProfile.mcpServers).toEqual(["viewer"]);

  const named = await seatChild(seat, { mcpServers: ["trello"] });
  expect(named.status).toBe(202);
  const snapshot = agentRegistry().snapshot();
  expect(snapshot.receipts[named.launchId!]).toMatchObject({ seatMcpServers: ["trello"], delegationDepth: 1 });
  expect(snapshot.receipts[named.launchId!]!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
  expect(snapshot.lineageEdges[named.conversationId!]!.evidence).toMatchObject({ launchId: named.launchId, seatMcpServers: ["trello"] });
});

test("a seat cannot grant a server it does not hold, an unknown name, or one to a Codex child", async () => {
  const seat = await seedSeat(["viewer", "trello"]);
  const notHeld = await seatChild(seat, { mcpServers: ["github"] });
  expect(notHeld.status).toBe(400);
  expect(notHeld.error).toStartWith("the orchestrator seat does not hold MCP servers github:");
  const unknown = await seatChild(seat, { mcpServers: ["jira"] });
  expect(unknown.status).toBe(400);
  expect(unknown.error).toContain("rejected: jira");
  const codex = await seatChild(seat, { mcpServers: ["trello"], engine: "codex", model: undefined });
  expect(codex.status).toBe(400);
  expect(codex.error).toContain("reach Claude launches only");
});

test("a worker cannot grant an operator server to its own child", async () => {
  const seat = await seedSeat(["viewer", "trello"]);
  const worker = await seatChild(seat, { mcpServers: ["trello"] });
  expect(worker.status).toBe(202);
  const workerCapability = crypto.randomBytes(32).toString("base64url");
  /* The worker's own spawn capability, as its host would hold it. */
  const store = agentRegistry();
  const receipt = store.snapshot().receipts[worker.launchId!]!;
  const begun = beginLegacySpawnFixture(store, {
    /* settleCaller settles onto a Codex session key; the parent's engine does
       not enter the child's grant. */
    engine: "codex",
    cwd: "/repo",
    role: "builder",
    parentConversationId: seat.conversationId,
    origin: { kind: "agent", conversationId: seat.conversationId },
    launchProfile: { mcpServers: receipt.launchProfile.mcpServers },
    spawnCapabilityDigest: crypto.createHash("sha256").update(workerCapability).digest("hex"),
  });
  if (begun.kind !== "created") throw new Error("expected create");
  const settledWorker = settleCaller(store, begun.receipt.launchId);
  const cwd = fs.mkdtempSync(path.join(sandbox, "worker-grandchild-"));
  const response = await POST.withDependencies(agentRequest(workerCapability, {
    cwd, ["prompt"]: "widen", src: settledWorker.path, role: "builder", engine: "claude", model: "opus", mcpServers: ["trello"],
  }), operatorDependencies(cwd));
  expect(response.status).toBe(400);
  expect((await response.json() as { error: string }).error)
    .toBe("MCP servers trello can be granted only by the project's designated orchestrator seat to its own child");
});

/* The MCP server's lane (DLG-10 review): `spawn_agent` reaches the route on
   the operator capability with the `mcp` service tag, and the server's own
   attribution of the calling conversation as `launcherConversationId`. */
async function seatWithTranscript(mcpServers: string[], predecessor: ViewerConversationId | null = null): Promise<{ conversationId: ViewerConversationId; path: string }> {
  const store = agentRegistry();
  const begun = beginLegacySpawnFixture(store, {
    engine: "codex", cwd: "/repo", role: "orchestrator", origin: { kind: "operator" }, launchProfile: { mcpServers },
  });
  if (begun.kind !== "created") throw new Error("expected create");
  /* `src` resolves only a transcript under a scanned session root. */
  const sessionId = crypto.randomUUID();
  const { codexSessionRoots } = await import("@/lib/accounts/codex");
  const directory = path.join(codexSessionRoots()[0]!, "2026", "12", "13");
  fs.mkdirSync(directory, { recursive: true });
  const transcript = path.join(directory, `rollout-2026-12-13T00-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(transcript, "{}\n");
  const settled = store.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath: transcript,
    cwd: "/repo", accountId: "terra", status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error(`settlement conflict: ${settled.code}`);
  await designate(settled.conversation.id, predecessor);
  return { conversationId: settled.conversation.id, path: transcript };
}

function workerOf(seatId: ViewerConversationId): ViewerConversationId {
  const store = agentRegistry();
  const begun = beginLegacySpawnFixture(store, {
    engine: "codex", cwd: "/repo", role: "builder", parentConversationId: seatId,
    origin: { kind: "agent", conversationId: seatId }, launchProfile: { mcpServers: ["viewer"] },
  });
  if (begun.kind !== "created") throw new Error("expected create");
  return settleCaller(store, begun.receipt.launchId).conversationId;
}

async function mcpLaneSpawn(
  launcher: ViewerConversationId | null,
  args: Record<string, unknown>,
  extra: Parameters<typeof operatorDependencies>[2] = {},
  servers: readonly string[] = OPERATOR_SERVERS,
): Promise<{ status: number; launchId?: string; error?: string; mcpServerNotices?: string[] }> {
  const cwd = typeof args.cwd === "string" ? args.cwd : fs.mkdtempSync(path.join(sandbox, "mcp-lane-"));
  const body = spawnDispatchBody({ prompt: "work", title: "Exercise the MCP lane", ...args, cwd },
    typeof args.clientAttemptId === "string" ? args.clientAttemptId : `mcp_lane_${crypto.randomUUID()}`, launcher);
  const request = new NextRequest("http://127.0.0.1:8898/api/spawn", { method: "POST", headers: {
    host: "127.0.0.1:8898", "content-type": "application/json",
    "x-llv-spawn-capability": rotateOperatorSpawnCapability(), ...internalServiceHeaders("mcp"),
  }, body: JSON.stringify(body) });
  const response = await POST.withDependencies(request, operatorDependencies(cwd, servers, extra));
  return { ...await response.json() as { launchId?: string; error?: string; mcpServerNotices?: string[] }, status: response.status };
}

const CLAUDE_BUILDER = { role: "builder", engine: "claude", model: "opus" } as const;

test("MCP lane: the seat's own spawn_agent naming a server it holds grants it to the child", async () => {
  const seat = await seatWithTranscript(["viewer", "trello"]);
  const granted = await mcpLaneSpawn(seat.conversationId, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] });
  expect(granted.status).toBe(202);
  const receipt = agentRegistry().snapshot().receipts[granted.launchId!]!;
  expect(receipt.parentConversationId).toBe(seat.conversationId);
  expect(receipt.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
  expect(receipt.seatMcpServers).toEqual(["trello"]);
});

test("MCP lane: a worker naming its seat as src cannot obtain the seat's server", async () => {
  const seat = await seatWithTranscript(["viewer", "trello"]);
  const worker = workerOf(seat.conversationId);
  expect(await mcpLaneSpawn(worker, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] }))
    .toMatchObject({ status: 400, error: "an operator MCP server grant requires the orchestrator seat's own call" });
  /* An MCP call the server could not attribute is no seat's either. */
  expect(await mcpLaneSpawn(null, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] }))
    .toMatchObject({ status: 400, error: "an operator MCP server grant requires the orchestrator seat's own call" });
  /* Without operator servers the same worker call still launches. */
  const plain = await mcpLaneSpawn(worker, { ...CLAUDE_BUILDER, src: seat.path });
  expect(plain.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[plain.launchId!]!.launchProfile.mcpServers).toEqual(["viewer"]);
});

test("MCP lane: a live deputy of the seat grants as the seat does", async () => {
  const seat = await seatWithTranscript(["viewer", "trello"]);
  const deputy = workerOf(seat.conversationId);
  const deputySeatFor = (id: string) => id === deputy ? seat.conversationId : null;
  const granted = await mcpLaneSpawn(deputy, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] }, { deputySeatFor });
  expect(granted.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[granted.launchId!]!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
  /* The deputy record names another seat: refused. */
  expect((await mcpLaneSpawn(deputy, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] },
    { deputySeatFor: () => "conversation_other-seat" })).status).toBe(400);
});

test("MCP lane: an agent's orchestrator or root launch gets no operator root grant", async () => {
  const seat = await seatWithTranscript(["viewer"]);
  const worker = workerOf(seat.conversationId);
  expect(await mcpLaneSpawn(worker, { role: "orchestrator", engine: "claude", model: "opus", mcpServers: ["github", "trello"] }))
    .toMatchObject({ status: 400, error: "MCP servers github, trello can be granted only by the project's designated orchestrator seat to its own child" });
  const unnamed = await mcpLaneSpawn(worker, { role: "orchestrator", engine: "claude", model: "opus" });
  expect(unnamed.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[unnamed.launchId!]!.launchProfile.mcpServers).toEqual(["viewer"]);
  /* No role and no parent: still the agent's launch, not the operator's. */
  expect((await mcpLaneSpawn(worker, { engine: "claude", model: "opus", mcpServers: ["trello"] })).status).toBe(400);
});

test("a server withheld for an inline secret is named: in the seat's answer and in a refusal", async () => {
  const withheld = [{ name: "keyed", reason: "env API_KEY holds a literal value" }];
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-launch-withheld-"));
  const response = await POST.withDependencies(agentRequest(rotateOperatorSpawnCapability(), {
    cwd, ["prompt"]: "seat", role: "orchestrator", engine: "claude", mcpServers: undefined,
  }), operatorDependencies(cwd, ["trello"], { withheld, unreadable: ["Claude settings are invalid JSON: account-b/.claude.json"] }));
  const body = await response.json() as { launchId: string; mcpServerNotices?: string[] };
  expect(response.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[body.launchId]!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
  expect(body.mcpServerNotices).toEqual([
    "MCP server keyed is not passed to agents: env API_KEY holds a literal value",
    "a Claude config could not be read, so its MCP servers are not passed on: Claude settings are invalid JSON: account-b/.claude.json",
  ]);
  const seat = await seedSeat(["viewer", "trello"]);
  const cwdChild = fs.mkdtempSync(path.join(sandbox, "seat-child-withheld-"));
  const refused = await POST.withDependencies(agentRequest(seat.capability, {
    cwd: cwdChild, ["prompt"]: "delegate", src: seat.path, ...CLAUDE_BUILDER, mcpServers: ["keyed"],
  }), operatorDependencies(cwdChild, ["trello"], { withheld }));
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: string }).error)
    .toContain("keyed is registered but not passed to agents: env API_KEY holds a literal value");
});

test("a retry of an admitted attempt after its server was removed replays the receipt", async () => {
  const seat = await seatWithTranscript(["viewer", "trello"]);
  const cwd = fs.mkdtempSync(path.join(sandbox, "mcp-lane-retry-"));
  const args = { ...CLAUDE_BUILDER, cwd, src: seat.path, mcpServers: ["trello"], clientAttemptId: "removed_server_retry_01" };
  const first = await mcpLaneSpawn(seat.conversationId, args);
  expect(first.status).toBe(202);
  const retry = await mcpLaneSpawn(seat.conversationId, args, {}, []);
  expect([200, 202]).toContain(retry.status);
  expect(retry.launchId).toBe(first.launchId);
  /* A fresh attempt naming the removed server is refused. */
  expect((await mcpLaneSpawn(seat.conversationId, { ...args, clientAttemptId: "removed_server_fresh_01" }, {}, [])).status).toBe(400);
});

/* Designated seats (DLG-10 follow-up): "the seat" is the project's seat now,
   however it was launched. A rotation designates a fresh seat and records the
   seat it took over from as its lineage parent. */
test("a rotated seat holds the operator's servers and grants them to its child", async () => {
  const previous = await seatWithTranscript(["viewer", "trello"]);
  const rotated = await seatWithTranscript(["viewer", "trello"], previous.conversationId);
  /* A restart resumes the seat: the resume takes its parent from the lineage
     the designation recorded, so the seat's own profile names its predecessor —
     the shape a live rotated seat has. */
  const store = agentRegistry();
  const seatGeneration = store.snapshot().conversations[rotated.conversationId]!.generations.at(-1)!;
  const resumed = beginLegacySpawnFixture(store, {
    engine: "codex", cwd: "/repo", conversationId: rotated.conversationId, purpose: "resume-successor",
    launchProfile: { mcpServers: ["viewer", "trello"] },
  });
  if (resumed.kind !== "created") throw new Error("expected resume");
  const settled = store.settleSpawn(resumed.receipt.launchId, { key: { engine: "codex", sessionId: seatGeneration.id },
    artifactPath: rotated.path, cwd: "/repo", accountId: "terra", status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error(`resume settlement: ${settled.code}`);
  const snapshot = agentRegistry().snapshot();
  expect(snapshot.lineageEdges[rotated.conversationId]?.parentConversationId).toBe(previous.conversationId);
  expect(snapshot.conversations[rotated.conversationId]!.generations.at(-1)!.launchProfile.parentConversationId).toBe(previous.conversationId);
  expect(snapshot.conversations[rotated.conversationId]!.generations.at(-1)!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);

  const granted = await mcpLaneSpawn(rotated.conversationId, { ...CLAUDE_BUILDER, src: rotated.path, mcpServers: ["trello"] });
  expect(granted.status).toBe(202);
  const after = agentRegistry().snapshot();
  expect(after.receipts[granted.launchId!]!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
  expect(after.receipts[granted.launchId!]!.seatMcpServers).toEqual(["trello"]);
  expect(after.conversations[rotated.conversationId]!.generations.at(-1)!.launchProfile.mcpServers).toEqual(["viewer", "trello"]);
});

test("an orchestrator that is not the designated seat cannot grant: the replaced seat, or an agent's orchestrator", async () => {
  const previous = await seatWithTranscript(["viewer", "trello"]);
  await seatWithTranscript(["viewer", "trello"], previous.conversationId);
  expect(await mcpLaneSpawn(previous.conversationId, { ...CLAUDE_BUILDER, src: previous.path, mcpServers: ["trello"] }))
    .toMatchObject({ status: 400, error: "MCP servers trello can be granted only by the project's designated orchestrator seat to its own child" });
  /* An orchestrator-role conversation nobody designated, holding the server. */
  const undesignated = await seedSeat(["viewer", "trello"], { designated: false });
  const refused = await seatChild(undesignated, { mcpServers: ["trello"] });
  expect(refused).toMatchObject({ status: 400, error: "MCP servers trello can be granted only by the project's designated orchestrator seat to its own child" });
});

test("a seat launched without the server is refused plainly, with the remedy", async () => {
  const seat = await seatWithTranscript(["viewer"]);
  const refused = await mcpLaneSpawn(seat.conversationId, { ...CLAUDE_BUILDER, src: seat.path, mcpServers: ["trello"] });
  expect(refused.status).toBe(400);
  expect(refused.error).toContain("the orchestrator seat does not hold MCP servers trello:");
  expect(refused.error).toContain("Rotate the seat (rotate_orchestrator) so a freshly launched seat holds them");
});

test("the seat designation's own launch lane gives a seat the operator's servers", async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "seat-designation-lane-"));
  const request = new NextRequest("http://127.0.0.1:8898/api/spawn", { method: "POST", headers: {
    host: "127.0.0.1:8898", "content-type": "application/json",
    "x-llv-spawn-capability": rotateOperatorSpawnCapability(), ...internalServiceHeaders("orchestrator"),
  }, body: JSON.stringify({ title: "Rotated seat", cwd, ["prompt"]: "seat", role: "orchestrator", engine: "claude", model: "opus",
    clientAttemptId: "designation_lane_seat_01" }) });
  const response = await POST.withDependencies(request, operatorDependencies(cwd));
  const body = await response.json() as { launchId: string };
  expect(response.status).toBe(202);
  expect(agentRegistry().snapshot().receipts[body.launchId]!.launchProfile.mcpServers).toEqual(["viewer", "github", "trello"]);
});

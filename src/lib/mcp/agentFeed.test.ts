import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { NextRequest } from "next/server";

setDefaultTimeout(120_000);

/* `feed_agent` through the MCP service, the real control transport, the real
   Viewer route and the real knowledge store (docs/design/agents-entity.md
   §4.1, §4.4–§4.6, §6.1, §6.4). Nothing is a stand-in but the registry's
   answer about who a conversation is. The state directory is a sandbox, the
   clock is frozen, and every id, name and text is invented. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-agent-feed-"));
const environment: Record<string, string> = {
  LLV_STATE_DIR: path.join(sandbox, "state"),
  LLV_VIEWER_CONTROL_TOKEN: "fixture-control-token",
};
const previous = Object.fromEntries(Object.keys({ ...environment, LLV_VIEWER_CONTROL_URL: 1 }).map(key => [key, process.env[key]]));
fs.mkdirSync(environment.LLV_STATE_DIR!, { recursive: true });
Object.assign(process.env, environment);

const { viewerMcpBindings, viewerMcpToolPolicy, productionViewerControlDependencies } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore, TOOL_INPUT_SCHEMAS } = await import("./server");
const { archiveAgent, closeAgentStoreForTests, createAgent, getAgent, restoreAgent, updateAgent } = await import("@/lib/agents/store");
const {
  closeKnowledgeStoreForTests, currentVersion, knowledgeDirectory, knowledgeFeedQuota, readKnowledgeShelf,
  removeKnowledgeByAdder, updateKnowledgeSource,
} = await import("@/lib/agents/knowledgeStore");
const { feedAgentResponse } = await import("@/lib/agents/feedHttp");
const { internalServiceHeaders, INTERNAL_SERVICE_HEADER } = await import("@/lib/agent/callerClaims");
const { credentialLine } = await import("@/lib/agents/knowledge.fixture");
const { KNOWLEDGE_LIMITS } = await import("@/lib/agents/knowledgeLimits");
const { AgentRegistry } = await import("@/lib/agent/registry");
type Domain = import("./bindings").ViewerMcpDomainDependencies;
type FeedDependencies = import("@/lib/agents/feed").FeedDependencies;
type Membership = { kind: string; containerId: string; role: string; slot: string };

const T0 = "2026-11-12T10:00:00.000Z";
let clock = T0;
let agentSeq = 0;
function newAgent(name: string): string {
  const id = `agent-${(++agentSeq).toString(16).padStart(32, "0")}`;
  createAgent({ fields: { name, description: "Invented for a test." }, now: T0, mintId: () => id });
  return id;
}

const SEAT = { kind: "manager" as const, conversationId: "conversation_puzzle-seat", role: "orchestrator" };
const WORKER = { kind: "agent" as const, conversationId: "conversation_puzzle-worker", role: "builder" };
const ROOT = { kind: "agent" as const, conversationId: "conversation_operator-root", role: null };
type Caller = { kind: "manager" | "agent" | "gateway"; conversationId: string; role: string | null };
/** The operator's own session as the MCP server attributes it: a gateway caller, whatever its folder. */
function operatorSession(conversationId: string, project: string | null): Caller {
  conversations.set(conversationId, { project, memberships: [] });
  return { kind: "gateway", conversationId, role: null };
}

/* Who each conversation is, as the registry records it. */
const conversations = new Map<string, { project: string | null; memberships: Membership[] }>([
  [SEAT.conversationId, { project: "repo-puzzle", memberships: [{ kind: "orchestrator", containerId: "repo-puzzle", role: "orchestrator", slot: "seat" }] }],
  [WORKER.conversationId, { project: "repo-puzzle", memberships: [] }],
  [ROOT.conversationId, { project: null, memberships: [] }],
]);
function agentRun(conversationId: string, agentId: string, runId: string): Caller {
  conversations.set(conversationId, { project: agentId, memberships: [{ kind: "agent", containerId: agentId, role: "ask", slot: `ask:analyse:${runId}` }] });
  return { kind: "agent", conversationId, role: null };
}
function projectConversation(conversationId: string, project = "repo-puzzle"): Caller {
  conversations.set(conversationId, { project, memberships: [] });
  return { kind: "agent", conversationId, role: "builder" };
}

/* Set to make the next registry read throw, as it does while the registry is busy. */
let failNextRegistryRead = false;
const feedDependencies: FeedDependencies = {
  now: () => clock,
  callerConversation: id => {
    if (failNextRegistryRead) { failNextRegistryRead = false; throw new Error("registry busy"); }
    return conversations.get(id) ?? null;
  },
};

let hits = 0;
const viewer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/agents/feed") return new Response("not found", { status: 404 });
    hits += 1;
    const forwarded = new NextRequest(request.url, { method: request.method, headers: request.headers, body: await request.text() });
    return feedAgentResponse(forwarded, async () => feedDependencies);
  },
});
const origin = `http://127.0.0.1:${viewer.port}`;
process.env.LLV_VIEWER_CONTROL_URL = origin;

afterAll(() => {
  viewer.stop(true);
  closeKnowledgeStoreForTests();
  closeAgentStoreForTests();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const emptyRegistry = new AgentRegistry(path.join(sandbox, "registry.json"));
function service(caller: Caller | (() => Caller)) {
  const read = typeof caller === "function" ? caller : () => caller;
  const domain = {
    callerAttribution: read,
    attentionAuthority: () => {
      const held = read();
      return held.kind === "gateway" ? { kind: "root", conversationId: held.conversationId } : { kind: "worker", conversationId: held.conversationId, role: held.role };
    },
    conversationMemberships: (id: string) => conversations.get(id)?.memberships ?? [],
    registrySnapshot: () => emptyRegistry.readOnlySnapshot(),
    authorizedSeats: () => [],
  } as unknown as Domain;
  const bindings = viewerMcpBindings(undefined, productionViewerControlDependencies(), domain);
  const call = createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
  return (tool: string, args: Record<string, unknown>) => call.callTool(tool as never, args) as unknown as Promise<Record<string, unknown>>;
}

/** The Viewer route called directly, as anything but the MCP server could. */
function direct(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return feedAgentResponse(new NextRequest("http://127.0.0.1/api/agents/feed", { method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) }), async () => feedDependencies);
}

/** Every version folder on disk under an agent's shelf. */
function versionFolders(agentId: string): string[] {
  const root = knowledgeDirectory(agentId);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap(source => fs.readdirSync(path.join(root, source)).map(version => `${source}/${version}`)).sort();
}

const report = "# Market insights\n\nCozy puzzle games grew this month.\n";

test("an orchestrator, a project conversation and the agent's own run each add a source and a version, and each version says who added it and from which run", async () => {
  const designer = newAgent("Designer Accept");
  const run = agentRun("conversation_designer-own-run", designer, "ask_00000000000000000000000a");
  const callers = [["orchestrator", SEAT, "repo-puzzle", null], ["project", WORKER, "repo-puzzle", null], ["agent", run, null, "ask_00000000000000000000000a"]] as const;
  for (const [kind, caller, project, runId] of callers) {
    const call = service(caller);
    const added = await call("feed_agent", { clientRequestId: `accept-src-${kind}`, agent: designer, title: `Notes from ${kind}`, text: `${report}\nby ${kind}\n`, asOf: "2026-10" });
    expect(added).toMatchObject({
      ok: true, replayed: false, agentId: designer, version: 1, outcome: "added", current: true, asOf: "2026-10",
      addedBy: { kind, project, conversationId: caller.conversationId, runId }, shared: "shared with every project in scope",
    });
    /* No title or text travels back, so no receipt holds them. */
    expect(JSON.stringify(added)).not.toContain("Notes from");
    expect(JSON.stringify(added)).not.toContain("Cozy puzzle");
    const versioned = await call("feed_agent", { clientRequestId: `accept-ver-${kind}`, agent: designer, title: "ignored for a version", text: `${report}\nby ${kind}, revised\n`, source: added.sourceId });
    expect(versioned).toMatchObject({ ok: true, sourceId: added.sourceId, version: 2, outcome: "added", current: true, asOf: "2026-11-12" });
  }

  const { sources } = readKnowledgeShelf(designer);
  expect(sources.map(source => [source.title, source.current, source.addedBy.kind])).toEqual([
    ["Notes from orchestrator", 2, "orchestrator"], ["Notes from project", 2, "project"], ["Notes from agent", 2, "agent"],
  ]);
  for (const [index, [kind, caller, project, runId]] of callers.entries()) {
    for (const version of sources[index]!.versions) {
      expect(version.provenance).toEqual({ kind, project, conversationId: caller.conversationId, runId, memberId: null, addedAt: T0, via: "feed_agent" });
    }
  }

  /* Make current: the operator reverts the orchestrator's source to v1. */
  const seatSource = sources[0]!;
  updateKnowledgeSource(designer, seatSource.id, seatSource.revision, { current: 1 }, { kind: "user", via: "ui" }, T0);
  const reverted = readKnowledgeShelf(designer).sources[0]!;
  expect(currentVersion(reverted)?.version).toBe(1);
  expect(reverted.versions).toHaveLength(2);

  /* Remove everything added by the agent's run: its source goes, the others stay. */
  const shelf = readKnowledgeShelf(designer).shelf!;
  const removal = removeKnowledgeByAdder(designer, { conversationId: run.conversationId }, shelf.revision, { kind: "user", via: "ui" }, T0);
  expect(removal.removal?.items).toEqual([expect.objectContaining({ sourceId: sources[2]!.id, versions: [1, 2], wholeSource: true })]);
  expect(readKnowledgeShelf(designer).sources.filter(source => !source.removed).map(source => source.title)).toEqual(["Notes from orchestrator", "Notes from project"]);
});

test("a forged caller adds nothing: no service claim, a malformed caller, a caller stated in the arguments, and a conversation the registry does not know", async () => {
  const designer = newAgent("Designer Forged");
  const body = { clientRequestId: "forged-0001", agent: designer, title: "Forged", text: report, caller: { kind: "manager", conversationId: SEAT.conversationId } };
  /* Straight to the route naming the seat: no claim, a made-up MCP claim, another service's claim. */
  for (const headers of [{}, { [INTERNAL_SERVICE_HEADER]: `mcp.${"0".repeat(64)}` }, internalServiceHeaders("controller")]) {
    const response = await direct(body, headers);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "agent_caller_forged" });
  }
  /* With the MCP claim, a caller that is not a conversation id, or of a kind the server never attributes. */
  for (const caller of [{ kind: "manager", conversationId: "../seat" }, { kind: "user", conversationId: SEAT.conversationId }, "conversation_puzzle-seat"]) {
    const response = await direct({ ...body, caller }, internalServiceHeaders("mcp"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "agent_caller_forged" });
  }
  expect(readKnowledgeShelf(designer).sources).toEqual([]);

  /* Through MCP, a caller, an adder, a project or a URL in the arguments is refused by the transport's strict schema... */
  const base = { clientRequestId: "forged-0002", agent: designer, title: "Forged", text: report };
  const extras = [{ caller: { kind: "manager", conversationId: SEAT.conversationId } }, { addedBy: { kind: "user" } }, { project: "repo-other" }, { url: "https://example.invalid/report" }];
  expect(TOOL_INPUT_SCHEMAS.feed_agent.safeParse(base).success).toBe(true);
  for (const extra of extras) expect(TOOL_INPUT_SCHEMAS.feed_agent.safeParse({ ...base, ...extra }).success).toBe(false);
  /* ...and a call that reaches the binding anyway is recorded as the caller the server attributed: the stated one is never sent. */
  const call = service(WORKER);
  for (const [index, extra] of extras.entries()) {
    expect(await call("feed_agent", { ...base, clientRequestId: `forged-extra-${index}`, ...extra }))
      .toMatchObject({ ok: true, addedBy: { kind: "project", project: "repo-puzzle", conversationId: WORKER.conversationId, runId: null } });
  }
  expect(readKnowledgeShelf(designer).sources.map(source => source.versions[0]!.provenance))
    .toEqual(extras.map(() => ({ kind: "project", project: "repo-puzzle", conversationId: WORKER.conversationId, runId: null, memberId: null, addedAt: T0, via: "feed_agent" })));

  /* An attributed conversation the registry does not know yet is refused retryably, and the same key lands once it does. */
  const newcomer: Caller = { kind: "agent", conversationId: "conversation_puzzle-newcomer", role: "builder" };
  const fresh = service(newcomer);
  const args = { clientRequestId: "newcomer-0001", agent: designer, title: "From a newcomer", text: report };
  expect(await fresh("feed_agent", args)).toMatchObject({ ok: false, code: "agent_caller_unknown", retryable: true });
  projectConversation(newcomer.conversationId);
  expect(await fresh("feed_agent", args)).toMatchObject({ ok: true, outcome: "added", addedBy: { kind: "project", conversationId: newcomer.conversationId } });

  /* An ordinary conversation in no project is not a feeder: the operator adds on the Knowledge tab. */
  expect(await service(ROOT)("feed_agent", { clientRequestId: "root-feed-01", agent: designer, title: "Root", text: report })).toMatchObject({ ok: false, code: "agent_scope_refused", retryable: false });
  expect(readKnowledgeShelf(designer).sources.map(source => source.title)).toEqual([...extras.map(() => "Forged"), "From a newcomer"]);
});

test("an agent's run feeds only its own agent: another agent's id is refused by the MCP policy and by the Viewer, and another agent's source is not found", async () => {
  const designer = newAgent("Designer Own");
  const analyst = newAgent("Analyst Other");
  const run = agentRun("conversation_designer-run-own", designer, "ask_00000000000000000000000b");
  const call = service(run);
  const before = hits;
  for (const agent of [analyst, "Analyst Other"]) {
    expect(await call("feed_agent", { clientRequestId: `other-agent-${agent.length}`, agent, title: "Sneak", text: report })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  }
  expect(hits).toBe(before);
  /* The Viewer checks again on its own, as if the policy were bypassed. */
  const bypass = await direct({ clientRequestId: "other-agent-direct", agent: analyst, title: "Sneak", text: report, caller: { kind: "agent", conversationId: run.conversationId } }, internalServiceHeaders("mcp"));
  expect(bypass.status).toBe(403);
  expect(await bypass.json()).toMatchObject({ code: "agent_tool_refused" });

  /* A version aimed at another agent's source finds nothing on this shelf and leaves no folder on either. */
  const theirs = await service(SEAT)("feed_agent", { clientRequestId: "analyst-src-01", agent: analyst, title: "Analyst notes", text: report });
  expect(theirs).toMatchObject({ ok: true, version: 1 });
  expect(await service(SEAT)("feed_agent", { clientRequestId: "cross-source-1", agent: designer, title: "Cross", text: "other text", source: theirs.sourceId }))
    .toMatchObject({ ok: false, code: "agent_knowledge_not_found", retryable: false });
  expect(readKnowledgeShelf(designer).sources).toEqual([]);
  expect(versionFolders(designer)).toEqual([]);
  expect(readKnowledgeShelf(analyst).sources[0]!.versions).toHaveLength(1);
});

test("an archived agent and closed feeding refuse by name and store nothing; the same key lands once the operator restores or reopens", async () => {
  const designer = newAgent("Designer Closed");
  const call = service(SEAT);
  const args = { clientRequestId: "closed-key-01", agent: designer, title: "Notes", text: report };
  archiveAgent(designer, getAgent(designer)!.revision, T0);
  expect(await call("feed_agent", args)).toMatchObject({ ok: false, code: "agent_archived", retryable: false });
  restoreAgent(designer, getAgent(designer)!.revision, T0);
  updateAgent(designer, getAgent(designer)!.revision, { feeding: "only-me" }, T0);
  expect(await call("feed_agent", args)).toMatchObject({ ok: false, code: "agent_feed_closed", retryable: false });
  expect(readKnowledgeShelf(designer).sources).toEqual([]);
  expect(versionFolders(designer)).toEqual([]);
  updateAgent(designer, getAgent(designer)!.revision, { feeding: "anyone" }, T0);
  expect(await call("feed_agent", args)).toMatchObject({ ok: true, replayed: false, outcome: "added" });
});

test("a locked source refuses a tool's version with agent_feed_locked; a new source still lands", async () => {
  const designer = newAgent("Designer Locked");
  const call = service(WORKER);
  const added = await call("feed_agent", { clientRequestId: "locked-src-01", agent: designer, title: "Bible", text: report });
  const source = readKnowledgeShelf(designer).sources[0]!;
  updateKnowledgeSource(designer, source.id, source.revision, { locked: true }, { kind: "user", via: "ui" }, T0);
  expect(await call("feed_agent", { clientRequestId: "locked-ver-01", agent: designer, title: "Bible", text: "rewritten", source: added.sourceId }))
    .toMatchObject({ ok: false, code: "agent_feed_locked", retryable: false });
  expect(readKnowledgeShelf(designer).sources[0]!.versions).toHaveLength(1);
  expect(versionFolders(designer)).toHaveLength(1);
  expect(await call("feed_agent", { clientRequestId: "locked-new-01", agent: designer, title: "Bible, my take", text: "rewritten" })).toMatchObject({ ok: true, version: 1 });
  /* Unlocked again, the refused key lands as the source's next version. */
  const locked = readKnowledgeShelf(designer).sources[0]!;
  updateKnowledgeSource(designer, locked.id, locked.revision, { locked: false }, { kind: "user", via: "ui" }, T0);
  expect(await call("feed_agent", { clientRequestId: "locked-ver-01", agent: designer, title: "Bible", text: "rewritten", source: added.sourceId }))
    .toMatchObject({ ok: true, replayed: false, sourceId: added.sourceId, version: 2 });
});

test("an unreadable caller refuses retryably and stores nothing, on the MCP side and in the Viewer; the same key lands once the read works", async () => {
  const designer = newAgent("Designer Unreadable");
  /* The MCP server cannot read its own attribution: the agent-run fence holds and nothing is sent. */
  let failing = true;
  const call = service(() => { if (failing) throw new Error("registry busy"); return SEAT; });
  const args = { clientRequestId: "unreadable-01", agent: designer, title: "Notes", text: report };
  const before = hits;
  expect(await call("feed_agent", args)).toMatchObject({ ok: false, code: "agent_tool_refused", retryable: true });
  expect(hits).toBe(before);
  failing = false;
  /* The Viewer cannot read the registry once: a retryable refusal, not an unknown caller. */
  failNextRegistryRead = true;
  expect(await call("feed_agent", args)).toMatchObject({ ok: false, code: "agent_feed_busy", retryable: true });
  expect(readKnowledgeShelf(designer).sources).toEqual([]);
  expect(versionFolders(designer)).toEqual([]);
  expect(await call("feed_agent", args)).toMatchObject({ ok: true, replayed: false, outcome: "added", addedBy: { kind: "orchestrator" } });
  expect(readKnowledgeShelf(designer).sources).toHaveLength(1);
});

test("a looping caller hits its own quota, then the agent's; both refuse retryably, store nothing, and a refused key lands the next day", async () => {
  const designer = newAgent("Designer Loop");
  const loop = service(WORKER);
  const perConversation = KNOWLEDGE_LIMITS.toolAdditionsPerConversationPerDay;
  const perAgent = KNOWLEDGE_LIMITS.toolAdditionsPerAgentPerDay;
  for (let index = 0; index < perConversation; index += 1) {
    expect(await loop("feed_agent", { clientRequestId: `loop-${String(index).padStart(6, "0")}`, agent: designer, title: `Loop ${index}`, text: `entry ${index}` })).toMatchObject({ ok: true });
  }
  const over = { clientRequestId: "loop-over-quota", agent: designer, title: "One more", text: "entry over" };
  const refused = await loop("feed_agent", over);
  expect(refused).toMatchObject({ ok: false, code: "agent_feed_quota", retryable: true });
  expect(String(refused.error)).toContain("this conversation");
  expect(knowledgeFeedQuota(readKnowledgeShelf(designer).shelf, clock)).toMatchObject({ reached: "conversation", conversationsAtLimit: 1, agent: { used: perConversation } });

  /* Other conversations fill the agent's day; then even a fresh one is refused. */
  let filled = perConversation;
  for (let caller = 0; filled < perAgent; caller += 1) {
    const other = service(projectConversation(`conversation_loop-other-${caller}`));
    for (let index = 0; index < perConversation && filled < perAgent; index += 1, filled += 1) {
      expect(await other("feed_agent", { clientRequestId: `other-${caller}-${String(index).padStart(4, "0")}`, agent: designer, title: `Other ${caller}.${index}`, text: `other ${caller} ${index}` })).toMatchObject({ ok: true });
    }
  }
  const late = service(projectConversation("conversation_loop-late"));
  const agentFull = await late("feed_agent", { clientRequestId: "late-feed-01", agent: designer, title: "Late", text: "late" });
  expect(agentFull).toMatchObject({ ok: false, code: "agent_feed_quota", retryable: true });
  expect(String(agentFull.error)).toContain("the agent took");
  expect(knowledgeFeedQuota(readKnowledgeShelf(designer).shelf, clock)).toMatchObject({ reached: "agent", agent: { used: perAgent, limit: perAgent } });
  expect(readKnowledgeShelf(designer).sources).toHaveLength(perAgent);
  expect(versionFolders(designer)).toHaveLength(perAgent);

  /* The next day both quotas reset, and the key the loop was refused under lands. */
  clock = "2026-11-13T00:00:01.000Z";
  try {
    expect(knowledgeFeedQuota(readKnowledgeShelf(designer).shelf, clock)).toMatchObject({ reached: null, agent: { used: 0 } });
    expect(await loop("feed_agent", over)).toMatchObject({ ok: true, replayed: false, outcome: "added" });
  } finally { clock = T0; }
});

test("oversize text and a credential are refused by name before anything is stored", async () => {
  const designer = newAgent("Designer Size");
  const call = service(SEAT);
  const limit = KNOWLEDGE_LIMITS.textBytesPerAddition;
  expect(await call("feed_agent", { clientRequestId: "size-ascii-01", agent: designer, title: "Too long", text: "a".repeat(limit + 1) }))
    .toMatchObject({ ok: false, code: "agent_knowledge_too_large", retryable: false });
  /* Bytes, not characters: 500 001 two-byte letters pass the limit. */
  expect(await call("feed_agent", { clientRequestId: "size-multi-01", agent: designer, title: "Too long", text: "é".repeat(limit / 2 + 1) }))
    .toMatchObject({ ok: false, code: "agent_knowledge_too_large", retryable: false });
  expect(await call("feed_agent", { clientRequestId: "secret-feed-1", agent: designer, title: "Team notes", text: `Notes\n${credentialLine()}\n` }))
    .toMatchObject({ ok: false, code: "agent_feed_credential", retryable: false });
  expect(readKnowledgeShelf(designer).sources).toEqual([]);
  expect(versionFolders(designer)).toEqual([]);
  /* Exactly the limit lands, through the same transport. */
  expect(await call("feed_agent", { clientRequestId: "size-exact-01", agent: designer, title: "Long", text: "b".repeat(limit) })).toMatchObject({ ok: true, version: 1 });
  expect(readKnowledgeShelf(designer).sources[0]!.versions[0]!.text.bytes).toBe(limit);
});

test("a replay under the same clientRequestId adds once, even after the MCP server lost its receipt; another caller's same key is its own addition", async () => {
  const designer = newAgent("Designer Replay");
  const args = { clientRequestId: "replay-key-01", agent: designer, title: "Report", text: report };
  const first = await service(SEAT)("feed_agent", args);
  expect(first).toMatchObject({ ok: true, replayed: false, outcome: "added", version: 1 });
  /* A new MCP process: no receipt, so the Viewer's store answers the replay. */
  const restarted = await service(SEAT)("feed_agent", args);
  expect(restarted).toMatchObject({ ok: true, outcome: "replayed", sourceId: first.sourceId, version: 1 });
  expect(readKnowledgeShelf(designer).sources).toHaveLength(1);
  expect(versionFolders(designer)).toHaveLength(1);
  /* The same text as a version is "unchanged" and spends nothing. */
  expect(await service(SEAT)("feed_agent", { ...args, clientRequestId: "replay-same-01", source: first.sourceId })).toMatchObject({ ok: true, outcome: "unchanged", version: 1 });
  /* Another conversation reusing the key adds its own source and loses nothing. */
  const theirs = await service(WORKER)("feed_agent", args);
  expect(theirs).toMatchObject({ ok: true, outcome: "added", addedBy: { kind: "project", conversationId: WORKER.conversationId } });
  expect(theirs.sourceId).not.toBe(first.sourceId);
  expect(readKnowledgeShelf(designer).sources).toHaveLength(2);
  expect(readKnowledgeShelf(designer).shelf!.quota.agent).toBe(2);
});

test("the operator's own session feeds as the operator, in a project or in none, outside the tool quotas, and is held by neither \"only me\" nor a lock", async () => {
  const designer = newAgent("Designer Operator");
  const noSpend = { agent: 0, byConversation: {}, day: "2026-11-12" };
  const inProject = service(operatorSession("conversation_operator-in-repo", "repo-puzzle"));
  const outside = service(operatorSession("conversation_operator-outside", null));

  const first = await inProject("feed_agent", { clientRequestId: "operator-feed-01", agent: designer, title: "From the operator", text: report });
  expect(first).toMatchObject({ ok: true, outcome: "added", addedBy: { kind: "user", project: null, conversationId: "conversation_operator-in-repo", runId: null } });
  const second = await outside("feed_agent", { clientRequestId: "operator-feed-02", agent: designer, title: "From outside a repo", text: `${report}\nMore.\n` });
  expect(second).toMatchObject({ ok: true, outcome: "added", addedBy: { kind: "user", project: null, conversationId: "conversation_operator-outside", runId: null } });
  expect(readKnowledgeShelf(designer).sources.map(source => source.versions[0]!.provenance)).toEqual([
    { kind: "user", project: null, conversationId: "conversation_operator-in-repo", runId: null, memberId: null, addedAt: T0, via: "feed_agent" },
    { kind: "user", project: null, conversationId: "conversation_operator-outside", runId: null, memberId: null, addedAt: T0, via: "feed_agent" },
  ]);
  /* The shelf's quota counts are exactly what they were. */
  expect(readKnowledgeShelf(designer).shelf?.quota).toEqual(noSpend);

  /* Feeding "only me" and a locked source do not hold the operator back. */
  updateAgent(designer, getAgent(designer)!.revision, { feeding: "only-me" }, T0);
  expect(await inProject("feed_agent", { clientRequestId: "operator-feed-03", agent: designer, title: "Closed", text: "operator may" })).toMatchObject({ ok: true, outcome: "added", addedBy: { kind: "user" } });
  expect(await service(SEAT)("feed_agent", { clientRequestId: "operator-feed-04", agent: designer, title: "Seat", text: "seat may not" })).toMatchObject({ ok: false, code: "agent_feed_closed" });
  updateAgent(designer, getAgent(designer)!.revision, { feeding: "anyone" }, T0);
  const firstSource = readKnowledgeShelf(designer).sources[0]!;
  updateKnowledgeSource(designer, firstSource.id, firstSource.revision, { locked: true }, { kind: "user", via: "ui" }, T0);
  expect(await outside("feed_agent", { clientRequestId: "operator-feed-05", agent: designer, title: "Locked", source: (first as { sourceId: string }).sourceId, text: "a new version" }))
    .toMatchObject({ ok: true, outcome: "added", version: 2, addedBy: { kind: "user" } });
  expect(await service(WORKER)("feed_agent", { clientRequestId: "operator-feed-06", agent: designer, title: "Locked", source: (first as { sourceId: string }).sourceId, text: "worker version" })).toMatchObject({ ok: false, code: "agent_feed_locked" });
  expect(readKnowledgeShelf(designer).shelf?.quota).toEqual(noSpend);
});

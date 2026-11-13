import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, test } from "bun:test";

/* A throwaway state directory: the agents store lives inside the sandbox,
   never in the operator's runtime state. The Viewer is a stand-in that
   records what the MCP server sends it. Every id and name is invented. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-agent-tools-"));
const originalStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });

afterAll(() => {
  closeAgentStoreForTests();
  if (originalStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { viewerMcpBindings, viewerMcpToolPolicy } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore, TOOL_INPUT_SCHEMAS } = await import("./server");
const { archiveAgent, closeAgentStoreForTests, createAgent } = await import("@/lib/agents/store");
const { AgentRegistry } = await import("@/lib/agent/registry");
const emptyRegistry = new AgentRegistry(path.join(sandbox, "registry.json"));
type Attribution = import("./bindings").CallerAttribution;
type Domain = import("./bindings").ViewerMcpDomainDependencies;

const DESIGNER = `agent-${"1".repeat(32)}`;
const ANALYST = `agent-${"2".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
createAgent({ fields: { name: "Game Designer", description: "Designs puzzle mechanics." }, now: T0, mintId: () => DESIGNER });
createAgent({ fields: { name: "Market Analyst", description: "Reads market reports." }, now: T0, mintId: () => ANALYST });
const RETIRED = `agent-${"3".repeat(32)}`;
createAgent({ fields: { name: "Retired Writer" }, now: T0, mintId: () => RETIRED });
archiveAgent(RETIRED, 1, T0);

const SEAT: Attribution = { kind: "manager", conversationId: "conversation_puzzle-seat", role: "orchestrator" };
const WORKER: Attribution = { kind: "agent", conversationId: "conversation_puzzle-worker", role: "builder" };
const DESIGNER_RUN: Attribution = { kind: "agent", conversationId: "conversation_designer-run", role: null };
const memberships: Record<string, { kind: string; containerId: string; role: string; slot: string }[]> = {
  "conversation_designer-run": [{ kind: "agent", containerId: DESIGNER, role: "ask", slot: "ask:answer:ask_000000000000000000000001" }],
  "conversation_designer-chat": [{ kind: "agent", containerId: DESIGNER, role: "chat", slot: "chat:1" }],
  "conversation_analyst-run": [{ kind: "agent", containerId: ANALYST, role: "ask", slot: "ask:answer:ask_000000000000000000000002" }],
};

function service(attribution: Attribution | (() => Attribution)) {
  const posts: { pathname: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const answer = async (pathname: string, body: Record<string, unknown>, headers: Record<string, string>) => {
    posts.push({ pathname, body, headers });
    return { ok: true, runId: `ask_${String(posts.length).padStart(24, "0")}`, state: "running", queuePosition: 0 };
  };
  const domain = {
    callerAttribution: typeof attribution === "function" ? attribution : () => attribution,
    attentionAuthority: () => {
      const caller = typeof attribution === "function" ? DESIGNER_RUN : attribution;
      return { kind: "worker", conversationId: caller.conversationId!, role: caller.role };
    },
    conversationMemberships: (id: string) => memberships[id] ?? [],
    registrySnapshot: () => emptyRegistry.readOnlySnapshot(),
    authorizedSeats: () => [],
  } as unknown as Domain;
  const bindings = viewerMcpBindings(undefined, { post: answer, dispatch: answer } as never, domain);
  return { posts, call: createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain)) };
}

test("from an orchestrator, list_agents and get_agent show the agents; archived ones only on request", async () => {
  const { call } = service(SEAT);
  const listed = await call.callTool("list_agents", {}) as unknown as Record<string, unknown> & { agents: { id: string; name: string; description: string; level: string; busy: unknown }[] };
  expect(listed.ok).toBe(true);
  expect(listed.agents.map(agent => agent.name)).toEqual(["Game Designer", "Market Analyst"]);
  expect(listed.agents[0]).toMatchObject({ id: DESIGNER, description: "Designs puzzle mechanics.", level: "work", busy: { running: 0, queued: 0 } });
  const everyone = await call.callTool("list_agents", { includeArchived: true }) as unknown as { agents: { id: string; state: string }[] };
  expect(everyone.agents.find(agent => agent.id === RETIRED)?.state).toBe("archived");
  const filtered = await call.callTool("list_agents", { query: "market" }) as unknown as { agents: { id: string }[] };
  expect(filtered.agents.map(agent => agent.id)).toEqual([ANALYST]);
  const read = await call.callTool("get_agent", { agent: "game designer" }) as unknown as { ok: boolean; agent: Record<string, unknown> };
  expect(read).toMatchObject({ ok: true, agent: { id: DESIGNER, name: "Game Designer", definitionRevision: 1, knowledgeIndex: null } });
  expect(await call.callTool("get_agent", { agent: "Nobody" })).toMatchObject({ ok: false, code: "agent_not_found" });
});

test("ask_agent sends the server's attribution as the caller and nothing an argument states", async () => {
  const { call, posts } = service(SEAT);
  const asked = await call.callTool("ask_agent", { clientRequestId: "seat-ask-001", agent: "Game Designer", question: "Which mechanic?", level: "answer" });
  expect(asked).toMatchObject({ ok: true, runId: "ask_000000000000000000000001" });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ pathname: "/api/agents/ask", body: { clientRequestId: "seat-ask-001", agent: "Game Designer", question: "Which mechanic?", level: "answer", caller: { kind: "manager", conversationId: SEAT.conversationId, deputyConversationId: null } } });
  expect(Object.keys(posts[0]!.headers).some(name => name.toLowerCase() === "x-llv-internal-service")).toBe(true);
  /* A caller stated in the arguments never reaches the Viewer: the body names the server's attribution. */
  await call.callTool("ask_agent", { clientRequestId: "seat-ask-002", agent: DESIGNER, question: "q", caller: { kind: "gateway", conversationId: "conversation_someone-else" } });
  for (const post of posts) expect(post.body.caller).toEqual({ kind: "manager", conversationId: SEAT.conversationId, deputyConversationId: null });
  /* The protocol schema takes no caller and no widening level; the Viewer refuses both again. */
  expect(TOOL_INPUT_SCHEMAS.ask_agent.safeParse({ clientRequestId: "k", agent: DESIGNER, question: "q", level: "work" }).success).toBe(false);
  expect(TOOL_INPUT_SCHEMAS.ask_agent.safeParse({ clientRequestId: "k", agent: DESIGNER, question: "q", caller: { kind: "gateway" } }).success).toBe(false);
  expect(TOOL_INPUT_SCHEMAS.ask_agent.safeParse({ clientRequestId: "k", agent: DESIGNER, question: "q", level: "analyse", notify: false }).success).toBe(true);
});

test("a replay answers from the caller's own receipt; another caller's same key is its own ask", async () => {
  const seat = service(SEAT);
  const first = await seat.call.callTool("ask_agent", { clientRequestId: "shared-key-01", agent: DESIGNER, question: "Same question" });
  const again = await seat.call.callTool("ask_agent", { clientRequestId: "shared-key-01", agent: DESIGNER, question: "Same question" });
  expect(again).toMatchObject({ ok: true, replayed: true, runId: (first as unknown as { runId: string }).runId });
  expect(seat.posts).toHaveLength(1);
  const worker = service(WORKER);
  const theirs = await worker.call.callTool("ask_agent", { clientRequestId: "shared-key-01", agent: DESIGNER, question: "Same question" });
  expect(theirs).toMatchObject({ ok: true, replayed: false });
  expect(worker.posts[0]!.body.caller).toMatchObject({ kind: "agent", conversationId: WORKER.conversationId });
});

test("an agent's own run reaches only its closed list: everything else is refused by name and nothing is sent", async () => {
  const { call, posts } = service(DESIGNER_RUN);
  expect(await call.callTool("ask_agent", { clientRequestId: "loop-ask-001", agent: ANALYST, question: "q" })).toMatchObject({ ok: false, code: "agent_depth" });
  expect(await call.callTool("ask_agent", { clientRequestId: "loop-ask-002", agent: DESIGNER, question: "q" })).toMatchObject({ ok: false, code: "agent_depth" });
  expect(await call.callTool("list_agents", {})).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(await call.callTool("get_agent", { agent: ANALYST })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(await call.callTool("get_agent", { agent: "Market Analyst" })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(await call.callTool("get_agent", { agent: DESIGNER })).toMatchObject({ ok: true, agent: { id: DESIGNER } });
  expect(await call.callTool("spawn_agent", { clientRequestId: "loop-spawn-1", engine: "claude", cwd: sandbox, prompt: "p" })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(await call.callTool("create_task", { clientRequestId: "loop-task-01", text: "t" })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(await call.callTool("conversation_messages", { conversationId: "conversation_puzzle-seat" })).toMatchObject({ ok: false, code: "agent_tool_refused" });
  expect(posts).toEqual([]);
});

test("while the caller cannot be read, an agent's run is held to the closed list: other agents, listings and writes are refused retryably and nothing is sent", async () => {
  /* The attribution read fails on every call, as it does while the registry is busy. */
  const { call, posts } = service(() => { throw new Error("registry busy"); });
  for (const [tool, args] of [
    ["get_agent", { agent: ANALYST }],
    ["list_agents", {}],
    ["spawn_agent", { clientRequestId: "fault-spawn-1", engine: "claude", cwd: sandbox, prompt: "p" }],
    ["create_task", { clientRequestId: "fault-task-01", text: "t" }],
    ["ask_agent", { clientRequestId: "fault-ask-001", agent: ANALYST, question: "q" }],
  ] as const) {
    expect(await call.callTool(tool, args as never)).toMatchObject({ ok: false, code: "agent_tool_refused", retryable: true });
  }
  expect(posts).toEqual([]);
});

test("a refusal made while the caller was unreadable does not burn the key: the same call runs once the read works", async () => {
  let failing = true;
  const { call, posts } = service(() => { if (failing) throw new Error("registry busy"); return SEAT; });
  const args = { clientRequestId: "fault-retry-01", agent: DESIGNER, question: "Which mechanic?" };
  expect(await call.callTool("ask_agent", args)).toMatchObject({ ok: false, code: "agent_tool_refused", retryable: true });
  failing = false;
  expect(await call.callTool("ask_agent", args)).toMatchObject({ ok: true, replayed: false });
  expect(posts).toHaveLength(1);
});

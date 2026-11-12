import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";

/* A private state directory per test; nothing reaches the operator's state.
   Names, ids and accounts are invented. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-route-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  setSystemTime(new Date("2026-11-12T10:00:00.000Z"));
});
afterAll(async () => {
  setSystemTime();
  (await import("@/lib/agent/operatorAuthority")).setCallerConversationResolverForTests(null);
  (await import("@/lib/agents/store")).closeAgentStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const collection = await import("./route");
const single = await import("./[id]/route");
const duplicate = await import("./[id]/duplicate/route");
const archive = await import("./[id]/archive/route");
const restore = await import("./[id]/restore/route");
const chat = await import("./[id]/chat/route");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { agentDirectory } = await import("@/lib/agents/store");

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- response bodies are read loosely
const ORIGIN = { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin" };

function request(method: string, url: string, body?: unknown, headers: Record<string, string> = ORIGIN): NextRequest {
  return new NextRequest(`http://127.0.0.1${url}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function read(response: Response): Promise<{ status: number; body: Json }> {
  return { status: response.status, body: await response.json() as Json };
}
async function created(name: string, extra: Json = {}): Promise<Json> {
  const answer = await read(await collection.POST(request("POST", "/api/agents", { name, ...extra })));
  expect(answer.status).toBe(201);
  return answer.body.agent;
}

test("create, read and list an agent", async () => {
  const agent = await created("Game Designer", { description: "Designs puzzle games.", clientRequestId: "create-0001" });
  expect(agent).toMatchObject({ revision: 1, definitionRevision: 1, state: "active", definition: { name: "Game Designer", level: "work", sandbox: "restricted" } });
  expect(agent.id).toMatch(/^agent-[0-9a-f]{32}$/);
  const replay = await read(await collection.POST(request("POST", "/api/agents", { name: "Game Designer", clientRequestId: "create-0001" })));
  expect(replay).toMatchObject({ status: 200, body: { created: false, agent: { id: agent.id } } });
  expect(await read(await single.GET(request("GET", `/api/agents/${agent.id}`), ctx(agent.id)))).toMatchObject({ status: 200, body: { agent: { id: agent.id, revisions: [] } } });
  const list = await read(await collection.GET(request("GET", "/api/agents")));
  expect(list.body.agents).toEqual([expect.objectContaining({ id: agent.id, name: "Game Designer", description: "Designs puzzle games.", state: "active" })]);
});

test("a base role supplies a new agent's runtime unless the operator names an engine", async () => {
  const reviewer = await created("Second Opinion", { baseRole: "reviewer" });
  const { loadRoleDefinitions } = await import("@/lib/roles/store");
  const role = loadRoleDefinitions().find(candidate => candidate.id === "reviewer")!;
  expect(reviewer.definition).toMatchObject({ baseRole: "reviewer", engine: role.config.engine, model: role.config.model });
  const explicit = await created("Claude Reviewer", { baseRole: "reviewer", engine: "claude" });
  expect(explicit.definition).toMatchObject({ engine: "claude", model: "opus" });
});

test("edit takes the current revision; a stale one is refused with the current agent; Restore brings back a revision", async () => {
  const agent = await created("Writer", { instructions: "v1" });
  const edited = await read(await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 1, fields: { instructions: "v2" } }), ctx(agent.id)));
  expect(edited).toMatchObject({ status: 200, body: { agent: { revision: 2, definitionRevision: 2, definition: { instructions: "v2" }, revisions: [{ revision: 1, name: "Writer" }] } } });
  const stale = await read(await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 1, fields: { instructions: "lost" } }), ctx(agent.id)));
  expect(stale).toMatchObject({ status: 409, body: { code: "agent_revision_conflict", current: { revision: 2, definition: { instructions: "v2" } } } });
  const restored = await read(await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 2, restoreRevision: 1 }), ctx(agent.id)));
  expect(restored).toMatchObject({ status: 200, body: { agent: { revision: 3, definitionRevision: 3, definition: { instructions: "v1" } } } });
  expect((await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 3, fields: { level: "root" } }), ctx(agent.id))).status).toBe(400);
  expect((await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 3, fields: {}, restoreRevision: 1 }), ctx(agent.id))).status).toBe(400);
  await created("Editor");
  expect(await read(await single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 3, fields: { name: "editor" } }), ctx(agent.id)))).toMatchObject({ status: 409, body: { code: "agent_name_taken" } });
});

test("duplicate, archive, restore, then delete to the trash", async () => {
  const agent = await created("Game Designer");
  const copy = await read(await duplicate.POST(request("POST", `/api/agents/${agent.id}/duplicate`, { clientRequestId: "dup-000001" }), ctx(agent.id)));
  expect(copy).toMatchObject({ status: 201, body: { agent: { definition: { name: "Game Designer (copy)" }, duplicatedFrom: agent.id } } });

  expect((await read(await archive.POST(request("POST", `/api/agents/${agent.id}/archive`, { expectedRevision: 9 }), ctx(agent.id)))).status).toBe(409);
  const archived = await read(await archive.POST(request("POST", `/api/agents/${agent.id}/archive`, { expectedRevision: 1 }), ctx(agent.id)));
  expect(archived).toMatchObject({ status: 200, body: { agent: { state: "archived", revision: 2, definitionRevision: 1 } } });
  expect((await read(await collection.GET(request("GET", "/api/agents")))).body.agents.map((row: Json) => row.id)).toEqual([copy.body.agent.id]);
  expect((await read(await collection.GET(request("GET", "/api/agents?includeArchived=true")))).body.agents).toHaveLength(2);
  /* An archived agent starts no chat. */
  expect(await read(await chat.POST(request("POST", `/api/agents/${agent.id}/chat`, { clientAttemptId: "chat-000001", prompt: "hi" }), ctx(agent.id))))
    .toMatchObject({ status: 409, body: { code: "agent_archived", error: "Game Designer is archived" } });

  const restored = await read(await restore.POST(request("POST", `/api/agents/${agent.id}/restore`, { expectedRevision: 2 }), ctx(agent.id)));
  expect(restored).toMatchObject({ status: 200, body: { agent: { state: "active", revision: 3 } } });
  expect(await read(await single.DELETE(request("DELETE", `/api/agents/${agent.id}`, { expectedRevision: 3, confirmName: "Game Designer" }), ctx(agent.id))))
    .toMatchObject({ status: 409, body: { code: "agent_not_archived" } });
  await archive.POST(request("POST", `/api/agents/${agent.id}/archive`, { expectedRevision: 3 }), ctx(agent.id));
  fs.mkdirSync(path.join(agentDirectory(agent.id), "home"), { recursive: true });
  expect(await read(await single.DELETE(request("DELETE", `/api/agents/${agent.id}`, { expectedRevision: 4, confirmName: "Someone else" }), ctx(agent.id))))
    .toMatchObject({ status: 400, body: { code: "agent_confirm_mismatch" } });
  const deleted = await read(await single.DELETE(request("DELETE", `/api/agents/${agent.id}`, { expectedRevision: 4, confirmName: "Game Designer" }), ctx(agent.id)));
  expect(deleted).toMatchObject({ status: 200, body: { agent: { state: "deleted", trashExpiresAt: "2026-12-12T10:00:00.000Z" } } });
  expect(fs.existsSync(agentDirectory(agent.id))).toBeFalse();
  expect((await single.GET(request("GET", `/api/agents/${agent.id}`), ctx(agent.id))).status).toBe(404);
  expect((await duplicate.POST(request("POST", `/api/agents/${agent.id}/duplicate`, {}), ctx(agent.id))).status).toBe(404);
});

test("writes refuse an agent session, a cross-site request and a body that is not an object", async () => {
  const agent = await created("Guarded");
  const capability = "c".repeat(43);
  setCallerConversationResolverForTests(digest => digest ? "conversation_agent_session" : null);
  try {
    const agentHeaders = { ...ORIGIN, "x-llv-spawn-capability": capability };
    const attempts = [
      collection.POST(request("POST", "/api/agents", { name: "Forged" }, agentHeaders)),
      single.PATCH(request("PATCH", `/api/agents/${agent.id}`, { expectedRevision: 1, fields: { level: "work" } }, agentHeaders), ctx(agent.id)),
      archive.POST(request("POST", `/api/agents/${agent.id}/archive`, { expectedRevision: 1 }, agentHeaders), ctx(agent.id)),
      duplicate.POST(request("POST", `/api/agents/${agent.id}/duplicate`, {}, agentHeaders), ctx(agent.id)),
      chat.POST(request("POST", `/api/agents/${agent.id}/chat`, { clientAttemptId: "chat-000002", prompt: "hi" }, agentHeaders), ctx(agent.id)),
    ];
    for (const attempt of await Promise.all(attempts)) expect(await read(attempt)).toMatchObject({ status: 403, body: { code: "agent_forbidden" } });
    /* Reading stays open to it. */
    expect((await single.GET(request("GET", `/api/agents/${agent.id}`, undefined, agentHeaders), ctx(agent.id))).status).toBe(200);
  } finally { setCallerConversationResolverForTests(null); }
  const crossSite = await collection.POST(request("POST", "/api/agents", { name: "Cross" }, { ...ORIGIN, origin: "http://elsewhere.example", "sec-fetch-site": "cross-site" }));
  expect(crossSite.status).toBe(403);
  expect((await collection.POST(request("POST", "/api/agents", "not json"))).status).toBe(400);
  expect((await collection.POST(request("POST", "/api/agents", ["Game Designer"]))).status).toBe(400);
  expect((await read(await collection.GET(request("GET", "/api/agents")))).body.agents.map((row: Json) => row.definition?.name ?? row.name)).toEqual(["Guarded"]);
  expect((await single.GET(request("GET", "/api/agents/agent-unknown"), ctx("agent-unknown"))).status).toBe(404);
});

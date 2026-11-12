import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";

/* A private state directory per test; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-chat-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(async () => {
  (await import("./store")).closeAgentStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { startAgentChat } = await import("./chat");
const { archiveAgent, createAgent, getAgent, updateAgent, agentHomeDirectory } = await import("./store");
const { projectInfoFromCwd } = await import("@/lib/scanner/describe");
type Launch = import("./chat").AgentLaunch;

const ID = `agent-${"3".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";

/** The spawn lane, recorded: each attempt id launches one conversation, and a
    replay of the same attempt answers the same conversation. */
function fakeSpawn(answer?: (body: Record<string, unknown>) => { status: number; body: Record<string, unknown> }) {
  const calls: { body: Record<string, unknown>; launch: Launch }[] = [];
  const attempts = new Map<string, string>();
  return {
    calls,
    dependencies: {
      async spawn(body: Record<string, unknown>, launch: Launch) {
        calls.push({ body, launch });
        if (answer) return answer(body);
        const attempt = String(body.clientAttemptId);
        const conversationId = attempts.get(attempt) ?? `conversation_${attempts.size + 1}`;
        attempts.set(attempt, conversationId);
        return { status: 200, body: { ok: true, conversationId, launchId: `launch_${conversationId}` } };
      },
      async conversationForAttempt(attempt: string) { return attempts.get(attempt) ?? null; },
      now: () => T0,
    },
  };
}

function agent(fields: Record<string, unknown> = {}) {
  return createAgent({ fields: { name: "Game Designer", ...fields }, now: T0, mintId: () => ID }).agent;
}

test("a chat run starts from the definition, in the agent home, under the agent's key", async () => {
  agent({ engine: "codex", sandbox: "full", account: "acct-b" });
  const spawn = fakeSpawn();
  const result = await startAgentChat(ID, { clientAttemptId: "attempt-0001", prompt: "  Plan a puzzle game. " }, spawn.dependencies);
  expect(result).toMatchObject({ ok: true, status: 201, started: true, conversationId: "conversation_1" });
  const home = agentHomeDirectory(ID);
  expect(fs.statSync(home).isDirectory()).toBeTrue();
  expect(fs.statSync(home).mode & 0o777).toBe(0o700);
  const { definition } = getAgent(ID)!;
  expect(spawn.calls).toEqual([{
    body: { engine: "codex", model: definition.model, account: "acct-b", cwd: home, project: ID, title: "Game Designer", prompt: "Plan a puzzle game.", clientAttemptId: "attempt-0001" },
    launch: { agentId: ID, mode: "chat", sandbox: "full" },
  }]);
  expect(getAgent(ID)).toMatchObject({ mainConversationId: "conversation_1", previousConversationIds: [] });
  /* Where the run's cwd groups, live and once the home is gone: under the agent, never a project. */
  expect(projectInfoFromCwd(home, "chat-live")?.project).toBe(ID);
  fs.rmSync(home, { recursive: true });
  expect(projectInfoFromCwd(home, "chat-deleted")?.project).toBe(ID);
});

test("an auto account and the engine's default effort are left to normal selection", async () => {
  agent();
  const spawn = fakeSpawn();
  await startAgentChat(ID, { clientAttemptId: "attempt-0002", prompt: "Hello" }, spawn.dependencies);
  expect(spawn.calls[0]!.body).not.toHaveProperty("account");
  expect(spawn.calls[0]!.body).not.toHaveProperty("effort");
  expect(spawn.calls[0]!.launch.sandbox).toBe("restricted");
});

test("a second start is refused while the main chat exists; a replay of the same attempt answers it", async () => {
  agent();
  const spawn = fakeSpawn();
  await startAgentChat(ID, { clientAttemptId: "attempt-0003", prompt: "Hello" }, spawn.dependencies);
  const replay = await startAgentChat(ID, { clientAttemptId: "attempt-0003", prompt: "Hello" }, spawn.dependencies);
  expect(replay).toMatchObject({ ok: true, status: 200, started: false, conversationId: "conversation_1" });
  const second = await startAgentChat(ID, { clientAttemptId: "attempt-0004", prompt: "Again" }, spawn.dependencies);
  expect(second).toMatchObject({ ok: false, status: 409, code: "agent_chat_exists", conversationId: "conversation_1" });
  expect(spawn.calls).toHaveLength(2);
  expect(getAgent(ID)!.mainConversationId).toBe("conversation_1");
});

test("Start fresh makes a new main chat and keeps the old one linked", async () => {
  agent();
  const spawn = fakeSpawn();
  await startAgentChat(ID, { clientAttemptId: "attempt-0005", prompt: "First" }, spawn.dependencies);
  const fresh = await startAgentChat(ID, { clientAttemptId: "attempt-0006", prompt: "Second", fresh: true }, spawn.dependencies);
  expect(fresh).toMatchObject({ ok: true, started: true, conversationId: "conversation_2" });
  expect(getAgent(ID)).toMatchObject({ mainConversationId: "conversation_2", previousConversationIds: ["conversation_1"] });
});

test("an edit reaches the next chat: the run starts from the current definition", async () => {
  agent();
  updateAgent(ID, 1, { engine: "codex" }, T0);
  const spawn = fakeSpawn();
  await startAgentChat(ID, { clientAttemptId: "attempt-0007", prompt: "Hi" }, spawn.dependencies);
  expect(spawn.calls[0]!.body.engine).toBe("codex");
});

test("refusals: no prompt, a bad attempt id, an archived or unknown agent, and a failed launch", async () => {
  agent();
  const spawn = fakeSpawn();
  expect(await startAgentChat(ID, { clientAttemptId: "attempt-0008" }, spawn.dependencies)).toMatchObject({ ok: false, status: 400 });
  expect(await startAgentChat(ID, { clientAttemptId: "bad id", prompt: "x" }, spawn.dependencies)).toMatchObject({ ok: false, status: 400 });
  expect(await startAgentChat(ID, { clientAttemptId: "attempt-0009", prompt: "x", fresh: "yes" }, spawn.dependencies)).toMatchObject({ ok: false, status: 400 });
  expect(await startAgentChat(ID, { clientAttemptId: "attempt-0010", prompt: "x".repeat(32_001) }, spawn.dependencies)).toMatchObject({ ok: false, status: 413 });
  expect(await startAgentChat(`agent-${"9".repeat(32)}`, { clientAttemptId: "attempt-0011", prompt: "x" }, spawn.dependencies)).toMatchObject({ ok: false, status: 404 });
  archiveAgent(ID, 1, T0);
  expect(await startAgentChat(ID, { clientAttemptId: "attempt-0012", prompt: "x" }, spawn.dependencies)).toMatchObject({ ok: false, status: 409, code: "agent_archived", error: "Game Designer is archived" });
  expect(spawn.calls).toHaveLength(0);

  const failing = fakeSpawn(() => ({ status: 409, body: { error: "the project does not allow this account", code: "project_account_refused" } }));
  const fresh = createAgent({ fields: { name: "Analyst" }, now: T0, mintId: () => `agent-${"4".repeat(32)}` }).agent;
  const refused = await startAgentChat(fresh.id, { clientAttemptId: "attempt-0013", prompt: "x" }, failing.dependencies);
  expect(refused).toMatchObject({ ok: false, status: 409, code: "project_account_refused" });
  expect(getAgent(fresh.id)!.mainConversationId).toBeNull();
});

test("a busy agents store delays the link to the launched chat instead of losing it", async () => {
  agent();
  const base = fakeSpawn();
  const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    /* A concurrent agents write takes the collection's lease as the launch
       finishes and lets go on the first deferred attempt of the link: the
       release is the deferral itself, so no timing decides the outcome. */
    let linkAttempts = 0;
    const result = await startAgentChat(ID, { clientAttemptId: "attempt-0020", prompt: "Plan a puzzle game." }, {
      ...base.dependencies,
      async spawn(body: Record<string, unknown>, launch: Launch) {
        const response = await base.dependencies.spawn(body, launch);
        database.query("INSERT INTO state_leases(collection, owner_token, owner_pid, owner_start_identity, acquired_at) VALUES ('agents', 'concurrent-writer', ?, NULL, ?)")
          .run(process.pid, Date.now());
        return response;
      },
      /* Read once per link attempt, before the store is touched: every attempt
         after the first is a retry of a deferred one. */
      now: () => {
        linkAttempts += 1;
        if (linkAttempts > 1) database.query("DELETE FROM state_leases WHERE collection = 'agents'").run();
        return T0;
      },
    });
    expect(result).toMatchObject({ ok: true, status: 201, started: true, conversationId: "conversation_1" });
    expect(linkAttempts).toBeGreaterThanOrEqual(2);
    expect(base.calls).toHaveLength(1);
    expect(getAgent(ID)).toMatchObject({ mainConversationId: "conversation_1" });
  } finally { database.close(); }
});

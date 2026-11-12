import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";

/* Every test writes a private state directory; nothing reaches the operator's state. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-store-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  store.closeAgentStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const store = await import("./store");
const { AgentStoreError, archiveAgent, createAgent, deleteAgent, duplicateAgent, ensureAgentHome, getAgent, listAgents,
  purgeExpiredAgentTrash, recordAgentMainConversation, restoreAgent, restoreAgentRevision, updateAgent, agentDirectory, agentDisplayName, agentLabels } = store;

const T0 = "2026-11-12T10:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
let counter = 0;
const nextId = () => `agent-${(++counter).toString(16).padStart(32, "0")}`;

function create(name: string, extra: Record<string, unknown> = {}, now = T0) {
  return createAgent({ fields: { name, ...extra }, now, mintId: nextId }).agent;
}

function refusal(operation: () => unknown): InstanceType<typeof AgentStoreError> {
  try { operation(); } catch (error) {
    if (error instanceof AgentStoreError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("create applies the design's defaults and the operator's fields, at revision 1", () => {
  const agent = create("Game Designer", { description: "Designs puzzle games.", instructions: "You design games." });
  expect(agent).toMatchObject({
    revision: 1, state: "active", createdAt: T0, updatedAt: T0, mainConversationId: null, history: [],
    definition: {
      name: "Game Designer", description: "Designs puzzle games.", instructions: "You design games.",
      engine: "claude", model: "opus", effort: null, account: "auto", level: "work", sandbox: "restricted",
      web: true, concurrency: 2, scope: "all", askable: true, feeding: "anyone", memory: true, baseRole: null,
      avatar: { kind: "monogram" },
    },
  });
  expect(getAgent(agent.id)).toEqual(agent);
  expect(listAgents().map(row => row.id)).toEqual([agent.id]);
});

test("create refuses a missing name, a bad field, an unknown field and a name another agent holds, ignoring case", () => {
  create("Game Designer");
  expect(refusal(() => createAgent({ fields: {}, mintId: nextId })).code).toBe("agent_invalid");
  expect(refusal(() => createAgent({ fields: { name: "x".repeat(41) }, mintId: nextId })).code).toBe("agent_invalid");
  expect(refusal(() => createAgent({ fields: { name: "A", level: "root" }, mintId: nextId })).code).toBe("agent_invalid");
  expect(refusal(() => createAgent({ fields: { name: "A", engine: "codex", model: "opus" }, mintId: nextId })).code).toBe("agent_invalid");
  expect(refusal(() => createAgent({ fields: { name: "A", secret: true }, mintId: nextId })).message).toContain("unknown agent field");
  expect(refusal(() => createAgent({ fields: { name: "A", scope: ["repo-x"] }, mintId: nextId })).code).toBe("agent_invalid");
  expect(refusal(() => createAgent({ fields: { name: "  game designer " }, mintId: nextId })).code).toBe("agent_name_taken");
  expect(listAgents()).toHaveLength(1);
});

test("a replayed create answers the agent the first request made", () => {
  const first = createAgent({ fields: { name: "Analyst" }, clientRequestId: "create-0001", now: T0, mintId: nextId });
  const replay = createAgent({ fields: { name: "Analyst" }, clientRequestId: "create-0001", now: at(1), mintId: nextId });
  expect(first.created).toBeTrue();
  expect(replay).toEqual({ agent: first.agent, created: false });
  expect(listAgents()).toHaveLength(1);
});

test("edit needs the current revision, keeps the earlier definition, and a no-op changes nothing", () => {
  const agent = create("Writer");
  const edited = updateAgent(agent.id, 1, { description: "Writes docs.", engine: "codex" }, at(1));
  expect(edited.revision).toBe(2);
  expect(edited.definition).toMatchObject({ description: "Writes docs.", engine: "codex", effort: null });
  /* A changed engine re-validates the stored model: it moved to the engine default. */
  expect(edited.definition.model).not.toBe("opus");
  expect(edited.history).toEqual([{ revision: 1, savedAt: at(1), definition: agent.definition }]);

  const stale = refusal(() => updateAgent(agent.id, 1, { description: "Lost update" }, at(2)));
  expect(stale.code).toBe("agent_revision_conflict");
  expect(stale.current?.revision).toBe(2);
  expect(refusal(() => updateAgent(agent.id, undefined, { description: "x" })).code).toBe("agent_invalid");
  expect(refusal(() => updateAgent(agent.id, 2, { effort: "bogus" })).code).toBe("agent_invalid");
  expect(updateAgent(agent.id, 2, { description: "Writes docs." }, at(3))).toEqual(edited);
  expect(refusal(() => updateAgent(`agent-${"f".repeat(32)}`, 1, { description: "x" })).code).toBe("agent_not_found");
});

test("renaming moves the name: the old name is free, the new one is taken, a case change keeps it", () => {
  const writer = create("Writer");
  create("Editor");
  expect(refusal(() => updateAgent(writer.id, 1, { name: "EDITOR" })).code).toBe("agent_name_taken");
  const renamed = updateAgent(writer.id, 1, { name: "Author" }, at(1));
  expect(create("Writer").definition.name).toBe("Writer");
  expect(updateAgent(renamed.id, 2, { name: "AUTHOR" }, at(2)).definition.name).toBe("AUTHOR");
  expect(refusal(() => create("author")).code).toBe("agent_name_taken");
});

test("restore puts an earlier definition back as a new revision", () => {
  const agent = create("Planner", { instructions: "v1" });
  updateAgent(agent.id, 1, { instructions: "v2" }, at(1));
  const restored = restoreAgentRevision(agent.id, 2, 1, at(2));
  expect(restored.revision).toBe(3);
  expect(restored.definition.instructions).toBe("v1");
  expect(restored.history.map(entry => entry.revision)).toEqual([1, 2]);
  expect(refusal(() => restoreAgentRevision(agent.id, 3, 9)).code).toBe("agent_not_found");
  expect(refusal(() => restoreAgentRevision(agent.id, 2, 1)).code).toBe("agent_revision_conflict");
});

test("duplicate copies the definition under a new id and a free copy name, not the chat", () => {
  const source = create("Game Designer", { instructions: "Design." });
  recordAgentMainConversation(source.id, "conversation_main", at(1));
  const copy = duplicateAgent(source.id, { now: at(2), mintId: nextId, clientRequestId: "dup-000001" });
  expect(copy.created).toBeTrue();
  expect(copy.agent).toMatchObject({ revision: 1, duplicatedFrom: source.id, mainConversationId: null, history: [], previousConversationIds: [] });
  expect(copy.agent.definition).toEqual({ ...source.definition, name: "Game Designer (copy)" });
  expect(duplicateAgent(source.id, { now: at(3), mintId: nextId, clientRequestId: "dup-000001" })).toEqual({ agent: copy.agent, created: false });
  expect(duplicateAgent(source.id, { now: at(4), mintId: nextId }).agent.definition.name).toBe("Game Designer (copy 2)");
  /* A long name is cut so the suffix fits the 40-character cap. */
  const long = create("L".repeat(40));
  expect([...duplicateAgent(long.id, { mintId: nextId }).agent.definition.name]).toHaveLength(40);
});

test("duplicate carries the source key's account bindings, so a copy never widens the fence", async () => {
  const { allowedAccountIdsForProject, bindAccountToProject, fallbackAccountIdsForProject } = await import("@/lib/accounts/projectBindings");
  const bound = create("Fenced Designer");
  const loose = create("Open Designer");
  expect(bindAccountToProject("claude", "account-a", bound.id, () => T0)).toMatchObject({ ok: true });
  expect(bindAccountToProject("claude", "account-b", bound.id, () => T0, true)).toMatchObject({ ok: true });
  expect(bindAccountToProject("codex", "account-c", bound.id, () => T0)).toMatchObject({ ok: true });
  expect(bindAccountToProject("claude", "account-z", loose.id, () => T0)).toMatchObject({ ok: true });

  const copy = duplicateAgent(bound.id, { now: at(2), mintId: nextId, clientRequestId: "dup-fence-1" }).agent;
  expect(allowedAccountIdsForProject(copy.id, "claude")).toEqual(["account-a", "account-b"]);
  expect(allowedAccountIdsForProject(copy.id, "codex")).toEqual(["account-c"]);
  expect(fallbackAccountIdsForProject(copy.id, "claude")).toEqual(["account-b"]);
  /* The source is unchanged and another agent's bindings are not copied. */
  expect(allowedAccountIdsForProject(bound.id, "claude")).toEqual(["account-a", "account-b"]);
  expect(allowedAccountIdsForProject(duplicateAgent(loose.id, { mintId: nextId }).agent.id, "claude")).toEqual(["account-z"]);
  /* An unbound source stays unrestricted on its copy. */
  const plain = create("Plain Designer");
  expect(allowedAccountIdsForProject(duplicateAgent(plain.id, { mintId: nextId }).agent.id, "claude")).toBeNull();
  /* A replay answers the same copy and leaves its bindings as they are. */
  expect(duplicateAgent(bound.id, { now: at(3), mintId: nextId, clientRequestId: "dup-fence-1" })).toMatchObject({ created: false });
  expect(allowedAccountIdsForProject(copy.id, "claude")).toEqual(["account-a", "account-b"]);
});

test("archive and restore need the current revision and the right state", () => {
  const agent = create("Reviewer");
  expect(refusal(() => restoreAgent(agent.id, 1)).code).toBe("agent_not_archived");
  const archived = archiveAgent(agent.id, 1, at(1));
  expect(archived).toMatchObject({ state: "archived", archivedAt: at(1), revision: 2 });
  expect(listAgents().map(row => row.id)).toEqual([]);
  expect(listAgents({ includeArchived: true }).map(row => row.id)).toEqual([agent.id]);
  expect(refusal(() => archiveAgent(agent.id, 2)).code).toBe("agent_archived");
  expect(refusal(() => restoreAgent(agent.id, 1)).code).toBe("agent_revision_conflict");
  expect(restoreAgent(agent.id, 2, at(2))).toMatchObject({ state: "active", archivedAt: null, revision: 3 });
});

test("delete needs an archived agent and its typed name; files go to the trash for 30 days, then away", () => {
  const agent = create("Game Designer");
  const home = ensureAgentHome(agent.id);
  fs.writeFileSync(path.join(home, "note.txt"), "synthetic");
  expect(refusal(() => deleteAgent(agent.id, 1, "Game Designer")).code).toBe("agent_not_archived");
  expect(fs.existsSync(home)).toBeTrue();
  archiveAgent(agent.id, 1, at(1));
  expect(refusal(() => deleteAgent(agent.id, 2, "Game Designr")).code).toBe("agent_confirm_mismatch");
  expect(refusal(() => deleteAgent(agent.id, 1, "Game Designer")).code).toBe("agent_revision_conflict");
  expect(fs.existsSync(home)).toBeTrue();

  const deleted = deleteAgent(agent.id, 2, "game designer", at(2));
  expect(deleted).toMatchObject({ state: "deleted", deletedAt: at(2), revision: 3 });
  expect(deleted.trash?.expiresAt).toBe(new Date(Date.parse(at(2)) + 30 * 24 * 60 * 60 * 1000).toISOString());
  expect(fs.existsSync(agentDirectory(agent.id))).toBeFalse();
  expect(fs.readFileSync(path.join(deleted.trash!.path, "home", "note.txt"), "utf8")).toBe("synthetic");
  /* Gone from every list and every write; its key still reads as a deleted agent. */
  expect(listAgents({ includeArchived: true })).toEqual([]);
  expect(agentDisplayName(agent.id)).toBe("Deleted agent");
  expect(refusal(() => restoreAgent(agent.id, 3)).code).toBe("agent_not_found");
  /* The name is free again. */
  expect(create("Game Designer").definition.name).toBe("Game Designer");

  expect(purgeExpiredAgentTrash(at(60 * 24 * 29))).toBe(0);
  expect(fs.existsSync(deleted.trash!.path)).toBeTrue();
  expect(purgeExpiredAgentTrash(at(2 + 60 * 24 * 30))).toBe(1);
  expect(fs.existsSync(deleted.trash!.path)).toBeFalse();
  expect(getAgent(agent.id)?.trash).toBeNull();
});

test("a delete whose record cannot be written moves the files back", () => {
  const agent = create("Fragile");
  ensureAgentHome(agent.id);
  archiveAgent(agent.id, 1, at(1));
  /* Another writer moves the revision between the folder move and the record write. */
  const original = fs.renameSync.bind(fs);
  let raced = false;
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    original(from, to);
    if (!raced) { raced = true; updateAgent(agent.id, 2, { description: "changed meanwhile" }, at(2)); }
  });
  try {
    expect(refusal(() => deleteAgent(agent.id, 2, "Fragile", at(3))).code).toBe("agent_revision_conflict");
  } finally { rename.mockRestore(); }
  expect(fs.existsSync(agentDirectory(agent.id))).toBeTrue();
  expect(getAgent(agent.id)?.state).toBe("archived");
});

test("Start fresh keeps every replaced main chat linked, oldest first", () => {
  const agent = create("Chatty");
  recordAgentMainConversation(agent.id, "conversation_a", at(1));
  recordAgentMainConversation(agent.id, "conversation_a", at(2));
  recordAgentMainConversation(agent.id, "conversation_b", at(3));
  const latest = recordAgentMainConversation(agent.id, "conversation_c", at(4));
  expect(latest).toMatchObject({ mainConversationId: "conversation_c", previousConversationIds: ["conversation_a", "conversation_b"], revision: 1, definitionRevision: 1 });
});

test("the definition revision moves only with the definition; a chat start never stales an edit or hides a kept revision", () => {
  const agent = create("Traced", { instructions: "first text" });
  expect(agent).toMatchObject({ revision: 1, definitionRevision: 1 });
  /* The first engine start's block names r1; then the chat is recorded. */
  const chatted = recordAgentMainConversation(agent.id, "conversation_a", at(1));
  expect(chatted).toMatchObject({ revision: 1, definitionRevision: 1 });
  /* An edit form opened before the chat start still saves. */
  const archived = archiveAgent(agent.id, 1, at(2));
  expect(archived).toMatchObject({ revision: 2, definitionRevision: 1 });
  const restored = restoreAgent(agent.id, 2, at(3));
  expect(restored).toMatchObject({ revision: 3, definitionRevision: 1 });
  const edited = updateAgent(agent.id, 3, { instructions: "second text" }, at(4));
  expect(edited).toMatchObject({ revision: 4, definitionRevision: 2 });
  /* History is keyed by the definition revision the replaced text held. */
  expect(edited.history.map(entry => [entry.revision, entry.definition.instructions])).toEqual([[1, "first text"]]);
  const back = restoreAgentRevision(agent.id, 4, 1, at(5));
  expect(back.definition.instructions).toBe("first text");
  expect(back).toMatchObject({ revision: 5, definitionRevision: 3 });
  expect(back.history.map(entry => entry.revision)).toEqual([1, 2]);
});

test("an edit with the token read before the chat start is not refused because of the chat start", () => {
  const agent = create("Early form");
  recordAgentMainConversation(agent.id, "conversation_a", at(1));
  recordAgentMainConversation(agent.id, "conversation_b", at(2));
  expect(updateAgent(agent.id, agent.revision, { description: "saved" }, at(3))).toMatchObject({ revision: 2, definitionRevision: 2 });
});

test("a delete aborted after the move whose move-back fails names both causes, and the orphan is swept after 30 days", () => {
  const agent = create("Orphaned");
  ensureAgentHome(agent.id);
  archiveAgent(agent.id, 1, at(1));
  const original = fs.renameSync.bind(fs);
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    original(from, to);
    /* The move landed; a racing edit moves the token; the move back then fails. */
    updateAgent(agent.id, 2, { description: "changed meanwhile" }, at(2));
    rename.mockImplementation(() => { throw Object.assign(new Error("EBUSY private detail"), { name: "BusyFailure" }); });
  });
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(refusal(() => deleteAgent(agent.id, 2, "Orphaned", at(3))).code).toBe("agent_revision_conflict");
    const line = String(error.mock.calls[0]?.[0]);
    expect(line).toContain("AgentStoreError");
    expect(line).toContain("BusyFailure");
    expect(line).not.toContain("private detail");
  } finally { rename.mockRestore(); error.mockRestore(); }
  const orphan = path.join(path.dirname(agentDirectory(agent.id)), ".trash", `${agent.id}-${at(3).replace(/[^0-9A-Za-z]/g, "")}`);
  expect(fs.existsSync(orphan)).toBeTrue();
  expect(purgeExpiredAgentTrash(at(60 * 24 * 29))).toBe(0);
  expect(fs.existsSync(orphan)).toBeTrue();
  expect(purgeExpiredAgentTrash(at(3 + 60 * 24 * 30))).toBe(1);
  expect(fs.existsSync(orphan)).toBeFalse();
});

test("a fresh process reads back what every writer stored", async () => {
  /* Each writer's real output through the reader: create, edit, restore,
     main chat and Start fresh, archive, duplicate, and delete with its trash. */
  const edited = create("Durable");
  updateAgent(edited.id, 1, { description: "kept" }, at(1));
  restoreAgentRevision(edited.id, 2, 1, at(2));
  recordAgentMainConversation(edited.id, "conversation_a", at(3));
  recordAgentMainConversation(edited.id, "conversation_b", at(4));
  const archived = create("Shelved");
  archiveAgent(archived.id, 1, at(1));
  const copy = duplicateAgent(edited.id, { now: at(5), mintId: nextId, clientRequestId: "dup-restart-1" }).agent;
  const gone = create("Gone");
  ensureAgentHome(gone.id);
  archiveAgent(gone.id, 1, at(1));
  deleteAgent(gone.id, 2, "Gone", at(2));
  const ids = [edited.id, archived.id, copy.id, gone.id];
  const expected = ids.map(id => getAgent(id));
  const script = `const { getAgent, listAgents } = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});
    console.log(JSON.stringify({ rows: ${JSON.stringify(ids)}.map(id => getAgent(id)), listed: listAgents({ includeArchived: true }).map(row => row.id) }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const read = JSON.parse(stdout.trim()) as { rows: unknown[]; listed: string[] };
  expect(read.rows).toEqual(expected);
  expect(read.listed.sort()).toEqual([edited.id, archived.id, copy.id].sort());
  expect(expected.map(row => row?.state)).toEqual(["active", "archived", "active", "deleted"]);
});

test("delete keeps no private text: the row is a stub after the delete and after the purge, and the label stays", () => {
  const agent = create("Private Persona", { description: "secret line", instructions: "PRIVATE-INSTRUCTIONS-V1" });
  ensureAgentHome(agent.id);
  const edited = updateAgent(agent.id, 1, { name: "Private Persona Two", instructions: "PRIVATE-INSTRUCTIONS-V2" }, at(1));
  expect(getAgent(agent.id)!.history).toHaveLength(1);
  recordAgentMainConversation(agent.id, "conversation_main", at(2));
  const archived = archiveAgent(agent.id, edited.revision, at(3));
  const deleted = deleteAgent(agent.id, archived.revision, "Private Persona Two", at(4));

  const stored = () => JSON.stringify(getAgent(agent.id));
  const assertStub = () => {
    for (const secret of ["Private Persona", "secret line", "PRIVATE-INSTRUCTIONS"]) expect(stored()).not.toContain(secret);
    expect(getAgent(agent.id)).toMatchObject({
      state: "deleted", history: [], deletedAt: at(4), mainConversationId: "conversation_main",
      definition: { name: "Deleted agent", description: "", instructions: "" },
    });
    expect(agentDisplayName(agent.id)).toBe("Deleted agent");
    expect(listAgents({ includeArchived: true })).toEqual([]);
  };
  assertStub();
  expect(deleted.definition.instructions).toBe("");
  expect(purgeExpiredAgentTrash(at(4 + 60 * 24 * 30))).toBe(1);
  assertStub();
  expect(getAgent(agent.id)?.trash).toBeNull();
  /* The name and the stub do not hold the name: it is free for a new agent. */
  expect(create("Private Persona Two").id).not.toBe(agent.id);
});

test("labels come from one memoized read that follows renames, deletes and new agents without cloning", () => {
  expect(agentLabels().size).toBe(0);
  const first = create("Game Designer");
  expect(agentLabels().get(first.id)).toBe("Game Designer");
  const held = agentLabels();
  expect(agentLabels()).toBe(held);
  const renamed = updateAgent(first.id, 1, { name: "Level Designer" }, at(1));
  expect(agentLabels().get(first.id)).toBe("Level Designer");
  const second = create("Writer");
  expect([...agentLabels()].sort()).toEqual([...new Map([[first.id, "Level Designer"], [second.id, "Writer"]])].sort());
  deleteAgent(first.id, archiveAgent(first.id, renamed.revision, at(2)).revision, "Level Designer", at(3));
  expect(agentLabels().get(first.id)).toBe("Deleted agent");
  expect(agentDisplayName(first.id, new Map([[first.id, "Shared"]]))).toBe("Shared");
  expect(agentDisplayName("agent-" + "f".repeat(32))).toBe("Agent");
});

test("a new agent that names a base role defaults to the role costume; a chosen avatar stays", () => {
  expect(create("Plain").definition.avatar).toEqual({ kind: "monogram" });
  expect(create("Probe Reviewer", { baseRole: "reviewer" }).definition.avatar).toEqual({ kind: "costume", role: "reviewer" });
  expect(create("Chosen Monogram", { baseRole: "reviewer", avatar: { kind: "monogram" } }).definition.avatar).toEqual({ kind: "monogram" });
  expect(create("Other Costume", { baseRole: "reviewer", avatar: { kind: "costume", role: "builder" } }).definition.avatar).toEqual({ kind: "costume", role: "builder" });
  /* Naming a base role later is an edit: the avatar the agent already has stays. */
  const plain = create("Edited Later");
  expect(updateAgent(plain.id, 1, { baseRole: "reviewer" }, at(1)).definition.avatar).toEqual({ kind: "monogram" });
});

test("an unreadable agents store labels every agent \"Agent\" and says why once, by cause class only", () => {
  const first = create("Private Persona");
  expect(agentLabels().get(first.id)).toBe("Private Persona");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    /* A malformed row: strict decoding refuses the whole collection. */
    const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    try {
      database.query("INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active) VALUES ('agents', 'a:broken', ?, 99, 1, 1)")
        .run(JSON.stringify({ kind: "agent", id: "not-an-agent-key" }));
      database.query("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'agents'").run();
    } finally { database.close(); }
    for (let index = 0; index < 3; index += 1) expect(agentLabels().size).toBe(0);
    expect(agentDisplayName(first.id)).toBe("Agent");
    const messages = warn.mock.calls.map(call => String(call[0]));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("agent labels unavailable");
    expect(messages[0]).toContain('"Agent"');
    expect(messages[0]).not.toContain("Private Persona");
    expect(messages[0]).not.toContain(process.env.LLV_STATE_DIR!);

    /* Recovered, then failed again: a new failure transition logs again. */
    const repair = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    try {
      repair.query("DELETE FROM state_rows WHERE collection = 'agents' AND row_key = 'a:broken'").run();
      repair.query("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'agents'").run();
    } finally { repair.close(); }
    expect(agentLabels().get(first.id)).toBe("Private Persona");
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
});

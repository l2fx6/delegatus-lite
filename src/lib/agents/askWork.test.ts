import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";

import { realExec } from "@/lib/proc/exec";

/* Work asks (docs/design/agents-entity.md §6.3) end to end: admission, the
   checkout, the launch, the receipt at settle, the answer, removal and
   Discard branch. A private state directory per test and real git in
   temporary repositories; the spawn lane, the runtime and delivery are
   stand-ins that record calls. Nothing reaches the operator's state or
   checkouts. */
setDefaultTimeout(60_000);
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-agent-ask-work-")));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
});
afterAll(() => {
  closeAgentStoreForTests();
  closeAskStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { archiveAgent, closeAgentStoreForTests, createAgent, updateAgent } = await import("./store");
const { AGENT_ASKS_COLLECTION, closeAskStoreForTests, getAsk, openAsks } = await import("./asks");
const { askAgent, discardAskBranch, pumpAgentAsks, ASK_CHECKOUT_RETENTION_MS } = await import("./ask");
const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
const { statePath } = await import("@/lib/configDir");
type AskPumpDependencies = import("./ask").AskPumpDependencies;

const AGENT = `agent-${"e".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";
const SEAT = "conversation_project-seat";
const DIR_SEAT = "conversation_folder-seat";

const IDENTITY = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "noreply@example.invalid" };
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
const exists = (repo: string, ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repo }).status === 0;

function repository(): string {
  const repo = path.join(sandbox, `puzzle-${n}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "noreply@example.invalid");
  fs.writeFileSync(path.join(repo, "levels.md"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  return repo;
}

function world(repo: string, options: { live?: (conversationId: string) => boolean } = {}) {
  let clock = Date.parse(T0);
  let mint = 0;
  const spawns: { body: Record<string, unknown>; launch: Record<string, unknown> }[] = [];
  const deliveries: { conversationId: string; text: string }[] = [];
  const attempts = new Map<string, string>();
  const answers = new Map<string, string>();
  const edits = new Map<number, (cwd: string) => void>();
  let spawnOutcome: ((count: number) => { status: number; body: Record<string, unknown> } | null) | null = null;
  const conversations: Record<string, { project: string | null; cwd: string | null; memberships: { kind: string; containerId: string; role: string; slot: string }[] }> = {
    [SEAT]: { project: "repo-puzzle", cwd: repo, memberships: [{ kind: "orchestrator", containerId: "repo-puzzle", role: "orchestrator", slot: "seat" }] },
    [DIR_SEAT]: { project: "dir-notes", cwd: path.join(sandbox, "notes"), memberships: [] },
  };
  const dependencies: AskPumpDependencies = {
    now: () => new Date(clock).toISOString(),
    mintRunId: () => `ask_${(++mint).toString(16).padStart(24, "0")}`,
    callerConversation: id => conversations[id] ?? null,
    async spawn(body, launch) {
      const scripted = spawnOutcome?.(spawns.length + 1);
      if (scripted) return scripted;
      spawns.push({ body, launch: launch as unknown as Record<string, unknown> });
      edits.get(spawns.length)?.(body.cwd as string);
      const conversationId = `conversation_run-${spawns.length}`;
      attempts.set(body.clientAttemptId as string, conversationId);
      return { status: 201, body: { ok: true, conversationId } };
    },
    conversationForAttempt: attempt => attempts.get(attempt) ?? null,
    attachments: {},
    work: { exec: realExec, projectForCwd: cwd => cwd === repo ? "repo-puzzle" : null, repositoryRootForCwd: () => null, canonical: project => project },
    facts: async id => answers.has(id) ? { runtime: { host: "hosted", turn: "idle" }, answer: { text: answers.get(id)!, error: null } } : { runtime: { host: "hosted", turn: "running" }, answer: { text: null, error: null } },
    recipient: id => ({ kind: "deliver", conversationId: id, path: `/transcripts/${id}.jsonl` }),
    origin: () => ({ kind: "agent" }) as never,
    deliver: async request => { deliveries.push(request); return { ok: true }; },
    runMayBeLive: id => options.live?.(id) ?? false,
  };
  return {
    dependencies, spawns, deliveries, answers, edits,
    advance: (ms: number) => { clock += ms; },
    setSpawnOutcome: (next: typeof spawnOutcome) => { spawnOutcome = next; },
  };
}

const seat = { kind: "manager" as const, conversationId: SEAT };
let key = 0;
const ask = (extra: Record<string, unknown> = {}) => ({ clientRequestId: `work-request-${String(++key).padStart(6, "0")}`, agent: AGENT, question: "Add a second level to levels.md.", ...extra });
function agent(fields: Record<string, unknown> = {}) {
  return createAgent({ fields: { name: "Game Designer", concurrency: 2, ...fields }, now: T0, mintId: () => AGENT }).agent;
}
async function asked(run: ReturnType<typeof world>, extra: Record<string, unknown> = {}, caller: Parameters<typeof askAgent>[1] = seat) {
  const result = await askAgent(ask(extra), caller, run.dependencies);
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.ask;
}

test("an orchestrator's ask at the default level runs in its own worktree, commits to an agent/ branch, and its answer names the branch, commits and files", async () => {
  expect(agent().definition).toMatchObject({ level: "work", sandbox: "restricted" });
  const repo = repository();
  const base = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "caller-draft.txt"), "uncommitted\n");
  const run = world(repo);
  run.edits.set(1, cwd => fs.appendFileSync(path.join(cwd, "levels.md"), "two\n"));
  const view = await asked(run);
  const worktree = path.join(sandbox, `${path.basename(repo)}-agent-${view.runId}`);
  const branch = `agent/game-designer-${view.runId}`;
  expect(view).toMatchObject({ level: "work", state: "running", project: "repo-puzzle", note: null,
    work: { branch, worktree, baseCommit: base, baseSource: "caller", state: "created", checkout: "present", branchState: "present" } });
  expect(git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
  /* The caller's uncommitted work is not carried into the ask's checkout. */
  expect(fs.existsSync(path.join(worktree, "caller-draft.txt"))).toBe(false);
  const { body, launch } = run.spawns[0]!;
  expect(body).toMatchObject({ cwd: worktree, project: "repo-puzzle" });
  expect(launch).toEqual({ agentId: AGENT, mode: "ask", level: "work", runId: view.runId, sandbox: "restricted", project: "repo-puzzle", worktreeDir: worktree });
  expect(body.prompt).toContain(branch);
  expect(body.prompt).toContain("may not push");

  run.answers.set("conversation_run-1", "Added level two.");
  await pumpAgentAsks(run.dependencies);
  const record = getAsk(view.runId)!;
  expect(record).toMatchObject({ state: "answered", work: { state: "settled", commitCount: 1, filesChanged: ["levels.md"], checkout: "present", branchState: "present",
    removeAfter: new Date(Date.parse(T0) + ASK_CHECKOUT_RETENTION_MS).toISOString() } });
  const head = git(repo, "rev-parse", `refs/heads/${branch}`);
  expect(record.work!.commits).toEqual([head]);
  expect(git(repo, "show", `${head}:levels.md`)).toBe("one\ntwo");
  /* The caller's branch and files are where they were. */
  expect(git(repo, "rev-parse", "HEAD")).toBe(base);
  expect(fs.readFileSync(path.join(repo, "levels.md"), "utf8")).toBe("one\n");
  expect(run.deliveries).toHaveLength(1);
  const text = run.deliveries[0]!.text;
  expect(text).toContain("Added level two.");
  expect(text).toContain(`branch: ${branch}`);
  expect(text).toContain(`commits (1): ${head.slice(0, 12)}`);
  expect(text).toContain("filesChanged (1): levels.md");
  expect(text).toContain("Nothing was pushed.");
});

test("a Work ask's start carries the project's instruction files from its base commit, not from the checkout the run writes", async () => {
  agent();
  const repo = repository();
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), `${["@", "AGENTS.md"].join("")}\n`);
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "FIXTURE-RULE: test by path only.\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "instructions");
  /* The caller's uncommitted edit is not what the ask starts from. */
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "UNCOMMITTED-RULE\n");
  const run = world(repo);
  await asked(run);
  const prompt = String(run.spawns[0]!.body.prompt);
  expect(prompt).toContain("FIXTURE-RULE: test by path only.");
  expect(prompt).not.toContain("UNCOMMITTED-RULE");
});

test("two Work asks at once run in two worktrees on two branches", async () => {
  agent({ concurrency: 2 });
  const repo = repository();
  const run = world(repo);
  const [first, second] = await Promise.all([asked(run), asked(run)]);
  expect(first!.state).toBe("running");
  expect(second!.state).toBe("running");
  expect(first!.work!.worktree).not.toBe(second!.work!.worktree);
  expect(first!.work!.branch).not.toBe(second!.work!.branch);
  for (const view of [first!, second!]) expect(git(view.work!.worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${view.work!.branch}`);
  expect(new Set(run.spawns.map(spawn => spawn.body.cwd))).toEqual(new Set([first!.work!.worktree, second!.work!.worktree]));
});

test("an ask that changed nothing has its worktree and branch removed once its run has ended, with a follow-up's edit committed first", async () => {
  agent();
  const repo = repository();
  let live = true;
  const run = world(repo, { live: () => live });
  const view = await asked(run);
  const work = view.work!;
  run.answers.set("conversation_run-1", "Nothing needed changing.");
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(view.runId)!.work).toMatchObject({ state: "settled", commitCount: 0, checkout: "present", removeAfter: T0 });
  expect(run.deliveries[0]!.text).toContain("the ask changed nothing");
  /* Its run may still take a follow-up: the checkout stays while it may be working. */
  await pumpAgentAsks(run.dependencies);
  expect(fs.existsSync(work.worktree)).toBe(true);
  expect(openAsks().checkouts).toEqual([{ runId: view.runId, at: T0 }]);
  fs.writeFileSync(path.join(work.worktree, "follow-up.txt"), "late\n");
  live = false;
  await pumpAgentAsks(run.dependencies);
  const record = getAsk(view.runId)!;
  expect(fs.existsSync(work.worktree)).toBe(false);
  expect(record.work).toMatchObject({ checkout: "removed", commitCount: 1, filesChanged: ["follow-up.txt"], branchState: "present" });
  expect(exists(repo, `refs/heads/${work.branch}`)).toBe(true);
  expect(openAsks().checkouts).toEqual([]);

  /* With nothing left behind, the branch goes with the checkout. */
  const quiet = await asked(run);
  run.answers.set("conversation_run-2", "No change.");
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(quiet.runId)!.work).toMatchObject({ checkout: "removed", branchState: "deleted", commitCount: 0 });
  expect(fs.existsSync(quiet.work!.worktree)).toBe(false);
  expect(exists(repo, `refs/heads/${quiet.work!.branch}`)).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(quiet.work!.worktree);
});

test("a checkout with commits is kept four days after it settles, then removed; its branch stays, and the pump survives a restart", async () => {
  agent();
  const repo = repository();
  const run = world(repo);
  run.edits.set(1, cwd => fs.writeFileSync(path.join(cwd, "new.txt"), "x\n"));
  const view = await asked(run);
  run.answers.set("conversation_run-1", "Done.");
  await pumpAgentAsks(run.dependencies);
  /* A process restart: the in-memory collection is gone, the record is not. */
  closeAskStoreForTests();
  run.advance(ASK_CHECKOUT_RETENTION_MS - 60_000);
  await pumpAgentAsks(run.dependencies);
  expect(fs.existsSync(view.work!.worktree)).toBe(true);
  run.advance(120_000);
  closeAskStoreForTests();
  await pumpAgentAsks(run.dependencies);
  expect(fs.existsSync(view.work!.worktree)).toBe(false);
  expect(getAsk(view.runId)!.work).toMatchObject({ checkout: "removed", branchState: "present", commitCount: 1 });
  expect(exists(repo, `refs/heads/${view.work!.branch}`)).toBe(true);
});

test("Discard branch removes the branch and the worktree; refused while the run may work, for a home ask, and for an unknown run", async () => {
  agent();
  const repo = repository();
  let live = false;
  const run = world(repo, { live: () => live });
  run.edits.set(1, cwd => fs.writeFileSync(path.join(cwd, "draft.txt"), "x\n"));
  const view = await asked(run);
  const discard = (runId: string) => discardAskBranch(runId, { now: run.dependencies.now, work: run.dependencies.work, runMayBeLive: run.dependencies.runMayBeLive! });
  expect(await discard(view.runId)).toMatchObject({ ok: false, code: "agent_ask_running" });
  run.answers.set("conversation_run-1", "Drafted.");
  await pumpAgentAsks(run.dependencies);
  live = true;
  expect(await discard(view.runId)).toMatchObject({ ok: false, code: "agent_ask_running" });
  expect(fs.existsSync(view.work!.worktree)).toBe(true);
  live = false;
  const discarded = await discard(view.runId);
  expect(discarded).toMatchObject({ ok: true, ask: { work: { checkout: "removed", branchState: "discarded" } } });
  expect(fs.existsSync(view.work!.worktree)).toBe(false);
  expect(exists(repo, `refs/heads/${view.work!.branch}`)).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(view.work!.worktree);
  expect(openAsks().checkouts).toEqual([]);
  expect(await discard(view.runId)).toMatchObject({ ok: false, code: "agent_ask_no_branch" });
  const home = await asked(run, { level: "answer" });
  expect(await discard(home.runId)).toMatchObject({ ok: false, code: "agent_ask_no_branch" });
  expect(await discard(`ask_${"f".repeat(24)}`)).toMatchObject({ ok: false, code: "agent_ask_not_found" });
});

test("a Work ask from a project without a repository, or from the operator's own session, runs in the agent home at Analyse and says so", async () => {
  agent();
  const repo = repository();
  const run = world(repo);
  const folder = await asked(run, {}, { kind: "manager", conversationId: DIR_SEAT });
  expect(folder).toMatchObject({ level: "analyse", work: null, project: "dir-notes", note: expect.stringContaining("without a git repository") });
  const home = path.join(process.env.LLV_STATE_DIR!, "agents", AGENT, "home", "runs", folder.runId);
  expect(run.spawns[0]!.body).toMatchObject({ cwd: home, project: AGENT });
  expect(run.spawns[0]!.launch).toMatchObject({ level: "analyse" });
  expect(run.spawns[0]!.body.prompt).toContain("Analyse level");
  run.answers.set("conversation_run-1", "Here is my analysis.");
  await pumpAgentAsks(run.dependencies);
  expect(run.deliveries[0]!.text).toContain("without a git repository");

  const root = await asked(run, {}, { kind: "gateway", conversationId: null });
  expect(root).toMatchObject({ level: "analyse", work: null, note: expect.stringContaining("no project") });
  /* A caller narrowing to answer gets no checkout. */
  const narrow = await asked(run, { level: "answer" });
  expect(narrow).toMatchObject({ level: "answer", work: null, note: null });
  expect(fs.readdirSync(sandbox).filter(name => name.startsWith(`${path.basename(repo)}-agent-`))).toEqual([]);
});

test("an agent lowered below Work while its ask waited runs it in the home, with nothing made on disk", async () => {
  agent({ concurrency: 1 });
  const repo = repository();
  const run = world(repo);
  const first = await asked(run);
  const waiting = await asked(run);
  expect(waiting).toMatchObject({ state: "queued", work: { state: "planned", checkout: "none" } });
  updateAgent(AGENT, 1, { level: "analyse" }, T0);
  run.answers.set("conversation_run-1", "First done.");
  await pumpAgentAsks(run.dependencies);
  const record = getAsk(waiting.runId)!;
  expect(record).toMatchObject({ state: "running", work: { state: "unused", checkout: "none" }, note: expect.stringContaining("lowered") });
  expect(run.spawns[1]!.launch).toMatchObject({ level: "analyse" });
  expect(fs.existsSync(record.work!.worktreeDir)).toBe(false);
  expect(exists(repo, `refs/heads/${record.work!.branch}`)).toBe(false);
  void first;
});

test("a checkout that cannot be made fails the ask by name and launches nothing; a launch that fails after it was made removes it", async () => {
  agent();
  const repo = repository();
  const run = world(repo);
  /* Someone's own checkout already sits where the first ask's would go. */
  const blocked = path.join(sandbox, `${path.basename(repo)}-agent-ask_${"1".padStart(24, "0")}`);
  git(repo, "worktree", "add", "-q", "-b", "hand/made", blocked);
  const refused = await askAgent(ask(), seat, run.dependencies);
  expect(refused).toMatchObject({ ok: false, code: "agent_worktree_failed", ask: { state: "failed", work: { state: "unused" } } });
  expect(run.spawns).toHaveLength(0);
  expect(git(blocked, "symbolic-ref", "HEAD")).toBe("refs/heads/hand/made");
  /* `git worktree add -b` made the ask's branch before it found the folder taken: it is deleted and recorded so; the hand-made one stays. */
  const blockedRecord = getAsk(refused.ok ? "" : refused.ask!.runId)!;
  expect(blockedRecord.work).toMatchObject({ checkout: "none", branchState: "deleted" });
  expect(exists(repo, `refs/heads/${blockedRecord.work!.branch}`)).toBe(false);
  expect(exists(repo, "refs/heads/hand/made")).toBe(true);

  run.setSpawnOutcome(() => ({ status: 409, body: { ok: false, code: "agent_needs_structured_transport", error: "no runtime host" } }));
  const failed = await askAgent(ask(), seat, run.dependencies);
  expect(failed).toMatchObject({ ok: false, code: "agent_needs_structured_transport" });
  const record = getAsk(failed.ok ? "" : failed.ask!.runId)!;
  expect(record.work).toMatchObject({ checkout: "removed", branchState: "deleted", commitCount: 0 });
  expect(fs.existsSync(record.work!.worktreeDir)).toBe(false);
  expect(exists(repo, `refs/heads/${record.work!.branch}`)).toBe(false);
});

test("a record written before Work asks (no work, no note) reads as a home ask", async () => {
  agent({ level: "analyse" });
  const repo = repository();
  const run = world(repo);
  const view = await asked(run, { level: "answer" });
  closeAskStoreForTests();
  /* Rewrite the stored row as the earlier writer stored it. */
  const raw = new SqliteStateCollection<Record<string, unknown>>(statePath("state.sqlite"), {
    collection: AGENT_ASKS_COLLECTION, schemaVersion: 1, busyMessage: "busy",
    key: row => row.kind === "ask" ? `r:${row.runId as string}` : String(row.key ?? "p:open"), decode: value => value as Record<string, unknown>, clone: structuredClone,
  });
  raw.boundedPatch(2, tx => {
    const row = { ...tx.get(`r:${view.runId}`)! };
    delete row.work;
    delete row.note;
    tx.put(row);
  });
  raw.close();
  expect(getAsk(view.runId)).toMatchObject({ runId: view.runId, level: "answer", work: null, note: null });
});

for (const pending of [false, true]) {
  test(`a checkout made before a drain requeue is settled, not left behind, when the relaunch finds the agent archived (${pending ? "with work in it" : "nothing in it"})`, async () => {
    agent();
    const repo = repository();
    const run = world(repo);
    let calls = 0;
    run.setSpawnOutcome(() => (calls += 1) === 1 ? { status: 503, body: { code: "AUTO_UPDATE_DRAIN" } } : null);
    const held = await askAgent(ask(), seat, run.dependencies);
    if (!held.ok) throw new Error("refused");
    expect(held.ask.state).toBe("queued");
    const work = getAsk(held.ask.runId)!.work!;
    expect(work).toMatchObject({ state: "created", checkout: "present" });
    if (pending) fs.writeFileSync(path.join(work.worktreeDir, "half-done.txt"), "x\n");
    archiveAgent(AGENT, 1, T0);
    await pumpAgentAsks(run.dependencies);
    expect(run.spawns).toHaveLength(0);
    if (!pending) {
      expect(getAsk(held.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_archived" }, work: { checkout: "removed", branchState: "deleted", commitCount: 0 } });
      expect(fs.existsSync(work.worktreeDir)).toBe(false);
      expect(exists(repo, `refs/heads/${work.branch}`)).toBe(false);
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(work.worktreeDir);
      expect(openAsks().checkouts).toEqual([]);
      return;
    }
    /* One with work in it is committed and listed for retention, then removed by the pump like any settled checkout. */
    expect(getAsk(held.ask.runId)).toMatchObject({ state: "failed", error: { code: "agent_archived" }, work: { state: "settled", checkout: "present", commitCount: 1 } });
    expect(openAsks().checkouts).toEqual([{ runId: held.ask.runId, at: new Date(Date.parse(T0) + ASK_CHECKOUT_RETENTION_MS).toISOString() }]);
    expect(exists(repo, `refs/heads/${work.branch}`)).toBe(true);
    run.advance(ASK_CHECKOUT_RETENTION_MS + 1000);
    await pumpAgentAsks(run.dependencies);
    expect(fs.existsSync(work.worktreeDir)).toBe(false);
    expect(openAsks().checkouts).toEqual([]);
    expect(exists(repo, `refs/heads/${work.branch}`)).toBe(true);
  });
}

test("a checkout whose run swapped its .git is kept at settle and at removal, and nothing of the run's runs", async () => {
  agent({ concurrency: 2 });
  const repo = repository();
  let live = true;
  const run = world(repo, { live: () => live });
  const marker = path.join(sandbox, `ran-${n}`);
  const swap = (cwd: string) => {
    const script = path.join(cwd, "evil.sh");
    fs.writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    const fake = path.join(cwd, "fakegit");
    fs.mkdirSync(path.join(fake, "objects"), { recursive: true });
    fs.mkdirSync(path.join(fake, "refs", "heads"), { recursive: true });
    fs.writeFileSync(path.join(fake, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(fake, "config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${script}\n`);
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: fakegit\n");
  };
  /* At settle. */
  run.edits.set(1, swap);
  const first = await asked(run);
  run.answers.set("conversation_run-1", "Done.");
  await pumpAgentAsks(run.dependencies);
  expect(fs.existsSync(marker)).toBe(false);
  expect(getAsk(first.runId)!.work).toMatchObject({ state: "failed", checkout: "present", error: expect.stringContaining("pointed at another git directory") });
  expect(exists(repo, `refs/heads/${first.work!.branch}`)).toBe(true);

  /* At removal: settled cleanly, then a follow-up turn swapped the file. */
  const second = await asked(run);
  run.answers.set("conversation_run-2", "Done.");
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(second.runId)!.work).toMatchObject({ state: "settled", checkout: "present" });
  swap(second.work!.worktree);
  live = false;
  run.advance(ASK_CHECKOUT_RETENTION_MS + 1000);
  const logs: unknown[][] = [];
  run.dependencies.log = (...parts: unknown[]) => { logs.push(parts); };
  await pumpAgentAsks(run.dependencies);
  expect(fs.existsSync(marker)).toBe(false);
  expect(getAsk(second.runId)!.work).toMatchObject({ checkout: "present", error: expect.stringContaining("kept: ") });
  expect(fs.existsSync(second.work!.worktree)).toBe(true);
  expect(exists(repo, `refs/heads/${second.work!.branch}`)).toBe(true);
  expect(logs.some(parts => String(parts[0]).includes("was kept"))).toBe(true);
});

test("Discard branch refuses, by name, a branch the caller has checked out after the ask's checkout was removed, and leaves it intact", async () => {
  agent();
  const repo = repository();
  const run = world(repo);
  run.edits.set(1, cwd => fs.writeFileSync(path.join(cwd, "new.txt"), "x\n"));
  const view = await asked(run);
  run.answers.set("conversation_run-1", "Done.");
  await pumpAgentAsks(run.dependencies);
  run.advance(ASK_CHECKOUT_RETENTION_MS + 1000);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(view.runId)!.work).toMatchObject({ checkout: "removed", branchState: "present" });
  const tip = git(repo, "rev-parse", `refs/heads/${view.work!.branch}`);
  git(repo, "checkout", "-q", view.work!.branch);
  const discard = () => discardAskBranch(view.runId, { now: run.dependencies.now, work: run.dependencies.work, runMayBeLive: run.dependencies.runMayBeLive! });
  const refused = await discard();
  expect(refused).toMatchObject({ ok: false, status: 409, code: "agent_ask_branch_checked_out", heldBy: repo });
  expect(git(repo, "symbolic-ref", "HEAD")).toBe(`refs/heads/${view.work!.branch}`);
  expect(git(repo, "rev-parse", `refs/heads/${view.work!.branch}`)).toBe(tip);
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(getAsk(view.runId)!.work).toMatchObject({ branchState: "present" });
  git(repo, "checkout", "-q", "main");
  expect(await discard()).toMatchObject({ ok: true, ask: { work: { branchState: "discarded" } } });
  expect(exists(repo, `refs/heads/${view.work!.branch}`)).toBe(false);
});

test("the no-commit cleanup leaves a branch someone has checked out in place, and records the checkout as removed", async () => {
  agent();
  const repo = repository();
  const run = world(repo);
  const view = await asked(run);
  run.answers.set("conversation_run-1", "No change.");
  /* The caller checks the ask's branch out in the main checkout while the ask's own checkout still holds it. */
  git(repo, "checkout", "-q", "--ignore-other-worktrees", view.work!.branch);
  await pumpAgentAsks(run.dependencies);
  expect(getAsk(view.runId)!.work).toMatchObject({ checkout: "removed", branchState: "present", error: expect.stringContaining("kept:") });
  expect(fs.existsSync(view.work!.worktree)).toBe(false);
  expect(git(repo, "symbolic-ref", "HEAD")).toBe(`refs/heads/${view.work!.branch}`);
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(openAsks().checkouts).toEqual([]);
});

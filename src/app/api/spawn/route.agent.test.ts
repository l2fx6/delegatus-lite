import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { RuntimeHostClient } from "@/lib/runtime/client";

/**
 * A user-created Agent's chat through the real spawn command and a real
 * registry (docs/design/agents-entity.md §3.1, §3.4): the run is an ordinary
 * conversation whose durable records make it the agent's — the `agent`
 * membership every engine start reads, the agent's key as its owned project,
 * the agent home as its cwd and the agent's sandbox. Only the engine process
 * is a stand-in. Every id, name and account here is invented.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-spawn-agent-chat-"));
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
const { createAgent, getAgent, closeAgentStoreForTests } = await import("@/lib/agents/store");
const { startAgentChat } = await import("@/lib/agents/chat");
const { agentBlockForConversation } = await import("@/lib/agents/block");
const { projectInfoFromCwd } = await import("@/lib/scanner/describe");
const { POST } = await import("./route");
type Dependencies = NonNullable<Parameters<typeof POST.withDependencies>[1]>;
type ViewerConversationId = import("@/lib/accounts/migration/contracts").ViewerConversationId;

afterAll(() => {
  closeAgentStoreForTests();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const AGENT = `agent-${"7".repeat(32)}`;
const T0 = "2026-11-12T10:00:00.000Z";

function harness() {
  const store = new AgentRegistry(path.join(fs.mkdtempSync(path.join(sandbox, "registry-")), "registry.json"));
  const account = { engine: "claude" as const, accountId: "account-fixture", kind: "managed" as const,
    home: path.join(sandbox, "account"), transcriptRoot: path.join(sandbox, "projects"), env: { NODE_ENV: "test" as const } };
  const launched: { cwd: string; sandbox: string | null | undefined }[] = [];
  const picks: (string | null | undefined)[] = [];
  const dependencies: Dependencies = {
    ...POST.productionDependencies,
    registry: () => store, assertStructuredRuntime: () => {}, engineReadiness: () => "connected",
    resolveHealthySpawnAccount: async (_engine, _requested, project) => { picks.push(project); return account; },
    resolveSpawnAccount: () => account,
    runtimeHostClient: () => ({} as RuntimeHostClient), defer: work => { void work(); }, storeImages: () => [],
    preflightProtocol: async () => {},
    spawnStructuredConversation: async input => {
      launched.push({ cwd: input.spec.cwd, sandbox: input.spec.launchProfile?.sandbox });
      return { ok: true, target: null, path: null, effectivePermissionMode: "default", launchId: input.receipt.launchId,
        conversationId: input.receipt.conversationId, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" };
    },
  };
  const capability = rotateOperatorSpawnCapability();
  const post = (body: Record<string, unknown>, seams: Partial<Dependencies> = {}) => POST.withDependencies(new NextRequest("http://127.0.0.1/api/spawn", {
    method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin", "x-llv-spawn-capability": capability },
    body: JSON.stringify(body),
  }), { ...dependencies, ...seams });
  const chat = {
    async spawn(body: Record<string, unknown>, launch: { agentId: string; mode: "chat"; sandbox: "restricted" | "full" }) {
      const response = await post(body, { agentLaunch: () => launch });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    async conversationForAttempt(attempt: string) { return store.spawnReceiptForClientAttempt(attempt)?.conversationId ?? null; },
    now: () => T0,
  };
  return { store, launched, picks, post, chat };
}

test("an agent's chat is recorded as the agent's run and starts from its definition", async () => {
  const { store, launched, chat } = harness();
  createAgent({ fields: { name: "Game Designer", instructions: "You design puzzle games.", sandbox: "restricted" }, now: T0, mintId: () => AGENT });
  const result = await startAgentChat(AGENT, { clientAttemptId: "agent-chat-0001", prompt: "Plan the next puzzle." }, chat);
  if (!result.ok) throw new Error(`${result.status} ${result.error}`);
  const conversationId = result.conversationId as ViewerConversationId;

  expect(store.conversationMemberships(conversationId)).toEqual([expect.objectContaining({ kind: "agent", containerId: AGENT, role: "chat" })]);
  /* The receipt carries the agent's key as explicit operator project intent,
     which settlement turns into the conversation's durable ownership. */
  const receipt = store.spawnReceiptForClientAttempt("agent-chat-0001");
  expect(receipt).toMatchObject({ explicitProject: AGENT, launchProfile: { project: AGENT, sandbox: "restricted" } });
  const home = path.join(environment.LLV_STATE_DIR, "agents", AGENT, "home");
  expect(launched).toEqual([{ cwd: home, sandbox: "restricted" }]);
  expect(getAgent(AGENT)?.mainConversationId).toBe(conversationId);
  /* What every engine start of this conversation hands the engine. */
  expect(await agentBlockForConversation(store, conversationId)).toContain("You design puzzle games.");
  /* Its cwd groups under the agent, and still does once the home is deleted. */
  expect(projectInfoFromCwd(home, "agent-chat-live")?.project).toBe(AGENT);
  fs.rmSync(home, { recursive: true });
  expect(projectInfoFromCwd(home, "agent-chat-deleted")?.project).toBe(AGENT);
});

test("an ordinary launch cannot borrow an agent's key or start in an agent's home", async () => {
  const { store, launched, post } = harness();
  const home = path.join(environment.LLV_STATE_DIR, "agents", AGENT, "home");
  fs.mkdirSync(home, { recursive: true });
  const base = { title: "Borrowed", engine: "claude", model: "sonnet", prompt: "hello" };
  const keyed = await post({ ...base, cwd: sandbox, project: AGENT, clientAttemptId: "agent-borrow-key" });
  const housed = await post({ ...base, cwd: home, clientAttemptId: "agent-borrow-home" });
  expect([keyed.status, housed.status]).toEqual([400, 400]);
  expect(launched).toEqual([]);
  expect(store.spawnReceiptForClientAttempt("agent-borrow-key")).toBeNull();
  expect(store.spawnReceiptForClientAttempt("agent-borrow-home")).toBeNull();
});

test("allowed accounts on the agent key fence the chat's account, through the projects' binding store", async () => {
  const { bindAccountToProject, allowedAccountIdsForProject } = await import("@/lib/accounts/projectBindings");
  const id = `agent-${"8".repeat(32)}`;
  createAgent({ fields: { name: "Fenced", account: "account-other" }, now: T0, mintId: () => id });
  expect(bindAccountToProject("claude", "account-allowed", id, () => T0)).toMatchObject({ ok: true });
  expect(allowedAccountIdsForProject(id, "claude")).toEqual(["account-allowed"]);

  const pinned = harness();
  const refused = await startAgentChat(id, { clientAttemptId: "agent-fenced-0001", prompt: "Hello" }, pinned.chat);
  expect(refused).toMatchObject({ ok: false, status: 409, code: "project_account_refused" });
  expect(pinned.launched).toEqual([]);
  expect(getAgent(id)?.mainConversationId).toBeNull();

  /* "auto": the normal selection runs for the agent's key, which its bindings restrict. */
  const { updateAgent } = await import("@/lib/agents/store");
  updateAgent(id, 1, { account: "auto" }, T0);
  const automatic = harness();
  const started = await startAgentChat(id, { clientAttemptId: "agent-fenced-0002", prompt: "Hello" }, automatic.chat);
  expect(started).toMatchObject({ ok: true, started: true });
  expect(automatic.picks).toEqual([id]);
});

test("an agent launch is refused when it names another project, carries a role, or starts outside its own home", async () => {
  const { store, launched, post } = harness();
  const own = `agent-${"9".repeat(32)}`;
  const other = `agent-${"a".repeat(32)}`;
  const homeOf = (id: string) => path.join(environment.LLV_STATE_DIR, "agents", id, "home");
  fs.mkdirSync(homeOf(own), { recursive: true });
  fs.mkdirSync(homeOf(other), { recursive: true });
  const launch = { agentId: own, mode: "chat" as const, sandbox: "restricted" as const };
  const base = { title: "Seam", engine: "claude", model: "sonnet", prompt: "hello", cwd: homeOf(own), project: own };
  const attempts = {
    otherProject: { ...base, project: other, clientAttemptId: "agent-seam-project" },
    noProject: { ...base, project: undefined, clientAttemptId: "agent-seam-noproject" },
    plainProject: { ...base, project: "repo-0123456789abcdef0123456789abcdef", clientAttemptId: "agent-seam-plain" },
    role: { ...base, role: "reviewer", clientAttemptId: "agent-seam-role" },
    otherHome: { ...base, cwd: homeOf(other), clientAttemptId: "agent-seam-otherhome" },
    plainFolder: { ...base, cwd: sandbox, clientAttemptId: "agent-seam-folder" },
  };
  for (const [name, body] of Object.entries(attempts)) {
    const response = await post(body, { agentLaunch: () => launch });
    expect({ name, status: response.status }).toEqual({ name, status: 400 });
    expect(store.spawnReceiptForClientAttempt(body.clientAttemptId)).toBeNull();
  }
  expect(launched).toEqual([]);
  /* The same launcher, correctly shaped, still starts. */
  const accepted = await post({ ...base, clientAttemptId: "agent-seam-accepted" }, { agentLaunch: () => launch });
  expect(accepted.status).toBeLessThan(400);
  expect(launched).toEqual([{ cwd: homeOf(own), sandbox: "restricted" }]);
});

test("a duplicate of a fenced agent keeps the fence: its chat is refused on an excluded account", async () => {
  const { bindAccountToProject, allowedAccountIdsForProject } = await import("@/lib/accounts/projectBindings");
  const { duplicateAgent } = await import("@/lib/agents/store");
  const id = `agent-${"b".repeat(32)}`;
  const copyId = `agent-${"c".repeat(32)}`;
  createAgent({ fields: { name: "Fenced Original", account: "account-other" }, now: T0, mintId: () => id });
  expect(bindAccountToProject("claude", "account-allowed", id, () => T0)).toMatchObject({ ok: true });
  const copy = duplicateAgent(id, { now: T0, mintId: () => copyId }).agent;
  expect(copy.id).toBe(copyId);
  expect(allowedAccountIdsForProject(copyId, "claude")).toEqual(["account-allowed"]);

  const run = harness();
  const refused = await startAgentChat(copyId, { clientAttemptId: "agent-dup-fenced-1", prompt: "Hello" }, run.chat);
  expect(refused).toMatchObject({ ok: false, status: 409, code: "project_account_refused" });
  expect(run.launched).toEqual([]);
  expect(getAgent(copyId)?.mainConversationId).toBeNull();
});

test("an agent's chat on the tmux transport is refused: no tmux start, no receipt", async () => {
  const id = `agent-${"d".repeat(32)}`;
  createAgent({ fields: { name: "Tmux Refused" }, now: T0, mintId: () => id });
  const run = harness();
  const tmuxStarts: unknown[] = [];
  const before = process.env.LLV_SPAWN_TRANSPORT;
  process.env.LLV_SPAWN_TRANSPORT = "tmux";
  try {
    const refused = await startAgentChat(id, { clientAttemptId: "agent-tmux-0001", prompt: "Hello" }, {
      ...run.chat,
      async spawn(body, launch) {
        const response = await run.post(body, { agentLaunch: () => launch, spawnTmuxAgent: (async (...args: unknown[]) => { tmuxStarts.push(args); throw new Error("tmux must not start"); }) as unknown as Dependencies["spawnTmuxAgent"] });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      },
    });
    expect(refused).toMatchObject({ ok: false, status: 409, code: "agent_needs_structured_transport" });
    expect(refused.ok ? "" : refused.error).toContain("structured transport");
  } finally {
    if (before === undefined) delete process.env.LLV_SPAWN_TRANSPORT;
    else process.env.LLV_SPAWN_TRANSPORT = before;
  }
  expect(tmuxStarts).toEqual([]);
  expect(run.launched).toEqual([]);
  expect(run.store.spawnReceiptForClientAttempt("agent-tmux-0001")).toBeNull();
  expect(getAgent(id)?.mainConversationId).toBeNull();
});

test("a Work ask launches in its own worktree under the asking project, refused in any other folder or project; the project's account binding fences it", async () => {
  const { spawnSync } = await import("node:child_process");
  const { agentEngineAccessForConversation } = await import("@/lib/agents/engineAccess");
  const { agentRunGitBinding } = await import("@/lib/agents/askGit");
  const { bindAccountToProject } = await import("@/lib/accounts/projectBindings");
  const id = `agent-${"e".repeat(32)}`;
  createAgent({ fields: { name: "Worker" }, now: T0, mintId: () => id });
  const project = "repo-0123456789abcdef0123456789abcdef";
  const other = "repo-fedcba9876543210fedcba9876543210";
  const runId = `ask_${"3".repeat(24)}`;
  const repo = path.join(sandbox, "work-repo");
  const worktree = path.join(sandbox, `work-repo-agent-${runId}`);
  const git = (cwd: string, ...args: string[]) => expect(spawnSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "noreply@example.invalid" } }).status).toBe(0);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "base");
  git(repo, "worktree", "add", "-q", "-b", `agent/worker-${runId}`, worktree);
  const home = path.join(environment.LLV_STATE_DIR, "agents", id, "home");
  fs.mkdirSync(home, { recursive: true });
  const launch = { agentId: id, mode: "ask" as const, level: "work" as const, runId, sandbox: "restricted" as const, project, worktreeDir: worktree };
  const base = { title: "Worker · ask", engine: "claude", model: "sonnet", prompt: "Change it.", cwd: worktree, project };

  const run = harness();
  const refusals = {
    agentKey: { ...base, project: id, clientAttemptId: "work-seam-agentkey" },
    otherProject: { ...base, project: other, clientAttemptId: "work-seam-other" },
    home: { ...base, cwd: home, clientAttemptId: "work-seam-home" },
    mainCheckout: { ...base, cwd: repo, clientAttemptId: "work-seam-main" },
    role: { ...base, role: "reviewer", clientAttemptId: "work-seam-role" },
  };
  for (const [name, body] of Object.entries(refusals)) {
    const response = await run.post(body, { agentLaunch: () => launch });
    expect({ name, status: response.status }).toEqual({ name, status: 400 });
    expect(run.store.spawnReceiptForClientAttempt(body.clientAttemptId)).toBeNull();
  }
  /* A launch claiming the agent's own key as its "project" is refused too. */
  const keyed = await run.post({ ...base, project: id, clientAttemptId: "work-seam-keyed" }, { agentLaunch: () => ({ ...launch, project: id }) });
  expect(keyed.status).toBe(400);
  expect(run.launched).toEqual([]);

  const accepted = await run.post({ ...base, clientAttemptId: "work-seam-accepted" }, { agentLaunch: () => launch });
  expect(accepted.status).toBeLessThan(400);
  expect(run.launched).toEqual([{ cwd: worktree, sandbox: "restricted" }]);
  expect(run.picks).toEqual([project]);
  const receipt = run.store.spawnReceiptForClientAttempt("work-seam-accepted")!;
  expect(receipt).toMatchObject({ explicitProject: project, launchProfile: { project, sandbox: "restricted" } });
  const conversationId = receipt.conversationId as ViewerConversationId;
  expect(run.store.conversationMemberships(conversationId)).toEqual([expect.objectContaining({ kind: "agent", containerId: id, role: "ask", slot: `ask:work:${runId}` })]);
  /* What every engine start of it reads: the Work level's tools and the push refusal. */
  expect(agentEngineAccessForConversation(run.store, conversationId)?.level).toBe("work");
  expect(agentRunGitBinding(run.store, conversationId)).toEqual({ LLV_AGENT_GIT_PUSH_REFUSED: `agent-ask:${runId}` });
  /* Its cwd groups under the asking repository's project, not the agent. */
  expect(projectInfoFromCwd(worktree, "work-ask-live")?.project).toBe(projectInfoFromCwd(repo, "work-ask-live")?.project);

  /* §6.4: the project's binding fences a Work ask's account, as it fences spawn_agent. */
  expect(bindAccountToProject("claude", "account-allowed", project, () => T0)).toMatchObject({ ok: true });
  const fenced = harness();
  const refused = await fenced.post({ ...base, account: "account-other", clientAttemptId: "work-seam-fenced" }, { agentLaunch: () => launch });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "project_account_refused" });
  expect(fenced.launched).toEqual([]);
});

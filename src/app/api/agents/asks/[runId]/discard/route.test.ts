import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

/* Discard branch through its route (docs/design/agents-entity.md §6.3,
   "Cleanup"): the owner's same-origin write removes the checkout and the
   branch; an agent session and a cross-site request are refused before
   anything is read. A private state directory and a temporary repository. */
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-ask-discard-route-")));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");

const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { createAgent, closeAgentStoreForTests } = await import("@/lib/agents/store");
const { closeAskStoreForTests, getAsk } = await import("@/lib/agents/asks");
const { askAgent, pumpAgentAsks } = await import("@/lib/agents/ask");
const { discardAskBranchResponse } = await import("@/lib/agents/askHttp");
const { realExec } = await import("@/lib/proc/exec");
type AskPumpDependencies = import("@/lib/agents/ask").AskPumpDependencies;

afterAll(() => {
  setCallerConversationResolverForTests(null);
  closeAgentStoreForTests();
  closeAskStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const ORIGIN = { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json", "sec-fetch-site": "same-origin" };
const T0 = "2026-11-12T10:00:00.000Z";
const AGENT = `agent-${"6".repeat(32)}`;
const SEAT = "conversation_route-seat";

test("the owner discards a Work ask's branch and checkout; an agent session, a cross-site write and a malformed id are refused", async () => {
  const repo = path.join(sandbox, "route-repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "noreply@example.invalid" }, stdout: "pipe" });
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "noreply@example.invalid"], ["commit", "-q", "--allow-empty", "-m", "base"]]) expect(git(...args).exitCode).toBe(0);
  createAgent({ fields: { name: "Router" }, now: T0, mintId: () => AGENT });
  const work = { exec: realExec, projectForCwd: (cwd: string) => cwd === repo ? "repo-route" : null, repositoryRootForCwd: () => null, canonical: (project: string) => project };
  const dependencies: AskPumpDependencies = {
    now: () => T0, mintRunId: () => `ask_${"7".repeat(24)}`,
    callerConversation: id => id === SEAT ? { project: "repo-route", cwd: repo, memberships: [] } : null,
    spawn: async body => { fs.writeFileSync(path.join(body.cwd as string, "draft.txt"), "x\n"); return { status: 201, body: { ok: true, conversationId: "conversation_route-run" } }; },
    conversationForAttempt: () => null, attachments: {}, work,
    facts: async () => ({ runtime: { host: "dead", turn: "idle" }, answer: { text: "Drafted.", error: null } }),
    recipient: id => ({ kind: "deliver", conversationId: id, path: "/t.jsonl" }), origin: () => ({ kind: "agent" }) as never,
    deliver: async () => ({ ok: true }), runMayBeLive: () => false,
  };
  const asked = await askAgent({ clientRequestId: "route-request-1", agent: AGENT, question: "Draft it." }, { kind: "manager", conversationId: SEAT }, dependencies);
  if (!asked.ok) throw new Error(asked.code);
  await pumpAgentAsks(dependencies);
  const { runId } = asked.ask;
  const worktree = getAsk(runId)!.work!.worktreeDir;
  const branch = getAsk(runId)!.work!.branch;
  expect(fs.existsSync(worktree)).toBe(true);

  const post = (id: string, headers: Record<string, string> = ORIGIN) => discardAskBranchResponse(
    new NextRequest(`http://127.0.0.1/api/agents/asks/${id}/discard`, { method: "POST", headers, body: "{}" }), id,
    async () => ({ now: () => T0, work, runMayBeLive: () => false }));
  setCallerConversationResolverForTests(digest => digest ? "conversation_agent_session" : null);
  try {
    const response = await post(runId, { ...ORIGIN, "x-llv-spawn-capability": "c".repeat(43) });
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403, body: { code: "agent_forbidden" } });
  } finally { setCallerConversationResolverForTests(null); }
  expect((await post(runId, { ...ORIGIN, origin: "http://elsewhere.example", "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await post("ask_bad")).status).toBe(404);
  expect(fs.existsSync(worktree)).toBe(true);

  const discarded = await post(runId);
  expect(discarded.status).toBe(200);
  expect(await discarded.json()).toMatchObject({ ok: true, ask: { runId, work: { branch, checkout: "removed", branchState: "discarded" } } });
  expect(fs.existsSync(worktree)).toBe(false);
  expect(git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).exitCode).not.toBe(0);
});

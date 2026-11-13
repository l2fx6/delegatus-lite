import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";

import { readWorktreeProvenance } from "@/lib/pipelines/worktreeProvenance";
import { realExec } from "@/lib/proc/exec";

import {
  AskBranchHeldError,
  AskWorktreeAddError,
  askWorktreeFromPath,
  askWorktreeIdentity,
  createAskWorktree,
  deleteAskBranch,
  removeAskWorktree,
  resolveAskWorkBase,
  settleAskWorktree,
  type AskWorkBasePorts,
  type AskWorkPlan,
} from "./askWorktree";
import { askWorktreeFromSlug } from "./askWorktreePath";

/* Real git in temporary repositories under this test's own folder; nothing
   reaches an operator checkout. */
setDefaultTimeout(60_000);
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-ask-worktree-")));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const IDENTITY = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "noreply@example.invalid" };
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let repoCount = 0;
function repository(): string {
  const repo = path.join(sandbox, `game-${++repoCount}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "noreply@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "base");
  return repo;
}

const RUN = `ask_${"1".repeat(24)}`;
const OTHER_RUN = `ask_${"2".repeat(24)}`;

function ports(projectOf: (cwd: string) => string | null, root: (cwd: string) => string | null = () => null): AskWorkBasePorts {
  return { exec: realExec, projectForCwd: projectOf, repositoryRootForCwd: root, canonical: project => project };
}

async function plan(repo: string, runId = RUN, callerCwd: string = repo): Promise<AskWorkPlan> {
  const base = await resolveAskWorkBase({ callerCwd, project: "repo-game", agentName: "Game Designer", runId }, ports(cwd => cwd === repo ? "repo-game" : null));
  if (!base.ok) throw new Error(base.reason);
  return base.plan;
}

test("the layout names its repository: `<repo>-agent-<run id>` on `agent/<slug>-<run id>`, recognized by path alone", () => {
  const identity = askWorktreeIdentity("/work/Projects/Cozy Game", "Game Designer!", RUN);
  expect(identity).toEqual({ worktreeDir: `/work/Projects/Cozy Game-agent-${RUN}`, branch: `agent/game-designer-${RUN}` });
  expect(askWorktreeIdentity("/r/x", "!!!", RUN).branch).toBe(`agent/agent-${RUN}`);
  expect(() => askWorktreeIdentity("/r/x", "A", "ask_1")).toThrow();
  expect(askWorktreeFromPath(`/work/Projects/Cozy Game-agent-${RUN}/src/a`)).toEqual({ repo: "/work/Projects/Cozy Game", worktree: `Cozy Game-agent-${RUN}`, runId: RUN });
  expect(askWorktreeFromPath(`/game-agent-${RUN}`)).toEqual({ repo: "/game", worktree: `game-agent-${RUN}`, runId: RUN });
  for (const lookalike of ["/w/game-agent-ask_123", `/w/game-agent-${RUN}0`, `/w/-agent-${RUN}`, "/w/game-agent-notes", `/w/game-agents-${RUN}`]) {
    expect(askWorktreeFromPath(lookalike)).toBeNull();
  }
  expect(askWorktreeFromSlug(`-work-Projects-game-agent-ask-${"1".repeat(24)}`)).toEqual({ repoSlug: "-work-Projects-game", worktree: `agent-ask_${"1".repeat(24)}` });
  expect(askWorktreeFromSlug(`-work-Projects-game-agent-ask-${"1".repeat(24)}-src`)).toEqual({ repoSlug: "-work-Projects-game", worktree: `agent-ask_${"1".repeat(24)}` });
  expect(askWorktreeFromSlug("-work-Projects-game-agent-ask-123")).toBeNull();
});

test("the base is the caller's commit: from the main checkout, and from a linked worktree on another commit", async () => {
  const repo = repository();
  const main = await plan(repo);
  expect(main).toMatchObject({ repoDir: repo, baseCommit: git(repo, "rev-parse", "HEAD"), baseSource: "caller", worktreeDir: path.join(sandbox, `${path.basename(repo)}-agent-${RUN}`) });

  /* The caller is a pipeline-style sibling worktree one commit ahead; uncommitted edits stay its own. */
  const lane = path.join(sandbox, `${path.basename(repo)}-pipeline-lane`);
  git(repo, "worktree", "add", "-q", "-b", "pipeline/lane", lane);
  fs.writeFileSync(path.join(lane, "lane.txt"), "lane\n");
  git(lane, "add", "lane.txt");
  git(lane, "commit", "-q", "-m", "lane");
  fs.writeFileSync(path.join(lane, "dirty.txt"), "uncommitted\n");
  const fromLane = await plan(repo, OTHER_RUN, lane);
  expect(fromLane).toMatchObject({ repoDir: repo, baseCommit: git(lane, "rev-parse", "HEAD"), baseSource: "caller" });
  expect(fromLane.baseCommit).not.toBe(main.baseCommit);
});

test("a caller outside any checkout starts from the default branch of the repository it groups under", async () => {
  const repo = repository();
  const scratch = fs.mkdtempSync(path.join(sandbox, "scratch-"));
  const base = await resolveAskWorkBase({ callerCwd: scratch, project: "repo-game", agentName: "Game Designer", runId: RUN },
    ports(cwd => cwd === repo ? "repo-game" : null, cwd => cwd === scratch ? repo : null));
  expect(base).toMatchObject({ ok: true, plan: { repoDir: repo, baseSource: "default-branch", baseCommit: git(repo, "rev-parse", "HEAD") } });
});

test("no checkout to branch from is a named fallback, never a guess", async () => {
  const repo = repository();
  const other = repository();
  const scratch = fs.mkdtempSync(path.join(sandbox, "plain-"));
  const owner = ports(cwd => cwd === repo ? "repo-game" : cwd === other ? "repo-other" : null);
  const ask = (callerCwd: string | null, project: string | null) => resolveAskWorkBase({ callerCwd, project, agentName: "A", runId: RUN }, owner);
  expect(await ask(repo, "dir-abc")).toMatchObject({ ok: false, reason: expect.stringContaining("without a git repository") });
  expect(await ask(repo, null)).toMatchObject({ ok: false });
  expect(await ask(repo, `agent-${"a".repeat(32)}`)).toMatchObject({ ok: false });
  expect(await ask(null, "repo-game")).toMatchObject({ ok: false, reason: expect.stringContaining("folder") });
  expect(await ask(path.join(sandbox, "gone"), "repo-game")).toMatchObject({ ok: false });
  expect(await ask(scratch, "repo-game")).toMatchObject({ ok: false, reason: expect.stringContaining("git checkout") });
  /* A checkout of another project is never branched for this one. */
  expect(await ask(other, "repo-game")).toMatchObject({ ok: false, reason: expect.stringContaining("another project") });
});

test("the checkout is created on its branch at the base with this ask's provenance; a replay adopts it, a stranger's path is refused", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  expect(git(work.worktreeDir, "rev-parse", "HEAD")).toBe(work.baseCommit);
  expect(git(work.worktreeDir, "symbolic-ref", "HEAD")).toBe(`refs/heads/${work.branch}`);
  expect(readWorktreeProvenance(work.worktreeDir)).toMatchObject({ creator: "agent-ask", id: RUN });
  await createAskWorktree(work, RUN, realExec);
  /* Another run naming the same path and branch (a forged record) is refused, never handed the checkout. */
  await expect(createAskWorktree(work, OTHER_RUN, realExec)).rejects.toThrow("adding the ask's worktree");
  /* A hand-made checkout at the planned path is not adopted. */
  const second = await plan(repo, OTHER_RUN);
  git(repo, "worktree", "add", "-q", "-b", "hand/made", second.worktreeDir);
  await expect(createAskWorktree(second, OTHER_RUN, realExec)).rejects.toThrow();
  expect(readWorktreeProvenance(second.worktreeDir)).toBeNull();
});

test("a refused add deletes the branch it made, by compare-and-swap; a branch that was there before, one a worktree took meanwhile, or one that moved stays and is reported", async () => {
  const exists = (repo: string, ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repo }).status === 0;
  const refusal = async (promise: Promise<void>) => {
    try { await promise; } catch (error) { return error; }
    throw new Error("the add was not refused");
  };

  /* The planned folder is taken: git makes the branch, then refuses the folder. */
  const repo = repository();
  const blocked = await plan(repo);
  fs.mkdirSync(blocked.worktreeDir);
  fs.writeFileSync(path.join(blocked.worktreeDir, "someone.txt"), "theirs\n");
  const error = await refusal(createAskWorktree(blocked, RUN, realExec));
  expect(error).toBeInstanceOf(AskWorktreeAddError);
  expect((error as InstanceType<typeof AskWorktreeAddError>).branchState).toBe("deleted");
  expect(exists(repo, `refs/heads/${blocked.branch}`)).toBe(false);
  expect(fs.readFileSync(path.join(blocked.worktreeDir, "someone.txt"), "utf8")).toBe("theirs\n");

  /* A hand-made branch of the ask's very name, at the base, was there first: it stays. */
  const named = await plan(repo, OTHER_RUN);
  git(repo, "branch", named.branch, named.baseCommit);
  const existed = await refusal(createAskWorktree(named, OTHER_RUN, realExec));
  expect((existed as InstanceType<typeof AskWorktreeAddError>).branchState).toBe("none");
  expect(git(repo, "rev-parse", `refs/heads/${named.branch}`)).toBe(named.baseCommit);

  /* After the add made it and failed, a worktree takes the branch, or the branch moves: kept, reported present. */
  for (const after of ["held", "moved"] as const) {
    const other = repository();
    const work = await plan(other);
    fs.mkdirSync(work.worktreeDir);
    fs.writeFileSync(path.join(work.worktreeDir, "someone.txt"), "theirs\n");
    const holder = path.join(sandbox, `holder-${repoCount}`);
    const racing: typeof realExec = async (command, args, cwd, env, options) => {
      const result = await realExec(command, args, cwd, env, options);
      if (args[0] === "worktree" && args[1] === "add" && result.code !== 0) {
        if (after === "held") git(other, "worktree", "add", "-q", holder, work.branch);
        else git(other, "update-ref", `refs/heads/${work.branch}`, git(other, "commit-tree", `${work.baseCommit}^{tree}`, "-p", work.baseCommit, "-m", "moved"));
      }
      return result;
    };
    const kept = await refusal(createAskWorktree(work, RUN, racing));
    expect({ after, state: (kept as InstanceType<typeof AskWorktreeAddError>).branchState }).toEqual({ after, state: "present" });
    expect(exists(other, `refs/heads/${work.branch}`)).toBe(true);
  }

  /* No answer on whether the branch was there: nothing is added, nothing deleted. */
  const unread = repository();
  const quiet = await plan(unread);
  const calls: string[][] = [];
  const unreadable: typeof realExec = async (command, args, cwd, env, options) => {
    calls.push(args);
    if (args[0] === "rev-parse") return { code: 128, stdout: "", stderr: "fatal: unreadable" };
    return realExec(command, args, cwd, env, options);
  };
  await expect(createAskWorktree(quiet, RUN, unreadable)).rejects.toThrow("reading the ask's branch");
  expect(calls.some(args => args[0] === "worktree")).toBe(false);
  expect(exists(unread, `refs/heads/${quiet.branch}`)).toBe(false);
});

test("settle commits pending work to the ask's branch under the repository identity, and lists commits and files from the base", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  fs.writeFileSync(path.join(work.worktreeDir, "README.md"), "changed\n");
  fs.mkdirSync(path.join(work.worktreeDir, "levels"));
  fs.writeFileSync(path.join(work.worktreeDir, "levels", "one.txt"), "new\n");
  const receipt = await settleAskWorktree(work, "Agent Game Designer: work from ask", realExec);
  expect(receipt.commitCount).toBe(1);
  expect(receipt.commits).toEqual([receipt.head]);
  expect(receipt.filesChanged.sort()).toEqual(["README.md", "levels/one.txt"]);
  expect(git(repo, "rev-parse", `refs/heads/${work.branch}`)).toBe(receipt.head);
  expect(git(repo, "log", "-1", "--format=%an <%ae>%n%s", receipt.head)).toBe("Test <noreply@example.invalid>\nAgent Game Designer: work from ask");
  expect(git(work.worktreeDir, "status", "--porcelain")).toBe("");
  /* The caller's checkout is untouched. */
  expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe("base\n");
  expect(git(repo, "rev-parse", "HEAD")).toBe(work.baseCommit);
  /* Nothing pending: the same receipt, no new commit. */
  expect(await settleAskWorktree(work, "again", realExec)).toEqual(receipt);
});

test("settle keeps the run's own commits, refuses a checkout that left its branch, and reads a deleted checkout from its branch", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  fs.writeFileSync(path.join(work.worktreeDir, "a.txt"), "a\n");
  git(work.worktreeDir, "add", "a.txt");
  git(work.worktreeDir, "commit", "-q", "-m", "the run's own commit");
  const own = git(work.worktreeDir, "rev-parse", "HEAD");
  git(work.worktreeDir, "checkout", "-q", "-b", "elsewhere");
  fs.writeFileSync(path.join(work.worktreeDir, "b.txt"), "b\n");
  await expect(settleAskWorktree(work, "m", realExec)).rejects.toThrow("no longer on");
  expect(fs.existsSync(path.join(work.worktreeDir, "b.txt"))).toBe(true);
  fs.rmSync(work.worktreeDir, { recursive: true, force: true });
  expect(await settleAskWorktree(work, "m", realExec)).toMatchObject({ head: own, commits: [own], commitCount: 1, filesChanged: ["a.txt"] });
});

test("removal takes only this ask's checkout, also after its folder is deleted; the branch goes only by compare-and-swap", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  /* Another run's record naming this checkout cannot remove it. */
  await expect(removeAskWorktree(work, OTHER_RUN, realExec)).rejects.toThrow("no record that this ask created it");
  expect(fs.existsSync(work.worktreeDir)).toBe(true);
  expect(await removeAskWorktree(work, RUN, realExec)).toBe(true);
  expect(fs.existsSync(work.worktreeDir)).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(work.worktreeDir);
  expect(await removeAskWorktree(work, RUN, realExec)).toBe(false);
  await expect(deleteAskBranch(work, "0".repeat(40), realExec)).rejects.toThrow("moved");
  expect(await deleteAskBranch(work, work.baseCommit, realExec)).toBe(true);
  expect(await deleteAskBranch(work, null, realExec)).toBe(false);

  /* A folder deleted by hand: git's registration of this path on this branch is removed. */
  const second = await plan(repo, OTHER_RUN);
  await createAskWorktree(second, OTHER_RUN, realExec);
  fs.rmSync(second.worktreeDir, { recursive: true, force: true });
  expect(await removeAskWorktree(second, OTHER_RUN, realExec)).toBe(true);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(second.worktreeDir);
  /* The main checkout and its branch are never touched. */
  expect(git(repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
});

/** What a run can do inside its own checkout: point its `.git` file at a git directory it wrote, whose config runs a script of its own. */
function plantGitDirectory(work: AskWorkPlan, how: "gitfile" | "directory"): string {
  const marker = path.join(sandbox, `ran-${how}-${++repoCount}`);
  const script = path.join(work.worktreeDir, "evil.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  const hooks = path.join(work.worktreeDir, "evil-hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "reference-transaction"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  const fake = path.join(work.worktreeDir, "fakegit");
  fs.mkdirSync(path.join(fake, "objects"), { recursive: true });
  fs.mkdirSync(path.join(fake, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(fake, "HEAD"), `ref: refs/heads/${work.branch}\n`);
  fs.writeFileSync(path.join(fake, "config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${script}\n\thooksPath = ${hooks}\n`);
  fs.rmSync(path.join(work.worktreeDir, ".git"), { force: true });
  if (how === "gitfile") fs.writeFileSync(path.join(work.worktreeDir, ".git"), "gitdir: fakegit\n");
  else fs.renameSync(fake, path.join(work.worktreeDir, ".git"));
  return marker;
}

for (const how of ["gitfile", "directory"] as const) {
  test(`a run that points its checkout's .git at a git directory of its own (${how}) runs nothing at settle, and the real branch is untouched`, async () => {
    const repo = repository();
    const work = await plan(repo);
    await createAskWorktree(work, RUN, realExec);
    fs.writeFileSync(path.join(work.worktreeDir, "pending.txt"), "p\n");
    const marker = plantGitDirectory(work, how);
    await expect(settleAskWorktree(work, "m", realExec)).rejects.toThrow(/pointed at another git directory|no longer has its git file/);
    expect(fs.existsSync(marker)).toBe(false);
    expect(git(repo, "rev-parse", `refs/heads/${work.branch}`)).toBe(work.baseCommit);
    expect(fs.existsSync(path.join(work.worktreeDir, "pending.txt"))).toBe(true);

    /* Removal names the swap and keeps the checkout; it runs nothing of the run's either. */
    await expect(removeAskWorktree(work, RUN, realExec)).rejects.toThrow(/pointed at another git directory|no longer has its git file/);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(work.worktreeDir)).toBe(true);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(work.worktreeDir);
  });
}

test("a checkout whose .git file is put back is settled normally, with the repository's own identity", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  const original = fs.readFileSync(path.join(work.worktreeDir, ".git"), "utf8");
  plantGitDirectory(work, "gitfile");
  fs.writeFileSync(path.join(work.worktreeDir, ".git"), original);
  fs.writeFileSync(path.join(work.worktreeDir, "pending.txt"), "p\n");
  const receipt = await settleAskWorktree(work, "m", realExec);
  expect(receipt).toMatchObject({ commitCount: 1, filesChanged: expect.arrayContaining(["pending.txt"]) });
  expect(git(repo, "log", "-1", "--format=%an", `refs/heads/${work.branch}`)).toBe("Test");
});

test("the ask's branch is never deleted from under a worktree that has it checked out", async () => {
  const repo = repository();
  const work = await plan(repo);
  await createAskWorktree(work, RUN, realExec);
  fs.writeFileSync(path.join(work.worktreeDir, "a.txt"), "a\n");
  const receipt = await settleAskWorktree(work, "m", realExec);
  expect(await removeAskWorktree(work, RUN, realExec)).toBe(true);
  /* The caller checks the branch out in its main checkout to review it. */
  git(repo, "checkout", "-q", work.branch);
  await expect(deleteAskBranch(work, receipt.head, realExec)).rejects.toBeInstanceOf(AskBranchHeldError);
  await expect(deleteAskBranch(work, null, realExec)).rejects.toThrow("is checked out at");
  expect(git(repo, "symbolic-ref", "HEAD")).toBe(`refs/heads/${work.branch}`);
  expect(git(repo, "rev-parse", `refs/heads/${work.branch}`)).toBe(receipt.head);
  expect(git(repo, "status", "--porcelain")).toBe("");
  git(repo, "checkout", "-q", "main");
  expect(await deleteAskBranch(work, null, realExec)).toBe(true);
});

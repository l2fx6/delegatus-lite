import fs from "node:fs";
import path from "node:path";

import { repositoryCommitIdentity } from "@/lib/git/repositoryCommitIdentity";
import { readWorktreeProvenance, recordWorktreeProvenance } from "@/lib/pipelines/worktreeProvenance";
import type { ExecPort, ExecResult } from "@/lib/proc/exec";

import { askWorktreeIdentity } from "./askWorktreePath";

export { agentNameSlug, ASK_RUN_ID, askWorktreeFromPath, askWorktreeIdentity } from "./askWorktreePath";

/**
 * The checkout of a Work ask (docs/design/agents-entity.md §6.3): a fresh git
 * worktree of the asking project's repository, in the pipelines' sibling
 * layout, `<repo>-agent-<run id>`, on its own branch `agent/<agent slug>-<run
 * id>`, started from the commit the caller's checkout is on (or the
 * repository's default branch when the caller runs outside a checkout).
 *
 * The path names its repository: strip `-agent-<run id>` from the folder's
 * name and the rest is the main checkout beside it. So the scanner groups an
 * ask's run under its project by path alone, live or after the checkout is
 * deleted (`askWorktreeFromPath`, wired into `projectInfoFromCwd`), the way
 * AGENTS.md asks of every new worktree layout. The run id's exact shape
 * (`ask_` and 24 hex digits) is what keeps an ordinary folder that happens to
 * contain `-agent-` from being read as one.
 *
 * Everything here acts only on what an ask created: a checkout is removed only
 * when its git registration carries this run's `agent-ask` provenance, or,
 * once its folder is gone, when git still registers exactly this path on this
 * ask's branch; a branch is deleted only by compare-and-swap against the tip
 * this module read.
 */

/** A run's git commands; worktree add and the settle commit can take a while on a large checkout. */
export const ASK_GIT_TIMEOUT_MS = 5 * 60_000;
/** What the answer lists of an ask's commits and changed files; the totals are always exact. */
export const ASK_ANSWER_COMMITS_MAX = 50;
export const ASK_ANSWER_FILES_MAX = 200;

export interface AskWorkPlan {
  /** The main checkout of the asking project's repository. */
  repoDir: string;
  worktreeDir: string;
  branch: string;
  baseCommit: string;
  /** Where the base came from: the caller's own checkout, or the default branch. */
  baseSource: "caller" | "default-branch";
}

export interface AskWorkSettlement {
  head: string;
  commits: string[];
  commitCount: number;
  filesChanged: string[];
  fileCount: number;
}

export interface AskWorkBasePorts {
  exec: ExecPort;
  /** The project key the scanner gives a folder, canonicalized. */
  projectForCwd(cwd: string): string | null;
  /** The repository a folder groups under when it is no checkout itself (a Claude scratchpad, say). */
  repositoryRootForCwd(cwd: string): string | null;
  canonical(project: string): string;
}

export type AskWorkBase = { ok: true; plan: AskWorkPlan } | { ok: false; reason: string };

const git = (exec: ExecPort, args: string[], cwd: string, env?: Partial<NodeJS.ProcessEnv>): Promise<ExecResult> =>
  Promise.resolve(exec("git", args, cwd, { ...env, GIT_NO_REPLACE_OBJECTS: "1" }, { timeoutMs: ASK_GIT_TIMEOUT_MS }));

/** A commit id: SHA-1, or SHA-256 in a repository using it. */
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const out = (result: ExecResult): string => result.stdout.trim();
const gitError = (step: string, result: ExecResult): Error => new Error(`${step}: ${(result.stderr || result.stdout).trim().slice(0, 300) || `git exited ${result.code ?? result.signal ?? "without a status"}`}`);

async function commonDirectory(exec: ExecPort, cwd: string): Promise<string | null> {
  try { if (!fs.statSync(cwd).isDirectory()) return null; } catch { return null; }
  const result = await git(exec, ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  return result.code === 0 && path.isAbsolute(out(result)) ? path.resolve(out(result)) : null;
}

/**
 * Where a Work ask from this caller runs: the main checkout of the caller's
 * repository, and the commit to start from. A refusal names why the ask falls
 * back to the agent home (§6.3, "When there is no repository"): a `dir-`
 * project, a caller with no checkout, a repository with no main checkout, or
 * a checkout that is not the caller's own project.
 */
export async function resolveAskWorkBase(
  input: { callerCwd: string | null; project: string | null; agentName: string; runId: string },
  ports: AskWorkBasePorts,
): Promise<AskWorkBase> {
  const project = input.project;
  if (!project || project.startsWith("dir-")) return { ok: false, reason: "the asking project is a folder without a git repository" };
  if (project.startsWith("agent-")) return { ok: false, reason: "an agent's home is no project checkout" };
  if (!input.callerCwd) return { ok: false, reason: "Delegatus does not know the asking conversation's folder" };
  const callerCommon = await commonDirectory(ports.exec, input.callerCwd);
  let mainCheckout: string | null = null;
  if (callerCommon) mainCheckout = path.basename(callerCommon) === ".git" ? path.dirname(callerCommon) : null;
  else {
    const root = ports.repositoryRootForCwd(input.callerCwd);
    const rootCommon = root ? await commonDirectory(ports.exec, root) : null;
    mainCheckout = rootCommon && path.basename(rootCommon) === ".git" ? path.dirname(rootCommon) : null;
  }
  if (!mainCheckout) return { ok: false, reason: "the asking conversation does not run in a git checkout with a main working tree" };
  const owner = ports.projectForCwd(mainCheckout);
  if (!owner || ports.canonical(owner) !== ports.canonical(project)) {
    return { ok: false, reason: "the asking conversation's checkout belongs to another project" };
  }
  let baseCommit: string | null = null;
  let baseSource: AskWorkPlan["baseSource"] = "caller";
  if (callerCommon) {
    const head = await git(ports.exec, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], input.callerCwd);
    baseCommit = head.code === 0 && SHA.test(out(head)) ? out(head) : null;
  }
  if (!baseCommit) {
    baseSource = "default-branch";
    for (const ref of ["refs/remotes/origin/HEAD^{commit}", "HEAD^{commit}"]) {
      const resolved = await git(ports.exec, ["rev-parse", "--verify", "--quiet", ref], mainCheckout);
      if (resolved.code === 0 && SHA.test(out(resolved))) { baseCommit = out(resolved); break; }
    }
  }
  if (!baseCommit) return { ok: false, reason: "the repository has no commit to start from" };
  return { ok: true, plan: { repoDir: mainCheckout, ...askWorktreeIdentity(mainCheckout, input.agentName, input.runId), baseCommit, baseSource } };
}

function provenanceIsOurs(worktreeDir: string, runId: string): boolean {
  const record = readWorktreeProvenance(worktreeDir);
  return record?.creator === "agent-ask" && record.id === runId;
}

/** Git's registration of this exact path, with its branch; null when git registers no checkout there. */
async function registration(exec: ExecPort, plan: Pick<AskWorkPlan, "repoDir" | "worktreeDir">): Promise<{ branch: string | null } | null> {
  const listing = await git(exec, ["worktree", "list", "--porcelain", "-z"], plan.repoDir);
  if (listing.code !== 0) throw gitError("listing the repository's worktrees", listing);
  const wanted = path.resolve(plan.worktreeDir);
  let real: string | null = null;
  try { real = fs.realpathSync(wanted); } catch { /* Gone: compare the recorded path. */ }
  for (const record of listing.stdout.split("\0\0")) {
    const fields = record.split("\0");
    const at = fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length);
    if (!at) continue;
    let same = path.resolve(at) === wanted;
    if (!same && real) { try { same = fs.realpathSync(at) === real; } catch { same = false; } }
    if (!same) continue;
    return { branch: fields.find(field => field.startsWith("branch "))?.slice("branch ".length) ?? null };
  }
  return null;
}

/**
 * The repository-side administrative directory git keeps for this checkout
 * (`<common dir>/worktrees/<id>`), found by the `gitdir` file git wrote there
 * naming the checkout's own `.git`, never by what the checkout says. The run
 * can rewrite the checkout's `.git` gitfile, so settle must not let it choose
 * the git directory: a planted `gitdir:` would make an unsandboxed Viewer read
 * the run's config, `core.fsmonitor` and hooks included. Null when git keeps no
 * administrative directory for this path.
 */
async function adminDirectory(exec: ExecPort, plan: Pick<AskWorkPlan, "repoDir" | "worktreeDir">): Promise<string | null> {
  const common = await commonDirectory(exec, plan.repoDir);
  if (!common) return null;
  const wanted = path.resolve(plan.worktreeDir, ".git");
  let wantedReal: string | null = null;
  try { wantedReal = path.join(fs.realpathSync(plan.worktreeDir), ".git"); } catch { /* Gone. */ }
  let ids: string[];
  try { ids = fs.readdirSync(path.join(common, "worktrees")); } catch { return null; }
  for (const id of ids.sort()) {
    const admin = path.join(common, "worktrees", id);
    let recorded: string;
    try { recorded = fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim(); } catch { continue; }
    if (path.resolve(recorded) === wanted || (wantedReal !== null && path.resolve(recorded) === wantedReal)) return admin;
  }
  return null;
}

/**
 * The admin directory to settle a present checkout with, after confirming the
 * checkout's `.git` is still the plain file naming exactly that directory.
 * Refuses (and the checkout is kept as it is) when the run swapped it.
 */
async function trustedAdminDirectory(exec: ExecPort, plan: AskWorkPlan): Promise<string> {
  const admin = await adminDirectory(exec, plan);
  if (!admin) throw new Error("git keeps no administrative record of the ask's checkout; its pending work was left where it is");
  const gitfile = path.join(plan.worktreeDir, ".git");
  let text: string;
  try {
    if (!fs.lstatSync(gitfile).isFile()) throw new Error("not a file");
    text = fs.readFileSync(gitfile, "utf8");
  } catch { throw new Error("the ask's checkout no longer has its git file; its pending work was left where it is"); }
  const named = /^gitdir: (.*)\r?\n?$/.exec(text)?.[1];
  let same = false;
  if (named !== undefined) {
    try { same = fs.realpathSync(path.resolve(plan.worktreeDir, named)) === fs.realpathSync(admin); } catch { same = false; }
  }
  if (!same) throw new Error("the ask's checkout was pointed at another git directory; its pending work was left where it is");
  return admin;
}

/** What settle runs git with: the repository-side git directory and the checkout as work tree, and nothing from the checkout that runs code (fsmonitor, hooks). */
const NO_RUN_CODE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const settleGit = (exec: ExecPort, admin: string, worktreeDir: string, args: string[], env?: Partial<NodeJS.ProcessEnv>): Promise<ExecResult> =>
  git(exec, [...NO_RUN_CODE, ...args], worktreeDir, { ...env, GIT_DIR: admin, GIT_WORK_TREE: worktreeDir });

/** The ask's checkout could not be made; `branchState` says what became of the branch `git worktree add -b` makes before it populates the folder. */
export class AskWorktreeAddError extends Error {
  constructor(message: string, readonly branchState: "none" | "deleted" | "present") {
    super(message);
    this.name = "AskWorktreeAddError";
  }
}

/**
 * After a failed add, the branch the add made for this ask: deleted by
 * compare-and-swap against the base commit when no worktree holds it, else
 * kept and reported `present`, so cleanup and Discard branch still find it.
 */
async function dropBranchOfFailedAdd(plan: AskWorkPlan, exec: ExecPort): Promise<"none" | "deleted" | "present"> {
  const ref = `refs/heads/${plan.branch}`;
  const tip = await git(exec, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], plan.repoDir);
  if (tip.code === 1) return "none";
  if (tip.code !== 0) return "present";
  let holder: string | null;
  try { holder = await branchHolder(exec, plan); } catch { return "present"; }
  if (holder || out(tip) !== plan.baseCommit) return "present";
  const deleted = await git(exec, ["update-ref", "-d", ref, plan.baseCommit], plan.repoDir);
  return deleted.code === 0 ? "deleted" : "present";
}

/**
 * Add the ask's checkout on its new branch at the base commit, and record
 * that this ask created it. A replay after a crash adopts the checkout it
 * made earlier (same path, same branch, this run's provenance); anything else
 * already at that path or holding that branch is refused, never reused. A
 * refused add removes the branch it made (never one that was there before).
 */
export async function createAskWorktree(plan: AskWorkPlan, runId: string, exec: ExecPort): Promise<void> {
  const ref = `refs/heads/${plan.branch}`;
  /* 1 is "no such branch"; any other failure is no answer, so nothing is added and nothing later deleted on its word. */
  const before = await git(exec, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], plan.repoDir);
  if (before.code !== 0 && before.code !== 1) throw gitError("reading the ask's branch", before);
  const add = await git(exec, ["worktree", "add", "-b", plan.branch, plan.worktreeDir, plan.baseCommit], plan.repoDir);
  if (add.code !== 0) {
    const held = fs.existsSync(plan.worktreeDir) ? await registration(exec, plan) : null;
    if (held && held.branch === ref && provenanceIsOurs(plan.worktreeDir, runId)) return;
    throw new AskWorktreeAddError(gitError("adding the ask's worktree", add).message, before.code === 0 ? "none" : await dropBranchOfFailedAdd(plan, exec));
  }
  const head = await git(exec, ["rev-parse", "HEAD"], plan.worktreeDir);
  if (head.code !== 0 || out(head) !== plan.baseCommit) throw new Error("the ask's worktree does not start at its base commit");
  if (!recordWorktreeProvenance(plan.worktreeDir, { creator: "agent-ask", id: runId })) throw new Error("the ask's worktree could not record that Delegatus created it");
}

async function listed(exec: ExecPort, plan: AskWorkPlan, tip: string): Promise<Pick<AskWorkSettlement, "commits" | "commitCount" | "filesChanged" | "fileCount">> {
  const revs = await git(exec, ["rev-list", "--reverse", `${plan.baseCommit}..${tip}`], plan.repoDir);
  if (revs.code !== 0) throw gitError("listing the ask's commits", revs);
  const files = await git(exec, ["diff", "--name-only", "--no-renames", "-z", plan.baseCommit, tip, "--"], plan.repoDir);
  if (files.code !== 0) throw gitError("listing the ask's changed files", files);
  const commits = out(revs).split("\n").filter(Boolean);
  const changed = files.stdout.split("\0").filter(Boolean);
  return { commits: commits.slice(0, ASK_ANSWER_COMMITS_MAX), commitCount: commits.length, filesChanged: changed.slice(0, ASK_ANSWER_FILES_MAX), fileCount: changed.length };
}

/**
 * The ask's receipt at settle (§6.3, enforcement 4): commit whatever the run
 * left pending in its checkout to its branch, then read the branch's commits
 * and changed files since the base. The commit is made with plumbing
 * (write-tree, commit-tree, a compare-and-swap ref update) under the
 * repository's own commit identity, so no hook of the run's can rewrite it
 * and a branch moved meanwhile is never overwritten. A checkout already gone
 * contributes only what its branch holds.
 */
export async function settleAskWorktree(plan: AskWorkPlan, message: string, exec: ExecPort): Promise<AskWorkSettlement> {
  const ref = `refs/heads/${plan.branch}`;
  if (fs.existsSync(plan.worktreeDir)) {
    const admin = await trustedAdminDirectory(exec, plan);
    const inside = (args: string[], env?: Partial<NodeJS.ProcessEnv>) => settleGit(exec, admin, plan.worktreeDir, args, env);
    const current = await inside(["symbolic-ref", "--quiet", "HEAD"]);
    if (current.code !== 0 || out(current) !== ref) throw new Error(`the ask's checkout is no longer on ${plan.branch}; its pending work was left where it is`);
    const staged = await inside(["add", "--all", "--", "."]);
    if (staged.code !== 0) throw gitError("staging the ask's pending work", staged);
    const tree = await inside(["write-tree"]);
    const head = await inside(["rev-parse", "--verify", `${ref}^{commit}`]);
    const headTree = await inside(["rev-parse", "--verify", `${ref}^{tree}`]);
    if (tree.code !== 0 || head.code !== 0 || headTree.code !== 0) throw gitError("reading the ask's checkout", [tree, head, headTree].find(result => result.code !== 0)!);
    if (out(tree) !== out(headTree)) {
      /* The identity is the repository's own, read from the main checkout: the run's checkout is the run's to write. */
      const identity = await repositoryCommitIdentity(plan.repoDir, exec);
      const messages = [message, ...(identity.coauthor ? [identity.coauthor] : [])];
      const made = await inside(["commit-tree", out(tree), "-p", out(head), ...messages.flatMap(text => ["-m", text])], identity.env);
      if (made.code !== 0 || !SHA.test(out(made))) throw gitError("committing the ask's pending work", made);
      const moved = await inside(["update-ref", "-m", "agent ask settle", ref, out(made), out(head)]);
      if (moved.code !== 0) throw gitError("moving the ask's branch to its settle commit", moved);
    }
  }
  const tip = await git(exec, ["rev-parse", "--verify", `${ref}^{commit}`], plan.repoDir);
  if (tip.code !== 0 || !SHA.test(out(tip))) throw gitError("reading the ask's branch", tip);
  return { head: out(tip), ...await listed(exec, plan, out(tip)) };
}

/**
 * Remove the ask's checkout: only one this run created (its provenance), or,
 * once the folder is gone, git's registration of exactly this path on this
 * ask's branch. Answers false when there was nothing of the ask's to remove.
 */
export async function removeAskWorktree(plan: AskWorkPlan, runId: string, exec: ExecPort): Promise<boolean> {
  const held = await registration(exec, plan);
  if (!held) return false;
  if (held.branch !== `refs/heads/${plan.branch}`) throw new Error("the path of the ask's worktree is registered on another branch; it was left in place");
  /* A checkout whose .git was swapped is kept, with the reason: its provenance would be read through the run's own pointer. */
  if (fs.existsSync(plan.worktreeDir)) await trustedAdminDirectory(exec, plan);
  if (fs.existsSync(plan.worktreeDir) && !provenanceIsOurs(plan.worktreeDir, runId)) throw new Error("the ask's worktree carries no record that this ask created it; it was left in place");
  const removed = await git(exec, ["worktree", "remove", "--force", plan.worktreeDir], plan.repoDir);
  if (removed.code !== 0) throw gitError("removing the ask's worktree", removed);
  return true;
}

/** The ask's branch is checked out in a worktree (the caller's own, say, to review or merge it); `update-ref -d` would delete it from under that checkout. */
export class AskBranchHeldError extends Error {
  constructor(readonly branch: string, readonly heldBy: string) {
    super(`the ask's branch ${branch} is checked out at ${heldBy}; it was left in place`);
    this.name = "AskBranchHeldError";
  }
}

/** The path of a worktree, if any, that has this branch checked out. */
async function branchHolder(exec: ExecPort, plan: Pick<AskWorkPlan, "repoDir" | "branch">): Promise<string | null> {
  const listing = await git(exec, ["worktree", "list", "--porcelain", "-z"], plan.repoDir);
  if (listing.code !== 0) throw gitError("listing the repository's worktrees", listing);
  for (const record of listing.stdout.split("\0\0")) {
    const fields = record.split("\0");
    if (!fields.includes(`branch refs/heads/${plan.branch}`)) continue;
    return fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length) ?? "a worktree";
  }
  return null;
}

/**
 * Delete the ask's branch if it still points at `expected`; answers whether a
 * branch was deleted. Unlike `git branch -D`, `update-ref -d` does not refuse a
 * branch some worktree has checked out, so that is checked here first.
 */
export async function deleteAskBranch(plan: AskWorkPlan, expected: string | null, exec: ExecPort): Promise<boolean> {
  const ref = `refs/heads/${plan.branch}`;
  const tip = await git(exec, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], plan.repoDir);
  if (tip.code !== 0) return false;
  const holder = await branchHolder(exec, plan);
  if (holder) throw new AskBranchHeldError(plan.branch, holder);
  if (expected && out(tip) !== expected) throw new Error(`the ask's branch ${plan.branch} moved since Delegatus read it; it was left in place`);
  const deleted = await git(exec, ["update-ref", "-d", ref, out(tip)], plan.repoDir);
  if (deleted.code !== 0) throw gitError("deleting the ask's branch", deleted);
  return true;
}

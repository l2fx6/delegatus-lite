import path from "node:path";

import { realExec, type ExecPort } from "@/lib/proc/exec";

/*
 * The operator's commits in one repository over a window (docs/design/
 * time-tracking.md §4). Every branch counts, worktrees included, because
 * agents commit on their own branches; merges do not, they repeat work. The
 * operator is whoever the repository's own user.email names, plus the
 * addresses the operator listed. Delegatus's own controller commits are not
 * anybody's work.
 */

export interface ScannedCommit {
  sha: string;
  /** Epoch seconds. */
  at: number;
  subject: string;
  /** Short branch name the commit was reached from, e.g. "feature/TSK-10-caps"; "" when none. */
  branch: string;
}

export interface RepositoryScan {
  root: string;
  commonDir: string;
  commits: ScannedCommit[];
  /** Branch → the worktree it is checked out in. */
  worktrees: Map<string, string>;
}

const SEPARATOR = "\x1f";
const CONTROLLER_EMAIL = ["noreply", "delegatus.invalid"].join("@");

async function git(exec: ExecPort, cwd: string, args: string[]): Promise<string | null> {
  const result = await exec("git", args, cwd, { LC_ALL: "C" }, { timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 });
  return result.code === 0 ? result.stdout : null;
}

/** The repository a directory belongs to, as its shared git directory; null when it is not one. */
export async function repositoryCommonDir(directory: string, exec: ExecPort = realExec): Promise<string | null> {
  const out = await git(exec, directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return out ? path.resolve(out.trim()) : null;
}

export function shortBranch(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/[^/]+\//, "").replace(/^refs\//, "");
}

export function parseWorktrees(porcelain: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | null = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice(9);
    else if (line.startsWith("branch ") && current) out.set(shortBranch(line.slice(7)), current);
  }
  return out;
}

export function parseLog(out: string, authors: ReadonlySet<string>): ScannedCommit[] {
  const commits: ScannedCommit[] = [];
  const seen = new Set<string>();
  for (const line of out.split("\n")) {
    const [sha, at, email, source, ...subject] = line.split(SEPARATOR);
    if (!sha || !at || seen.has(sha)) continue;
    const address = (email ?? "").trim().toLowerCase();
    if (address === CONTROLLER_EMAIL || !authors.has(address)) continue;
    seen.add(sha);
    commits.push({ sha, at: Number(at), subject: subject.join(SEPARATOR).trim(), branch: shortBranch((source ?? "").trim()) });
  }
  return commits.sort((a, b) => a.at - b.at);
}

export async function scanRepository(root: string, window: { start: Date; end: Date }, extraAuthors: readonly string[], exec: ExecPort = realExec): Promise<RepositoryScan | null> {
  const commonDir = await repositoryCommonDir(root, exec);
  if (!commonDir) return null;
  const own = (await git(exec, root, ["config", "--get", "user.email"]))?.trim().toLowerCase();
  const authors = new Set([...(own ? [own] : []), ...extraAuthors.map(email => email.toLowerCase())]);
  if (!authors.size) return { root, commonDir, commits: [], worktrees: new Map() };
  const since = Math.floor(window.start.getTime() / 1000) + 1;
  const until = Math.floor(window.end.getTime() / 1000);
  const log = await git(exec, root, ["log", "--all", "--source", "--no-merges", `--since=@${since}`, `--until=@${until}`,
    `--format=%H${SEPARATOR}%ct${SEPARATOR}%ae${SEPARATOR}%S${SEPARATOR}%s`]);
  const worktrees = parseWorktrees((await git(exec, root, ["worktree", "list", "--porcelain"])) ?? "");
  /* `--since`/`--until` read the committer date; keep the window exact on it. */
  const commits = parseLog(log ?? "", authors).filter(commit => commit.at >= since && commit.at <= until);
  return { root, commonDir, commits, worktrees };
}

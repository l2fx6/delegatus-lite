/**
 * Merges a pull request only after the whole gate passed on its head.
 *
 *   bun scripts/merge-pr.ts <number> [--repo owner/name] [--method squash|merge|rebase] [--dry-run]
 *
 * Pushing a branch runs privacy alone (.githooks/pre-push). Types, lint and
 * touched tests run here, once, as `local-gate.ts pre-merge` on the exact head
 * the forge reports. The merge then names that head with
 * `--match-head-commit`, so a push that lands after the checks is refused by
 * the forge instead of merged unchecked. Exit codes: 0 merged (or dry run
 * passed), the gate's own code when it refused (75 means no verdict: retry on
 * a quieter machine), 1 for anything else.
 */

import { spawnSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import path from "node:path";

export interface PullRequest {
  number: number;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefOid: string;
  url?: string;
}

export interface Options { number: number; repo?: string; method: "squash" | "merge" | "rebase"; dryRun: boolean }

export interface Ports {
  /** Runs `gh` and returns its stdout; throws on a non-zero exit. */
  gh(args: string[]): string;
  /** Runs `git` in `cwd`; `ok` is false on a non-zero exit. */
  git(cwd: string, args: string[]): { ok: boolean; out: string };
  /** Runs the merge gate in `cwd` for `head`; returns its exit code. */
  gate(cwd: string, head: string): number;
  /** Prepares a detached checkout of `head` beside `root`; returns its path. */
  checkout(root: string, head: string, number: number): string;
  release(root: string, checkout: string): void;
  say(line: string): void;
}

export function parseArgs(argv: readonly string[]): Options {
  const options: Partial<Options> & { method: Options["method"]; dryRun: boolean } = { method: "squash", dryRun: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--repo") options.repo = argv[++index];
    else if (arg === "--method") {
      const method = argv[++index];
      if (method !== "squash" && method !== "merge" && method !== "rebase") throw new Error("--method takes squash, merge or rebase");
      options.method = method;
    } else if (arg === "--dry-run") options.dryRun = true;
    else if (/^#?\d+$/.test(arg) && options.number === undefined) options.number = Number(arg.replace("#", ""));
    else throw new Error(`unknown argument ${arg}`);
  }
  if (options.number === undefined) throw new Error("usage: merge-pr.ts <number> [--repo owner/name] [--method squash|merge|rebase] [--dry-run]");
  if (options.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(options.repo)) throw new Error("--repo takes owner/name");
  return options as Options;
}

/** Why this pull request cannot be merged at all, before any check runs. */
export function refusal(pr: PullRequest): string | null {
  if (pr.state !== "OPEN") return `pull request #${pr.number} is ${pr.state.toLowerCase()}`;
  if (pr.isDraft) return `pull request #${pr.number} is a draft`;
  if (pr.baseRefName !== "main") return `pull request #${pr.number} targets ${pr.baseRefName}, not main`;
  if (!/^[0-9a-f]{40}$/.test(pr.headRefOid)) return `pull request #${pr.number} reports no head commit`;
  return null;
}

export function mergePullRequest(root: string, options: Options, ports: Ports): number {
  const repo = options.repo ? ["--repo", options.repo] : [];
  const pr = JSON.parse(ports.gh(["pr", "view", String(options.number), ...repo, "--json", "number,state,isDraft,baseRefName,headRefOid,url"])) as PullRequest;
  const refused = refusal(pr);
  if (refused) { ports.say(`merge-pr: ${refused}`); return 1; }
  const head = pr.headRefOid;
  // The checkout already at the head, with nothing uncommitted, is the head.
  const here = ports.git(root, ["rev-parse", "HEAD"]).out === head && ports.git(root, ["status", "--porcelain", "--untracked-files=normal"]).out === "";
  const dir = here ? root : ports.checkout(root, head, pr.number);
  ports.say(`merge-pr: #${pr.number} head ${head.slice(0, 12)}: running the merge gate in ${here ? "this checkout" : dir}`);
  let code: number;
  try { code = ports.gate(dir, head); }
  finally { if (!here) ports.release(root, dir); }
  if (code !== 0) {
    ports.say(`merge-pr: #${pr.number} not merged: the merge gate exited ${code}${code === 75 ? " (no verdict; retry when the machine is quieter)" : ""}`);
    return code;
  }
  if (options.dryRun) { ports.say(`merge-pr: #${pr.number} passed the merge gate; dry run, not merged`); return 0; }
  ports.gh(["pr", "merge", String(pr.number), ...repo, `--${options.method}`, "--match-head-commit", head]);
  ports.say(`merge-pr: #${pr.number} merged at head ${head.slice(0, 12)}${pr.url ? ` (${pr.url})` : ""}`);
  return 0;
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export const systemPorts: Ports = {
  gh(args) {
    const result = run("gh", args, process.cwd());
    if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
    return result.stdout.trim();
  },
  git(cwd, args) {
    const result = run("git", args, cwd);
    return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
  },
  gate(cwd, head) {
    if (process.env.LLV_SKIP_HOOKS === "1") console.error("merge-pr: LLV_SKIP_HOOKS=1 skips the merge gate");
    const result = spawnSync("bun", ["scripts/local-gate.ts", "pre-merge"], { cwd, env: { ...process.env, LLV_GATE_PUSH_HEAD: head }, stdio: "inherit" });
    return result.status ?? 1;
  },
  checkout(root, head, number) {
    const fetched = run("git", ["fetch", "--quiet", "origin", `refs/pull/${number}/head`], root);
    if (fetched.status !== 0 || run("git", ["cat-file", "-e", `${head}^{commit}`], root).status !== 0) {
      throw new Error(`cannot fetch the head of #${number}: ${(fetched.stderr ?? "").trim()}`);
    }
    const dir = path.join(path.dirname(root), `${path.basename(root)}-merge-${number}`);
    if (existsSync(dir)) throw new Error(`${dir} already exists; remove it or merge from that checkout`);
    const added = run("git", ["worktree", "add", "--detach", dir, head], root);
    if (added.status !== 0) throw new Error(`git worktree add failed: ${(added.stderr ?? "").trim()}`);
    // Reuse this checkout's install when the head resolves the same graph.
    const same = run("git", ["diff", "--quiet", head, "--", "bun.lock", "package.json"], root).status === 0;
    if (same && existsSync(path.join(root, "node_modules"))) symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
    else {
      const installed = spawnSync("bun", ["install", "--frozen-lockfile"], { cwd: dir, stdio: "inherit" });
      if (installed.status !== 0) throw new Error("bun install --frozen-lockfile failed in the merge checkout");
    }
    return dir;
  },
  release(root, dir) {
    run("git", ["worktree", "remove", "--force", dir], root);
  },
  say: line => console.error(line),
};

if (import.meta.main) {
  try {
    const root = systemPorts.git(process.cwd(), ["rev-parse", "--show-toplevel"]).out;
    process.exit(mergePullRequest(root, parseArgs(process.argv.slice(2)), systemPorts));
  } catch (error) {
    console.error(`merge-pr: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

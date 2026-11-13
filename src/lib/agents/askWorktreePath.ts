import path from "node:path";

/**
 * The path layout of a Work ask's checkout (docs/design/agents-entity.md
 * §6.3): `<repo>-agent-<run id>`, a sibling of the main checkout, as the
 * pipelines' `<repo>-pipeline-<id>`. Unlike a pipeline's, this path names its
 * repository: strip `-agent-<run id>` from the folder's name and the rest is
 * the main checkout beside it. The scanner's pure recognizer
 * (`askWorktreeFromPath`, wired into `projectInfoFromCwd`) reads nothing from
 * disk, so an ask's run groups under its project the same way before and
 * after its checkout is deleted (AGENTS.md, "Worktree → project grouping").
 *
 * The run id's exact shape (`ask_` and 24 hex digits) is what keeps an
 * ordinary folder that merely contains `-agent-` from being read as one.
 *
 * Node built-ins only: the scanner imports this.
 */

export const ASK_RUN_ID = /^ask_[0-9a-f]{24}$/;
const WORKTREE_FOLDER = /^(.+)-agent-(ask_[0-9a-f]{24})$/;
/** The Claude encoded-cwd form: separators, dots and underscores become dashes. */
const WORKTREE_SLUG = /^(-.+)-agent-ask-([0-9a-f]{24})(?:-.*)?$/;

export function agentNameSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "agent";
}

/** The checkout and branch of one Work ask: `<repo>-agent-<run id>` on `agent/<agent slug>-<run id>`. */
export function askWorktreeIdentity(repoDir: string, agentName: string, runId: string): { worktreeDir: string; branch: string } {
  if (!ASK_RUN_ID.test(runId)) throw new Error("not an agent ask run id");
  return {
    worktreeDir: path.join(path.dirname(repoDir), `${path.basename(repoDir)}-agent-${runId}`),
    branch: `agent/${agentNameSlug(agentName)}-${runId}`,
  };
}

/**
 * The pure path recognizer: an ask's checkout, or anything below it, names its
 * main checkout and its run. The first matching folder wins.
 */
export function askWorktreeFromPath(cwd: string): { repo: string; worktree: string; runId: string } | null {
  const parts = path.resolve(cwd).split(path.sep);
  for (let i = 1; i < parts.length; i += 1) {
    const matched = WORKTREE_FOLDER.exec(parts[i]!);
    if (!matched) continue;
    const joined = parts.slice(0, i).join(path.sep);
    /* An empty prefix is the POSIX root; a bare drive letter regains its separator. */
    const parent = !joined ? path.sep : /^[A-Za-z]:$/.test(joined) ? joined + path.sep : joined;
    return { repo: path.join(parent, matched[1]!), worktree: parts[i]!, runId: matched[2]! };
  }
  return null;
}

/** The same recognizer over a Claude encoded-cwd folder name: the encoded main checkout and the run. */
export function askWorktreeFromSlug(slug: string): { repoSlug: string; worktree: string } | null {
  const matched = WORKTREE_SLUG.exec(slug);
  return matched ? { repoSlug: matched[1]!, worktree: `agent-ask_${matched[2]!}` } : null;
}

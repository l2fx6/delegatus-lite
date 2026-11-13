import fs from "node:fs";
import path from "node:path";

import { AGENT_HOME_DIRECTORY, AGENTS_DIRECTORY, isAgentProjectKey } from "./key";
import { statePath } from "@/lib/configDir";

/**
 * The per-run folder of an Ask: `runs/<run id>` inside the agent's home folder
 * (docs/design/agents-entity.md §3.3): the run's cwd, so it groups under the
 * agent by path, and the place the knowledge snapshot lands (lane 1c).
 *
 * The agent home is a folder agent runs write in, so this never follows a
 * link: each component from the state directory's `agents` folder down is
 * checked with lstat, created one level at a time, and refused when anything
 * on the way is not a plain directory. A run that planted a link at `home`,
 * `runs` or its own run id cannot make the server create, or the next run
 * start, outside the agent's own folder.
 */

export class AskRunDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskRunDirectoryError";
  }
}

export const ASK_RUNS_DIRECTORY = "runs";

/** The lexical path, for the spawn's cwd and the grouping recognizer. */
export function askRunDirectory(agentId: string, runId: string): string {
  if (!isAgentProjectKey(agentId) || !/^ask_[0-9a-f]{24}$/.test(runId)) throw new AskRunDirectoryError("not an agent ask run");
  return statePath(AGENTS_DIRECTORY, agentId, AGENT_HOME_DIRECTORY, ASK_RUNS_DIRECTORY, runId);
}

function plainDirectory(target: string, create: boolean): void {
  let stat: fs.Stats | null = null;
  try { stat = fs.lstatSync(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!stat) {
    if (!create) throw new AskRunDirectoryError("a folder of the agent home is missing");
    try { fs.mkdirSync(target, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    stat = fs.lstatSync(target);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new AskRunDirectoryError(`refusing ${path.basename(target)} in the agent home: it is not a plain folder`);
  }
}

/** Create the run's folder (0700) through plain folders only; answers its path. */
export function ensureAskRunDirectory(agentId: string, runId: string): string {
  const target = askRunDirectory(agentId, runId);
  const root = statePath(AGENTS_DIRECTORY);
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
  let current = root;
  plainDirectory(current, true);
  for (const part of [agentId, AGENT_HOME_DIRECTORY, ASK_RUNS_DIRECTORY, runId]) {
    current = path.join(current, part);
    plainDirectory(current, true);
  }
  return target;
}

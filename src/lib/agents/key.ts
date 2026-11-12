import crypto from "node:crypto";
import path from "node:path";

import { isAgentProjectKey } from "@/lib/projects/identity";

/** The container under the state directory: `<state>/agents/agent-<id>/home`
    (docs/design/agents-entity.md §3.3). */
export const AGENTS_DIRECTORY = "agents";
export const AGENT_HOME_DIRECTORY = "home";

export { isAgentProjectKey };

/** A fresh agent id. The id is also the agent's key, so it is random and
    never derived from the name: renaming moves nothing. */
export function mintAgentId(random: () => Buffer = () => crypto.randomBytes(16)): string {
  const bytes = random();
  if (bytes.length !== 16) throw new Error("an agent id needs 16 random bytes");
  return `agent-${bytes.toString("hex")}`;
}

/**
 * The agent whose home holds `cwd`, by path alone.
 *
 * Matches the segments `agents/agent-<32 hex>/home` anywhere in the path and
 * anything below them. Reads nothing from disk, so a deleted home names the
 * same agent as a live one, wherever the state directory lives (AGENTS.md,
 * worktree grouping: a pure recognizer beside #1–#4).
 */
export function agentIdFromHomePath(cwd: string): string | null {
  if (!cwd.trim()) return null;
  const parts = path.resolve(cwd).split(path.sep);
  for (let index = 0; index + 2 < parts.length; index += 1) {
    if (parts[index] !== AGENTS_DIRECTORY) continue;
    const id = parts[index + 1]!;
    if (isAgentProjectKey(id) && parts[index + 2] === AGENT_HOME_DIRECTORY) return id;
  }
  return null;
}

/* Claude encodes a working directory into a folder name by turning every
   character outside [A-Za-z0-9] into "-", so the home's segments survive as
   `-agents-agent-<hex>-home`, followed by "-" or the end. */
const ENCODED_AGENT_HOME = /(?:^|-)agents-(agent-[0-9a-f]{32})-home(?:-|$)/;

/** The same recognizer over Claude's encoded-cwd folder names (transcript
    folders and scratchpad containers), for a session whose records carry no
    cwd yet. Pure as well. */
export function agentIdFromEncodedCwd(slug: string): string | null {
  return ENCODED_AGENT_HOME.exec(slug)?.[1] ?? null;
}

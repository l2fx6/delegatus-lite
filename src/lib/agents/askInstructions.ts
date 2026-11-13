import path from "node:path";

import type { ExecPort } from "@/lib/proc/exec";

/**
 * The project's own instruction files for a Work ask (docs/design/agents-entity.md
 * §6.3: "the project's rules apply, above the agent's own"). Claude's
 * `--restricted` ignores a project's CLAUDE.md, so the files the engine would
 * have read are composed into the ask's first message instead.
 *
 * They are read from the ask's BASE COMMIT with git in the main checkout, never
 * from the worktree the run can write: nothing the run does reaches the text.
 * Only regular files count (a blob of mode 100644 or 100755), so a CLAUDE.md
 * that is a symlink is not followed, and an `@path` import must stay inside the
 * repository.
 */

/** The files Claude Code and Codex read at the repository root, in that order. */
export const INSTRUCTION_ROOT_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
/** Imports nest at most this deep, as Claude Code's own do. */
const IMPORT_DEPTH_MAX = 5;
/** All files together stay under this, so the first message stays small. */
export const INSTRUCTION_BYTES_MAX = 32_000;
const READ_TIMEOUT_MS = 30_000;
const REGULAR = /^100(?:644|755)$/;

export interface InstructionFile {
  /** Repository-relative, forward slashes. */
  path: string;
  text: string;
}

export interface ProjectInstructions {
  files: InstructionFile[];
  /** Set when files were left out or cut to fit the budget. */
  truncated: boolean;
}

const git = (exec: ExecPort, repoDir: string, args: string[]) =>
  Promise.resolve(exec("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], repoDir, { GIT_NO_REPLACE_OBJECTS: "1" }, { timeoutMs: READ_TIMEOUT_MS }));

/** The text of a regular file at the commit, or null for a missing path, a symlink, a directory or a submodule. */
async function readBlob(exec: ExecPort, repoDir: string, commit: string, file: string): Promise<string | null> {
  const entry = await git(exec, repoDir, ["ls-tree", "-z", commit, "--", file]);
  if (entry.code !== 0 || !entry.stdout) return null;
  const [header] = entry.stdout.split("\0");
  const match = /^(\d{6}) blob ([0-9a-f]+)\t/.exec(header ?? "");
  if (!match || !REGULAR.test(match[1]!)) return null;
  const blob = await git(exec, repoDir, ["cat-file", "blob", match[2]!]);
  return blob.code === 0 ? blob.stdout : null;
}

/** `@path` imports of one file, outside fenced code and inline code spans, in order. */
export function instructionImports(text: string): string[] {
  const found: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const plain = line.replace(/`[^`]*`/g, "");
    for (const match of plain.matchAll(/(?:^|[\s(])@([^\s)]+)/g)) {
      const target = match[1]!.replace(/[.,;:!?]+$/, "");
      /* A relative path with a file part: handles and package names carry no slash or dot. */
      if (!/[./]/.test(target)) continue;
      if (path.posix.isAbsolute(target) || target.startsWith("~") || target.includes("\\") || target.includes("\0")) continue;
      found.push(target);
    }
  }
  return found;
}

/**
 * CLAUDE.md and AGENTS.md at the root of `commit`, each followed by the files
 * it imports (depth first, once each), up to INSTRUCTION_BYTES_MAX.
 */
export async function readProjectInstructions(repoDir: string, commit: string, exec: ExecPort): Promise<ProjectInstructions> {
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  let used = 0;
  let truncated = false;
  const visit = async (file: string, depth: number): Promise<void> => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readBlob(exec, repoDir, commit, file);
    if (text === null) return;
    const room = INSTRUCTION_BYTES_MAX - used;
    let kept = text;
    if (Buffer.byteLength(kept, "utf8") > room) {
      truncated = true;
      kept = room > 0 ? Buffer.from(kept, "utf8").subarray(0, room).toString("utf8").replace(/�+$/, "") : "";
    }
    if (kept) { files.push({ path: file, text: kept }); used += Buffer.byteLength(kept, "utf8"); }
    if (truncated || depth >= IMPORT_DEPTH_MAX) return;
    for (const target of instructionImports(text)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
      if (resolved.startsWith("../") || resolved === ".." || path.posix.isAbsolute(resolved)) continue;
      await visit(resolved, depth + 1);
    }
  };
  for (const file of INSTRUCTION_ROOT_FILES) await visit(file, 0);
  return { files, truncated };
}

/** The first-message section of those files; empty text when the commit has none. */
export function instructionsSection(instructions: ProjectInstructions, baseCommit: string): string {
  if (!instructions.files.length) return "";
  return [
    `The project's instruction files, as of the commit you started from (${baseCommit.slice(0, 12)}). Delegatus read them for you because this session's sandbox does not load them. They apply to you above your own instructions, and a rule in them about commands you cannot run does not widen what you may do:`,
    ...instructions.files.map(file => `<<<BEGIN ${file.path}>>>\n${file.text.trim()}\n<<<END ${file.path}>>>`),
    ...(instructions.truncated ? ["[Some instruction text was left out to fit; read the rest from your checkout.]"] : []),
  ].join("\n\n");
}

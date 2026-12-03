/**
 * Decides whether the platform tests have anything to judge in a change: the
 * merge gate runs them on Linux only when the change touches a file they
 * execute — every test file in the list, everything those files import or
 * spawn by path, followed transitively, plus the named directories and the
 * files that change what any of it resolves to.
 *
 * Anything this cannot establish answers `run=true`: a failing `git diff` or
 * an empty diff. Skipping is the answer that has to be proven.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Files that change what every path below resolves to, or how it runs. */
export const ALWAYS_IN_SCOPE = ["package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "tsconfig.production.json", "scripts/ci-platform-scope.ts", "scripts/gate-suites.json"];

const SOURCE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.tsx", "/index.js"];
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`$]+)["'`]/g;
const PATH_LITERAL = /["'`]([\w@.\-/]+\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|py|sh))["'`]/g;
/** `path.join(import.meta.dir, "fixtures", "child.ts")`: a chain of literals
    anchored at the file's own directory, which may reach below or above it. */
const ANCHORED_PATH = /\bpath\.(?:join|resolve)\(\s*(?:import\.meta\.dirname|import\.meta\.dir|__dirname)((?:\s*,\s*["'`][^"'`$]*["'`])+)\s*,?\s*\)/g;
const STRING_LITERAL = /["'`]([^"'`$]*)["'`]/g;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|py|sh)$/;
/** Erased before anything runs: `import type` and `export type` statements,
    and `import("./x").Name` written in a type position. */
const TYPE_ONLY_STATEMENT = /^\s*(?:import|export)\s+type\s[^;]*;/gm;
const TYPE_ONLY_IMPORT = /\bimport\s*\(\s*["'`][^"'`$]+["'`]\s*\)\s*\.(?!then\b|catch\b|finally\b)/g;

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Every repo path a file may resolve `specifier` to, existing or not: a
    specifier whose file a pull request deleted still matches that deletion. */
function candidates(root: string, from: string, specifier: string): string[] {
  const bare = specifier.replace(/[?#].*$/, "");
  let base: string;
  if (bare.startsWith("@/")) base = path.join(root, "src", bare.slice(2));
  else if (bare.startsWith("./") || bare.startsWith("../")) base = path.resolve(path.dirname(from), bare);
  else return [];
  return SOURCE_EXTENSIONS.map((extension) => base + extension);
}

/** Repo-relative paths the given entry files execute, followed transitively
    through static and dynamic imports and through file paths they name. */
export function executedPaths(root: string, entries: readonly string[]): Set<string> {
  const reached = new Set<string>();
  const queue = entries.map((entry) => path.resolve(root, entry));
  const visited = new Set<string>();
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    reached.add(path.relative(root, file));
    if (!isFile(file)) continue;
    const source = fs.readFileSync(file, "utf8").replace(TYPE_ONLY_STATEMENT, "").replace(TYPE_ONLY_IMPORT, "");
    const targets: string[] = [];
    for (const match of source.matchAll(IMPORT_SPECIFIER)) targets.push(...candidates(root, file, match[1]!));
    for (const match of source.matchAll(ANCHORED_PATH)) {
      const segments = [...match[1]!.matchAll(STRING_LITERAL)].map((literal) => literal[1]!);
      if (SOURCE_FILE.test(segments.at(-1)!)) targets.push(path.join(path.dirname(file), ...segments));
    }
    /* An anchored chain is resolved whole above; its last segment is not also
       a bare name beside the file. */
    const text = source.replace(ANCHORED_PATH, "");
    for (const match of text.matchAll(PATH_LITERAL)) {
      const literal = match[1]!;
      if (literal.startsWith("@/") || literal.startsWith("./") || literal.startsWith("../")) {
        targets.push(...candidates(root, file, literal));
      } else if (!literal.includes("/") && !/\.test\.[cm]?[jt]sx?$/.test(literal)) {
        /* A bare name beside the file: a child script a test spawns by path. A
           test file named in a string is prose about it, and runs only when a
           job names it. */
        targets.push(path.join(path.dirname(file), literal));
      }
    }
    for (const target of targets) {
      if (!target.startsWith(root + path.sep)) continue;
      if (isFile(target)) {
        if (!visited.has(target)) queue.push(target);
      } else {
        reached.add(path.relative(root, target));
      }
    }
  }
  return reached;
}

export interface PlatformScope {
  run: boolean;
  reason: string;
}

export function platformScope(input: {
  root: string;
  entries: readonly string[];
  prefixes: readonly string[];
  changed: readonly string[] | null;
}): PlatformScope {
  if (input.changed === null) return { run: true, reason: "the changed files could not be read" };
  if (input.changed.length === 0) return { run: true, reason: "the diff is empty" };
  const executed = executedPaths(input.root, input.entries);
  for (const file of input.changed) {
    if (ALWAYS_IN_SCOPE.includes(file)) return { run: true, reason: `${file} changes how the job runs` };
    const prefix = input.prefixes.find((candidate) => file.startsWith(candidate));
    if (prefix) return { run: true, reason: `${file} is under ${prefix}` };
    if (executed.has(file)) return { run: true, reason: `${file} is executed by the job` };
  }
  return { run: false, reason: `none of ${input.changed.length} changed files is executed by the job (${executed.size} are)` };
}

export function changedSinceBase(root: string, base: string): string[] | null {
  const diff = spawnSync("git", ["diff", "--no-renames", "--name-only", "-z", `${base}...HEAD`], { cwd: root, encoding: "utf8" });
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null;
}

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { isPreservedMedia } from "@/lib/artifact/evidenceFormats";
import { fsyncPath, writeJsonDurably } from "@/lib/state/durableJson";
import { captureProcessIdentity, processIdentityProvenDead, type ProcessIdentity } from "@/lib/processIdentity";

/** Git status, worktree listing and HEAD lock helpers for release checkouts.
    Release reuse (`steps.ts`) and release retention (`retention.ts`) share them. */

const MEASURE_ENTRY_LIMIT = 400_000;

/** Dependency, build and cache classes. Evidence in `.artifacts` and nested
    repositories remains protected inside them. */
const REBUILDABLE_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules", ".next", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", "out", "dist", "build", "coverage",
  "test-results", "playwright-report", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis",
  ".venv", "venv", ".tox", ".nox",
]);
const REBUILDABLE_FILES: ReadonlySet<string> = new Set(["next-env.d.ts", ".DS_Store"]);

function rebuildableDirectory(name: string): boolean {
  return REBUILDABLE_DIRECTORIES.has(name) || name.endsWith(".egg-info");
}

function rebuildable(ignored: string): boolean {
  const segments = ignored.replace(/\/+$/, "").split("/");
  const name = segments.at(-1) ?? "";
  if (segments.includes(".artifacts")) return false;
  if (segments.some(rebuildableDirectory)) return true;
  return REBUILDABLE_FILES.has(name) || name.endsWith(".tsbuildinfo") || name.endsWith(".pyc");
}

/** Conventional Python cache entries need their source input. Sourceless
    exports and symlinked inputs remain for inspection. */
function bytecodeInput(file: string): boolean {
  const directory = path.dirname(file);
  const name = path.basename(file);
  const cached = name.match(/^(.+)\.cpython-\d+(?:\.opt-\d+)?\.pyc$/);
  const source = path.basename(directory) === "__pycache__" && cached
    ? path.join(path.dirname(directory), `${cached[1]}.py`) : file.slice(0, -1);
  try { return fs.lstatSync(source).isFile(); }
  catch { return false; }
}

/** Inspect collapsed ignored containers without following links. Established
    outputs still keep nested evidence and Git metadata, including bare repos.
    Unknown containers require source-backed bytecode for every file. */
function onlyRebuildableContents(directory: string, generated = false): boolean {
  const pending = [directory];
  let visited = 0;
  try {
    while (pending.length) {
      const current = pending.pop()!;
      if (!fs.lstatSync(current).isDirectory()) return false;
      const entries = fs.readdirSync(current, { withFileTypes: true });
      const names = new Set(entries.map(entry => entry.name));
      if (names.has("objects") && ["HEAD", "refs", "config"].some(name => names.has(name))) return false;
      for (const entry of entries) {
        if (++visited > MEASURE_ENTRY_LIMIT) return false;
        const child = path.join(current, entry.name);
        if (entry.name === ".git" || entry.name === ".artifacts" || isPreservedMedia(entry.name)) return false;
        if (entry.isSymbolicLink()) { if (generated) continue; return false; }
        if (entry.isDirectory()) pending.push(child);
        else if (!entry.isFile() || !generated && (!entry.name.endsWith(".pyc") || !bytecodeInput(child))) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** Removing an ignored symlink only unlinks it. Established output classes
    keep protected nested trees; unknown directories need a contents proof. */
export function disposableIgnoredPath(worktree: string, ignored: string): boolean {
  if (ignored.split("/").includes(".artifacts") || isPreservedMedia(ignored)) return false;
  const target = path.join(worktree, ignored);
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return true;
    if (stat.isDirectory()) return onlyRebuildableContents(target, ignored.split("/").some(rebuildableDirectory));
    return stat.isFile() && rebuildable(ignored)
      && (ignored.split("/").some(rebuildableDirectory) || !ignored.endsWith(".pyc") || bytecodeInput(target));
  } catch { return false; }
}

/** Recheck a quarantined generated directory after rename and during replay. */
export function disposableGeneratedTree(directory: string, generated: boolean): boolean {
  try { return fs.lstatSync(directory).isDirectory() && onlyRebuildableContents(directory, generated); }
  catch { return false; }
}

export function keptIgnored(worktree: string, ignored: readonly string[]): string[] {
  return ignored.filter(entry => !disposableIgnoredPath(worktree, entry));
}

/** `git status --porcelain=v1 -z --ignored=matching`: the changed and
    untracked paths, and the ignored ones a removal would lose. An ignored
    directory is listed once, not descended into. */
export function classifyStatus(raw: string, includeRebuildable = false): { changed: string[]; ignored: string[] } {
  const changed: string[] = [];
  const ignored: string[] = [];
  const fields = raw.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const file = field.slice(3);
    if (code === "!!") {
      if (includeRebuildable || !rebuildable(file)) ignored.push(file);
      continue;
    }
    changed.push(file);
    /* A rename or copy carries its source path in the next field. */
    if (code.includes("R") || code.includes("C")) index += 1;
  }
  return { changed, ignored };
}

export type ListedWorktree = { path: string; head: string | null; branch: string | null; locked: boolean; prunable: boolean; bare: boolean };

/** `git worktree list --porcelain -z`: records separated by an empty field. */
export function parseWorktreeList(raw: string): ListedWorktree[] {
  const out: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const field of raw.split("\0")) {
    if (field === "") {
      if (current) out.push(current);
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      if (current) out.push(current);
      current = { path: field.slice("worktree ".length), head: null, branch: null, locked: false, prunable: false, bare: false };
    } else if (!current) {
      continue;
    } else if (field.startsWith("HEAD ")) {
      current.head = field.slice(5);
    } else if (field.startsWith("branch ")) {
      current.branch = field.slice(7).replace(/^refs\/heads\//, "");
    } else if (field === "bare") {
      current.bare = true;
    } else if (field === "locked" || field.startsWith("locked ")) {
      current.locked = true;
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  if (current) out.push(current);
  return out;
}

type HeadLock = { file: string; prepared: string; dev: string; ino: string };
type HeadLockRecord = { owner: ProcessIdentity; locks: HeadLock[] };
/* The directory name predates this module; records left by earlier releases
   are still recovered. */
const HEAD_LOCK_RECORDS = () => statePath("worktree-sweep-locks");

/** Only our recorded inodes can be released. Retain the journal on an I/O
    failure so the next pass can retry. */
function releaseRecordedHeadLocks(record: HeadLockRecord, journal: string): void {
  for (const lock of record.locks) for (const file of [lock.file, lock.prepared]) {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (String(stat.dev) === lock.dev && String(stat.ino) === lock.ino) {
        fs.unlinkSync(file);
        fsyncPath(path.dirname(file));
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  fs.unlinkSync(journal);
  fsyncPath(path.dirname(journal));
}

/** Releases HEAD locks recorded by a process that is proven dead. */
export function recoverCheckoutHeadLocks(errors: string[]): void {
  let files: string[];
  try { files = fs.readdirSync(HEAD_LOCK_RECORDS()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push("HEAD lock recovery: records could not be read");
    return;
  }
  for (const file of files.filter(file => file.endsWith(".json"))) {
    const journal = path.join(HEAD_LOCK_RECORDS(), file);
    try {
      const record = JSON.parse(fs.readFileSync(journal, "utf8")) as HeadLockRecord;
      if (!record.owner || !Number.isSafeInteger(record.owner.pid) || record.owner.pid <= 0
        || (record.owner.startIdentity !== null && typeof record.owner.startIdentity !== "string") || !Array.isArray(record.locks)
        || record.locks.some(lock => !path.isAbsolute(lock.file) || !path.isAbsolute(lock.prepared)
          || !lock.file.endsWith(".lock") || path.dirname(lock.file) !== path.dirname(lock.prepared)
          || !path.basename(lock.prepared).startsWith(".delegatus-sweep-") || !/^\d+$/.test(lock.dev) || !/^\d+$/.test(lock.ino)))
        throw new Error("invalid lock record");
      if (processIdentityProvenDead(record.owner)) releaseRecordedHeadLocks(record, journal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push("HEAD lock recovery: a record could not be released");
    }
  }
}

/** Git commits and ref updates honor these locks. Prepare an inode and record
    it durably BEFORE linking it at Git's lock name, covering a crash at every
    point between acquisition and removal without claiming somebody else's lock. */
export function lockCheckoutHead(directory: string, errors: string[]): (() => void) | null {
  const journal = path.join(HEAD_LOCK_RECORDS(), `${randomUUID()}.json`);
  const record: HeadLockRecord = { owner: captureProcessIdentity(process.pid), locks: [] };
  const release = () => {
    if (!record.locks.length) return;
    try { releaseRecordedHeadLocks(record, journal); }
    catch { errors.push("HEAD lock release: recorded locks await recovery"); }
  };
  try {
    const pointer = fs.readFileSync(path.join(directory, ".git"), "utf8").trim();
    if (!pointer.startsWith("gitdir: ")) return null;
    const metadata = path.resolve(directory, pointer.slice(8));
    const common = path.resolve(metadata, fs.readFileSync(path.join(metadata, "commondir"), "utf8").trim());
    if (fs.existsSync(path.join(common, "reftable"))) return null;
    const claim = (file: string) => {
      const prepared = path.join(path.dirname(file), `.delegatus-sweep-${randomUUID()}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(prepared, "wx", 0o600);
      try {
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd, { bigint: true });
        record.locks.push({ file, prepared, dev: String(stat.dev), ino: String(stat.ino) });
      } finally { fs.closeSync(fd); }
      writeJsonDurably(journal, record);
      fs.linkSync(prepared, file); // Atomic exclusive claim; an existing Git lock stays.
      // Retain the prepared hard link so a replaced Git lock cannot recycle
      // our recorded inode before recovery verifies it.
      fsyncPath(path.dirname(file));
    };
    claim(path.join(metadata, "HEAD.lock"));
    let value = fs.readFileSync(path.join(metadata, "HEAD"), "utf8").trim();
    for (let depth = 0; value.startsWith("ref: "); depth++) {
      const ref = value.slice(5);
      if (depth >= 8 || !ref.startsWith("refs/heads/") || ref.split("/").some(part => !part || part === "." || part === "..") || /[\\\s]/.test(ref)) throw new Error("unsupported HEAD reference");
      claim(path.join(common, `${ref}.lock`));
      try { value = fs.readFileSync(path.join(common, ref), "utf8").trim(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; value = "packed"; }
    }
    return release;
  } catch { release(); return null; }
}

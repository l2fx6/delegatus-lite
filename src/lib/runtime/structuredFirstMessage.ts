import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { MAX_STRUCTURED_TEXT_BYTES } from "./structuredContent";

const EXCERPT_BYTES = 512;

/** Keep an oversized first message complete and readable while bounding the
 * structured envelope. Call after every scaffold and caller brief are composed,
 * and before spawn admission or durable payload identity is calculated. */
export async function composeStructuredFirstMessage(text: string, worktreeDir: string): Promise<string> {
  if (Buffer.byteLength(text, "utf8") <= MAX_STRUCTURED_TEXT_BYTES) return text;

  const digest = crypto.createHash("sha256").update(text).digest("hex");
  const directory = prepareHandoffDirectory(worktreeDir);
  const file = path.join(directory, `structured-first-message-${digest}.md`);
  let matches = false;
  try {
    const existing = fs.lstatSync(file);
    /* A digest in the name does not prove the file still contains the input.
       Avoid following a replaced symlink and repair modified regular files. */
    matches = existing.isFile() && !existing.isSymbolicLink() && fs.readFileSync(file, "utf8") === text;
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!matches) {
    const temporary = path.join(directory, `.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  const bytes = Buffer.from(text, "utf8");
  let end = Math.min(EXCERPT_BYTES, bytes.byteLength);
  while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `Full structured first message file: ${file}\nRead the full file before working. Head excerpt:\n${bytes.subarray(0, end).toString("utf8")}\n[Excerpt ends; the file contains the full text.]`;
}

/* The handoff lives in an untracked, self-ignored directory of the launch's
   own checkout; the directory name predates the removal of pipelines and is
   kept so earlier handoffs stay where they were. */
const HANDOFF_DIRECTORY = path.join(".artifacts", "pipeline-stage-inputs");

/** Creates `<worktree>/.artifacts/pipeline-stage-inputs/private`, one level at
    a time, refusing any component that is a symlink or not a directory, and
    gives each new level a catch-all ignore file. */
function prepareHandoffDirectory(worktreeDir: string): string {
  const root = path.resolve(worktreeDir);
  const artifactRoot = path.join(root, ".artifacts");
  const directory = path.join(root, HANDOFF_DIRECTORY);
  const privateDirectory = path.join(directory, "private");
  /* These names are inside a repository controlled by the agent being
     launched. Never let mkdir or a later file write follow a repository
     symlink into another path. */
  assertDirectoryOrMissing(artifactRoot);
  assertDirectoryOrMissing(directory);
  assertDirectoryOrMissing(privateDirectory);
  ensureDirectory(artifactRoot);
  ensureDirectory(directory);
  ensureCatchAllIgnore(path.join(directory, ".gitignore"));
  ensureDirectory(privateDirectory);
  ensureCatchAllIgnore(path.join(privateDirectory, ".gitignore"));
  return privateDirectory;
}

function isErrorCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === code;
}

function assertDirectoryOrMissing(directory: string): void {
  try {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`pipeline controller artifact path must be a real directory: ${path.basename(directory)}`);
    }
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return;
    throw error;
  }
}

function ensureDirectory(directory: string): void {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!isErrorCode(error, "EEXIST")) throw error;
  }
  assertDirectoryOrMissing(directory);
}

function ensureCatchAllIgnore(filename: string): void {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const openExisting = () => {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("pipeline controller artifact ignore file must be a regular file with one link");
    return fs.openSync(filename, fs.constants.O_RDWR | fs.constants.O_APPEND | noFollow);
  };
  let descriptor: number;
  try {
    descriptor = openExisting();
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
    try {
      descriptor = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_APPEND | noFollow, 0o600);
    } catch (createError) {
      if (!isErrorCode(createError, "EEXIST")) throw createError;
      descriptor = openExisting();
    }
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("pipeline controller artifact ignore file must be a regular file with one link");
    const contents = fs.readFileSync(descriptor, "utf8");
    const rules = contents.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    if (rules.at(-1) !== "*") fs.writeSync(descriptor, `${contents.length > 0 && !contents.endsWith("\n") ? "\n" : ""}*\n`);
  } finally {
    fs.closeSync(descriptor);
  }
}

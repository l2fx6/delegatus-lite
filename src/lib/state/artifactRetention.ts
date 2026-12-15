import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stateDir } from "@/lib/configDir";
import { assertNotOperatorStateUnderTest, assertStateStartupMutation } from "@/lib/stateOwnership";
import { stateMutationRefusal } from "./stateMutationBarrier";
import { withFileTransactionAsync } from "./fileTransaction";

const exec = promisify(execFile);
const DAY = 86_400_000;
const BUCKETS = ["scratch", "evidence/agents", "evidence"] as const;
const CURSOR = "artifact-retention-cursor.json";
const MAX_ENTRIES = 300_000;
const RUN_BUDGET_MS = 5 * 60_000;

type Item = { directory: string; bytes: number; reason: string };
export type ArtifactRetentionReport = { at: string; retentionDays: number; dryRun: boolean; deleted: Item[]; skipped: Item[]; removedAllocatedBytes: number; availableBytesDelta: number };
type Options = {
  directory: string;
  now?: number;
  retentionDays?: number;
  maxFolders?: number;
  maxEntries?: number;
  dryRun?: boolean;
  /** A filesystem race probe, called before the final age and Git checks. */
  beforeRemove?: (directory: string) => Promise<void>;
};

export function artifactRetentionDays(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.LLV_ARTIFACT_RETENTION_DAYS;
  const days = raw?.trim() ? Number(raw) : 3;
  return Number.isFinite(days) && days > 0 ? days : 3;
}

function contained(root: string, target: string): boolean {
  return target.startsWith(root + path.sep);
}

/** Check every ancestor; a symlinked evidence/agents or scratch is not a root. */
async function physical(root: string, target: string): Promise<void> {
  if (!contained(root, target)) throw new Error("outside-state");
  let current = root;
  for (const segment of path.relative(root, target).split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("linked-or-replaced-directory");
  }
  if (await fs.realpath(target) !== target) throw new Error("linked-or-replaced-directory");
}

async function git(cwd: string, args: string[], deadline: number): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("inspection-deadline");
  try {
    const result = await exec("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      timeout: Math.min(10_000, remaining), maxBuffer: 1_048_576,
    });
    return result.stdout;
  } catch { throw new Error("git-proof-unavailable"); }
}

type Tree = { newest: number; bytes: number; checkouts: string[] };
async function inspect(root: string, candidate: string, deadline: number, cutoff: number, maxEntries = MAX_ENTRIES): Promise<Tree> {
  const tree: Tree = { newest: 0, bytes: 0, checkouts: [] };
  let visited = 0;
  let newestDirectory = 0;
  const allocated = new Set<string>();
  async function visit(directory: string): Promise<void> {
    await physical(root, directory);
    const original = await fs.lstat(directory);
    newestDirectory = Math.max(newestDirectory, original.mtimeMs, original.ctimeMs);
    if (directory === candidate) { tree.bytes += original.blocks * 512; allocated.add(`${original.dev}:${original.ino}`); }
    const entries = await fs.opendir(directory);
    try {
      for await (const entry of entries) {
        if (++visited > maxEntries || Date.now() >= deadline) throw new Error("inspection-budget");
        const file = path.join(directory, entry.name);
        const stat = await fs.lstat(file);
        const inode = `${stat.dev}:${stat.ino}`;
        if (!allocated.has(inode)) { tree.bytes += stat.blocks * 512; allocated.add(inode); }
        if (entry.name === ".git") {
          if (stat.isSymbolicLink()) throw new Error("linked-git-metadata");
          tree.checkouts.push(directory);
        }
        // A link is only an entry in this tree, never its target.
        if (stat.isSymbolicLink()) {
          tree.newest = Math.max(tree.newest, stat.mtimeMs, stat.ctimeMs);
          if (tree.newest >= cutoff) throw new Error("recent-file");
          continue;
        }
        if (stat.isDirectory()) await visit(file);
        else if (stat.isFile()) {
          tree.newest = Math.max(tree.newest, stat.mtimeMs, stat.ctimeMs);
          if (tree.newest >= cutoff) throw new Error("recent-file");
        } else throw new Error("special-file");
      }
    } finally { await entries.close().catch(() => undefined); }
    await physical(root, directory);
    const final = await fs.lstat(directory);
    if (original.ino !== final.ino || original.dev !== final.dev || original.mtimeMs !== final.mtimeMs || original.ctimeMs !== final.ctimeMs)
      throw new Error("tree-changed");
  }
  await visit(candidate);
  // Empty directories and trees containing only links still have an age.
  if (!tree.newest) tree.newest = newestDirectory;
  tree.checkouts.sort();
  return tree;
}

/** Return the owning common Git directory only for a reciprocal registration. */
async function checkoutProof(root: string, candidate: string, checkout: string, deadline: number): Promise<string | null> {
  await physical(root, checkout);
  if ((await git(checkout, ["status", "--porcelain=v1", "--untracked-files=all"], deadline)).trim())
    throw new Error("uncommitted-or-untracked");
  const head = (await git(checkout, ["rev-parse", "HEAD"], deadline)).trim();
  const remote = await git(checkout, ["ls-remote", "--heads", "--tags", "origin"], deadline);
  const publishedRefs = remote.trim().split("\n").map(line => line.split(/\s+/))
    .filter(([sha, ref]) => /^[a-f0-9]{40,64}$/.test(sha) && ref?.startsWith("refs/"));
  const publishedTips = [...new Set(publishedRefs.map(([sha]) => sha))];
  let pushed = false;
  for (const [sha, ref] of publishedRefs) {
    if (!ref.startsWith("refs/heads/")) continue;
    try { await git(checkout, ["merge-base", "--is-ancestor", head, sha], deadline); pushed = true; break; }
    catch { /* Missing remote objects or a non-ancestor cannot prove preservation. */ }
  }
  if (!pushed) throw new Error("unpushed-or-unverifiable-head");
  await physical(root, checkout);
  const marker = path.join(checkout, ".git");
  const stat = await fs.lstat(marker);
  if (stat.isDirectory()) {
    // Removing a full clone also removes every local ref, reflog and object.
    // Explicit fsck roots are current origin branches/tags, not local refs or
    // index: unpublished branches, reflog-only commits and loose recovery
    // objects must all keep the clone. Any incomplete proof also retains it.
    if ((await git(checkout, ["for-each-ref", "--format=%(refname)", "refs/stash"], deadline)).trim())
      throw new Error("local-stash");
    if ((await git(checkout, ["fsck", "--full", "--unreachable", "--no-reflogs", "--no-cache", ...publishedTips], deadline)).trim())
      throw new Error("unpublished-local-git-data");
    // A clone's metadata may back other worktrees. Removing that clone must
    // not orphan a checkout in another deletion unit or outside state.
    const registrations = await git(checkout, ["worktree", "list", "--porcelain"], deadline);
    for (const line of registrations.split("\n")) {
      if (line.startsWith("worktree ")) {
        const location = line.slice(9);
        if (location !== candidate && !contained(candidate, location)) throw new Error("external-worktree-dependency");
      }
    }
    return null;
  }
  if (!stat.isFile() || stat.size > 8192) throw new Error("invalid-git-metadata");
  const text = (await fs.readFile(marker, "utf8")).trim();
  if (!text.startsWith("gitdir: ")) throw new Error("invalid-git-metadata");
  const metadata = path.resolve(checkout, text.slice(8));
  const backlink = (await fs.readFile(path.join(metadata, "gitdir"), "utf8")).trim();
  if (path.resolve(metadata, backlink) !== marker) throw new Error("unregistered-worktree");
  return path.resolve(metadata, (await fs.readFile(path.join(metadata, "commondir"), "utf8")).trim());
}

/** Markers protect the whole deletion unit, including all of its children. */
async function protection(root: string, candidate: string): Promise<void> {
  await physical(root, candidate);
  const marker = await fs.lstat(path.join(candidate, ".delegatus-keep")).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (marker) throw new Error(marker.isFile() ? "keep-marker" : "unsafe-keep-marker");
}

async function writeJson(file: string, value: unknown): Promise<void> {
  const temporary = file + ".next";
  // A crash may leave this name behind; unlink the entry, never its target.
  await fs.unlink(temporary).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  await fs.writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  await fs.rename(temporary, file);
}

async function sweep(options: Options, root: string): Promise<ArtifactRetentionReport> {
  const now = options.now ?? Date.now();
  const days = options.retentionDays ?? artifactRetentionDays();
  if (!Number.isFinite(days) || days <= 0) throw new Error("invalid-retention-days");
  const cutoff = now - days * DAY;
  const entryLimit = Number.isSafeInteger(options.maxEntries) && options.maxEntries! > 0 ? Math.min(MAX_ENTRIES, options.maxEntries!) : MAX_ENTRIES;
  const deadline = Date.now() + RUN_BUDGET_MS;
  const space = await fs.statfs(root);
  const report: ArtifactRetentionReport = { at: new Date(now).toISOString(), retentionDays: days, dryRun: options.dryRun ?? false, deleted: [], skipped: [], removedAllocatedBytes: 0, availableBytesDelta: 0 };
  let after = "";
  try {
    const file = await fs.open(path.join(root, CURSOR), constants.O_RDONLY | constants.O_NOFOLLOW);
    let text: string;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 8192) throw new Error("invalid-cursor");
      const buffer = Buffer.alloc(8192);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally { await file.close(); }
    const cursor = JSON.parse(text);
    if (cursor.version === 1 && typeof cursor.after === "string" && cursor.after.length <= 4096) after = cursor.after;
  } catch { /* A missing or corrupt cursor restarts the finite pass. */ }
  const limit = Number.isSafeInteger(options.maxFolders) && options.maxFolders! > 0 ? Math.min(128, options.maxFolders!) : 32;
  const following: string[] = [], wrapped: string[] = [];
  const select = (relative: string) => {
    const selected = relative > after ? following : wrapped;
    selected.push(relative);
    selected.sort();
    if (selected.length > limit) selected.pop();
  };
  for (const bucket of BUCKETS) {
    const parent = path.join(root, bucket);
    try {
      await physical(root, parent);
      const entries = await fs.opendir(parent);
      for await (const entry of entries) {
        if (Date.now() >= deadline) throw new Error("discovery-deadline");
        if (bucket === "evidence" && entry.name === "agents") continue;
        if (entry.isDirectory() && !entry.isSymbolicLink()) select(`${bucket}/${entry.name}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        report.skipped.push({ directory: bucket, bytes: 0, reason: "unsafe-or-unreadable-root" });
    }
  }
  const ordered = [...following, ...wrapped];
  for (const relative of ordered.slice(0, limit)) {
    if (Date.now() >= deadline) break;
    const candidate = path.join(root, relative);
    let bytes = 0;
    try {
      await protection(root, candidate);
      const identity = await fs.lstat(candidate);
      let tree = await inspect(root, candidate, deadline, cutoff, entryLimit);
      bytes = tree.bytes;
      if (tree.newest >= cutoff) throw new Error("recent-file");
      for (const checkout of tree.checkouts) await checkoutProof(root, candidate, checkout, deadline);
      await options.beforeRemove?.(candidate);
      // All I/O and Git observation above may have yielded to a writer.
      await protection(root, candidate);
      tree = await inspect(root, candidate, deadline, cutoff, entryLimit);
      const linked: Array<{ checkout: string; common: string }> = [];
      for (const checkout of tree.checkouts) {
        const common = await checkoutProof(root, candidate, checkout, deadline);
        if (common) linked.push({ checkout, common });
      }
      await protection(root, candidate);
      const final = await fs.lstat(candidate);
      if (identity.ino !== final.ino || identity.dev !== final.dev) throw new Error("tree-replaced");
      // Re-read freshness after the final asynchronous Git proof as well.
      tree = await inspect(root, candidate, deadline, cutoff, entryLimit);
      if (tree.newest >= cutoff) throw new Error("recent-file");
      bytes = tree.bytes;
      linked.sort((a, b) => b.checkout.length - a.checkout.length);
      for (const { checkout, common } of options.dryRun ? [] : linked) {
        await protection(root, candidate);
        await checkoutProof(root, candidate, checkout, deadline);
        const currentTree = await inspect(root, candidate, deadline, cutoff, entryLimit);
        if (currentTree.newest >= cutoff) throw new Error("recent-file");
        await physical(root, checkout);
        await git(root, ["--git-dir", common, "worktree", "remove", "--force", checkout], deadline);
        console.log(`[artifact retention] removed worktree ${path.relative(root, checkout)}`);
      }
      if (options.dryRun || !linked.some(item => item.checkout === candidate)) {
        await protection(root, candidate);
        if (!options.dryRun) await fs.rm(candidate, { recursive: true });
      }
      report.deleted.push({ directory: relative, bytes, reason: "expired" });
      report.removedAllocatedBytes += bytes;
      console.log(`[artifact retention] ${options.dryRun ? "would delete" : "deleted"} ${relative}; ${bytes} allocated bytes`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "inspection-failed";
      report.skipped.push({ directory: relative, bytes, reason });
      if (reason !== "recent-file") console.warn(`[artifact retention] skipped ${relative}: ${reason}`);
    }
    // Fairness is persisted, including refused trees, and survives restarts.
    await writeJson(path.join(root, CURSOR), { version: 1, after: relative });
  }
  const finalSpace = await fs.statfs(root);
  report.availableBytesDelta = finalSpace.bavail * finalSpace.bsize - space.bavail * space.bsize;
  await writeJson(path.join(root, "artifact-retention-report.json"), report);
  console.log(`[artifact retention] ${report.deleted.length} expired folders; ${report.removedAllocatedBytes} allocated bytes; ${report.availableBytesDelta} net available bytes`);
  return report;
}

/** Called only by the serving Viewer's periodic sweep; no registry or agent calls. */
export async function sweepStateArtifacts(options: Options): Promise<ArtifactRetentionReport> {
  const root = await fs.realpath(options.directory);
  assertNotOperatorStateUnderTest(root, "artifact retention");
  assertStateStartupMutation(root, "artifact retention");
  if (stateMutationRefusal(root)) throw new Error("state-mutation-refused");
  return withFileTransactionAsync(path.join(root, "artifact-retention"), "artifact.retention", () => sweep(options, root));
}

export async function runArtifactRetention(dryRun = false): Promise<ArtifactRetentionReport> {
  return sweepStateArtifacts({ directory: stateDir(), dryRun });
}

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { artifactRetentionDays, sweepStateArtifacts } from "./artifactRetention";

const DAY = 86_400_000;
const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-retention-")); roots.push(root);
  const state = path.join(root, "state"); fs.mkdirSync(state);
  // utimes cannot backdate ctime. Freeze a per-fixture clock beyond its
  // observed kernel creation time, so eligible-old tests really delete.
  const now = Math.ceil(fs.lstatSync(state).ctimeMs) + 8 * DAY;
  return { root, state, now,
    folder: (name: string, age = 4) => folder(state, name, age, now),
    age: (directory: string, days = 4) => ageTree(directory, days, now),
    sweep: (extra = {}) => sweepStateArtifacts({ directory: state, now, ...extra }),
  };
}
function folder(root: string, name: string, age: number, now: number) {
  const directory = path.join(root, name); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "data"), "fixed payload\n"); ageTree(directory, age, now); return directory;
}
function ageTree(directory: string, days: number, now: number) {
  const time = new Date(now - days * DAY);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) { fs.lutimesSync(file, time, time); continue; }
    if (entry.isDirectory()) ageTree(file, days, now);
    fs.utimesSync(file, time, time);
  }
  fs.utimesSync(directory, time, time);
}
const exists = (p: string) => fs.existsSync(p);
function git(directory: string, ...args: string[]) {
  return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", env: {
    ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: ["noreply", "example.invalid"].join("@"),
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: ["noreply", "example.invalid"].join("@"),
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function repository(root: string) {
  const remote = path.join(root, "remote.git"); fs.mkdirSync(remote); git(remote, "init", "--bare", "--initial-branch=main");
  const repo = path.join(root, "repo"); fs.mkdirSync(repo); git(repo, "init", "--initial-branch=main");
  fs.writeFileSync(path.join(repo, "tracked"), "original\n"); git(repo, "add", "tracked"); git(repo, "commit", "-m", "Fixture baseline");
  git(repo, "remote", "add", "origin", remote); git(repo, "push", "-u", "origin", "main");
  return { repo, remote };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test("retention defaults to three days, accepts configuration and refuses invalid durations", () => {
  expect(artifactRetentionDays({})).toBe(3);
  expect(artifactRetentionDays({ LLV_ARTIFACT_RETENTION_DAYS: "7" })).toBe(7);
  for (const value of ["0", "-1", "NaN", "Infinity", " "]) expect(artifactRetentionDays({ LLV_ARTIFACT_RETENTION_DAYS: value })).toBe(3);
});

test("old agent evidence, pipeline evidence and scratch expire; recent and mixed-age trees stay", async () => {
  const f = fixture();
  const old = [f.folder("evidence/agents/old"), f.folder("evidence/pipeline-old"), f.folder("scratch/old")];
  const recent = f.folder("evidence/agents/recent", 1);
  const mixed = f.folder("scratch/mixed"); fs.writeFileSync(path.join(mixed, "recent"), "new");
  fs.utimesSync(path.join(mixed, "recent"), new Date(f.now), new Date(f.now));
  const report = await f.sweep();
  expect(old.map(exists)).toEqual([false, false, false]); expect(exists(recent)).toBeTrue(); expect(exists(mixed)).toBeTrue();
  expect(report.deleted.map(x => x.directory)).toEqual(["evidence/agents/old", "evidence/pipeline-old", "scratch/old"]);
  expect(report.removedAllocatedBytes).toBeGreaterThan(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "artifact-retention-report.json"), "utf8"))).toEqual(report);
});

test("the exact three-day boundary stays and a configurable longer retention keeps old files", async () => {
  const f = fixture(), boundary = f.folder("scratch/boundary", 3), older = f.folder("scratch/older", 4);
  await f.sweep({ retentionDays: 5 }); expect(exists(older)).toBeTrue();
  await f.sweep(); expect(exists(boundary)).toBeTrue(); expect(exists(older)).toBeFalse();
});

test.each(["scratch/marked", "evidence/agents/marked", "evidence/marked"])("a top-level keep marker protects %s until removed", async relative => {
  const f = fixture(), candidate = f.folder(relative);
  fs.writeFileSync(path.join(candidate, ".delegatus-keep"), "Keep until the outcome is committed or dropped.\n"); f.age(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue();
  expect(report.skipped).toContainEqual({ directory: relative, bytes: 0, reason: "keep-marker" });
  fs.unlinkSync(path.join(candidate, ".delegatus-keep")); await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test("symlink contents, symlink candidates and symlink buckets never reach an outside target", async () => {
  const f = fixture(), outside = folder(f.root, "outside", 4, f.now);
  const old = f.folder("scratch/old"); fs.symlinkSync(outside, path.join(old, "link")); f.age(old);
  fs.symlinkSync(outside, path.join(f.state, "scratch", "linked-candidate"));
  fs.mkdirSync(path.join(f.state, "evidence")); fs.symlinkSync(outside, path.join(f.state, "evidence", "agents"));
  const report = await f.sweep();
  expect(exists(old)).toBeFalse(); expect(fs.readFileSync(path.join(outside, "data"), "utf8")).toBe("fixed payload\n");
  expect(fs.lstatSync(path.join(f.state, "scratch", "linked-candidate")).isSymbolicLink()).toBeTrue();
  expect(report.skipped.some(x => x.reason === "unsafe-or-unreadable-root")).toBeTrue();
});

test("a linked marker is retained without reading its target", async () => {
  const f = fixture(), candidate = f.folder("scratch/marked"), outside = path.join(f.root, "outside");
  fs.writeFileSync(outside, "outside"); fs.symlinkSync(outside, path.join(candidate, ".delegatus-keep"));
  const report = await f.sweep(); expect(report.skipped[0]?.reason).toBe("unsafe-keep-marker"); expect(exists(outside)).toBeTrue();
});

test("a clean pushed worktree is removed with its registration; an outside worktree stays", async () => {
  const f = fixture(), { repo } = repository(f.root);
  const old = path.join(f.state, "scratch/old"), outside = path.join(f.root, "outside"); fs.mkdirSync(old, { recursive: true });
  git(repo, "worktree", "add", "--detach", path.join(old, "checkout")); git(repo, "worktree", "add", "--detach", outside); f.age(old);
  const report = await f.sweep(); expect(report.deleted).toHaveLength(1); expect(exists(old)).toBeFalse();
  const registrations = git(repo, "worktree", "list", "--porcelain");
  expect(registrations).not.toContain(path.join(old, "checkout")); expect(registrations).toContain(outside); expect(exists(outside)).toBeTrue();
});

test.each(["tracked", "untracked", "unpushed", "missing-origin"])("a checkout with %s work holds its whole folder", async kind => {
  const f = fixture(), { repo } = repository(f.root), candidate = path.join(f.state, "scratch/held"); fs.mkdirSync(candidate, { recursive: true });
  const checkout = path.join(candidate, "checkout"); git(repo, "worktree", "add", "--detach", checkout);
  if (kind === "tracked") fs.writeFileSync(path.join(checkout, "tracked"), "edited");
  if (kind === "untracked") fs.writeFileSync(path.join(checkout, "new"), "untracked");
  if (kind === "unpushed") { fs.writeFileSync(path.join(checkout, "tracked"), "new commit"); git(checkout, "add", "."); git(checkout, "commit", "-m", "Fixture unpushed"); }
  if (kind === "missing-origin") git(repo, "remote", "remove", "origin");
  f.age(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue(); expect(report.deleted).toHaveLength(0);
  expect(report.skipped[0]?.reason).toBe(kind === "unpushed" ? "unpushed-or-unverifiable-head" : kind === "missing-origin" ? "git-proof-unavailable" : "uncommitted-or-untracked");
});

test("a standalone checkout also requires a clean pushed HEAD", async () => {
  const f = fixture(), { remote } = repository(f.root); const candidate = path.join(f.state, "scratch/clone");
  fs.mkdirSync(path.dirname(candidate)); git(f.root, "clone", remote, candidate); f.age(candidate);
  await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test.each(["recent", "marker", "dirty", "replace"])("recheck after an awaited observation catches %s changes", async kind => {
  const f = fixture(), candidate = f.folder("scratch/race");
  let checkout: string | undefined;
  if (kind === "dirty") { const { repo } = repository(f.root); checkout = path.join(candidate, "checkout"); git(repo, "worktree", "add", "--detach", checkout); f.age(candidate); }
  const report = await f.sweep({ beforeRemove: async () => {
    if (kind === "recent") { fs.writeFileSync(path.join(candidate, "new"), "recent"); fs.utimesSync(path.join(candidate, "new"), new Date(f.now), new Date(f.now)); }
    if (kind === "marker") fs.writeFileSync(path.join(candidate, ".delegatus-keep"), "hold");
    if (kind === "dirty") { fs.writeFileSync(path.join(checkout!, "tracked"), "edited"); f.age(candidate); }
    if (kind === "replace") { fs.renameSync(candidate, candidate + "-saved"); const outside = folder(f.root, "outside", 4, f.now); fs.symlinkSync(outside, candidate); }
  } });
  expect(exists(candidate)).toBeTrue(); expect(report.deleted).toHaveLength(0);
});

test("dry-run reports an expired worktree without deleting it or changing registration", async () => {
  const f = fixture(), { repo } = repository(f.root), candidate = path.join(f.state, "scratch/old"); fs.mkdirSync(candidate, { recursive: true });
  git(repo, "worktree", "add", "--detach", path.join(candidate, "checkout")); f.age(candidate);
  const before = git(repo, "worktree", "list", "--porcelain");
  const report = await f.sweep({ dryRun: true }); expect(report.dryRun).toBeTrue(); expect(report.deleted).toHaveLength(1);
  expect(exists(candidate)).toBeTrue(); expect(git(repo, "worktree", "list", "--porcelain")).toBe(before);
});

test("the bounded cursor passes writer output through the reader after real process restarts", async () => {
  const f = fixture(); f.folder("scratch/a"); f.folder("scratch/b");
  const modulePath = path.join(import.meta.dir, "artifactRetention.ts");
  const program = `import { sweepStateArtifacts } from ${JSON.stringify(modulePath)}; await sweepStateArtifacts({directory: process.argv[1], now: ${f.now}, maxFolders: 1});`;
  for (const expected of ["scratch/a", "scratch/b"]) {
    const child = Bun.spawn([process.execPath, "-e", program, f.state], { env: { ...process.env, LLV_STATE_OWNER: undefined }, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(stderr).toBe(""); expect(code).toBe(0);
    const cursor = JSON.parse(fs.readFileSync(path.join(f.state, "artifact-retention-cursor.json"), "utf8"));
    expect(cursor).toEqual({ version: 1, after: expected });
  }
  expect(exists(path.join(f.state, "scratch/a"))).toBeFalse(); expect(exists(path.join(f.state, "scratch/b"))).toBeFalse();
});

test("a malformed persisted cursor recovers without losing a folder", async () => {
  const f = fixture(), candidate = f.folder("scratch/old");
  fs.writeFileSync(path.join(f.state, "artifact-retention-cursor.json"), '{"version":1,"after":[]}');
  await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test("a registered worktree at the deletion root is recorded as removed", async () => {
  const f = fixture(), { repo } = repository(f.root), candidate = path.join(f.state, "scratch/checkout");
  fs.mkdirSync(path.dirname(candidate)); git(repo, "worktree", "add", "--detach", candidate); f.age(candidate);
  const report = await f.sweep(); expect(report.deleted.map(x => x.directory)).toEqual(["scratch/checkout"]);
  expect(report.skipped).toHaveLength(0); expect(exists(candidate)).toBeFalse();
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(candidate);
});

test("a standalone clone backing an outside worktree is retained", async () => {
  const f = fixture(), { remote } = repository(f.root), candidate = path.join(f.state, "scratch/clone");
  fs.mkdirSync(path.dirname(candidate)); git(f.root, "clone", remote, candidate);
  const outside = path.join(f.root, "dependent"); git(candidate, "worktree", "add", "--detach", outside); f.age(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue(); expect(report.skipped[0]?.reason).toBe("external-worktree-dependency");
  expect(git(outside, "rev-parse", "HEAD")).toBe(git(candidate, "rev-parse", "HEAD"));
});

test("an inspection budget and its fairness cursor recover across real process restarts", async () => {
  const f = fixture(), held = f.folder("scratch/a-held"); f.folder("scratch/b-small");
  fs.writeFileSync(path.join(held, "second"), "fixed"); f.age(held);
  const modulePath = path.join(import.meta.dir, "artifactRetention.ts");
  const program = `import { sweepStateArtifacts } from ${JSON.stringify(modulePath)}; await sweepStateArtifacts({directory: process.argv[1], now: ${f.now}, maxFolders: 1, maxEntries: 1});`;
  for (const expected of ["scratch/a-held", "scratch/b-small", "scratch/a-held"]) {
    const child = Bun.spawn([process.execPath, "-e", program, f.state], { env: { ...process.env, LLV_STATE_OWNER: undefined }, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(0);
    const report = JSON.parse(fs.readFileSync(path.join(f.state, "artifact-retention-report.json"), "utf8"));
    expect(JSON.parse(fs.readFileSync(path.join(f.state, "artifact-retention-cursor.json"), "utf8"))).toEqual({ version: 1, after: expected });
    if (expected === "scratch/a-held") { expect(report.skipped[0]?.reason).toBe("inspection-budget"); expect(stderr).toContain("inspection-budget"); }
    else { expect(report.deleted[0]?.directory).toBe(expected); expect(stderr).toBe(""); }
  }
  expect(exists(held)).toBeTrue(); expect(exists(path.join(f.state, "scratch/b-small"))).toBeFalse();
});

test("linked cursor and interrupted-write entries cannot overwrite outside data", async () => {
  const f = fixture(), candidate = f.folder("scratch/old"), outside = path.join(f.root, "outside");
  fs.writeFileSync(outside, "outside payload");
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-cursor.json"));
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-cursor.json.next"));
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-report.json.next"));
  await f.sweep(); expect(exists(candidate)).toBeFalse(); expect(fs.readFileSync(outside, "utf8")).toBe("outside payload");
});

test("a new symlink is recent without inspecting its target", async () => {
  const f = fixture(), candidate = f.folder("scratch/linked"), outside = folder(f.root, "outside", 4, f.now);
  const link = path.join(candidate, "link"); fs.symlinkSync(outside, link); fs.lutimesSync(link, new Date(f.now), new Date(f.now));
  await f.sweep(); expect(exists(candidate)).toBeTrue();
  fs.lutimesSync(link, new Date(f.now - 4 * DAY), new Date(f.now - 4 * DAY));
  fs.utimesSync(path.join(outside, "data"), new Date(f.now), new Date(f.now));
  await f.sweep(); expect(exists(candidate)).toBeFalse(); expect(exists(outside)).toBeTrue();
});

test("a newly archived old commit stays fresh by ctime, then expires after the injected retention", async () => {
  const f = fixture(), { repo } = repository(f.root), unit = path.join(f.state, "scratch/export");
  const extracted = path.join(unit, "tmp/review/head"); fs.mkdirSync(extracted, { recursive: true });
  const archive = path.join(f.root, "export.tar");
  git(repo, "archive", "--format=tar", "--output", archive, "HEAD");
  execFileSync("tar", ["-xf", archive, "-C", extracted]);
  const stat = fs.lstatSync(path.join(extracted, "tracked"));
  expect(stat.mtimeMs).toBe(Date.parse("2026-12-01T00:00:00Z"));
  expect(stat.ctimeMs).toBeGreaterThan(stat.mtimeMs);
  const observed = Math.ceil(stat.ctimeMs) + 1;
  const fresh = await f.sweep({ now: observed });
  expect(exists(extracted)).toBeTrue(); expect(fresh.skipped[0]?.reason).toBe("recent-file");
  const old = await f.sweep({ now: observed + 4 * DAY });
  expect(old.deleted.map(x => x.directory)).toEqual(["scratch/export"]); expect(exists(unit)).toBeFalse();
});

test.each(["file", "symlink", "empty-directory"])("restored old mtimes cannot hide fresh %s ctime", async kind => {
  const f = fixture(), unit = path.join(f.state, "scratch/restored"); fs.mkdirSync(unit, { recursive: true });
  const entry = kind === "empty-directory" ? unit : path.join(unit, "entry");
  const outside = path.join(f.root, "outside"); fs.writeFileSync(outside, "outside");
  if (kind === "file") fs.copyFileSync(outside, entry);
  if (kind === "symlink") fs.symlinkSync(outside, entry);
  const old = new Date("2001-01-01T00:00:00Z");
  if (kind === "symlink") fs.lutimesSync(entry, old, old); else fs.utimesSync(entry, old, old);
  const stat = fs.lstatSync(entry), observed = Math.ceil(stat.ctimeMs) + 1;
  expect(stat.mtimeMs).toBeLessThan(stat.ctimeMs);
  await f.sweep({ now: observed }); expect(exists(unit)).toBeTrue();
  await f.sweep({ now: observed + 4 * DAY }); expect(exists(unit)).toBeFalse(); expect(exists(outside)).toBeTrue();
});

test.each(["local-branch", "stash", "reflog-only", "loose-objects", "branch-and-stash", "unpublished-tag"])("a full clone preserves unpublished %s data with a clean pushed HEAD", async kind => {
  const f = fixture(), { remote } = repository(f.root), unit = path.join(f.state, "scratch/clone");
  fs.mkdirSync(path.dirname(unit)); git(f.root, "clone", remote, unit);
  let unpublished = "";
  if (kind !== "stash" && kind !== "unpublished-tag") {
    git(unit, "switch", "-c", "work"); fs.writeFileSync(path.join(unit, "tracked"), "unpublished\n");
    git(unit, "commit", "-am", "Fixture local outcome"); unpublished = git(unit, "rev-parse", "HEAD"); git(unit, "switch", "main");
    if (kind === "reflog-only" || kind === "loose-objects") git(unit, "branch", "-D", "work");
    if (kind === "loose-objects") git(unit, "reflog", "expire", "--expire=now", "--all");
  }
  if (kind === "stash" || kind === "branch-and-stash") {
    fs.writeFileSync(path.join(unit, "tracked"), "stashed outcome\n"); git(unit, "stash", "push", "-m", "Fixture stashed outcome");
  }
  if (kind === "unpublished-tag") git(unit, "tag", "-a", "local-outcome", "-m", "Fixture unpublished annotation");
  expect(git(unit, "status", "--porcelain")).toBe("");
  expect(git(unit, "rev-parse", "HEAD")).toBe(git(unit, "rev-parse", "origin/main"));
  if (kind === "reflog-only") expect(git(unit, "rev-list", "--reflog", "--not", "main")).toContain(unpublished);
  f.age(unit);
  const report = await f.sweep();
  expect(exists(unit)).toBeTrue(); expect(report.deleted).toHaveLength(0);
  expect(report.skipped[0]?.reason).toBe(kind === "stash" || kind === "branch-and-stash" ? "local-stash" : "unpublished-local-git-data");
  if (unpublished) expect(git(unit, "cat-file", "-t", unpublished)).toBe("commit");
  if (kind === "stash" || kind === "branch-and-stash") expect(git(unit, "stash", "show", "-p")).toContain("stashed outcome");
});

test("a fully published multi-branch clone without a stash remains deletable", async () => {
  const f = fixture(), { remote } = repository(f.root), unit = path.join(f.state, "scratch/published");
  fs.mkdirSync(path.dirname(unit)); git(f.root, "clone", remote, unit);
  git(unit, "switch", "-c", "work"); fs.writeFileSync(path.join(unit, "tracked"), "published\n");
  git(unit, "commit", "-am", "Fixture published outcome"); git(unit, "push", "origin", "work"); git(unit, "switch", "main");
  git(unit, "tag", "-a", "published-outcome", "-m", "Fixture published annotation");
  git(unit, "push", "origin", "refs/tags/published-outcome");
  expect(git(unit, "for-each-ref", "--format=%(refname)", "refs/stash")).toBe("");
  f.age(unit);
  const report = await f.sweep(); expect(exists(unit)).toBeFalse(); expect(report.deleted.map(x => x.directory)).toEqual(["scratch/published"]);
});

test("an unavailable origin object leaves the full clone intact", async () => {
  const f = fixture(), { repo, remote } = repository(f.root), unit = path.join(f.state, "scratch/uncertain");
  fs.mkdirSync(path.dirname(unit)); git(f.root, "clone", remote, unit);
  git(repo, "switch", "-c", "remote-new"); fs.writeFileSync(path.join(repo, "tracked"), "new remote object\n");
  git(repo, "commit", "-am", "Fixture remote outcome"); git(repo, "push", "origin", "remote-new"); f.age(unit);
  const report = await f.sweep(); expect(exists(unit)).toBeTrue(); expect(report.skipped[0]?.reason).toBe("git-proof-unavailable");
});

test.each(["local-branch", "stash", "reflog-only"])("a full clone rechecks %s data created during an awaited observation", async kind => {
  const f = fixture(), { remote } = repository(f.root), unit = path.join(f.state, "scratch/racing-clone");
  fs.mkdirSync(path.dirname(unit)); git(f.root, "clone", remote, unit); f.age(unit);
  const report = await f.sweep({ beforeRemove: async () => {
    fs.writeFileSync(path.join(unit, "tracked"), "late local outcome\n");
    if (kind === "stash") git(unit, "stash", "push", "-m", "Fixture late stash");
    else {
      git(unit, "switch", "-c", "work"); git(unit, "commit", "-am", "Fixture late local outcome"); git(unit, "switch", "main");
      if (kind === "reflog-only") git(unit, "branch", "-D", "work");
    }
    f.age(unit);
  } });
  expect(exists(unit)).toBeTrue(); expect(report.deleted).toHaveLength(0);
  expect(report.skipped[0]?.reason).toBe(kind === "stash" ? "local-stash" : "unpublished-local-git-data");
});

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { artifactRetentionDays, sweepStateArtifacts } from "./artifactRetention";

const NOW = Date.parse("2026-12-14T12:00:00Z"), DAY = 86_400_000;
const roots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-retention-")); roots.push(root);
  const state = path.join(root, "state"); fs.mkdirSync(state);
  return { root, state, sweep: (extra = {}) => sweepStateArtifacts({ directory: state, now: NOW, ...extra }) };
}
function folder(root: string, name: string, age = 4) {
  const directory = path.join(root, name); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "data"), "fixed payload\n"); ageTree(directory, age); return directory;
}
function ageTree(directory: string, days = 4) {
  const time = new Date(NOW - days * DAY);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) { fs.lutimesSync(file, time, time); continue; }
    if (entry.isDirectory()) ageTree(file, days);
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
  const old = [folder(f.state, "evidence/agents/old"), folder(f.state, "evidence/pipeline-old"), folder(f.state, "scratch/old")];
  const recent = folder(f.state, "evidence/agents/recent", 1);
  const mixed = folder(f.state, "scratch/mixed"); fs.writeFileSync(path.join(mixed, "recent"), "new");
  fs.utimesSync(path.join(mixed, "recent"), new Date(NOW), new Date(NOW));
  const report = await f.sweep();
  expect(old.map(exists)).toEqual([false, false, false]); expect(exists(recent)).toBeTrue(); expect(exists(mixed)).toBeTrue();
  expect(report.deleted.map(x => x.directory)).toEqual(["evidence/agents/old", "evidence/pipeline-old", "scratch/old"]);
  expect(report.removedAllocatedBytes).toBeGreaterThan(0);
  expect(JSON.parse(fs.readFileSync(path.join(f.state, "artifact-retention-report.json"), "utf8"))).toEqual(report);
});

test("the exact three-day boundary stays and a configurable longer retention keeps old files", async () => {
  const f = fixture(), boundary = folder(f.state, "scratch/boundary", 3), older = folder(f.state, "scratch/older", 4);
  await f.sweep({ retentionDays: 5 }); expect(exists(older)).toBeTrue();
  await f.sweep(); expect(exists(boundary)).toBeTrue(); expect(exists(older)).toBeFalse();
});

test.each(["scratch/marked", "evidence/agents/marked", "evidence/marked"])("a top-level keep marker protects %s until removed", async relative => {
  const f = fixture(), candidate = folder(f.state, relative);
  fs.writeFileSync(path.join(candidate, ".delegatus-keep"), "Keep until the outcome is committed or dropped.\n"); ageTree(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue();
  expect(report.skipped).toContainEqual({ directory: relative, bytes: 0, reason: "keep-marker" });
  fs.unlinkSync(path.join(candidate, ".delegatus-keep")); await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test("symlink contents, symlink candidates and symlink buckets never reach an outside target", async () => {
  const f = fixture(), outside = folder(f.root, "outside");
  const old = folder(f.state, "scratch/old"); fs.symlinkSync(outside, path.join(old, "link")); ageTree(old);
  fs.symlinkSync(outside, path.join(f.state, "scratch", "linked-candidate"));
  fs.mkdirSync(path.join(f.state, "evidence")); fs.symlinkSync(outside, path.join(f.state, "evidence", "agents"));
  const report = await f.sweep();
  expect(exists(old)).toBeFalse(); expect(fs.readFileSync(path.join(outside, "data"), "utf8")).toBe("fixed payload\n");
  expect(fs.lstatSync(path.join(f.state, "scratch", "linked-candidate")).isSymbolicLink()).toBeTrue();
  expect(report.skipped.some(x => x.reason === "unsafe-or-unreadable-root")).toBeTrue();
});

test("a linked marker is retained without reading its target", async () => {
  const f = fixture(), candidate = folder(f.state, "scratch/marked"), outside = path.join(f.root, "outside");
  fs.writeFileSync(outside, "outside"); fs.symlinkSync(outside, path.join(candidate, ".delegatus-keep"));
  const report = await f.sweep(); expect(report.skipped[0]?.reason).toBe("unsafe-keep-marker"); expect(exists(outside)).toBeTrue();
});

test("a clean pushed worktree is removed with its registration; an outside worktree stays", async () => {
  const f = fixture(), { repo } = repository(f.root);
  const old = path.join(f.state, "scratch/old"), outside = path.join(f.root, "outside"); fs.mkdirSync(old, { recursive: true });
  git(repo, "worktree", "add", "--detach", path.join(old, "checkout")); git(repo, "worktree", "add", "--detach", outside); ageTree(old);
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
  ageTree(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue(); expect(report.deleted).toHaveLength(0);
  expect(report.skipped[0]?.reason).toBe(kind === "unpushed" ? "unpushed-or-unverifiable-head" : kind === "missing-origin" ? "git-proof-unavailable" : "uncommitted-or-untracked");
});

test("a standalone checkout also requires a clean pushed HEAD", async () => {
  const f = fixture(), { remote } = repository(f.root); const candidate = path.join(f.state, "scratch/clone");
  fs.mkdirSync(path.dirname(candidate)); git(f.root, "clone", remote, candidate); ageTree(candidate);
  await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test.each(["recent", "marker", "dirty", "replace"])("recheck after an awaited observation catches %s changes", async kind => {
  const f = fixture(), candidate = folder(f.state, "scratch/race");
  let checkout: string | undefined;
  if (kind === "dirty") { const { repo } = repository(f.root); checkout = path.join(candidate, "checkout"); git(repo, "worktree", "add", "--detach", checkout); ageTree(candidate); }
  const report = await f.sweep({ beforeRemove: async () => {
    if (kind === "recent") { fs.writeFileSync(path.join(candidate, "new"), "recent"); fs.utimesSync(path.join(candidate, "new"), new Date(NOW), new Date(NOW)); }
    if (kind === "marker") fs.writeFileSync(path.join(candidate, ".delegatus-keep"), "hold");
    if (kind === "dirty") { fs.writeFileSync(path.join(checkout!, "tracked"), "edited"); ageTree(candidate); }
    if (kind === "replace") { fs.renameSync(candidate, candidate + "-saved"); const outside = folder(f.root, "outside"); fs.symlinkSync(outside, candidate); }
  } });
  expect(exists(candidate)).toBeTrue(); expect(report.deleted).toHaveLength(0);
});

test("dry-run reports an expired worktree without deleting it or changing registration", async () => {
  const f = fixture(), { repo } = repository(f.root), candidate = path.join(f.state, "scratch/old"); fs.mkdirSync(candidate, { recursive: true });
  git(repo, "worktree", "add", "--detach", path.join(candidate, "checkout")); ageTree(candidate);
  const before = git(repo, "worktree", "list", "--porcelain");
  const report = await f.sweep({ dryRun: true }); expect(report.dryRun).toBeTrue(); expect(report.deleted).toHaveLength(1);
  expect(exists(candidate)).toBeTrue(); expect(git(repo, "worktree", "list", "--porcelain")).toBe(before);
});

test("the bounded cursor passes writer output through the reader after real process restarts", async () => {
  const f = fixture(); folder(f.state, "scratch/a"); folder(f.state, "scratch/b");
  const modulePath = path.join(import.meta.dir, "artifactRetention.ts");
  const program = `import { sweepStateArtifacts } from ${JSON.stringify(modulePath)}; await sweepStateArtifacts({directory: process.argv[1], now: ${NOW}, maxFolders: 1});`;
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
  const f = fixture(), candidate = folder(f.state, "scratch/old");
  fs.writeFileSync(path.join(f.state, "artifact-retention-cursor.json"), '{"version":1,"after":[]}');
  await f.sweep(); expect(exists(candidate)).toBeFalse();
});

test("a registered worktree at the deletion root is recorded as removed", async () => {
  const f = fixture(), { repo } = repository(f.root), candidate = path.join(f.state, "scratch/checkout");
  fs.mkdirSync(path.dirname(candidate)); git(repo, "worktree", "add", "--detach", candidate); ageTree(candidate);
  const report = await f.sweep(); expect(report.deleted.map(x => x.directory)).toEqual(["scratch/checkout"]);
  expect(report.skipped).toHaveLength(0); expect(exists(candidate)).toBeFalse();
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(candidate);
});

test("a standalone clone backing an outside worktree is retained", async () => {
  const f = fixture(), { remote } = repository(f.root), candidate = path.join(f.state, "scratch/clone");
  fs.mkdirSync(path.dirname(candidate)); git(f.root, "clone", remote, candidate);
  const outside = path.join(f.root, "dependent"); git(candidate, "worktree", "add", "--detach", outside); ageTree(candidate);
  const report = await f.sweep(); expect(exists(candidate)).toBeTrue(); expect(report.skipped[0]?.reason).toBe("external-worktree-dependency");
  expect(git(outside, "rev-parse", "HEAD")).toBe(git(candidate, "rev-parse", "HEAD"));
});

test("an inspection budget and its fairness cursor recover across real process restarts", async () => {
  const f = fixture(), held = folder(f.state, "scratch/a-held"); folder(f.state, "scratch/b-small");
  fs.writeFileSync(path.join(held, "second"), "fixed"); ageTree(held);
  const modulePath = path.join(import.meta.dir, "artifactRetention.ts");
  const program = `import { sweepStateArtifacts } from ${JSON.stringify(modulePath)}; await sweepStateArtifacts({directory: process.argv[1], now: ${NOW}, maxFolders: 1, maxEntries: 1});`;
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
  const f = fixture(), candidate = folder(f.state, "scratch/old"), outside = path.join(f.root, "outside");
  fs.writeFileSync(outside, "outside payload");
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-cursor.json"));
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-cursor.json.next"));
  fs.symlinkSync(outside, path.join(f.state, "artifact-retention-report.json.next"));
  await f.sweep(); expect(exists(candidate)).toBeFalse(); expect(fs.readFileSync(outside, "utf8")).toBe("outside payload");
});

test("a new symlink is recent without inspecting its target", async () => {
  const f = fixture(), candidate = folder(f.state, "scratch/linked"), outside = folder(f.root, "outside");
  const link = path.join(candidate, "link"); fs.symlinkSync(outside, link); fs.lutimesSync(link, new Date(NOW), new Date(NOW));
  await f.sweep(); expect(exists(candidate)).toBeTrue();
  fs.lutimesSync(link, new Date(NOW - 4 * DAY), new Date(NOW - 4 * DAY));
  fs.utimesSync(path.join(outside, "data"), new Date(NOW), new Date(NOW));
  await f.sweep(); expect(exists(candidate)).toBeFalse(); expect(exists(outside)).toBeTrue();
});

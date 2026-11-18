import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ReportsResponse } from "./route";
import { NextRequest } from "next/server";

const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-reports-route-")));
const { GET } = await import("./route");

const savedHome = process.env.HOME;
const savedState = process.env.LLV_STATE_DIR;
let home = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(sandbox, "home-"));
  process.env.HOME = path.dirname(home);
  process.env.LLV_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, "project-catalog.json"), JSON.stringify({ files: { fixture: { cwd: home, projectRoot: home } } }));
});
afterEach(() => {
  if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState;
  process.env.HOME = savedHome;
});
afterAll(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

const request = (headers: Record<string, string> = {}) => new NextRequest("http://127.0.0.1:8898/api/reports", { headers: { host: "127.0.0.1", ...headers } });

test("lists the reports of a known project root, and only those the artifact route would admit", async () => {
  fs.mkdirSync(path.join(home, "reports/2026-W46"), { recursive: true });
  fs.writeFileSync(path.join(home, "reports/2026-W46/index.html"), "<title>Week 46</title>");
  fs.writeFileSync(path.join(home, "reports/2026-W46.md"), "# Weekly companion\n");
  fs.writeFileSync(path.join(home, "reports/2026-W45.md"), "# Week 45\n");
  const stranger = path.join(sandbox, "stranger");
  fs.mkdirSync(path.join(stranger, "reports"), { recursive: true });
  fs.writeFileSync(path.join(stranger, "reports/unknown.md"), "# Not a known project");

  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json() as ReportsResponse;
  expect(body.truncated).toBe(false);
  expect(body.reports.map((entry) => [entry.file, entry.title, entry.kind]).sort()).toEqual([
    ["reports/2026-W45.md", "Week 45", "md"],
    ["reports/2026-W46/index.html", "Week 46", "html"],
  ]);
  expect(body.reports.every((entry) => entry.path.startsWith(home))).toBe(true);
  const weekly = body.reports.find(entry => entry.file.endsWith("index.html"))!;
  expect(weekly.category).toBe("research");
  expect(weekly.id).toBeTruthy();
  expect(weekly.files.map(file => file.file)).toEqual(["reports/2026-W46/index.html", "reports/2026-W46.md"]);
  expect(body.reports.flatMap(entry => entry.files).every(file => file.path.startsWith(home))).toBe(true);
  const { GET: artifactGET } = await import("@/app/api/artifact/route");
  for (const file of body.reports.flatMap(entry => entry.files)) {
    const opened = await artifactGET(new NextRequest(`http://127.0.0.1:8898/api/artifact?mode=meta&path=${encodeURIComponent(file.path)}`, { headers: { host: "127.0.0.1" } }));
    expect(opened.status).toBe(200);
    await opened.body?.cancel();
  }
});

test("a cross-origin request is refused", async () => {
  const response = await GET(request({ origin: "http://evil.example", "sec-fetch-site": "cross-site" }));
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("the server derives main-checkout preference from project provenance without adding unadmitted roots", async () => {
  const main = path.join(home, "main");
  const checkout = path.join(home, "copy");
  fs.mkdirSync(path.join(main, ".git/worktrees/copy"), { recursive: true });
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(main, ".git/HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(main, ".git/worktrees/copy/HEAD"), "ref: refs/heads/copy\n");
  fs.writeFileSync(path.join(main, ".git/worktrees/copy/commondir"), "../..\n");
  fs.writeFileSync(path.join(main, ".git/worktrees/copy/gitdir"), `${path.join(checkout, ".git")}\n`);
  fs.writeFileSync(path.join(main, ".git/config"), "[core]\nrepositoryformatversion = 0\n");
  fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${path.join(main, ".git/worktrees/copy")}\n`);
  for (const [root, stamp, title] of [[main, 1, "Published"], [checkout, 2, "Draft"]] as const) {
    fs.mkdirSync(path.join(root, "reports/2026-W47"), { recursive: true });
    const file = path.join(root, "reports/2026-W47/index.html");
    fs.writeFileSync(file, `<title>${title}</title>`);
    fs.utimesSync(file, stamp, stamp);
  }
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "project-catalog.json"), JSON.stringify({ files: { main: { cwd: main, projectRoot: main }, copy: { cwd: checkout, projectRoot: main } } }));
  const { projectInfoFromCwd } = await import("@/lib/scanner/describe");
  expect(projectInfoFromCwd(checkout)!.repo).toBe(main);
  const body = await (await GET(request())).json() as ReportsResponse;
  expect(body.reports).toHaveLength(1);
  expect(body.reports[0]!.title).toBe("Published");
  expect(body.reports[0]!.path).toBe(path.join(main, "reports/2026-W47/index.html"));
});

test("workspace members receive only their project's grouped entries and companion paths", async () => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const { mintSession } = await import("@/lib/team/sessions");
  const { projectForCwd } = await import("@/lib/scanner/describe");
  resetTeamStoreForTests();
  const team = teamStore();
  const owner = `m_${"a".repeat(32)}`;
  const member = `m_${"b".repeat(32)}`;
  const now = Date.UTC(2026, 10, 18, 12);
  for (const [id, role] of [[owner, "owner"], [member, "member"]] as const) team.insertMember({ id, role, name: role === "owner" ? "Fixture owner" : "Fixture member", status: "active", color: "amber", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null });
  const other = path.join(sandbox, "other-project");
  fs.mkdirSync(path.join(home, "reports/ideas"), { recursive: true });
  fs.mkdirSync(path.join(other, "reports/ideas"), { recursive: true });
  for (const root of [home, other]) {
    fs.writeFileSync(path.join(root, "reports/ideas/index.html"), "<title>Fixture ideas</title>");
    fs.writeFileSync(path.join(root, "reports/ideas/plan.md"), "# Fixture plan");
  }
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "project-catalog.json"), JSON.stringify({ files: { allowed: { cwd: home, projectRoot: home }, denied: { cwd: other, projectRoot: other } } }));
  const workspace = `w_${"c".repeat(32)}`;
  createWorkspace(team, team.member(owner)!, { id: workspace, name: "Fixture workspace", projects: [projectForCwd(home)!] });
  team.putWorkspaceMember(workspace, member, "member", owner, new Date(now).toISOString());
  // Mint at the real validation clock so the session is live; report dates
  // and ordering remain independent fixed filesystem values.
  const cookie = `llv_member=${mintSession(team, member, "claim", { surface: "desktop", browser: "chrome" }).value}`;
  const response = await GET(request({ cookie }));
  expect(response.status).toBe(200);
  const body = await response.json() as ReportsResponse;
  expect(body.reports).toHaveLength(1);
  expect(body.reports[0]!.files).toHaveLength(2);
  expect(body.reports[0]!.files.every(file => file.path.startsWith(home + path.sep))).toBe(true);
  expect((await GET(request())).status).toBe(401);
  resetTeamStoreForTests();
});

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  fs.writeFileSync(path.join(home, "reports/2026-W45.md"), "# Week 45\n");
  const stranger = path.join(sandbox, "stranger");
  fs.mkdirSync(path.join(stranger, "reports"), { recursive: true });
  fs.writeFileSync(path.join(stranger, "reports/unknown.md"), "# Not a known project");

  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json() as { reports: { file: string; title: string; kind: string; path: string }[]; truncated: boolean };
  expect(body.truncated).toBe(false);
  expect(body.reports.map((entry) => [entry.file, entry.title, entry.kind]).sort()).toEqual([
    ["reports/2026-W45.md", "Week 45", "md"],
    ["reports/2026-W46/index.html", "Week 46", "html"],
  ]);
  expect(body.reports.every((entry) => entry.path.startsWith(home))).toBe(true);
});

test("a cross-origin request is refused", async () => {
  const response = await GET(request({ origin: "http://evil.example", "sec-fetch-site": "cross-site" }));
  expect(response.status).toBeGreaterThanOrEqual(400);
});

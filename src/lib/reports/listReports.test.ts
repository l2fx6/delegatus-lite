import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { htmlTitle, listReportsIn, markdownTitle, REPORT_LIMITS, type ReportLimits } from "./listReports";

/* Temp directories only: the listing reads the roots it is handed, never the
   operator's registry. Times are set with utimes, so ordering is deterministic. */

let sandbox = "";
let root = "";

const EPOCH = Date.UTC(2026, 10, 1) / 1000;

function write(rel: string, content: string, days = 0, base = root): string {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, EPOCH + days * 86_400, EPOCH + days * 86_400);
  return file;
}

const list = (limits: ReportLimits = REPORT_LIMITS, roots = [{ project: "alpha", root }]) => listReportsIn(roots, limits);
const files = async (limits?: ReportLimits) => (await list(limits)).reports.map((report) => report.file).sort();

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-reports-")));
  root = path.join(sandbox, "alpha");
  fs.mkdirSync(root);
});
afterEach(() => { fs.rmSync(sandbox, { recursive: true, force: true }); });

test("lists html and md files at the top of reports/ and a folder's index.html once, nothing deeper", async () => {
  write("reports/2026-W45.md", "# Week 45\n", 1);
  write("reports/summary.html", "<title>Summary</title>", 2);
  write("reports/2026-W46/index.html", "<title>Week 46</title>", 3);
  write("reports/2026-W46/index.md", "# Week 46 notes\n", 3);
  write("reports/2026-W46/chart.html", "<title>Chart</title>", 3);
  write("reports/2026-W46/deeper/index.html", "<title>Too deep</title>", 3);
  write("reports/notes.txt", "not a report");
  write("reports/data.json", "{}");
  write("README.md", "# Not under reports");
  write("docs/reports/inner.md", "# Not top-level");
  write("other/reports/inner.md", "# Not top-level");

  const { reports, truncated } = await list();
  expect(truncated).toBe(false);
  expect(reports.map((report) => report.file)).toEqual(["reports/2026-W46/index.html", "reports/summary.html", "reports/2026-W45.md"]);
  expect(reports.map((report) => report.kind)).toEqual(["html", "html", "md"]);
  expect(reports[0]!.path).toBe(path.join(root, "reports/2026-W46/index.html"));
  expect(reports[0]!.project).toBe("alpha");
  expect(reports[0]!.modifiedMs).toBe((EPOCH + 3 * 86_400) * 1000);
});

test("a folder without an index.html lists its own html and md files, no deeper", async () => {
  write("reports/loose/a.md", "# A\n");
  write("reports/loose/b.html", "<title>B</title>");
  write("reports/loose/sub/c.md", "# C\n");
  write("reports/loose/readme.txt", "x");
  expect(await files()).toEqual(["reports/loose/a.md", "reports/loose/b.html"]);
});

test("titles: the HTML title, the first Markdown heading, else the file or folder name", async () => {
  write("reports/page.html", "<!doctype html><head><title>\n  Play &amp; Market &#8212; week 46 </title></head>", 1);
  write("reports/untitled.html", "<body>nothing</body>", 2);
  write("reports/empty-title.html", "<title>   </title>", 3);
  write("reports/guide.md", "intro line\n\n```\n# not a heading\n```\n\n## Real *heading* ##\n", 4);
  write("reports/plain.md", "no heading at all", 5);
  write("reports/2026-W46/index.html", "<p>no title</p>", 6);
  const titles = Object.fromEntries((await list()).reports.map((report) => [report.file, report.title]));
  expect(titles).toEqual({
    "reports/page.html": "Play & Market — week 46",
    "reports/untitled.html": "untitled",
    "reports/empty-title.html": "empty-title",
    "reports/guide.md": "Real heading",
    "reports/plain.md": "plain",
    "reports/2026-W46/index.html": "2026-W46",
  });
});

test("title helpers read only what a title is: no tags, no fenced headings, bounded length", () => {
  expect(htmlTitle("<TITLE lang=en>A <b>bold</b> move</TITLE>")).toBe("A bold move");
  expect(htmlTitle("<p>none</p>")).toBeNull();
  expect(markdownTitle("~~~\n# fenced\n~~~\n#### Fourth\n")).toBe("Fourth");
  expect(markdownTitle("#hashtag without space\n")).toBeNull();
  expect(htmlTitle(`<title>${"x".repeat(400)}</title>`)!.length).toBe(140);
});

test("a title is read from the head of the file only", async () => {
  write("reports/late.html", `${" ".repeat(REPORT_LIMITS.titleBytes + 10)}<title>Too late</title>`);
  expect((await list()).reports[0]!.title).toBe("late");
});

test("never follows a link: linked files, linked folders and a linked reports/ folder lead nowhere", async () => {
  const outside = path.join(sandbox, "outside");
  write("secret.md", "# Secret outside the root", 0, outside);
  write("folder/index.html", "<title>Secret folder</title>", 0, outside);
  write("reports/real.md", "# Real\n");
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "reports/linked.md"));
  fs.symlinkSync(path.join(outside, "folder"), path.join(root, "reports/linked-folder"));
  fs.symlinkSync(path.join(outside, "folder/index.html"), path.join(root, "reports/folder-with-link-index.html"));
  fs.mkdirSync(path.join(root, "reports/real-folder"));
  fs.symlinkSync(path.join(outside, "folder/index.html"), path.join(root, "reports/real-folder/index.html"));
  expect(await files()).toEqual(["reports/real.md"]);

  const hijacked = path.join(sandbox, "hijacked");
  fs.mkdirSync(hijacked);
  fs.symlinkSync(outside, path.join(hijacked, "reports"));
  fs.writeFileSync(path.join(outside, "top.md"), "# Top");
  const read = await list(REPORT_LIMITS, [{ project: "beta", root: hijacked }]);
  expect(read.reports).toEqual([]);
});

test("skips hidden entries and node_modules, in reports/ and one folder down", async () => {
  write("reports/.draft.md", "# Hidden file");
  write("reports/.cache/index.html", "<title>Hidden folder</title>");
  write("reports/node_modules/index.html", "<title>Deps</title>");
  write("reports/week/.index.html", "<title>Hidden index</title>");
  write("reports/week/node_modules", "not a folder");
  write("reports/visible.md", "# Visible");
  expect(await files()).toEqual(["reports/visible.md"]);
});

test("a fifo or other non-file under the name is no report", async () => {
  fs.mkdirSync(path.join(root, "reports"));
  fs.mkdirSync(path.join(root, "reports/dir.md"));
  write("reports/ok.md", "# Ok");
  expect(await files()).toEqual(["reports/ok.md"]);
});

test("a project's cap and the total cap each stop the listing and say so; the newest survive the total cap", async () => {
  for (let day = 1; day <= 6; day++) write(`reports/r${day}.md`, `# R${day}`, day);
  const perProject = await list({ ...REPORT_LIMITS, perProject: 4 });
  expect(perProject.truncated).toBe(true);
  expect(perProject.reports).toHaveLength(4);

  const other = path.join(sandbox, "beta");
  for (let day = 1; day <= 3; day++) write(`reports/b${day}.md`, `# B${day}`, 10 + day, other);
  const total = await list({ ...REPORT_LIMITS, total: 5 }, [{ project: "alpha", root }, { project: "beta", root: other }]);
  expect(total.truncated).toBe(true);
  expect(total.reports.map((report) => report.file)).toEqual(["reports/b3.md", "reports/b2.md", "reports/b1.md", "reports/r6.md", "reports/r5.md"]);

  const within = await list({ ...REPORT_LIMITS, perProject: 6, total: 6 });
  expect(within.truncated).toBe(false);
  expect(within.reports).toHaveLength(6);
});

test("a folder with more entries than the directory cap is read up to the cap only", async () => {
  for (let i = 0; i < 12; i++) write(`reports/f${String(i).padStart(2, "0")}.md`, `# F${i}`);
  const read = await list({ ...REPORT_LIMITS, perDirectory: 5 });
  expect(read.reports.length).toBeLessThanOrEqual(5);
  expect(read.truncated).toBe(true);
});

test("a folder within the directory cap is not truncated, and hidden entries do not count toward it", async () => {
  for (let i = 0; i < 5; i++) write(`reports/f${i}.md`, `# F${i}`);
  for (let i = 0; i < 4; i++) write(`reports/.h${i}.md`, `# H${i}`);
  const read = await list({ ...REPORT_LIMITS, perDirectory: 5 });
  expect(read.reports).toHaveLength(5);
  expect(read.truncated).toBe(false);
});

test("a report folder with more entries than the directory cap marks the listing truncated", async () => {
  for (let i = 0; i < 8; i++) write(`reports/week/p${i}.md`, `# P${i}`);
  const read = await list({ ...REPORT_LIMITS, perDirectory: 5 });
  expect(read.truncated).toBe(true);
});

test("a project reached by several roots lists one report, the newest copy; a missing or empty reports/ is quiet", async () => {
  const checkout = path.join(sandbox, "alpha-checkout");
  write("reports/week.md", "# Old copy", 1);
  write("reports/week.md", "# New copy", 5, checkout);
  write("reports/only-here.md", "# Only here", 2, checkout);
  const bare = path.join(sandbox, "bare");
  fs.mkdirSync(bare);
  const gone = path.join(sandbox, "gone");
  const read = await list(REPORT_LIMITS, [{ project: "alpha", root }, { project: "alpha", root: checkout }, { project: "bare", root: bare }, { project: "gone", root: gone }]);
  expect(read.reports.map((report) => [report.file, report.title, path.dirname(path.dirname(report.path))])).toEqual([
    ["reports/week.md", "New copy", checkout],
    ["reports/only-here.md", "Only here", checkout],
  ]);
});

test("newest first across projects, with a stable order for equal times", async () => {
  const other = path.join(sandbox, "beta");
  write("reports/a.md", "# A", 3);
  write("reports/b.md", "# B", 3);
  write("reports/c.md", "# C", 9, other);
  const read = await list(REPORT_LIMITS, [{ project: "alpha", root }, { project: "beta", root: other }]);
  expect(read.reports.map((report) => `${report.project}:${report.file}`)).toEqual(["beta:reports/c.md", "alpha:reports/a.md", "alpha:reports/b.md"]);
});

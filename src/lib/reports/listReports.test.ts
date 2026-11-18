import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { htmlTitle, listReportsIn, markdownTitle, REPORT_LIMITS, type ReportCategory, type ReportRoot, type ReportLimits } from "./listReports";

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

const list = (limits: ReportLimits = REPORT_LIMITS, roots: ReportRoot[] = [{ project: "alpha", root }]) => listReportsIn(roots, limits);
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
  expect(reports[0]!.files.map(file => file.file)).toEqual(["reports/2026-W46/index.html", "reports/2026-W46/chart.html", "reports/2026-W46/index.md"]);
  expect(reports[0]!.modifiedMs).toBe((EPOCH + 3 * 86_400) * 1000);
});

test("a folder without an index groups its immediate files, no deeper", async () => {
  write("reports/loose/a.md", "# A\n");
  write("reports/loose/b.html", "<title>B</title>");
  write("reports/loose/sub/c.md", "# C\n");
  write("reports/loose/readme.txt", "x");
  expect(await files()).toEqual(["reports/loose/b.html"]);
  expect((await list()).reports[0]!.files.map(file => file.file)).toEqual(["reports/loose/b.html", "reports/loose/a.md"]);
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
  write("reports/real-folder/plan.md", "# Safe alternative");
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "reports/real-folder/companion.md"));
  const safe = (await list()).reports.find(report => report.file === "reports/real-folder/plan.md")!;
  expect(safe.files.map(file => file.file)).toEqual(["reports/real-folder/plan.md"]);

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
  expect(Bun.spawnSync(["mkfifo", path.join(root, "reports/fifo.md")]).exitCode).toBe(0);
  write("reports/ok.md", "# Ok");
  expect(await files()).toEqual(["reports/ok.md"]);
});

test("a project's cap and the total cap each stop the listing and say so; the newest survive the total cap", async () => {
  for (let day = 1; day <= 6; day++) write(`reports/r${day}.md`, `# R${day}`, day);
  const perProject = await list({ ...REPORT_LIMITS, perProject: 4 });
  expect(perProject.truncated).toBe(true);
  expect(perProject.reports.map(entry => entry.file)).toEqual(["reports/r6.md", "reports/r5.md", "reports/r4.md", "reports/r3.md"]);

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


test("real-shaped groups classify by name before supporting documents, with canonical primaries and companions", async () => {
  const shapes: [string, string[], ReportCategory, string][] = [
    ["2026-W47", ["index.html", "summary.md"], "research", "index.html"],
    ["2026-11-14-game-ideas", ["index.html"], "research", "index.html"],
    ["2026-11-15-hit-ideas-wave2", ["standalone.html", "index.htm"], "research", "index.htm"],
    ["2026-11-15-hit-ideas-wave3", ["report.html"], "research", "report.html"],
    ["sbn-230", ["plan.md", "report.html"], "task", "report.html"],
    ["bomb-plinko-2026-11-16", ["report.html", "report.md", "design.md", "implementation.md", "report-before-2026-11-17.html"], "task", "report.html"],
    ["plinko-drainage-recovery-2026-11-17", ["drainage-recovery-design.md", "implementation.md", "results.md"], "task", "results.md"],
    ["overnight-analysis-2026-11-17", ["index.html", "plan.md"], "research", "index.html"],
    ["2026-11-16", ["report.html"], "other", "report.html"],
    ["generic", ["report.html"], "other", "report.html"],
  ];
  for (const [folder, names] of shapes) for (const [index, name] of names.entries()) write(`reports/${folder}/${name}`, `# Invented ${name}`, index);
  write("reports/2026-W47.md", "# Weekly twin", 7);
  write("reports/2026-W47.html", "<title>Weekly HTML twin</title>", 7);
  write("reports/SBN-230.md", "# Task twin", 7);
  write("reports/notes.md", "# Unmarked", 8);
  write("reports/implementation.md", "# Standalone", 8);
  write("reports/2026-W00.md", "# Invalid week", 8);
  write("reports/2026-W54.md", "# Invalid week", 8);
  write("reports/AB-01.md", "# Not a task key", 8);
  write("reports/unmarked.md", "# SBN-230 and analysis do not classify body text", 8);
  const read = await list();
  expect(read.reports).toHaveLength(shapes.length + 6);
  for (const [folder, names, category, primary] of shapes) {
    const entry = read.reports.find(report => report.file === `reports/${folder}/${primary}`)!;
    expect(entry).toBeDefined();
    expect(entry.category).toBe(category);
    expect(entry.files.length).toBe(names.length + (folder === "2026-W47" ? 2 : folder === "sbn-230" ? 1 : 0));
    expect(entry.id).toBe(JSON.stringify(["alpha", folder === "sbn-230" ? "task:SBN-230" : `stem:${folder}`]));
  }
  expect(read.reports.find(report => report.file === "reports/implementation.md")!.category).toBe("task");
  for (const file of ["notes", "2026-W00", "2026-W54", "AB-01", "unmarked"]) expect(read.reports.find(report => report.file === `reports/${file}.md`)!.category).toBe("other");
});

test("copy selection prefers older main, unions unique companions and ignores discarded mtimes, independent of root order", async () => {
  const checkout = path.join(sandbox, "checkout");
  const second = path.join(sandbox, "second");
  write("reports/ideas/index.html", "<title>Main published</title>", 1);
  write("reports/ideas/index.html", "<title>Changed draft</title>", 9, checkout);
  write("reports/ideas/notes.md", "# Same bytes", 2);
  write("reports/ideas/notes.md", "# Same bytes", 10, checkout);
  write("reports/ideas/plan.md", "# Unique companion", 3, checkout);
  write("reports/ideas/index.html", "<title>Other project</title>", 4, second);
  const roots = [{ project: "alpha", root, isMainCheckout: true }, { project: "alpha", root: checkout }, { project: "beta", root: second, isMainCheckout: true }];
  const read = await list(REPORT_LIMITS, roots);
  expect(read).toEqual(await list(REPORT_LIMITS, roots.toReversed()));
  expect(read.reports).toHaveLength(2);
  const entry = read.reports.find(entry => entry.project === "alpha")!;
  expect(entry.title).toBe("Main published");
  expect(entry.path).toBe(path.join(root, "reports/ideas/index.html"));
  expect(entry.modifiedMs).toBe((EPOCH + 3 * 86_400) * 1000);
  expect(entry.files.map(file => file.path)).toContain(path.join(checkout, "reports/ideas/plan.md"));
  expect(entry.files.map(file => file.path)).toContain(path.join(root, "reports/ideas/notes.md"));
});

test("no main chooses newest with deterministic root ties, and unusable main files fall back safely", async () => {
  const checkout = path.join(sandbox, "z-checkout");
  write("reports/week/index.html", "<title>Root tie</title>", 3);
  write("reports/week/index.html", "<title>Checkout tie</title>", 3, checkout);
  write("reports/week/report.md", "# Safe companion", 1);
  const roots = [{ project: "alpha", root }, { project: "alpha", root: checkout }];
  expect((await list(REPORT_LIMITS, roots)).reports[0]!.title).toBe("Root tie");
  expect(await list(REPORT_LIMITS, roots)).toEqual(await list(REPORT_LIMITS, roots.toReversed()));
  fs.unlinkSync(path.join(root, "reports/week/index.html"));
  fs.symlinkSync(path.join(checkout, "reports/week/index.html"), path.join(root, "reports/week/index.html"));
  expect((await list(REPORT_LIMITS, [{ ...roots[0]!, isMainCheckout: true }, roots[1]!])).reports[0]!.title).toBe("Checkout tie");
  fs.rmSync(checkout, { recursive: true });
  expect((await list()).reports[0]!.file).toBe("reports/week/report.md");
});

test("105 logical reports keep the newest 100 after grouping; later roots can replace and add after the project fills", async () => {
  for (let day = 1; day <= 105; day++) {
    const folder = `reports/dated-${String(day).padStart(3, "0")}`;
    write(`${folder}/index.html`, `<title>Day ${day}</title>`, day);
    write(`${folder}/implementation.md`, `# Implementation ${day}`, day);
    write(`${folder}/plan.md`, `# Plan ${day}`, day);
  }
  const checkout = path.join(sandbox, "checkout");
  write("reports/dated-001/index.html", "<title>New preferred main</title>", 110, checkout);
  write("reports/newest.md", "# Newest unique", 111, checkout);
  const roots = [{ project: "alpha", root }, { project: "alpha", root: checkout, isMainCheckout: true }];
  const read = await list(REPORT_LIMITS, roots);
  expect(read.reports).toHaveLength(100);
  expect(read.truncated).toBe(true);
  expect(read.reports.slice(0, 3).map(entry => entry.title)).toEqual(["Newest unique", "New preferred main", "Day 105"]);
  expect(read.reports.at(-1)!.title).toBe("Day 8");
  expect(read).toEqual(await list(REPORT_LIMITS, roots.toReversed()));
  const base = await list();
  expect(base.reports.at(-1)!.title).toBe("Day 6");
});

test("duplicate-only roots consume no project budget and do not imply truncation", async () => {
  const checkout = path.join(sandbox, "checkout");
  for (const base of [root, checkout]) write("reports/a.md", "# A", 0, base);
  const limits = { ...REPORT_LIMITS, perProject: 1, total: 1 };
  expect((await list(limits, [{ project: "alpha", root }, { project: "alpha", root: checkout }])).truncated).toBe(false);
});

test("companion retention has its own cap, with the primary retained and a truncation notice", async () => {
  for (let index = 0; index < 401; index++) write(`reports/week/part-${index}.md`, "# Part", 1);
  write("reports/week/index.html", "<title>Primary</title>", 0);
  const read = await list({ ...REPORT_LIMITS, perDirectory: 500 });
  expect(read.reports).toHaveLength(1);
  expect(read.reports[0]!.files).toHaveLength(400);
  expect(read.reports[0]!.files[0]!.file).toBe("reports/week/index.html");
  expect(read.truncated).toBe(true);
});


test("a primary lost at the title read uses its next copy and recomputes ordering without losing other reports", async () => {
  const checkout = path.join(sandbox, "checkout");
  const main = write("reports/research/index.html", "<title>Vanished main</title>", 8);
  write("reports/research/index.html", "<title>Safe fallback</title>", 2, checkout);
  write("reports/newer.md", "# Newer than fallback", 4);
  const open = fsp.open;
  let count = 0;
  const fault = spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
    if (String(file) === main && ++count >= 2) throw new Error("invented later read failure");
    return open(file, flags, mode);
  });
  try {
    const read = await list(REPORT_LIMITS, [{ project: "alpha", root, isMainCheckout: true }, { project: "alpha", root: checkout }]);
    expect(read.reports.map(report => report.title)).toEqual(["Newer than fallback", "Safe fallback"]);
    expect(read.reports[1]!.path).toBe(path.join(checkout, "reports/research/index.html"));
  } finally { fault.mockRestore(); }
});

test("an older main lost at the title read promotes its newer fallback ahead of accepted reports", async () => {
  const checkout = path.join(sandbox, "checkout");
  const main = write("reports/research/index.html", "<title>Vanished main</title>", 1);
  const fallback = write("reports/research/index.html", "<title>Newest fallback</title>", 9, checkout);
  const middle = write("reports/middle.html", "<title>Middle report</title>", 5);
  const open = fsp.open;
  let count = 0;
  const fault = spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
    if (String(file) === main && ++count >= 2) throw new Error("invented later read failure");
    return open(file, flags, mode);
  });
  try {
    const read = await list(REPORT_LIMITS, [{ project: "alpha", root, isMainCheckout: true }, { project: "alpha", root: checkout }]);
    expect(count).toBe(2);
    expect(read.reports.map(report => report.modifiedMs)).toEqual([9, 5].map(day => (EPOCH + day * 86_400) * 1000));
    expect(read.reports.map(report => report.path)).toEqual([fallback, middle]);
    expect(read.reports.map(report => report.title)).toEqual(["Newest fallback", "Middle report"]);
    expect(read.truncated).toBe(false);
  } finally { fault.mockRestore(); }
});

test("a child changed to a link after enumeration and a failed directory identity check preserve safe reports", async () => {
  const external = path.join(sandbox, "external");
  write("index.html", "<title>Outside</title>", 0, external);
  write("reports/changed/index.html", "<title>Before replacement</title>");
  write("reports/unreadable/index.html", "<title>Unavailable</title>");
  write("reports/safe.md", "# Safe");
  const open = fsp.open;
  const fault = spyOn(fsp, "open").mockImplementation(async (file, flags, mode) => {
    if (String(file) === path.join(root, "reports/safe.md")) {
      fs.rmSync(path.join(root, "reports/changed"), { recursive: true, force: true });
      fs.symlinkSync(external, path.join(root, "reports/changed"));
      fs.rmSync(path.join(root, "reports/unreadable"), { recursive: true, force: true });
    }
    return open(file, flags, mode);
  });
  try { expect((await list()).reports.map(report => report.title)).toEqual(["Safe"]); }
  finally { fault.mockRestore(); }
});

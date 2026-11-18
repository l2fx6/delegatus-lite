import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale } from "@/lib/i18n";
import type { ReportEntry } from "@/lib/reports/listReports";
import { installActEnv } from "@/test-helpers/actEnv";

import { openArtifactPreview } from "../preview/previewBus";
import { formatArtifactFragment } from "@/lib/artifact/fragment";

import { groupReports, ReportsPage } from "./ReportsPage";

installActEnv();

const dom = new Window({ url: "http://127.0.0.1:8898/reports" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1, 9, 30);
const report = (project: string, file: string, kind: "html" | "md", title: string, days: number): ReportEntry => ({
  id: JSON.stringify([project, file]), category: "research",
  project, path: `/work/${project}/${file}`, file, kind, title, modifiedMs: T0 + days * DAY,
  files: [{ path: `/work/${project}/${file}`, file, kind, modifiedMs: T0 + days * DAY }],
});
const ENTRIES: ReportEntry[] = [
  report("play-market-tracker", "reports/2026-W45.md", "md", "Week 45 summary", 1),
  report("play-market-tracker", "reports/2026-W46/index.html", "html", "Play Market, week 46", 12),
  report("notes", "reports/audit.md", "md", "Quarterly audit", 5),
];

let answer: () => Response = () => Response.json({ ok: true, reports: ENTRIES, truncated: false, names: { "play-market-tracker": "Play Market Tracker" } });
let fetchLog: string[] = [];
(globalThis as { fetch: unknown }).fetch = async (input: string | URL) => {
  const url = new URL(String(input), "http://127.0.0.1:8898");
  fetchLog.push(url.pathname + url.search);
  if (url.pathname === "/api/reports") return answer();
  if (url.pathname === "/api/artifact") return Response.json({ name: "x", kind: "text", mime: "text/html", size: 1, etag: '"e"', frame: "/api/artifact/frame/SCOPE/index.html" });
  return new Response("", { status: 404 });
};

ENTRIES[1]!.files.push({ path: "/work/play-market-tracker/reports/2026-W46.md", file: "reports/2026-W46.md", kind: "md", modifiedMs: T0 });
let scrolls: string[] = [];
(dom.HTMLElement.prototype as unknown as HTMLElement).scrollIntoView = function () { scrolls.push(this.getAttribute("data-report-kind") ?? ""); };
let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  setLocale("en");
  fetchLog = [];
  scrolls = [];
  answer = () => Response.json({ ok: true, reports: ENTRIES, truncated: false, names: { "play-market-tracker": "Play Market Tracker" } });
  host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  dom.document.body.replaceChildren();
  dom.history.replaceState(null, "", "/reports");
  await settle();
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const mount = async () => { await act(async () => root!.render(<ReportsPage />)); await settle(); };

test("groups by project, projects and reports newest first", () => {
  const groups = groupReports(ENTRIES, { "play-market-tracker": "Play Market Tracker" }, "Unnamed project");
  expect(groups.map((group) => [group.name, group.reports.map((entry) => entry.title)])).toEqual([
    ["Play Market Tracker", ["Play Market, week 46", "Week 45 summary"]],
    ["notes", ["Quarterly audit"]],
  ]);
  expect(groupReports([report("repo-0123456789abcdef", "reports/a.md", "md", "A", 0)], {}, "Unnamed project")[0]!.name).toBe("Unnamed project");
});

for (const lang of ["en", "uk"] as const) test(`${lang}: the tab lists every report by project with title, date and kind, and a row opens it in the artifact preview`, async () => {
  setLocale(lang);
  await mount();
  const groups = [...host.querySelectorAll("[data-reports-project]")];
  expect(groups.map((group) => group.getAttribute("data-reports-project"))).toEqual(["play-market-tracker", "notes"]);
  expect(groups[0]!.querySelector("h2")!.textContent).toContain("Play Market Tracker");
  const rows = [...host.querySelectorAll("[data-report-row]")];
  expect(rows.map((row) => row.querySelector("span")!.textContent)).toEqual(["Play Market, week 46", "Week 45 summary", "Quarterly audit"]);
  expect(rows.map((row) => row.getAttribute("data-report-kind"))).toEqual(["html", "md", "md"]);
  const first = rows[0]!.textContent!;
  expect(first).toContain(lang === "en" ? "HTML" : "HTML");
  expect(first).toContain("reports/2026-W46/index.html");
  expect(first).toContain(new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" }).format(new Date(T0 + 12 * DAY)));
  expect(rows[1]!.textContent).toContain(lang === "en" ? "Markdown" : "Markdown");
  expect(host.querySelector("[data-reports-empty]")).toBeNull();

  await act(async () => { (rows[0] as unknown as HTMLElement).click(); });
  await settle();
  const sheet = dom.document.querySelector("[data-artifact-preview]");
  expect(sheet).not.toBeNull();
  expect(fetchLog).toContain(`/api/artifact?path=${encodeURIComponent("/work/play-market-tracker/reports/2026-W46/index.html")}&mode=meta`);
});

test("with no reports the tab says so, and says what a report is", async () => {
  answer = () => Response.json({ ok: true, reports: [], truncated: false, names: {} });
  await mount();
  const empty = host.querySelector("[data-reports-empty]")!;
  expect(empty.textContent).toContain("No reports yet");
  expect(host.querySelector("[data-report-row]")).toBeNull();
});

test("a failed read shows an error with Try again, and the retry loads the list", async () => {
  let ok = false;
  answer = () => (ok ? Response.json({ ok: true, reports: ENTRIES, truncated: true, names: {} }) : new Response("{}", { status: 500 }));
  await mount();
  expect(host.querySelector("[data-reports-failed]")).not.toBeNull();
  ok = true;
  await act(async () => { (host.querySelector("[data-reports-retry]") as unknown as HTMLElement).click(); });
  await settle();
  expect(host.querySelector("[data-reports-failed]")).toBeNull();
  expect(host.querySelectorAll("[data-report-row]")).toHaveLength(3);
  expect(host.querySelector("[data-reports-truncated]")).not.toBeNull();
});

const click = async (selector: string) => { await act(async () => (dom.document.querySelector(selector) as unknown as HTMLElement).click()); await settle(); };
const escape = async () => { await act(async () => dom.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))); await settle(); };

test("tabs count entries, support roving keyboard focus, and distinguish a named empty category", async () => {
  await mount();
  const tabs = [...host.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  expect(tabs.map(tab => tab.textContent)).toEqual(["Researches3", "Tasks0", "Other0"]);
  expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1]);
  await act(async () => tabs[0]!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as unknown as Event));
  expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
  expect(dom.document.activeElement).toBe(tabs[1] as never);
  expect(host.querySelector("[data-reports-empty]")!.textContent).toContain("No tasks yet");
  await act(async () => tabs[1]!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "End", bubbles: true }) as unknown as Event));
  expect(tabs[2]!.tabIndex).toBe(0);
  await act(async () => tabs[2]!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Home", bubbles: true }) as unknown as Event));
  expect(tabs[0]!.tabIndex).toBe(0);
  expect(host.querySelectorAll("[data-report-row]")).toHaveLength(3);
});

test("Files expands without preview; companion opens select exactly one report and actual file, then Escape clears and returns focus", async () => {
  await mount();
  await click("[data-report-files-toggle]");
  expect(dom.document.querySelector("[data-artifact-preview]")).toBeNull();
  const companion = host.querySelector<HTMLButtonElement>('[data-report-file="reports/2026-W46.md"]')!;
  companion.focus();
  await click('[data-report-file="reports/2026-W46.md"]');
  expect(host.querySelectorAll("[data-report-selected]")).toHaveLength(1);
  expect(host.querySelectorAll('[data-report-row][aria-current="true"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-report-file][aria-current="true"]')).toHaveLength(1);
  expect(companion.getAttribute("aria-current")).toBe("true");
  expect(host.querySelector("[data-report-reading]")!.textContent).toBe("Reading");
  expect((host.querySelector("[data-reports-page]") as HTMLElement).inert).toBe(true);
  expect(scrolls).toHaveLength(1);
  await act(async () => openArtifactPreview(ENTRIES[0]!.path)); await settle();
  expect(host.querySelectorAll("[data-report-selected]")).toHaveLength(1);
  expect(host.querySelector('[data-report-row][aria-current="true"]')!.textContent).toContain("Week 45 summary");
  expect(scrolls).toHaveLength(2);
  await escape();
  expect(host.querySelector("[aria-current]")).toBeNull();
  expect(host.querySelector("[data-report-reading]")).toBeNull();
  expect((host.querySelector("[data-reports-page]") as HTMLElement).inert).toBe(false);
  expect(dom.document.activeElement).toBe(companion as never);
});

test("initial fragment reveals its category and companion; fragment close clears while an unknown path selects nothing", async () => {
  const task = { ...ENTRIES[1]!, category: "task" as const };
  answer = () => Response.json({ reports: [task], truncated: false, names: {} });
  dom.history.replaceState(null, "", `/reports${formatArtifactFragment(task.files[1]!.path)}`);
  await mount();
  expect(host.querySelector('[data-reports-tab="task"]')!.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector("[data-report-files-toggle]")!.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector('[data-report-file][aria-current="true"]')!.getAttribute("data-report-file")).toBe("reports/2026-W46.md");
  expect(scrolls).toHaveLength(1);
  await act(async () => { dom.history.replaceState(null, "", "/reports"); dom.dispatchEvent(new dom.Event("hashchange")); }); await settle();
  expect(host.querySelector("[aria-current]")).toBeNull();
  await act(async () => openArtifactPreview("/work/unknown.md")); await settle();
  expect(host.querySelector("[aria-current]")).toBeNull();
  await escape();
});

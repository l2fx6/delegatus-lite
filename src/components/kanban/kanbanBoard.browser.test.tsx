import type { Locator, Page } from "playwright-core";
import { describe, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { browserCase, caseChromium as chromium, openFixture, serveEvidenceFixture } from "./issue1695BrowserHarness";
import { translate } from "@/lib/i18n";
import type { TimeTrackingResponse } from "@/app/api/time-tracking/route";

/* The canonical kanban driver, restored from before 707b7474b. Cases for
 * removed product surfaces stay removed. Add board/settings cases here.
 * LLV_KANBAN_BROWSER_TEST=1 CHROME_BIN=<chromium> bun test this file.
 * Bundles use TMPDIR; screenshots use LLV_EVIDENCE_DIR. Synthetic APIs only.
 */
const browserTest = browserCase(process.env.LLV_KANBAN_BROWSER_TEST === "1");
const LAUNCH = { headless: true, args: ["--no-sandbox"], ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) };

function response(): TimeTrackingResponse {
  return { ok: true, token: "missing", settings: {
    enabled: true, projectsRoot: "/work/Projects", workdays: [1, 2, 3, 4, 5], runAt: "19:00", hoursPerDay: 7,
    baseUrl: "https://tracker.example.com", autoCreateTickets: true, extraAuthorEmails: [], closedThrough: "2026-12-09", changedAt: null,
  }, lastRun: { at: "2026-12-10T20:00:00Z", outcome: "failed", detail: "unknown", days: [] },
  days: [{ date: "2026-12-10", plannedAt: "2026-12-10T20:00:00Z", commits: 4, untracked: 0,
    entries: (["logged", "pending", "failed", "unknown"] as const).map((status, index) => ({
      ticket: `TSK-${index + 1}`, minutes: 105, project: "game", description: "Work", via: "commit", status,
    })),
  }], ticketWrites: [{ date: "2026-12-10", project: "game", title: "Settings screen", status: "unknown" }],
  bindings: [{ taskId: "task-1", ticket: "TSK-2", title: "Settings screen", project: "game", source: "operator", at: "2026-12-10T20:00:00Z" }] };
}

/** A viewport frame proves both the popover and the target's complete text
 * fit the visible scrollport. Full-page captures cannot prove reachability. */
async function capture(page: Page, target: Locator, file: string, initial = false) {
  if (initial) await page.locator("[data-time-tracking]").evaluate(element => { element.scrollTop = 0; });
  else await target.scrollIntoViewIfNeeded();
  const geometry = await target.evaluate((element, initial) => {
    const popup = element.closest("[data-bar-more-menu]")!;
    const pane = popup.querySelector("[data-time-tracking]")!;
    const rect = (value: Element) => {
      const r = value.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const texts: { text: string; left: number; right: number; top: number; bottom: number }[] = [];
    const subjects = [element, ...(initial ? [popup.querySelector("[data-time-project]"), popup.querySelector("[data-time-ticket-writes]")].filter((value): value is Element => !!value) : [])];
    for (const subject of subjects) {
    const walker = document.createTreeWalker(subject, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent?.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width && r.height) texts.push({ text: node.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
    }
    return { viewport: { width: innerWidth, height: innerHeight }, menu: rect(popup), scrollport: rect(pane), target: rect(element),
      controls: subjects.flatMap(subject => [rect(subject), ...[...subject.querySelectorAll("button,input")].map(rect)]), texts, scrollTop: pane.scrollTop, bodyHeight: document.body.scrollHeight };
  }, initial);
  expect(geometry.menu.top).toBeGreaterThanOrEqual(0);
  expect(geometry.menu.bottom).toBeLessThanOrEqual(geometry.viewport.height);
  expect(geometry.menu.left).toBeGreaterThanOrEqual(0);
  expect(geometry.menu.right).toBeLessThanOrEqual(geometry.viewport.width);
  expect(geometry.bodyHeight).toBeLessThanOrEqual(geometry.viewport.height);
  for (const r of [geometry.target, ...geometry.texts, ...geometry.controls]) {
    expect(r.top).toBeGreaterThanOrEqual(geometry.scrollport.top - 1);
    expect(r.bottom).toBeLessThanOrEqual(geometry.scrollport.bottom + 1);
    expect(r.left).toBeGreaterThanOrEqual(geometry.scrollport.left - 1);
    expect(r.right).toBeLessThanOrEqual(geometry.scrollport.right + 1);
  }
  fs.writeFileSync(file.replace(/\.png$/, ".json"), JSON.stringify(geometry, null, 2));
  await page.screenshot({ path: file, fullPage: false });
}

describe("time tracking project settings", () => {
  browserTest("bounded scrolling, complete localized entry states and save rejection", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tt-browser-"));
    const evidence = path.join(process.env.LLV_EVIDENCE_DIR ?? scratch, "time-tracking");
    fs.mkdirSync(evidence, { recursive: true });
    let refuse = false;
    let state = response();
    const server = await serveEvidenceFixture(scratch, undefined, {
      "/api/time-tracking": async (request: Request) => {
        if (request.method === "PUT") {
          if (refuse) return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
          state.settings = { ...state.settings, ...await request.json() };
        }
        return Response.json(state);
      },
      "/api/projects/settings": { trackTime: { enabled: true }, ticketProject: "tsk", defaultTicket: null },
    });
    const browser = await chromium.launch(LAUNCH);
    try {
      for (const width of [390, 835, 1280]) for (const locale of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
        refuse = false; state = response();
        const { context, page, pageErrors } = await openFixture(browser, `${server.base}?case=time-tracking&lang=${locale}`, { width, height: 900 }, theme, locale, "reduce", width === 390, 1, new Date("2026-12-10T20:00:00Z"));
        try {
          await page.locator("[data-bar-more]").click();
          await page.locator("[data-bar-menu-head=time]").click();
          const panel = page.locator("[data-time-tracking=on]");
          await panel.waitFor({ state: "visible" });
          const prefix = path.join(evidence, `${locale}-${theme}-${width}`);
          // Initial frame includes project/global controls and their primary status.
          const settings = page.locator("[data-time-global]");
          await capture(page, settings, `${prefix}-settings.png`, true);
          expect(await page.locator("[data-time-run-at]").inputValue()).toBe("19:00");
          expect((await page.locator("[data-time-run-at]").boundingBox())!.width).toBeGreaterThanOrEqual(120);
          // Scrolling brings the complete Log now, history and status words into view.
          const history = page.locator("[data-time-history]");
          await capture(page, history, `${prefix}-history.png`);
          expect(await page.locator("[data-time-entry-status]").allTextContents()).toEqual(["logged", "pending", "failed", "unknown"].map(status => translate(locale, `fork.time.status.${status}` as Parameters<typeof translate>[1])));
          expect(await page.locator("[data-time-entry=unknown]").textContent()).toContain(translate(locale, "fork.time.unknown"));
          await capture(page, page.locator("[data-time-bindings]"), `${prefix}-bindings.png`);
          // Real focus/navigation can reach the final editable control.
          const binding = page.locator("[data-time-field=binding-task-1] input");
          await binding.focus(); expect(await binding.evaluate(element => document.activeElement === element)).toBe(true);
          refuse = true;
          await page.locator("[data-time-switch]").click();
          const alert = page.locator("[role=alert]");
          await alert.waitFor({ state: "visible" });
          expect(await panel.getAttribute("data-time-tracking")).toBe("on");
          await capture(page, alert, `${prefix}-save-error.png`);
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); server.stop(); fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 60_000);
});

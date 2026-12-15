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
  days: [{ date: "2026-12-10", plannedAt: "2026-12-10T20:00:00Z", commits: 3, untracked: 0, entries: [
    { ticket: "TSK-1", minutes: 210, project: "game", description: "Bomb mechanic", via: "commit", status: "logged" },
    { ticket: "TSK-2", minutes: 210, project: "game", description: "Settings screen", via: "task", status: "unknown" },
  ] }], ticketWrites: [{ date: "2026-12-10", project: "game", title: "Settings screen", status: "unknown" }],
  bindings: [{ taskId: "task-1", ticket: "TSK-2", title: "Settings screen", project: "game", source: "operator", at: "2026-12-10T20:00:00Z" }] };
}

describe("time tracking project settings", () => {
  browserTest("en/uk light/dark: menu, settings, unknown deliveries and save rejection", async () => {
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
      for (const width of [390, 1280]) for (const locale of ["en", "uk"] as const) for (const theme of ["light", "dark"] as const) {
        refuse = false; state = response();
        const { context, page, pageErrors } = await openFixture(browser, `${server.base}?case=time-tracking&lang=${locale}`, { width, height: 900 }, theme, locale, "reduce", width === 390, 1, new Date("2026-12-10T20:00:00Z"));
        try {
          await page.locator("[data-bar-more]").click();
          await page.locator("[data-bar-menu-head=time]").click();
          const panel = page.locator("[data-time-tracking=on]");
          await panel.waitFor({ state: "visible" });
          await expect(page.locator("[data-time-entry=unknown]").textContent()).resolves.toContain(translate(locale, "fork.time.unknown"));
          const time = page.locator("[data-time-run-at]");
          expect(await time.inputValue()).toBe("19:00");
          expect((await time.boundingBox())!.width).toBeGreaterThanOrEqual(120);
          const runSummary = await page.locator("[data-time-last-run]").boundingBox();
          expect(runSummary!.width).toBeGreaterThanOrEqual(220);
          const prefix = `${locale}-${theme}-${width}`;
          await page.screenshot({ path: path.join(evidence, `${prefix}-settings.png`), fullPage: true });
          const overflow = await panel.evaluate(element => element.scrollWidth > element.clientWidth + 1);
          expect(overflow).toBe(false);
          refuse = true;
          await page.locator("[data-time-switch]").click();
          await page.locator("[role=alert]").waitFor({ state: "visible" });
          expect(await panel.getAttribute("data-time-tracking")).toBe("on");
          await page.screenshot({ path: path.join(evidence, `${prefix}-save-error.png`), fullPage: true });
          expect(pageErrors).toEqual([]);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); server.stop(); fs.rmSync(scratch, { recursive: true, force: true }); }
  }, 60_000);
});

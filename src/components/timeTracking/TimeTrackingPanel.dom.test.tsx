import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import type { TimeTrackingResponse } from "@/app/api/time-tracking/route";

/*
 * Time tracking's page in the project's ⋯ menu (docs/design/time-tracking.md
 * §8), over a stub of its own routes. Synthetic data only: no ticket system,
 * no state directory.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent,
  FocusEvent: dom.FocusEvent, PointerEvent: dom.Event, localStorage: dom.localStorage,
});

const { createRoot } = await import("react-dom/client");
const { TimeTrackingPanel } = await import("./TimeTrackingPanel");

const answer = (over: Partial<TimeTrackingResponse["settings"]> = {}): TimeTrackingResponse => ({
  ok: true,
  token: "missing",
  settings: {
    enabled: false, projectsRoot: "/work/Projects", workdays: [1, 2, 3, 4, 5], runAt: "19:00", hoursPerDay: 7, baseUrl: "",
    autoCreateTickets: true, extraAuthorEmails: [], closedThrough: null, changedAt: null, ...over,
  },
  lastRun: { at: "2026-12-10T17:00:00.000Z", outcome: "ok", days: ["2026-12-10"] },
  days: [{ date: "2026-12-10", plannedAt: "2026-12-10T17:00:00.000Z", commits: 4, untracked: 1, entries: [
    { ticket: "GAME-12", minutes: 315, description: "Bomb mechanic", project: "game", via: "commit", status: "logged" },
    { ticket: "GAME-30", minutes: 105, description: "Settings screen", project: "game", via: "created", status: "failed", error: "400: refused" },
  ] }],
  bindings: [{ taskId: "task-1", ticket: "GAME-30", source: "created", project: "game", title: "Settings screen", at: "2026-12-10T17:00:00.000Z" }],
});

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
function serve(list: TimeTrackingResponse, rejectSave = false) {
  calls = [];
  let current = list;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : null };
    calls.push(call);
    if (call.url === "/api/time-tracking" && call.method === "PUT") {
      if (rejectSave) return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
      current = { ...current, settings: { ...current.settings, ...(call.body as object) } };
      return Response.json(current);
    }
    if (call.url === "/api/time-tracking") return Response.json(current);
    if (call.url.startsWith("/api/projects/settings")) {
      const body = call.body as { trackTime?: boolean } | null;
      return Response.json({ ok: true, project: "game", trackTime: { enabled: body?.trackTime ?? true, changedAt: null, changedBy: null }, ticketProject: null, defaultTicket: null });
    }
    if (call.url === "/api/time-tracking/bindings") return Response.json({ ok: true });
    return Response.json({ error: "not_found" }, { status: 404 });
  }) as typeof fetch;
}

const originalFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount()); root = undefined;
  document.body.innerHTML = ""; setLocale("en");
  globalThis.fetch = originalFetch;
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function mount() {
  const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(<TimeTrackingPanel project="game" />); });
  await settle(); await settle();
  return host;
}
const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => { (element as HTMLElement).click(); });
  await settle(); await settle();
};
const puts = (url: string) => calls.filter(call => call.method === "PUT" && call.url === url).map(call => call.body);

for (const lang of ["en", "uk"] as const) test(`${lang}: the project's switch, the settings, the latest day and the task's ticket`, async () => {
  setLocale(lang);
  serve(answer());
  const host = await mount();
  expect(host.querySelector("[data-time-tracking]")!.getAttribute("data-time-tracking")).toBe("off");
  expect(host.textContent).toContain(translate(lang, "fork.time.project"));
  expect(host.textContent).toContain(translate(lang, "fork.time.enabled.off"));
  expect(host.querySelector("[data-time-token]")!.getAttribute("data-time-token")).toBe("missing");
  expect([...host.querySelectorAll("[data-time-day][aria-pressed='true']")].map(node => node.getAttribute("data-time-day"))).toEqual(["1", "2", "3", "4", "5"]);
  expect([...host.querySelectorAll("[data-time-entry]")].map(node => node.getAttribute("data-time-entry"))).toEqual(["logged", "failed"]);
  expect(host.querySelector("[data-time-day-row='2026-12-10']")!.textContent).toContain("5:15");
  expect(host.querySelector<HTMLInputElement>("[data-time-field='binding-task-1'] input")!.value).toBe("GAME-30");
  expect(host.querySelector<HTMLButtonElement>("[data-time-run]")!.disabled).toBe(true);
});

test("turning it on, a six-day week and leaving one project out each save on their own", async () => {
  serve(answer());
  const host = await mount();
  await click(host.querySelector("[data-time-switch]"));
  expect(host.querySelector("[data-time-tracking]")!.getAttribute("data-time-tracking")).toBe("on");
  expect(host.textContent).toContain(translate("en", "fork.time.enabled.on", { time: "19:00" }));
  await click(host.querySelector("[data-time-day='6']"));
  expect(puts("/api/time-tracking")).toEqual([{ enabled: true }, { workdays: [1, 2, 3, 4, 5, 6] }]);
  await click(host.querySelector("[data-time-project-switch]"));
  expect(puts("/api/projects/settings")).toEqual([{ project: "game", trackTime: false }]);
  expect(host.textContent).toContain(translate("en", "fork.time.project.off"));
  expect(host.querySelector<HTMLButtonElement>("[data-time-run]")!.disabled).toBe(false);
});

test("the last workday cannot be turned off", async () => {
  serve(answer({ workdays: [3] }));
  const host = await mount();
  await click(host.querySelector("[data-time-day='3']"));
  expect(puts("/api/time-tracking")).toEqual([]);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: a 400 save refusal keeps the saved switch and shows an error`, async () => {
  setLocale(lang);
  serve(answer(), true);
  const host = await mount();
  await click(host.querySelector("[data-time-switch]"));
  expect(host.querySelector("[data-time-tracking]")!.getAttribute("data-time-tracking")).toBe("off");
  expect(host.querySelector("[role=alert]")?.textContent).toBe(translate(lang, "fork.time.saveFailed"));
});

for (const status of ["sending", "unknown"] as const) test(`${status} time and ticket writes visibly require checking TaskFlow`, async () => {
  const data = answer();
  data.days[0].entries[0].status = status;
  data.ticketWrites = [{ status, title: "Settings screen", date: "2026-12-10", project: "game" }];
  serve(data);
  const host = await mount();
  expect(host.querySelector("[data-time-entry=unknown]")?.textContent).toContain(translate("en", "fork.time.unknown"));
  expect(host.querySelector("[data-time-ticket-writes]")?.textContent).toContain(translate("en", "fork.time.unknown"));
});


for (const lang of ["en", "uk"] as const) test(`${lang}: every entry has a visible status word`, async () => {
  setLocale(lang);
  const data = answer();
  data.days[0].entries = (["logged", "pending", "failed", "unknown", "sending"] as const).map(status => ({ ticket: "TSK-1", minutes: 15, project: "game", via: "commit", description: "Work", status }));
  serve(data);
  const host = await mount();
  expect([...host.querySelectorAll("[data-time-entry-status]")].map(node => node.textContent)).toEqual(["logged", "pending", "failed", "unknown", "unknown"].map(status => translate(lang, `fork.time.status.${status}` as Parameters<typeof translate>[1])));
});

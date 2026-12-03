import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { MergeReadiness } from "@/lib/forge/mergeReadiness";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

/* docs/design/board-columns.md §6–§7: the review screen as the operator
   uses it. Every read and the Merge press go through injected ports; waits
   run on a virtual clock. */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  matchMedia: dom.matchMedia.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { MergeReview } = await import("./MergeReview");
const { ALBUM_RETRY_MS } = await import("./useMergeReview");

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-11-07T12:00:00Z");
const task = { id: "t1", project: "fixture", text: "Board columns", status: "assigned", placement: "unplaced", assignments: [], createdAt: "2026-11-07T08:00:00Z", updatedAt: "2026-11-07T08:00:00Z",
  summary: { headline: "Four columns on the desktop board", text: "Inbox, In Progress, Ready To Merge and Done.", author: { kind: "operator" }, updatedAt: "2026-11-07T11:00:00Z" } } as unknown as BoardTask;
const lane = { id: "l1", project: "fixture", state: "completed", closedAt: "2026-11-07T11:30:00Z", stages: [], runs: [] } as unknown as Pipeline;
const ready: MergeReadiness = { pr: { number: 24, url: "https://github.com/o/r/pull/24", state: "open", isDraft: false, head: HEAD }, reviewedHead: HEAD, headInChain: true,
  checks: [{ name: "build", verdict: "green" }], mergeStateStatus: "CLEAN", reviewPassed: true, reviews: [{ stageId: "review", verdict: "passed", summary: "No findings" }], readAt: "2026-11-07T12:00:00Z" };

type Call = { url: string; method: string; body?: string };
let calls: Call[] = [];
let timers: Array<{ run: () => void; ms: number }> = [];
let applied: Pipeline[] = [];
let answers: Record<string, () => Response> = {};
const ports = {
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const key = Object.keys(answers).find((prefix) => url.startsWith(prefix) && (method === "PATCH") === prefix.startsWith("PATCH "));
    const found = answers[`${method === "PATCH" ? "PATCH " : ""}${url}`] ?? (key ? answers[key] : undefined);
    return found ? found() : new Response("{}", { status: 404 });
  }) as typeof fetch,
  later: (run: () => void, ms: number) => { const entry = { run, ms }; timers.push(entry); return () => { timers = timers.filter((held) => held !== entry); }; },
  requestId: () => "board-fixed-1",
  applyPipeline: (pipeline: Pipeline) => { applied.push(pipeline); },
};

let host: HTMLElement;
let root: Root;
let closed = 0;
async function render(readiness: MergeReadiness | null = ready, album: unknown = { items: [], indexing: false }, albumStatus = 200) {
  answers = {
    "/api/tasks/t1/prototypes": () => Response.json({ rounds: [] }),
    "/api/tasks/t1/album?limit=200": () => Response.json(album, { status: albumStatus }),
    "/api/pipelines/l1/merge-readiness": () => (readiness ? Response.json(readiness) : new Response("{}", { status: 500 })),
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  const opener = document.createElement("button");
  opener.setAttribute("data-opener", "");
  document.body.appendChild(opener);
  opener.focus();
  root = createRoot(host);
  await act(async () => {
    root.render(<MergeReview task={task} title="Board columns" pipeline={lane} pr={{ number: 24, url: "https://github.com/o/r/pull/24", state: "open" }} others={0} nowMs={NOW} onClose={() => { closed += 1; }} ports={ports} />);
  });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
}
const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
const button = () => document.querySelector<HTMLButtonElement>("[data-merge-review-button]");

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  calls = []; timers = []; applied = []; closed = 0;
});
afterAll(() => { dom.close(); });

test("the summary-only layout: what changed, checks and verdict, the PR link, and an enabled Merge", async () => {
  await render();
  expect(dialog().getAttribute("aria-modal")).toBe("true");
  expect(dialog().querySelector("[data-merge-review-summary]")!.textContent).toContain("Four columns on the desktop board");
  expect(dialog().querySelector("[data-merge-review-media]")).toBeNull();
  expect(dialog().querySelector("[data-review-verdict='passed']")!.textContent).toContain("No findings");
  expect(dialog().querySelector("[data-pr-checks='green']")!.textContent).toBe("build: passed");
  expect(dialog().querySelector<HTMLAnchorElement>("[data-merge-review-pr='24']")!.href).toBe("https://github.com/o/r/pull/24");
  expect(dialog().querySelector("[data-merge-state]")!.getAttribute("data-merge-state")).toBe("ready");
  expect(dialog().querySelector("[data-merge-review-state-title]")!.textContent).toBe("Ready to merge");
  expect(dialog().querySelector("[data-merge-review-state-detail]")).toBeNull();
  expect(dialog().querySelector("[data-merge-review-pr='24']")!.textContent).toBe("#24");
  expect(button()!.disabled).toBe(false);
});

test("Merge sends retry-merge with the operator's flag and shows the request", async () => {
  await render();
  answers["PATCH /api/pipelines/l1"] = () => Response.json({ ok: true, pipeline: { ...lane, merge: { state: "queued" } } });
  await act(async () => { button()!.click(); });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  const patch = calls.find((call) => call.method === "PATCH")!;
  expect(patch.url).toBe("/api/pipelines/l1");
  expect(JSON.parse(patch.body!)).toEqual({ action: "retry-merge", operatorRequest: true, clientRequestId: "board-fixed-1" });
  expect(applied).toHaveLength(1);
  expect(dialog().querySelector("[data-merge-state]")!.getAttribute("data-merge-state")).toBe("requested");
  expect(button()).toBeNull();
});

test("a 409 names the refusal in the footer, reads the facts again and does not offer the same merge", async () => {
  await render();
  answers["PATCH /api/pipelines/l1"] = () => Response.json({ error: "lane has not met the review merge bar" }, { status: 409 });
  answers["/api/pipelines/l1/merge-readiness"] = () => Response.json({ ...ready, reviewPassed: false, reviews: [{ stageId: "review", verdict: "failed", summary: "Reopened" }] });
  await act(async () => { button()!.click(); });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  expect(dialog().querySelector("[data-merge-state]")!.getAttribute("data-merge-state")).toBe("refused");
  expect(dialog().querySelector("[data-merge-review-state-title]")!.textContent).toBe("Merge refused");
  expect(dialog().querySelector("[data-merge-review-refusal]")!.textContent).toBe("This work's review no longer counts as passed; reopen the review");
  expect(dialog().querySelectorAll("[data-merge-review-refusal]")).toHaveLength(1);
  expect(calls.filter((call) => call.url.endsWith("/merge-readiness"))).toHaveLength(2);
  expect(dialog().querySelector("[data-review-verdict='passed']")).toBeNull();
  expect(button()!.disabled).toBe(true);
});

test("a reason this screen has no word for still lets the operator press again", async () => {
  await render();
  answers["PATCH /api/pipelines/l1"] = () => Response.json({ error: "only the operator can merge outside the merge setting" }, { status: 409 });
  await act(async () => { button()!.click(); });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  expect(dialog().querySelector("[data-merge-review-state-title]")!.textContent).toBe("Merge refused");
  expect(dialog().querySelector("[data-merge-review-refusal]")!.textContent).toBe("Reason: only the operator can merge outside the merge setting");
  expect(button()!.disabled).toBe(false);
});

test("the dialog reads no evidence-record list and shows the title once", async () => {
  await render();
  expect(calls.some((call) => call.url.endsWith("/changes"))).toBe(false);
  expect(dialog().textContent).not.toContain("evidence/");
  const twin = { ...task, summary: { ...task.summary!, headline: "Board column" } } as unknown as BoardTask;
  await act(async () => { root.render(<MergeReview task={twin} title="Board columns" pipeline={lane} pr={null} others={0} nowMs={NOW} onClose={() => {}} ports={ports} />); });
  expect(dialog().querySelector(".merge-review-headline")).toBeNull();
});

test("a stale merge refusal whose recovery read fails still explains the failure", async () => {
  await render();
  answers["PATCH /api/pipelines/l1"] = () => Response.json({ error: "the merge is queued; only a stopped merge can be tried again" }, { status: 409 });
  answers["/api/pipelines/l1"] = () => new Response("{}", { status: 503 });
  await act(async () => { button()!.click(); });
  await act(async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); });
  expect(dialog().querySelector("[data-merge-review-refusal]")!.textContent).toContain("Delegatus did not answer");
  expect(button()!.disabled).toBe(false);
});

test("red checks and a moved head disable Merge with their reason", async () => {
  await render({ ...ready, checks: [{ name: "privacy-publication", verdict: "red" }] });
  expect(dialog().querySelector("[data-merge-review-state-title]")!.textContent).toBe("A check failed");
  expect(dialog().querySelector("[data-merge-review-state-detail]")!.textContent).toBe("Merge stays off until «privacy-publication» passes");
  expect(button()!.disabled).toBe(true);
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  await render({ ...ready, headInChain: false, pr: { ...ready.pr!, head: "b".repeat(40) } });
  expect(dialog().querySelector("[data-merge-state]")!.getAttribute("data-merge-state")).toBe("head-mismatch");
  expect(dialog().querySelector("[data-merge-review-state-text]")!.textContent).toContain("bbbbbbb");
  expect(button()!.disabled).toBe(true);
});

test("focus moves in, Tab stays inside, Escape closes and the backdrop closes", async () => {
  await render();
  expect(document.activeElement?.hasAttribute("data-merge-review-close")).toBe(true);
  const focusables = [...dialog().querySelectorAll<HTMLElement>("a[href], button:not([disabled])")];
  focusables.at(-1)!.focus();
  await act(async () => { focusables.at(-1)!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Tab", bubbles: true }) as unknown as Event); });
  expect(document.activeElement).toBe(focusables[0]!);
  await act(async () => { document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event); });
  expect(closed).toBe(1);
  await act(async () => { (document.querySelector("[data-merge-review]") as HTMLElement).click(); });
  expect(closed).toBe(2);
});

test("an album still indexing is read again on the virtual clock, at most three more times", async () => {
  await render(ready, { items: [], indexing: true });
  expect(dialog().querySelector("[data-merge-review-media='indexing']")).not.toBeNull();
  for (let round = 0; round < 5; round += 1) {
    const next = timers.shift();
    if (!next) break;
    expect(next.ms).toBe(ALBUM_RETRY_MS);
    await act(async () => { next.run(); for (let i = 0; i < 10; i++) await Promise.resolve(); });
  }
  expect(calls.filter((call) => call.url.startsWith("/api/tasks/t1/album")).length).toBe(4);
  expect(timers).toHaveLength(0);
  expect(dialog().querySelector("[data-merge-review-media='indexing']")).not.toBeNull();
});


test("a failed media read explains the missing evidence and offers the album", async () => {
  await render(ready, {}, 503);
  expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Some visual evidence could not be read");
  expect(dialog().querySelector("[data-merge-review-media-error] button")?.textContent).toBe("Open task album");
});

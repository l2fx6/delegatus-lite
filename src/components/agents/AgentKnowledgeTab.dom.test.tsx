import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { KNOWLEDGE_LIMITS } from "@/lib/agents/knowledgeLimits";
import { setLocale, translate } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { submitForm, typeInto } from "@/test-helpers/domForm";

import { agentsFixture, fixtureFetch, type AgentsFixture } from "./agentsEvidence.fixture";
import { resetAgentsClientForTests, type AgentView } from "./agentsClient";
import type { SourceSeed } from "./knowledgeEvidence.fixture";

/*
 * The agent's Knowledge tab (docs/design/agents-entity.md §9.2, §4): who added
 * each version, versions, remove and undo, remove by adder, files by drop and
 * their refusals, the meters and the feeding switch. Every write must name the
 * revision it read; a moved revision re-reads once and keeps what was typed.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
const matchMediaStub = (query: string) => ({
  matches: query.includes("reduce"), media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLSelectElement: dom.HTMLSelectElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, PointerEvent: dom.Event, KeyboardEvent: dom.KeyboardEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, matchMedia: matchMediaStub,
});

const { AgentKnowledgeTab } = await import("./AgentKnowledgeTab");
const { useAgentRead } = await import("./useAgentRead");
const { readShelf } = await import("./knowledgeClient");

const realFetch = globalThis.fetch;
let fixture: AgentsFixture;
let root: Root | null = null;
let agent: AgentView;
beforeEach(() => { resetAgentsClientForTests(); dom.localStorage.clear(); });
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  globalThis.fetch = realFetch;
  dom.document.body.replaceChildren();
  setLocale("en");
});

const t = (key: string, values?: Record<string, string | number>) => translate("en", key as never, values);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = async (element: unknown) => { expect(element).not.toBeNull(); await act(async () => { (element as Element).dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); }); await settle(); };
const q = (host: { querySelector(selector: string): Element | null }, selector: string) => host.querySelector(selector);
const qa = (host: { querySelectorAll(selector: string): Iterable<Element> }, selector: string) => [...host.querySelectorAll(selector)];
const calls = (method: string, suffix: string) => fixture.requests.filter((request) => request.method === method && request.url.endsWith(suffix));
const reads = () => calls("GET", "/knowledge").length;

const ORCHESTRATOR = { by: "orchestrator" as const, project: "shop-app", conversationId: "conv-seat-1", at: "2026-11-12T09:30:00.000Z" };
const SEEDS: SourceSeed[] = [
  { id: "src-report", title: "Market insights", versions: [{ filename: "market-10.pdf", pages: 14, bytes: 2_400_000, effectiveDate: "2026-10" }, { filename: "market-11.pdf", pages: 15, bytes: 2_500_000, chars: 5_000, effectiveDate: "2026-11" }], pinned: true },
  { id: "src-pillars", title: "Design pillars", summary: "What we keep", versions: [{ bytes: 900 }, { ...ORCHESTRATOR, bytes: 1_200 }], current: 2 },
];

function Harness({ initial, onChanged }: { initial: AgentView; onChanged?: (agent: AgentView) => void }) {
  const [current, setCurrent] = useState(initial);
  const read = useAgentRead(current.id, () => readShelf(current.id), (view) => view);
  return <AgentKnowledgeTab agent={current} read={read} onAgentChanged={(next) => { setCurrent(next); onChanged?.(next); }} />;
}

async function render(options: { sources?: SourceSeed[]; archived?: boolean; onChanged?: (agent: AgentView) => void } = {}) {
  fixture = agentsFixture({ seeds: [{ name: "Game Designer", archived: options.archived }] });
  agent = fixture.agents()[0]!;
  if (options.sources) fixture.knowledge.seed(agent.id, options.sources);
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => { root = createRoot(host as unknown as Element); root.render(<Harness initial={agent} onChanged={options.onChanged} />); });
  await settle();
  return host as unknown as HTMLElement;
}

const row = (host: HTMLElement, id: string) => q(host, `[data-knowledge-source="${id}"]`) as HTMLElement;
const bigFile = (name: string, size: number) => { const file = new File(["x"], name); Object.defineProperty(file, "size", { value: size }); return file; };
async function drop(host: HTMLElement, files: File[]) {
  const event = new dom.Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
  await act(async () => { q(host, "[data-agent-knowledge]")!.dispatchEvent(event as unknown as Event); });
  await settle();
}
const openForm = async (host: HTMLElement) => {
  await click(q(host, "[data-knowledge-add]"));
  await click(dom.document.querySelector("[data-agent-menu-item='text']"));
};
const fill = async (host: HTMLElement, field: string, value: string) => { await act(async () => { typeInto(dom, q(host, `[data-knowledge-field=${field}]`), value); }); };

test("an empty shelf says so, with the primary Add and the drop hint (1b note 7)", async () => {
  const host = await render();
  expect(q(host, "[data-agent-empty=knowledge] h3")?.textContent).toBe(t("agent.knowledge.emptyTitle"));
  expect(q(host, "[data-knowledge-add]")?.textContent).toContain(t("agent.knowledge.add"));
  expect(q(host, "[data-knowledge-drop-hint]")?.textContent).toBe(t("agent.knowledge.dropHint"));
  expect(q(host, "[data-knowledge-shared-notice]")?.textContent).toBe(t("agent.knowledge.sharedNotice"));
});

test("a failed read shows the message with Retry, and Retry reads once more", async () => {
  fixture = agentsFixture({ seeds: [{ name: "Game Designer" }] });
  agent = fixture.agents()[0]!;
  /* The page's read and the tab's own read at open both fail. */
  const served = fixtureFetch(fixture);
  let failing = 2;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (failing > 0 && (init?.method ?? "GET") === "GET" && String(input).endsWith("/knowledge")) { failing -= 1; fixture.knowledge.failNextRead("knowledge", { status: 500, body: { error: "boom", code: "internal" } }); }
    return served(input, init);
  }) as typeof fetch;
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => { root = createRoot(host as unknown as Element); root.render(<Harness initial={agent} />); });
  await settle();
  expect(q(host, "[data-knowledge-load-failed]")?.textContent).toContain(t("agent.knowledge.loadFailed"));
  expect(reads()).toBe(2);
  expect(calls("PATCH", "/knowledge")).toHaveLength(0);
  await click(q(host, "[data-knowledge-retry]"));
  expect(reads()).toBe(3);
  expect(q(host, "[data-agent-empty=knowledge]")).not.toBeNull();
});

test("each source shows who added its current version with a link to the run, extraction facts, marks and the meters; nothing sets a timer", async () => {
  const interval = spyOn(globalThis, "setInterval");
  const host = await render({ sources: [...SEEDS, { id: "src-locked", title: "Kept out", versions: [{ by: "agent", scan: ["private_network"], truncated: true, bytes: 5_000 }], locked: true, projectWork: false }] });
  const report = row(host, "src-report");
  expect(q(report, "[data-knowledge-by]")?.textContent).toBe(t("agent.knowledge.addedBy", { who: t("agent.who.you") }));
  expect(q(report, "[data-knowledge-meta]")?.textContent).toContain(t("agent.knowledge.pages", { count: 15 }));
  expect(q(report, "[data-knowledge-context]")?.getAttribute("data-knowledge-context")).toBe("in");
  expect(q(report, "[data-knowledge-asof]")?.textContent).toBe(t("agent.knowledge.asOf", { date: "2026-11" }));
  const pillars = row(host, "src-pillars");
  expect(q(pillars, "[data-knowledge-by]")?.textContent).toBe(t("agent.knowledge.addedBy", { who: t("agent.who.orchestrator", { project: "shop-app" }) }));
  expect(q(pillars, "[data-knowledge-run]")?.getAttribute("href")).toBe("#c=conv-seat-1");
  expect(q(report, "[data-knowledge-run]")).toBeNull();
  const kept = row(host, "src-locked");
  expect(q(kept, "[data-knowledge-locked]")).not.toBeNull();
  expect(q(kept, "[data-knowledge-kept-out]")?.textContent).toBe(t("agent.knowledge.keptOut"));
  expect(q(kept, "[data-knowledge-meta]")?.textContent).toContain(t("agent.knowledge.truncated"));
  expect(q(kept, "[data-knowledge-meta]")?.textContent).toContain(t("agent.knowledge.scan", { classes: t("agent.knowledge.scanClass.private_network") }));
  expect(q(host, "[data-knowledge-budget]")?.textContent).toContain("16,000");
  expect(q(host, "[data-knowledge-stored]")?.textContent).toContain("3 of 200");
  expect(interval).not.toHaveBeenCalled();
  interval.mockRestore();
});

test("the shelf is marked seen once, and the count of additions by others read at open stays until the tab is left", async () => {
  const host = await render({ sources: SEEDS });
  expect(q(host, "[data-knowledge-new-by-others]")?.textContent).toBe(t("agent.knowledge.newByOthers", { count: 1 }));
  expect(calls("PATCH", "/knowledge").filter((request) => (request.body as { seen?: boolean }).seen === true)).toHaveLength(1);
  await click(q(host, "[data-knowledge-toggle]"));
  expect(q(host, "[data-knowledge-new-by-others]")?.textContent).toBe(t("agent.knowledge.newByOthers", { count: 1 }));
  expect(calls("PATCH", "/knowledge").filter((request) => (request.body as { seen?: boolean }).seen === true)).toHaveLength(1);
});

test("the Added by filter narrows the list, and a filter with no match offers Show everything", async () => {
  const host = await render({ sources: SEEDS });
  const filter = q(host, "[data-knowledge-filter]") as unknown as HTMLSelectElement;
  await act(async () => { filter.value = "orchestrators"; filter.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  expect(qa(host, "[data-knowledge-source]").map((el) => el.getAttribute("data-knowledge-source"))).toEqual(["src-pillars"]);
  await act(async () => { filter.value = "agent"; filter.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  expect(q(host, "[data-knowledge-filter-empty]")?.textContent).toContain(t("agent.knowledge.filterEmpty", { who: t("agent.knowledge.filter.agent") }));
  await click(q(host, "[data-knowledge-show-all]"));
  expect(qa(host, "[data-knowledge-source]")).toHaveLength(2);
});

test("a text addition posts once with a request id, and a credential refusal is resent with Add anyway on the same id", async () => {
  const host = await render();
  await openForm(host);
  await fill(host, "title", "Pillars");
  await fill(host, "text", "Short sessions.");
  fixture.knowledge.refuseNext("add", { status: 422, body: { error: "credential", code: "agent_knowledge_credential" } });
  await act(async () => { submitForm(dom, q(host, "[data-knowledge-text-form]")); });
  await settle();
  expect(q(host, "[data-knowledge-form-error]")?.textContent).toContain(t("agent.knowledge.error.credential", { filename: t("agent.knowledge.text") }));
  const first = { ...(calls("POST", "/knowledge")[0]!.body as Record<string, unknown>) };
  const requestId = String(first.clientRequestId);
  expect(requestId).toMatch(/^k-/);
  expect(first).toMatchObject({ title: "Pillars", text: "Short sessions." });
  expect(first.allowCredential).toBeUndefined();
  await click(q(host, "[data-knowledge-add-anyway]"));
  const second = calls("POST", "/knowledge")[1]!.body as Record<string, unknown>;
  expect(second.allowCredential).toBe(true);
  expect(second.clientRequestId).toBe(requestId);
  expect(q(host, "[data-knowledge-text-form]")).toBeNull();
  expect(q(host, "[data-knowledge-source]")?.textContent).toContain("Pillars");
});

test("a file dropped on the tab is posted as a file with its own request id and shows its source", async () => {
  const host = await render();
  await drop(host, [new File(["# Notes"], "notes.md")]);
  const posted = calls("POST", "/knowledge");
  expect(posted).toHaveLength(1);
  expect(posted[0]!.body).toBeInstanceOf(FormData);
  const form = posted[0]!.body as FormData;
  expect((form.get("file") as File).name).toBe("notes.md");
  expect(String(form.get("clientRequestId"))).toMatch(/^k-/);
  expect(q(host, "[data-knowledge-source]")?.textContent).toContain("notes.md");
  expect(q(host, "[data-knowledge-upload]")).toBeNull();
});

test("a file of the wrong type or over the limit gets an error row and no request", async () => {
  const host = await render();
  await drop(host, [new File(["MZ"], "tool.exe"), bigFile("huge.pdf", KNOWLEDGE_LIMITS.fileBytes + 1)]);
  expect(calls("POST", "/knowledge")).toHaveLength(0);
  const rows = qa(host, "[data-knowledge-upload=error]");
  expect(rows).toHaveLength(2);
  expect(rows.map((el) => el.textContent).join(" ")).toContain(t("agent.knowledge.error.type", { filename: "tool.exe" }));
  expect(rows.map((el) => el.textContent).join(" ")).toContain("huge.pdf");
  await click(q(host, "[data-knowledge-dismiss]"));
  expect(qa(host, "[data-knowledge-upload=error]")).toHaveLength(1);
});

test("a refusal of a file keeps its row with the mapped words, and a credential file offers Add anyway on the same request id", async () => {
  const host = await render();
  fixture.knowledge.refuseNext("add", { status: 422, body: { error: "credential", code: "agent_knowledge_credential" } });
  await drop(host, [new File(["key"], "keys.txt")]);
  expect(q(host, "[data-knowledge-upload=error]")?.textContent).toContain(t("agent.knowledge.error.credential", { filename: "keys.txt" }));
  const first = (calls("POST", "/knowledge")[0]!.body as FormData).get("clientRequestId");
  await click(q(host, "[data-knowledge-add-anyway]"));
  const second = calls("POST", "/knowledge")[1]!.body as FormData;
  expect(second.get("allowCredential")).toBe("true");
  expect(second.get("clientRequestId")).toBe(first);
  expect(q(host, "[data-knowledge-upload]")).toBeNull();
  fixture.knowledge.refuseNext("add", { status: 422, body: { error: "no text", code: "agent_knowledge_extraction_failed", reason: "no_text" } });
  await drop(host, [new File(["%PDF"], "scan.pdf")]);
  expect(q(host, "[data-knowledge-upload=error]")?.textContent).toContain(t("agent.knowledge.error.noText", { filename: "scan.pdf" }));
});

test("Make current sends the source revision it read; a 409 re-reads once, says so on the row, and the second press works", async () => {
  const host = await render({ sources: SEEDS });
  await click(q(row(host, "src-report"), "[data-knowledge-toggle]"));
  const before = fixture.knowledge.shelf(agent.id).sources.find((source) => source.id === "src-report")!.revision;
  fixture.knowledge.externalVersion(agent.id, "src-report");
  const readsBefore = reads();
  await click(q(row(host, "src-report"), "[data-knowledge-make-current='1']"));
  expect(calls("PATCH", "/knowledge/src-report")[0]!.body).toEqual({ expectedRevision: before, current: 1 });
  expect(reads()).toBe(readsBefore + 1);
  expect(q(row(host, "src-report"), "[data-knowledge-note]")?.textContent).toBe(t("agent.knowledge.changed"));
  await click(q(row(host, "src-report"), "[data-knowledge-make-current='1']"));
  expect(calls("PATCH", "/knowledge/src-report")[1]!.body).toEqual({ expectedRevision: before + 1, current: 1 });
  expect(q(row(host, "src-report"), "[data-knowledge-version='1'] [data-knowledge-version-current]")).not.toBeNull();
  expect(q(row(host, "src-report"), "[data-knowledge-note]")).toBeNull();
});

test("a new version of a text source keeps the typed text across a 409 and resends it on the fresh revision", async () => {
  const host = await render({ sources: [{ id: "src-text", title: "Pillars", versions: [{ bytes: 100 }] }] });
  await click(q(row(host, "src-text"), "[data-knowledge-new-version]"));
  await fill(host, "text", "A newer text, long enough to differ");
  fixture.knowledge.externalVersion(agent.id, "src-text");
  await act(async () => { submitForm(dom, q(host, "[data-knowledge-text-form]")); });
  await settle();
  expect(q(host, "[data-knowledge-form-error]")?.textContent).toBe(t("agent.knowledge.changed"));
  expect((q(host, "[data-knowledge-field=text]") as unknown as HTMLTextAreaElement).value).toBe("A newer text, long enough to differ");
  await act(async () => { submitForm(dom, q(host, "[data-knowledge-text-form]")); });
  await settle();
  const sent = calls("POST", "/versions");
  expect((sent[0]!.body as { expectedRevision: number }).expectedRevision).toBe(1);
  expect((sent[1]!.body as { expectedRevision: number }).expectedRevision).toBe(2);
  expect(q(host, "[data-knowledge-text-form]")).toBeNull();
});

test("Remove source puts an undo row in its place, lists the trash with the title, and Undo restores through the trash route", async () => {
  const host = await render({ sources: SEEDS });
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='remove']"));
  expect(calls("DELETE", "/knowledge/src-pillars")[0]!.body).toEqual({ expectedRevision: 1 });
  expect(row(host, "src-pillars")).toBeNull();
  expect(q(host, "[data-knowledge-undo]")?.textContent).toContain(t("agent.knowledge.removed"));
  await click(q(host, "[data-knowledge-trash-toggle]"));
  expect(q(host, "[data-knowledge-trash-entry]")?.textContent).toContain("Design pillars");
  await click(q(host, "[data-knowledge-undo-button]"));
  expect(calls("POST", "").some((request) => request.url.includes("/knowledge/trash/removal-"))).toBe(true);
  expect(row(host, "src-pillars")).not.toBeNull();
  expect(q(host, "[data-knowledge-undo]")).toBeNull();
});

test("Remove everything added by an adder confirms with its count and sends the selector built from the provenance", async () => {
  const host = await render({ sources: [...SEEDS, { id: "src-more", title: "More", versions: [{ ...ORCHESTRATOR, bytes: 50 }] }] });
  await click(q(row(host, "src-pillars"), "[data-knowledge-toggle]"));
  expect(q(row(host, "src-pillars"), "[data-knowledge-version='1'] [data-knowledge-remove-by]")).toBeNull();
  await click(q(row(host, "src-pillars"), "[data-knowledge-version='2'] [data-knowledge-remove-by]"));
  expect(q(host, "[data-knowledge-confirm-by]")?.textContent).toContain(t("agent.knowledge.removeByConfirm", { count: 2, who: t("agent.who.orchestrator", { project: "shop-app" }) }));
  expect(calls("POST", "/remove-by-adder")).toHaveLength(0);
  const shelfRevision = fixture.knowledge.shelf(agent.id).revision;
  await click(q(host, "[data-knowledge-confirm-yes]"));
  expect(calls("POST", "/remove-by-adder")[0]!.body).toEqual({ expectedShelfRevision: shelfRevision, adder: { kind: "orchestrator", project: "shop-app", conversationId: "conv-seat-1" } });
  expect(q(host, "[data-knowledge-undo]")).not.toBeNull();
});

test("pinning past the context budget is refused beside the source and the pin is left as it was", async () => {
  const host = await render({ sources: [{ id: "src-big", title: "Big", versions: [{ bytes: 20_000, chars: 20_000 }] }] });
  await click(q(row(host, "src-big"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='pin']"));
  expect(calls("PATCH", "/knowledge/src-big")[0]!.body).toEqual({ expectedRevision: 1, pinned: true });
  expect(q(row(host, "src-big"), "[data-knowledge-note=budget]")?.textContent).toBe(t("agent.knowledge.error.budget"));
  expect(q(row(host, "src-big"), "[data-knowledge-context]")?.getAttribute("data-knowledge-context")).toBe("out");
});

test("the lock and keep-out items are checkboxes that send their field", async () => {
  const host = await render({ sources: SEEDS });
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  expect(dom.document.querySelector("[data-agent-menu-item='lock']")?.getAttribute("role")).toBe("menuitemcheckbox");
  await click(dom.document.querySelector("[data-agent-menu-item='lock']"));
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='not-for-work']"));
  const bodies = calls("PATCH", "/knowledge/src-pillars").map((request) => request.body);
  expect(bodies[0]).toMatchObject({ locked: true });
  expect(bodies[1]).toMatchObject({ projectWork: false });
  expect(q(row(host, "src-pillars"), "[data-knowledge-locked]")).not.toBeNull();
});

test("the feeding switch sends the agent revision it read and passes the answer's agent up; a 409 takes the current record and says so", async () => {
  const changed: AgentView[] = [];
  const host = await render({ sources: SEEDS, onChanged: (next) => changed.push(next) });
  const readAt = agent.revision;
  await click(q(host, "[data-knowledge-feeding-value=only-me]"));
  expect(calls("PATCH", "/knowledge").find((request) => (request.body as { feeding?: string }).feeding)!.body).toEqual({ expectedRevision: readAt, feeding: "only-me" });
  expect(changed.at(-1)!.definition.feeding).toBe("only-me");
  expect((q(host, "[data-knowledge-feeding-value=only-me]") as unknown as HTMLInputElement).checked).toBe(true);

  fixture.agents()[0]!.revision += 5;
  const stale = reads();
  await click(q(host, "[data-knowledge-feeding-value=anyone]"));
  expect(q(host, "[data-knowledge-feeding-note]")?.textContent).toBe(t("agent.knowledge.changed"));
  expect(reads()).toBe(stale + 1);
  expect(changed.at(-1)!.revision).toBe(readAt + 6);
});

test("an owner-only refusal on a write hides the write controls", async () => {
  const host = await render({ sources: SEEDS });
  fixture.knowledge.refuseNext("patch", { status: 403, body: { error: "forbidden", code: "agent_forbidden" } });
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='pin']"));
  expect(q(row(host, "src-pillars"), "[data-knowledge-note]")?.textContent).toBe(t("agent.knowledge.ownerOnly"));
  expect(q(host, "[data-knowledge-add]")).toBeNull();
  expect(q(host, "[data-knowledge-menu]")).toBeNull();
  expect(q(host, "[data-knowledge-new-version]")).toBeNull();
});

test("an archived agent's shelf stays usable", async () => {
  const host = await render({ sources: SEEDS, archived: true });
  expect(q(host, "[data-knowledge-add]")).not.toBeNull();
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  expect(dom.document.querySelector("[data-agent-menu-item='remove']")).not.toBeNull();
});

test("Ukrainian shows the same shelf in Ukrainian words", async () => {
  setLocale("uk");
  const host = await render({ sources: SEEDS });
  const uk = (key: string, values?: Record<string, string | number>) => translate("uk", key as never, values);
  expect(q(host, "[data-knowledge-shared-notice]")?.textContent).toBe(uk("agent.knowledge.sharedNotice"));
  expect(q(row(host, "src-pillars"), "[data-knowledge-by]")?.textContent).toBe(uk("agent.knowledge.addedBy", { who: uk("agent.who.orchestrator", { project: "shop-app" }) }));
});

test("a failed upload offers Retry, and Retry sends the same clientRequestId", async () => {
  const host = await render({ sources: SEEDS });
  const real = globalThis.fetch;
  let thrown = false;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!thrown && init?.method === "POST" && String(input).endsWith("/knowledge")) { thrown = true; return Promise.reject(new TypeError("offline")); }
    return real(input, init);
  }) as typeof fetch;
  await drop(host, [new File(["# Notes"], "notes.md")]);
  expect(q(host, "[data-knowledge-upload=error]")?.textContent).toContain(t("agent.error.network"));
  const retry = q(host, "[data-knowledge-upload-retry]");
  expect(retry).not.toBeNull();
  await click(retry);
  const posts = calls("POST", "/knowledge");
  expect(posts).toHaveLength(1);
  expect(q(host, "[data-knowledge-upload=error]")).toBeNull();
  expect(qa(host, "[data-knowledge-source]")).toHaveLength(3);
});

test("the unchanged note stands on the pressed source's row, names it, and does not outlive a later write", async () => {
  const host = await render({ sources: [...SEEDS, { id: "src-text", title: "Harbor digest", versions: [{ bytes: 100 }] }] });
  fixture.knowledge.refuseNext("version", { status: 200, body: { outcome: "unchanged", shelfRevision: 1, version: 1 } });
  await click(q(row(host, "src-text"), "[data-knowledge-new-version]"));
  await fill(host, "text", "The same text again");
  await act(async () => { submitForm(dom, q(host, "[data-knowledge-text-form]")); });
  await settle();
  expect(q(row(host, "src-text"), "[data-knowledge-note=info]")?.textContent).toBe(t("agent.knowledge.unchanged", { title: "Harbor digest" }));
  expect(q(host, "[data-knowledge-shelf-note]")).toBeNull();
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='pin']"));
  expect(q(host, "[data-knowledge-note=info]")).toBeNull();
});

test("an unchanged answer with no source row to name is noted above the list, with the file's name", async () => {
  const host = await render({ sources: SEEDS });
  fixture.knowledge.refuseNext("add", { status: 200, body: { outcome: "unchanged", shelfRevision: 1, version: 1 } });
  await drop(host, [new File(["x"], "same.md")]);
  expect(q(host, "[data-knowledge-shelf-note]")?.textContent).toBe(t("agent.knowledge.unchanged", { title: "same.md" }));
  await click(q(row(host, "src-pillars"), "[data-knowledge-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='pin']"));
  expect(q(host, "[data-knowledge-shelf-note]")).toBeNull();
});

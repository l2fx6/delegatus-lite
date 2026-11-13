import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { AgentMemoryView } from "@/lib/agents/memory";
import { setLocale, translate } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { typeInto } from "@/test-helpers/domForm";

import { agentsFixture, fixtureFetch, type AgentsFixture } from "./agentsEvidence.fixture";
import { resetAgentsClientForTests, type AgentView } from "./agentsClient";
import { fixtureRule } from "./knowledgeEvidence.fixture";

/*
 * The agent's Memory tab (docs/design/agents-entity.md §6.5): its learned rules
 * with Edit, Remove, Return and earlier text, written with the revision the
 * list was read at. A moved revision answers 409 with the current memory,
 * which replaces the list without a second request while the typed text stays.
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
  HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, Event: dom.Event, MouseEvent: dom.MouseEvent,
  PointerEvent: dom.Event, KeyboardEvent: dom.KeyboardEvent, sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, matchMedia: matchMediaStub,
});

const { AgentMemoryTab } = await import("./AgentMemoryTab");
const { useAgentRead } = await import("./useAgentRead");
const { readMemory } = await import("./knowledgeClient");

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
const posts = () => fixture.requests.filter((request) => request.method === "POST" && request.url.endsWith("/memory"));
const gets = () => fixture.requests.filter((request) => request.method === "GET" && request.url.endsWith("/memory"));
const ruleIds = (host: HTMLElement) => qa(host, "[data-memory-rule]").map((el) => el.getAttribute("data-memory-rule"));
const field = (host: HTMLElement, name: string) => q(host, `[data-memory-field=${name}]`) as unknown as HTMLTextAreaElement;

function Harness({ initial }: { initial: AgentView }) {
  const read = useAgentRead(initial.id, () => readMemory(initial.id), (body) => body.memory);
  return <AgentMemoryTab agent={initial} read={read} />;
}

const RULES = () => [
  fixtureRule("rule-1", "Lead with the player's goal", "Briefs that open with the goal get read", {
    versions: [{ id: "rule-1-v1", rule: "Lead with the goal", why: "", hints: [], createdAt: "2026-11-01T00:00:00.000Z" }, { id: "rule-1-v2", rule: "Open with the goal", why: "short", hints: [], createdAt: "2026-11-02T00:00:00.000Z" }],
  }),
  fixtureRule("rule-2", "Quote the report month", "Reports are monthly"),
];

async function render(view: Partial<AgentMemoryView> = { revision: 4, active: RULES() }, options: { archived?: boolean; failFirstRead?: boolean } = {}) {
  fixture = agentsFixture({ seeds: [{ name: "Game Designer", archived: options.archived }] });
  agent = fixture.agents()[0]!;
  fixture.knowledge.seedMemory(agent.id, view);
  if (options.failFirstRead) fixture.knowledge.failNextRead("memory", { status: 500, body: { error: "boom", code: "internal" } });
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => { root = createRoot(host as unknown as Element); root.render(<Harness initial={agent} />); });
  await settle();
  return host as unknown as HTMLElement;
}

test("an agent with nothing learned shows the empty state, and a failed read offers Retry", async () => {
  const empty = await render({ revision: 0 });
  expect(q(empty, "[data-agent-empty=memory] h3")?.textContent).toBe(t("agent.memory.emptyTitle"));
  await act(async () => { root?.unmount(); });
  dom.document.body.replaceChildren();
  const host = await render({ revision: 0 }, { failFirstRead: true });
  expect(q(host, "[data-memory-load-failed]")?.textContent).toContain(t("agent.memory.loadFailed"));
  await click(q(host, "[data-memory-retry]"));
  expect(gets()).toHaveLength(2);
  expect(q(host, "[data-agent-empty=memory]")).not.toBeNull();
});

test("the list is headed with the agent's name and rule count, and a list near its bound shows the size", async () => {
  const host = await render({ revision: 4, active: RULES(), chars: 5_000, bound: 6_000 });
  expect(q(host, "[data-memory-heading] h2")?.textContent).toBe(t("agent.memory.title", { name: "Game Designer" }));
  expect(q(host, "[data-memory-count]")?.textContent).toBe(t("agent.memory.count", { count: 2 }));
  expect(q(host, "[data-memory-size]")?.textContent).toContain("5,000");
  expect(ruleIds(host)).toEqual(["rule-1", "rule-2"]);
  expect(q(host, "[data-memory-rule=rule-1]")?.textContent).toContain("Briefs that open with the goal get read");
  await act(async () => { root?.unmount(); });
  dom.document.body.replaceChildren();
  const roomy = await render({ revision: 4, active: RULES(), chars: 100, bound: 6_000 });
  expect(q(roomy, "[data-memory-size]")).toBeNull();
});

test("Edit sends the rule and why with the revision read, and shows the answer's list", async () => {
  const host = await render();
  await click(q(host, "[data-memory-edit=rule-2]"));
  expect(field(host, "rule").value).toBe("Quote the report month");
  await act(async () => { typeInto(dom, field(host, "rule"), "Quote the month of the report"); });
  await click(q(host, "[data-memory-save]"));
  expect(posts()[0]!.body).toEqual({ action: "edit", ruleId: "rule-2", rule: "Quote the month of the report", why: "Reports are monthly", expectedRevision: 4 });
  expect(q(host, "[data-memory-editing]")).toBeNull();
  expect(q(host, "[data-memory-rule=rule-2] [data-memory-rule-text]")?.textContent).toBe("Quote the month of the report");
  expect(gets()).toHaveLength(1);
});

test("a 409 during an edit swaps in the answer's memory without a second read, keeps the typed text and offers Save again on the new revision", async () => {
  const host = await render();
  await click(q(host, "[data-memory-edit=rule-2]"));
  await act(async () => { typeInto(dom, field(host, "rule"), "My rewrite"); });
  await act(async () => { typeInto(dom, field(host, "why"), "My reason"); });
  const learned = fixture.knowledge.externalRule(agent.id, "A run learned this", "while you typed");
  await click(q(host, "[data-memory-save]"));
  expect(posts()[0]!.body).toMatchObject({ expectedRevision: 4 });
  expect(gets()).toHaveLength(1);
  expect(ruleIds(host)).toEqual(["rule-1", "rule-2", learned.id]);
  expect(q(host, "[data-memory-conflict]")?.textContent).toBe(t("agent.memory.conflict"));
  expect(field(host, "rule").value).toBe("My rewrite");
  expect(field(host, "why").value).toBe("My reason");
  expect(q(host, "[data-memory-save]")?.textContent).toBe(t("agent.memory.saveAgain"));
  await click(q(host, "[data-memory-save]"));
  expect(posts()[1]!.body).toEqual({ action: "edit", ruleId: "rule-2", rule: "My rewrite", why: "My reason", expectedRevision: 5 });
  expect(q(host, "[data-memory-editing]")).toBeNull();
  expect(q(host, "[data-memory-rule=rule-2] [data-memory-rule-text]")?.textContent).toBe("My rewrite");
});

test("an edit whose rule left the list meanwhile keeps the text, says so and cannot be saved", async () => {
  const host = await render();
  await click(q(host, "[data-memory-edit=rule-2]"));
  await act(async () => { typeInto(dom, field(host, "rule"), "Typed text"); });
  const memory = fixture.knowledge.memory(agent.id);
  memory.active = memory.active.filter((rule) => rule.id !== "rule-2");
  memory.revision += 1;
  await click(q(host, "[data-memory-save]"));
  const orphan = q(host, "[data-memory-orphan]")!;
  expect(orphan.textContent).toContain(t("agent.memory.ruleGone"));
  expect((q(orphan, "[data-memory-field=rule]") as unknown as HTMLTextAreaElement).value).toBe("Typed text");
  expect(qa(orphan, "button").some((button) => (button as unknown as HTMLButtonElement).disabled)).toBe(true);
  expect(posts()).toHaveLength(1);
});

test("a refused edit keeps its text under the server's words", async () => {
  const host = await render();
  await click(q(host, "[data-memory-edit=rule-2]"));
  await act(async () => { typeInto(dom, field(host, "rule"), "x"); });
  fixture.knowledge.refuseNext("memory", { status: 400, body: { error: "the rule is too long", code: "agent_memory_invalid" } });
  await click(q(host, "[data-memory-save]"));
  expect(q(host, "[data-memory-invalid]")?.textContent).toBe(t("agent.error.invalid", { detail: "the rule is too long" }));
  expect(field(host, "rule").value).toBe("x");
  await click(q(host, "[data-memory-cancel]"));
  expect(q(host, "[data-memory-editing]")).toBeNull();
});

test("Remove leaves an undo row in the rule's place, Undo restores it, and a stale remove refreshes the list and says so", async () => {
  const host = await render();
  await click(q(host, "[data-memory-remove=rule-1]"));
  expect(posts()[0]!.body).toEqual({ action: "remove", ruleId: "rule-1", expectedRevision: 4 });
  expect(ruleIds(host)).toEqual(["rule-2"]);
  expect(q(host, "[data-memory-undo]")?.textContent).toContain(t("agent.memory.removed"));
  await click(q(host, "[data-memory-undo-button]"));
  expect(posts()[1]!.body).toEqual({ action: "restore", ruleId: "rule-1", expectedRevision: 5 });
  expect(ruleIds(host).sort()).toEqual(["rule-1", "rule-2"]);
  const another = fixture.knowledge.externalRule(agent.id, "Another");
  await click(q(host, "[data-memory-remove=rule-2]"));
  expect(q(host, "[data-memory-notice]")?.textContent).toBe(t("agent.memory.conflictList"));
  expect(ruleIds(host)).toContain(another.id);
  expect(ruleIds(host)).toContain("rule-2");
  expect(posts()).toHaveLength(3);
});

test("earlier text lists the versions and Return sends a revert for the version's id", async () => {
  const host = await render();
  await click(q(host, "[data-memory-versions-toggle=rule-1]"));
  expect(qa(host, "[data-memory-version]")).toHaveLength(2);
  await click(q(host, "[data-memory-revert=rule-1-v1]"));
  expect(posts()[0]!.body).toEqual({ action: "revert", ruleId: "rule-1-v1", expectedRevision: 4 });
  expect(q(host, "[data-memory-rule=rule-1] [data-memory-rule-text]")?.textContent).toBe("Lead with the goal");
});

test("rules that left the list are folded, show why, and Return brings one back", async () => {
  const left = [fixtureRule("rule-9", "Old rule", "", { state: "archived", reason: "stale" }), fixtureRule("rule-8", "Merged rule", "", { state: "merged" })];
  const host = await render({ revision: 4, active: RULES(), left });
  expect(q(host, "[data-memory-left-toggle]")?.textContent).toContain(t("agent.memory.left", { count: 2 }));
  expect(q(host, "[data-memory-left-rule]")).toBeNull();
  await click(q(host, "[data-memory-left-toggle]"));
  expect(q(host, "[data-memory-left-rule=rule-9] [data-memory-left-reason]")?.textContent).toBe(t("roleMemory.left.stale"));
  expect(q(host, "[data-memory-left-rule=rule-8] [data-memory-left-reason]")?.textContent).toBe(t("roleMemory.left.merged"));
  await click(q(host, "[data-memory-return=rule-9]"));
  expect(posts()[0]!.body).toEqual({ action: "restore", ruleId: "rule-9", expectedRevision: 4 });
  expect(ruleIds(host)).toContain("rule-9");
});

test("a memory paused by the installation or by the agent is a notice over a read-only list", async () => {
  const host = await render({ revision: 4, active: RULES(), enabled: false, pausedBy: "memorySource" });
  expect(q(host, "[data-memory-paused=memorySource]")?.textContent).toBe(t("agent.memory.pausedInstall"));
  expect(ruleIds(host)).toEqual(["rule-1", "rule-2"]);
  expect(q(host, "[data-memory-edit]")).toBeNull();
  expect(q(host, "[data-memory-remove]")).toBeNull();
  await act(async () => { root?.unmount(); });
  dom.document.body.replaceChildren();
  const agentOff = await render({ revision: 4, active: RULES(), enabled: false, pausedBy: "agentMemory" });
  expect(q(agentOff, "[data-memory-paused=agentMemory]")?.textContent).toBe(t("agent.memory.pausedAgent"));
});

test("an owner-only refusal hides the write controls, and the tab sets no timer", async () => {
  const interval = spyOn(globalThis, "setInterval");
  const host = await render();
  fixture.knowledge.refuseNext("memory", { status: 403, body: { error: "forbidden", code: "agent_forbidden" } });
  await click(q(host, "[data-memory-remove=rule-1]"));
  expect(q(host, "[data-memory-notice]")?.textContent).toBe(t("agent.knowledge.ownerOnly"));
  expect(q(host, "[data-memory-edit]")).toBeNull();
  expect(interval).not.toHaveBeenCalled();
  interval.mockRestore();
});

test("Ukrainian shows the same list in Ukrainian words", async () => {
  setLocale("uk");
  const host = await render();
  expect(q(host, "[data-memory-heading] h2")?.textContent).toBe(translate("uk", "agent.memory.title", { name: "Game Designer" }));
  expect(q(host, "[data-memory-edit=rule-1]")?.textContent).toBe(translate("uk", "agent.memory.edit"));
});

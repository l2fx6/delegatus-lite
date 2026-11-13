import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import type { FixtureSeed } from "./agentsEvidence.fixture";
import { installActEnv } from "@/test-helpers/actEnv";
import { submitForm, typeInto } from "@/test-helpers/domForm";

/*
 * The agent page (docs/design/agents-entity.md §9.2): tabs with keyboard,
 * the Chat states, Activity, Settings with revision checks and the conflict
 * banner, the archived banner, and the typed-name delete.
 *
 * The conversation pane and the composer's bar are stood in: both are other
 * surfaces with their own tests, and what is under test here is how the page
 * drives them (which file it shows, what it sends, when it locks).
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

mock.module("@/components/BranchPane", () => ({
  BranchPane: ({ file, readOnly }: { file: FileEntry; readOnly?: boolean }) => (
    <div data-branch-pane={file.conversationId ?? file.path} data-readonly={readOnly ? "1" : undefined}>pane {file.conversationId}</div>
  ),
}));
mock.module("@/components/ComposerBar", () => ({
  ComposerBar: ({ composer, placeholder }: { composer: { fieldsDisabled: boolean; textRef: { current: string }; setText: (value: string) => void; busy: boolean }; placeholder: string }): ReactNode => (
    <textarea data-composer-stub="" aria-label={placeholder} disabled={composer.fieldsDisabled || composer.busy} defaultValue={composer.textRef.current} onChange={(event) => composer.setText(event.target.value)} />
  ),
}));

const { AgentPage } = await import("./AgentPage");
const { agentsFixture, fixtureFetch } = await import("./agentsEvidence.fixture");
const { resetAgentsClientForTests } = await import("./agentsClient");
type Fixture = ReturnType<typeof agentsFixture>;

const realFetch = globalThis.fetch;
let fixture: Fixture;
let root: Root | null = null;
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
const click = async (element: unknown) => { await act(async () => { (element as Element).dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); }); await settle(); };
const key = async (element: unknown, name: string) => { await act(async () => { (element as Element).dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event); }); };
const q = (host: { querySelector(selector: string): Element | null }, selector: string) => host.querySelector(selector);
const ask = (suffix: string, method = "POST") => fixture.requests.filter((request) => request.method === method && request.url.endsWith(suffix));

const fileFor = (agentId: string, conversationId: string, over: Partial<FileEntry> = {}) => ({
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 1_000, size: 1, proc: null, pid: null, model: null,
  waitingInput: null, activity: "idle", pendingQuestion: null, project: agentId, path: `/sessions/${conversationId}.jsonl`, name: `${conversationId}.jsonl`,
  title: "chat", conversationId, ...over,
}) as unknown as FileEntry;

async function renderPage(options: { seeds?: FixtureSeed[]; pick?: string; files?: (agentId: string) => FileEntry[]; selectProject?: (key: string) => void; focus?: { path: string } | null } = {}) {
  fixture = agentsFixture({ seeds: options.seeds ?? [{ name: "Game Designer", definition: { description: "Design advice" } }, { name: "Retired Helper", archived: true }] });
  globalThis.fetch = fixtureFetch(fixture);
  const target = fixture.agents().find((agent) => agent.definition.name === (options.pick ?? "Game Designer"))!;
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const props = (files: FileEntry[]) => (
    <AgentPage agentId={target.id} files={files} filesLoaded now={2_000} focusRequest={options.focus ?? null} crownedProjects={new Set()} onToggleCrown={() => {}} onSelectProject={options.selectProject ?? (() => {})} />
  );
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(props(options.files?.(target.id) ?? []));
  });
  await settle();
  const rerender = async (files: FileEntry[]) => { await act(async () => { root!.render(props(files)); }); await settle(); };
  return { host: host as unknown as HTMLElement, target, rerender };
}

test("the header names the agent, the five tabs follow the arrow keys, and Knowledge and Memory show their empty states", async () => {
  const { host } = await renderPage();
  expect(q(host, "[data-agent-name]")?.textContent).toBe("Game Designer");
  expect(q(host, "[data-agent-description]")?.textContent).toBe("Design advice");
  expect(q(host, "[data-agent-runtime]")?.textContent).toContain(`Claude · Opus 5.5 · ${t("agent.runtime.effortDefault")} · ${t("agent.runtime.accountAuto")} · ${t("agent.level.work")}`);
  const tabs = [...host.querySelectorAll("[role=tab]")].map((tab) => tab.getAttribute("data-agent-tab"));
  expect(tabs).toEqual(["chat", "knowledge", "memory", "activity", "settings"]);
  const chat = q(host, "[data-agent-tab=chat]")!;
  expect(chat.getAttribute("aria-selected")).toBe("true");
  expect(chat.getAttribute("aria-controls")).toBe("agent-panel-chat");
  await key(chat, "ArrowRight");
  await settle();
  expect(q(host, "[data-agent-tab=knowledge]")?.getAttribute("aria-selected")).toBe("true");
  expect(q(host, "[data-agent-empty=knowledge] h3")?.textContent).toBe(t("agent.knowledge.emptyTitle"));
  expect(q(host, "[data-agent-panel=knowledge] [data-knowledge-add]")).not.toBeNull();
  expect(q(host, "[data-agent-tab-count]")).toBeNull();
  await key(q(host, "[data-agent-tab=knowledge]")!, "ArrowRight");
  expect(q(host, "[data-agent-empty=memory] p")?.textContent).toBe(t("agent.memory.emptyBody"));
  await key(q(host, "[data-agent-tab=memory]")!, "End");
  expect(q(host, "[data-agent-tab=settings]")?.getAttribute("aria-selected")).toBe("true");
  await key(q(host, "[data-agent-tab=settings]")!, "ArrowRight");
  expect(q(host, "[data-agent-tab=chat]")?.getAttribute("aria-selected")).toBe("true");
});

test("the tab labels carry the live source count and the active rule count, read once with the page and drawn only above zero", async () => {
  const seeded = agentsFixture({ seeds: [{ name: "Game Designer" }] });
  const id = seeded.agents()[0]!.id;
  seeded.knowledge.seed(id, [
    { id: "s1", title: "One", versions: [{ bytes: 10 }] },
    { id: "s2", title: "Two", versions: [{ bytes: 10 }] },
  ]);
  seeded.knowledge.seedMemory(id, { revision: 1, active: [{ id: "r1", rule: "A rule", why: "", state: "active", hints: [], roleId: null, fixRound: false, stageId: "", fresh: false, createdAt: "", changedAt: "" }] });
  fixture = seeded;
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(<AgentPage agentId={id} files={[]} filesLoaded now={2_000} focusRequest={null} crownedProjects={new Set()} onToggleCrown={() => {}} onSelectProject={() => {}} />);
  });
  await settle();
  const count = (tab: string) => q(host as unknown as HTMLElement, `[data-agent-tab=${tab}] [data-agent-tab-count]`)?.textContent ?? null;
  expect(count("knowledge")).toBe("2");
  expect(count("memory")).toBe("1");
  expect(count("chat")).toBeNull();
  expect(fixture.requests.filter((request) => request.method === "GET" && request.url.endsWith("/knowledge"))).toHaveLength(1);
  expect(fixture.requests.filter((request) => request.method === "GET" && request.url.endsWith("/memory"))).toHaveLength(1);
  await key(q(host as unknown as HTMLElement, "[data-agent-tab=chat]")!, "ArrowRight");
  await key(q(host as unknown as HTMLElement, "[data-agent-tab=knowledge]")!, "ArrowRight");
  await settle();
  /* Opening the Knowledge tab reads the shelf again: the page's own read may be older. */
  expect(fixture.requests.filter((request) => request.method === "GET" && request.url.endsWith("/knowledge"))).toHaveLength(2);
});

test("a version added after the page opened is listed and counted when the Knowledge tab opens, and seen is sent after that read", async () => {
  const seeded = agentsFixture({ seeds: [{ name: "Game Designer" }] });
  const id = seeded.agents()[0]!.id;
  seeded.knowledge.seed(id, [{ id: "src-pillars", title: "Design pillars", versions: [{ bytes: 900 }, { bytes: 1_200 }], current: 2 }]);
  fixture = seeded;
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(<AgentPage agentId={id} files={[]} filesLoaded now={2_000} focusRequest={null} crownedProjects={new Set()} onToggleCrown={() => {}} onSelectProject={() => {}} />);
  });
  await settle();
  const page = host as unknown as HTMLElement;
  seeded.knowledge.externalVersion(id, "src-pillars");
  await key(q(page, "[data-agent-tab=chat]")!, "ArrowRight");
  await settle();
  expect(q(page, "[data-knowledge-source=src-pillars]")?.textContent).toContain("v3");
  const order = fixture.requests.filter((request) => request.url.endsWith("/knowledge")).map((request) => `${request.method}${request.method === "PATCH" ? ":seen" : ""}`);
  expect(order).toEqual(["GET", "GET", "PATCH:seen"]);
});

test("a file dropped on the open agent's rail row lands on its shelf and in the tab count without leaving the page", async () => {
  const { ProjectRail } = await import("../ProjectRail");
  const seeded = agentsFixture({ seeds: [{ name: "Game Designer" }] });
  const id = seeded.agents()[0]!.id;
  seeded.knowledge.seed(id, [{ id: "s1", title: "One", versions: [{ bytes: 10 }] }]);
  fixture = seeded;
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(
      <>
        <ProjectRail files={[]} projectCatalog={[]} pipelines={[]} archivedProjects={new Set()} crownedProjects={new Set()} selected={id} loaded now={2_000} onHide={() => {}} onSelect={() => {}} onToggleCrown={() => {}} />
        <AgentPage agentId={id} files={[]} filesLoaded now={2_000} focusRequest={null} crownedProjects={new Set()} onToggleCrown={() => {}} onSelectProject={() => {}} />
      </>,
    );
  });
  await settle();
  const page = host as unknown as HTMLElement;
  const count = () => q(page, "[data-agent-tab=knowledge] [data-agent-tab-count]")?.textContent;
  await key(q(page, "[data-agent-tab=chat]")!, "ArrowRight");
  await settle();
  expect(count()).toBe("1");
  const event = new dom.Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [new File(["# Notes"], "notes.md")] } });
  await act(async () => { q(page, `[data-rail-agent-row="${id}"]`)!.dispatchEvent(event as unknown as Event); });
  await settle();
  expect(count()).toBe("2");
  expect(page.querySelectorAll("[data-agent-knowledge] [data-knowledge-source]")).toHaveLength(2);
});

test("C1: the first message posts the chat, C2 locks the composer until the conversation is listed, then the pane shows", async () => {
  const { host, target, rerender } = await renderPage();
  expect(q(host, "[data-agent-chat-empty]")?.textContent).toContain("Game Designer");
  const box = q(host, "[data-composer-stub]") as unknown as HTMLTextAreaElement;
  await act(async () => { typeInto(dom, box, "Plan the next sprint"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-composer]")); });
  await settle();
  const chat = ask("/chat");
  expect(chat).toHaveLength(1);
  expect(chat[0]!.body).toEqual({ clientAttemptId: expect.stringMatching(/^chat-[0-9a-f]{32}$/), prompt: "Plan the next sprint" });
  expect(q(host, "[data-agent-chat-starting]")?.textContent).toContain("Plan the next sprint");
  expect(q(host, "[data-agent-chat-starting]")?.textContent).toContain(t("agent.chat.starting"));
  expect((q(host, "[data-composer-stub]") as unknown as HTMLTextAreaElement).disabled).toBe(true);
  const conversationId = fixture.agents().find((agent) => agent.id === target.id)!.mainConversationId!;
  await rerender([fileFor(target.id, conversationId)]);
  expect(q(host, `[data-branch-pane="${conversationId}"]`)).not.toBeNull();
  expect(q(host, "[data-agent-chat-starting]")).toBeNull();
});

test("a failed start offers Retry, which reuses the same attempt id", async () => {
  const { host } = await renderPage();
  fixture.refuseNextChat({ status: 502, body: { error: "spawn failed", code: "spawn_failed" } });
  await act(async () => { typeInto(dom, q(host, "[data-composer-stub]"), "Hello"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-composer]")); });
  await settle();
  expect(q(host, "[data-agent-chat-error]")?.textContent).toContain("spawn failed");
  await click(q(host, "[data-agent-chat-retry]"));
  const ids = ask("/chat").map((request) => (request.body as { clientAttemptId: string }).clientAttemptId);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]!);
});

test("agent_chat_exists shows the existing chat, says so, and keeps what was typed", async () => {
  const { host, target, rerender } = await renderPage();
  const record = fixture.agents().find((agent) => agent.id === target.id)!;
  fixture.refuseNextChat({ status: 409, body: { error: "exists", code: "agent_chat_exists", conversationId: "conv-existing" } });
  record.mainConversationId = "conv-existing";
  await act(async () => { typeInto(dom, q(host, "[data-composer-stub]"), "Keep me"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-composer]")); });
  await settle();
  await rerender([fileFor(target.id, "conv-existing")]);
  expect(q(host, '[data-branch-pane="conv-existing"]')).not.toBeNull();
  expect(q(host, "[data-agent-chat-error]")?.textContent).toContain(t("agent.error.chatExists"));
  expect((q(host, "[data-composer-stub]") as unknown as HTMLTextAreaElement).value).toBe("Keep me");
});

test("Start fresh sends fresh: true, and Cancel leaves the current chat alone", async () => {
  const { host, target } = await renderPage({ seeds: [{ name: "Game Designer", main: "conv-1" }], files: (id) => [fileFor(id, "conv-1")] });
  await click(q(host, "[data-agent-page-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='fresh']"));
  expect(q(host, "[data-agent-chat-fresh]")?.textContent).toBe(t("agent.chat.freshNotice"));
  await click(q(host, "[data-agent-fresh-cancel]"));
  expect(q(host, '[data-branch-pane="conv-1"]')).not.toBeNull();
  await click(q(host, "[data-agent-page-menu]"));
  await click(dom.document.querySelector("[data-agent-menu-item='fresh']"));
  await act(async () => { typeInto(dom, q(host, "[data-composer-stub]"), "A new angle"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-composer]")); });
  await settle();
  expect(ask("/chat")[0]!.body).toEqual({ clientAttemptId: expect.any(String), prompt: "A new angle", fresh: true });
  expect(fixture.agents().find((agent) => agent.id === target.id)!.previousConversationIds).toEqual(["conv-1"]);
});

test("Start fresh still sends after the visit's first message, and again after a Start fresh", async () => {
  const { host, target, rerender } = await renderPage();
  const send = async (text: string) => {
    await act(async () => { typeInto(dom, q(host, "[data-composer-stub]"), text); });
    await act(async () => { submitForm(dom, q(host, "[data-agent-composer]")); });
    await settle();
  };
  const startFresh = async () => {
    await click(q(host, "[data-agent-page-menu]"));
    await click(dom.document.querySelector("[data-agent-menu-item='fresh']"));
    expect((q(host, "[data-composer-stub]") as unknown as HTMLTextAreaElement).disabled).toBe(false);
  };
  await send("First");
  const first = fixture.agents().find((agent) => agent.id === target.id)!.mainConversationId!;
  await rerender([fileFor(target.id, first)]);
  expect(q(host, `[data-branch-pane="${first}"]`)).not.toBeNull();
  await startFresh();
  await send("Second");
  expect(ask("/chat")).toHaveLength(2);
  expect(ask("/chat")[1]!.body).toEqual({ clientAttemptId: expect.any(String), prompt: "Second", fresh: true });
  const second = fixture.agents().find((agent) => agent.id === target.id)!.mainConversationId!;
  expect(second).not.toBe(first);
  await rerender([fileFor(target.id, first), fileFor(target.id, second)]);
  await startFresh();
  await send("Third");
  expect(ask("/chat")).toHaveLength(3);
  expect(ask("/chat")[2]!.body).toEqual({ clientAttemptId: expect.any(String), prompt: "Third", fresh: true });
});

test("an archived agent has no composer, shows its banner and the main chat read only", async () => {
  const { host } = await renderPage({ seeds: [{ name: "Retired Helper", archived: true, main: "conv-9" }], pick: "Retired Helper", files: (id) => [fileFor(id, "conv-9")] });
  expect(q(host, "[data-agent-archived-banner]")?.textContent).toContain(t("agent.archived.banner"));
  expect(q(host, "[data-agent-composer]")).toBeNull();
  expect(q(host, '[data-branch-pane="conv-9"]')?.getAttribute("data-readonly")).toBe("1");
  expect(q(host, "[data-agent-chat-archived]")?.textContent).toContain(t("agent.chat.archived", { name: "Retired Helper" }));
  await click(q(host, "[data-agent-banner-restore]"));
  expect(ask("/restore")).toHaveLength(1);
  expect(q(host, "[data-agent-archived-banner]")).toBeNull();
});

test("an archive made elsewhere (the rail's row menu) shows on the open page once the list reports it", async () => {
  const { host, target } = await renderPage();
  expect(q(host, "[data-agent-archived-banner]")).toBeNull();
  const { refreshAgents, archiveAgentCall } = await import("./agentsClient");
  await act(async () => { await archiveAgentCall(target.id, fixture.agents().find((agent) => agent.id === target.id)!.revision); await refreshAgents(); });
  await settle();
  expect(q(host, "[data-agent-archived-banner]")?.textContent).toContain(t("agent.archived.banner"));
  expect(q(host, "[data-agent-composer]")).toBeNull();
});

test("Activity lists this agent's root conversations only, newest first, and a row opens it in Chat", async () => {
  const { host } = await renderPage({
    seeds: [{ name: "Game Designer", main: "conv-new" }],
    files: (id) => [
      fileFor(id, "conv-old", { mtime: 500 }),
      fileFor(id, "conv-new", { mtime: 1_500 }),
      fileFor(id, "conv-child", { mtime: 1_900, durableLineage: { kind: "spawn", parentConversationId: "conv-new", memberships: [] } } as unknown as Partial<FileEntry>),
      fileFor("shop-app", "conv-other", { mtime: 1_800 }),
    ],
  });
  await click(q(host, "[data-agent-tab=activity]"));
  const runs = [...host.querySelectorAll("[data-agent-run]")].map((row) => row.getAttribute("data-agent-run"));
  expect(runs).toEqual(["conv-new", "conv-old"]);
  expect(q(host, "[data-agent-run=conv-new] [data-agent-run-current]")?.textContent).toBe(t("agent.activity.current"));
  await click(q(host, "[data-agent-run=conv-old]"));
  expect(q(host, "[data-agent-chat-earlier]")?.textContent).toContain(t("agent.chat.earlier"));
  expect(q(host, '[data-branch-pane="conv-old"]')?.getAttribute("data-readonly")).toBe("1");
  await click(q(host, "[data-agent-chat-back]"));
  expect(q(host, '[data-branch-pane="conv-new"]')).not.toBeNull();
});

test("Activity with no run says how a run starts", async () => {
  const { host } = await renderPage();
  await click(q(host, "[data-agent-tab=activity]"));
  expect(q(host, "[data-agent-activity-empty]")?.textContent).toBe(t("agent.activity.empty"));
});

test("Settings sends only the changed fields with the revision it read, then shows Saved", async () => {
  const { host, target } = await renderPage();
  const readAt = target.revision;
  await click(q(host, "[data-agent-tab=settings]"));
  const save = q(host, "[data-agent-save]") as unknown as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  await act(async () => { typeInto(dom, q(host, "[data-agent-field=description]"), "Design advice, grounded"); });
  expect(save.disabled).toBe(false);
  await act(async () => { submitForm(dom, q(host, "[data-agent-settings]")); });
  await settle();
  const patch = ask(`/${target.id}`, "PATCH");
  expect(patch).toHaveLength(1);
  expect(patch[0]!.body).toEqual({ expectedRevision: readAt, fields: { description: "Design advice, grounded" } });
  expect(q(host, "[data-agent-saved]")?.textContent).toBe(t("agent.settings.saved"));
  expect(q(host, "[data-agent-revision]")?.textContent).toBe(t("agent.settings.revision", { n: readAt + 1 }));
  expect(save.disabled).toBe(true);
  expect(q(host, "[data-agent-description]")?.textContent).toBe("Design advice, grounded");
});

test("a taken name is shown on the Name field and nothing is lost", async () => {
  const { host } = await renderPage({ seeds: [{ name: "Game Designer" }, { name: "Market Analyst" }] });
  await click(q(host, "[data-agent-tab=settings]"));
  await act(async () => { typeInto(dom, q(host, "[data-agent-field=name]"), "market analyst"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-settings]")); });
  await settle();
  expect(q(host, "#agent-name-error")?.textContent).toBe(t("agent.error.nameTaken"));
  expect((q(host, "[data-agent-field=name]") as unknown as HTMLInputElement).value).toBe("market analyst");
});

test("a change of engine resets model and effort, and the form validates before it asks", async () => {
  const { host } = await renderPage();
  await click(q(host, "[data-agent-tab=settings]"));
  await act(async () => { typeInto(dom, q(host, "[data-agent-field=name]"), "   "); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-settings]")); });
  expect(q(host, "#agent-name-error")?.textContent).toBe(t("agent.error.nameEmpty"));
  expect(ask("", "PATCH")).toHaveLength(0);
  const engine = q(host, "[data-agent-field=engine]") as unknown as HTMLSelectElement;
  await act(async () => { engine.value = "codex"; engine.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  expect((q(host, "[data-agent-field=model]") as unknown as HTMLSelectElement).value).not.toBe("opus");
  expect((q(host, "[data-agent-field=effort]") as unknown as HTMLSelectElement).value).toBe("");
});

test("S5: a stale revision keeps the edits; Save mine over it retries on the current revision, Load latest drops them", async () => {
  const { host, target } = await renderPage();
  const readAt = target.revision;
  await click(q(host, "[data-agent-tab=settings]"));
  fixture.conflictOnNextPatch({ description: "Changed elsewhere" });
  await act(async () => { typeInto(dom, q(host, "[data-agent-field=description]"), "My words"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-settings]")); });
  await settle();
  expect(q(host, "[data-agent-conflict]")?.textContent).toContain(t("agent.conflict.body", { n: readAt + 1 }));
  expect((q(host, "[data-agent-field=description]") as unknown as HTMLInputElement).value).toBe("My words");
  await click(q(host, "[data-agent-conflict-keep]"));
  const patches = ask(`/${target.id}`, "PATCH");
  expect(patches[1]!.body).toEqual({ expectedRevision: readAt + 1, fields: { description: "My words" } });
  expect(q(host, "[data-agent-conflict]")).toBeNull();

  fixture.conflictOnNextPatch({ description: "Again elsewhere" });
  await act(async () => { typeInto(dom, q(host, "[data-agent-field=description]"), "Mine again"); });
  await act(async () => { submitForm(dom, q(host, "[data-agent-settings]")); });
  await settle();
  await click(q(host, "[data-agent-conflict-latest]"));
  expect((q(host, "[data-agent-field=description]") as unknown as HTMLInputElement).value).toBe("Again elsewhere");
  expect((q(host, "[data-agent-save]") as unknown as HTMLButtonElement).disabled).toBe(true);
});

test("the archived agent's form stays editable, and Delete waits for the typed name then posts it", async () => {
  const selected: string[] = [];
  const { host, target } = await renderPage({ seeds: [{ name: "Retired Helper", archived: true }], pick: "Retired Helper", selectProject: (key) => selected.push(key) });
  await click(q(host, "[data-agent-tab=settings]"));
  expect((q(host, "[data-agent-field=description]") as unknown as HTMLInputElement).disabled).toBe(false);
  await click(q(host, "[data-agent-footer=delete]"));
  const confirm = dom.document.querySelector("[data-agent-delete-confirm]") as unknown as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(dom.document.querySelector("[data-agent-delete-input]")).not.toBeNull();
  await act(async () => { typeInto(dom, dom.document.querySelector("[data-agent-delete-input]"), "Retired Helper"); });
  expect(confirm.disabled).toBe(false);
  await act(async () => { submitForm(dom, dom.document.querySelector("[data-agent-delete]")); });
  await settle();
  const sent = fixture.requests.find((request) => request.method === "DELETE")!;
  expect(sent.url).toBe(`/api/agents/${target.id}`);
  expect(sent.body).toEqual({ expectedRevision: target.revision, confirmName: "Retired Helper" });
  expect(selected).toEqual(["__overview__"]);
});

test("the modal makes the page behind it inert", async () => {
  const { host } = await renderPage({ seeds: [{ name: "Retired Helper", archived: true }], pick: "Retired Helper" });
  await click(q(host, "[data-agent-tab=settings]"));
  await click(q(host, "[data-agent-footer=delete]"));
  expect(host.parentElement?.hasAttribute("inert") || host.hasAttribute("inert")).toBe(true);
  await click(q(dom.document, "[data-agent-delete-cancel]"));
  expect(host.hasAttribute("inert")).toBe(false);
  expect(q(dom.document, "[data-agent-delete]")).toBeNull();
});

test("a deleted or never-existing agent says so, offers the Overview and lists runs the files still hold", async () => {
  const selected: string[] = [];
  const { host } = await renderPage({ seeds: [{ name: "Game Designer" }], selectProject: (key) => selected.push(key) });
  await act(async () => { root?.unmount(); });
  const missing = `agent-${"dd".repeat(16)}`;
  const gone = dom.document.createElement("div");
  dom.document.body.appendChild(gone);
  await act(async () => {
    root = createRoot(gone as unknown as Element);
    root.render(<AgentPage agentId={missing} files={[fileFor(missing, "conv-left")]} filesLoaded now={2_000} crownedProjects={new Set()} onSelectProject={(key) => selected.push(key)} />);
  });
  await settle();
  expect(q(gone as unknown as HTMLElement, "[data-agent-not-found]")?.textContent).toContain(t("agent.notFound"));
  expect(q(gone as unknown as HTMLElement, "[data-agent-run=conv-left]")).not.toBeNull();
  await click(q(gone as unknown as HTMLElement, "[data-agent-back-overview]"));
  expect(selected).toEqual(["__overview__"]);
  void host;
});

test("Edit opens Settings with the Name field focused", async () => {
  const { host } = await renderPage();
  await click(q(host, "[data-agent-edit]"));
  expect(q(host, "[data-agent-tab=settings]")?.getAttribute("aria-selected")).toBe("true");
  expect(dom.document.activeElement === (q(host, "[data-agent-field=name]") as unknown)).toBe(true);
});

test("Ukrainian shows the same page in Ukrainian words", async () => {
  setLocale("uk");
  const { host } = await renderPage();
  expect(q(host, "[data-agent-edit]")?.textContent).toBe(translate("uk", "agent.edit"));
  expect([...host.querySelectorAll("[role=tab]")].map((tab) => tab.textContent)).toEqual(["chat", "knowledge", "memory", "activity", "settings"].map((name) => translate("uk", `agent.tab.${name}` as never)));
});

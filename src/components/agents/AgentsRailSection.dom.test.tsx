import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import { installActEnv } from "@/test-helpers/actEnv";
import { submitForm, typeInto } from "@/test-helpers/domForm";

import { agentsFixture, fixtureFetch, WORKED_SEEDS, type AgentsFixture, type FixtureSeed } from "./agentsEvidence.fixture";
import { resetAgentsClientForTests } from "./agentsClient";

/*
 * The Agents section of the project rail (docs/design/agents-entity.md §9.1):
 * its own section below Projects, ordered pinned → needs you → working →
 * recency, filtered by the rail's one filter, created inline, with archived
 * agents folded and every action posting the body the route expects.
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

const realFetch = globalThis.fetch;
let fixture: AgentsFixture;
const { ProjectRail } = await import("../ProjectRail");

const base = {
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 1_000, size: 1,
  proc: null, pid: null, model: null, waitingInput: null, activity: "idle", pendingQuestion: null,
} as unknown as FileEntry;
const projectFiles = ["shop-app", "market-notes"].map((project, index) => (
  { ...base, project, path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project, mtime: 1_000 - index }
)) as FileEntry[];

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

async function renderRail(options: { seeds?: FixtureSeed[]; files?: FileEntry[]; crowned?: string[]; needs?: Map<string, number>; selected?: string; onSelect?: (key: string) => void } = {}): Promise<HTMLElement> {
  fixture = agentsFixture({ seeds: options.seeds ?? WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(
      <ProjectRail
        files={options.files ?? projectFiles}
        projectCatalog={[]} pipelines={[]}
        archivedProjects={new Set()}
        crownedProjects={new Set(options.crowned ?? [])}
        needsYouCounts={options.needs}
        selected={options.selected ?? "shop-app"}
        loaded now={2_000}
        onHide={() => {}}
        onSelect={options.onSelect ?? (() => {})}
        onToggleCrown={() => {}}
      />,
    );
  });
  await settle();
  return host as unknown as HTMLElement;
}

const agentNames = (host: HTMLElement) => [...host.querySelectorAll("[data-rail-agent] [data-rail-agent-name]")].map((row) => row.textContent);
const idOf = (name: string) => fixture.agents().find((agent) => agent.definition.name === name)!.id;
const posts = (suffix: string) => fixture.requests.filter((request) => request.method !== "GET" && request.url.endsWith(suffix));

test("a loaded list with no agent shows the label, a zero count and one Create agent row", async () => {
  const host = await renderRail({ seeds: [] });
  const section = host.querySelector("[data-rail-agents] [data-rail-section]")!;
  expect(section.querySelector("[data-rail-label]")?.textContent).toBe(t("rail.agents"));
  expect(section.querySelector("[data-rail-count]")?.textContent).toBe("0");
  const empty = host.querySelector("[data-rail-agent-create-empty]")!;
  expect(empty.textContent).toBe(t("rail.createAgent"));
  await click(empty);
  expect(host.querySelector("[data-agent-create-form]")).not.toBeNull();
  expect(host.querySelector("[data-rail-agent-create-empty]")).toBeNull();
});

test("rows are ordered pinned, then needs you, then recency; archived agents wait in their fold", async () => {
  const seeds = WORKED_SEEDS;
  fixture = agentsFixture({ seeds });
  const marketId = fixture.agents().find((agent) => agent.definition.name === "Market Analyst")!.id;
  const copyId = fixture.agents().find((agent) => agent.definition.name === "Copy Editor")!.id;
  const host = await renderRail({ seeds, crowned: [copyId], needs: new Map([[marketId, 1]]),
    files: [...projectFiles, { ...base, project: marketId, path: "/sessions/market.jsonl", name: "market.jsonl", title: "Market chat", mtime: 1_500, conversationId: "c-market" } as FileEntry] });
  expect(agentNames(host)).toEqual(["Copy Editor", "Market Analyst", "Marketing Insights and Retention Analyst"]);
  const fold = host.querySelector("[data-rail-agents-archive]")!;
  expect(fold.querySelector("[data-rail-count]")?.textContent).toBe("1");
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-rail-agents-archived]")).toBeNull();
  await click(fold);
  expect(host.querySelector("[data-rail-agents-archived]")?.textContent).toContain("Retired Helper");
  /* The needs-you mark stands on the agent's own row. */
  expect(host.querySelector(`[data-rail-agent="${marketId}"] [data-rail-needs]`)?.textContent).toContain("1");
});

test("an agent is never a project row, and its crown never makes a projects' Pinned section", async () => {
  fixture = agentsFixture({ seeds: WORKED_SEEDS });
  const copyId = fixture.agents().find((agent) => agent.definition.name === "Copy Editor")!.id;
  const host = await renderRail({ crowned: [copyId], files: [...projectFiles, { ...base, project: copyId, path: "/sessions/copy.jsonl", name: "copy.jsonl", title: "Copy chat", mtime: 900 } as FileEntry] });
  const projectRows = [...host.querySelectorAll("[data-rail-row]")].map((row) => row.getAttribute("data-rail-row"));
  expect(projectRows.sort()).toEqual(["market-notes", "shop-app"]);
  expect(host.querySelector(`[data-rail-project="${copyId}"]`)).toBeNull();
  const labels = [...host.querySelectorAll("[data-rail-section] [data-rail-label]")].map((label) => label.textContent);
  expect(labels).not.toContain(t("rail.pinned"));
  expect(labels).toEqual([t("rail.projects"), t("rail.agents")]);
  expect(host.querySelector(`[data-rail-agent="${copyId}"] [data-rail-pinned-mark]`)).not.toBeNull();
});

test("the one filter narrows both lists, and a filter that matches no agent hides the section", async () => {
  const host = await renderRail();
  const filter = host.querySelector("[data-rail-filter]")!;
  await act(async () => { typeInto(dom, filter, "market"); });
  expect(agentNames(host).sort()).toEqual(["Market Analyst", "Marketing Insights and Retention Analyst"]);
  expect([...host.querySelectorAll("[data-rail-project]")].map((row) => row.getAttribute("data-rail-project"))).toEqual(["market-notes"]);
  await act(async () => { typeInto(dom, filter, "shop"); });
  expect(host.querySelector("[data-rail-agents]")).toBeNull();
  expect(host.querySelector("[data-rail-project='shop-app']")).not.toBeNull();
});

test("create posts the name with one request id, selects the new agent and takes the focus path", async () => {
  const selected: string[] = [];
  const host = await renderRail({ onSelect: (key) => selected.push(key) });
  await click(host.querySelector("[data-rail-agent-create]"));
  const input = host.querySelector("[data-agent-create-input]")!;
  await act(async () => { typeInto(dom, input, "Game Designer"); });
  await act(async () => { submitForm(dom, host.querySelector("[data-agent-create-form]")); });
  await settle();
  const created = fixture.requests.filter((request) => request.method === "POST" && request.url === "/api/agents");
  expect(created).toHaveLength(1);
  const body = created[0]!.body as { name: string; clientRequestId: string };
  expect(body.name).toBe("Game Designer");
  expect(body.clientRequestId).toMatch(/^create-[0-9a-f]{32}$/);
  expect(selected).toEqual([idOf("Game Designer")]);
  expect(host.querySelector("[data-agent-create-form]")).toBeNull();
  expect(agentNames(host)).toContain("Game Designer");
});

test("a taken name, an empty name and an over-long name each stay inline; the counter shows past 30", async () => {
  const selected: string[] = [];
  const host = await renderRail({ onSelect: (key) => selected.push(key) });
  await click(host.querySelector("[data-rail-agent-create]"));
  const input = host.querySelector("[data-agent-create-input]") as unknown as HTMLInputElement;
  const submit = async () => { await act(async () => { submitForm(dom, host.querySelector("[data-agent-create-form]")); }); await settle(); };
  await submit();
  expect(host.querySelector("[data-agent-create-error]")?.textContent).toBe(t("agent.error.nameEmpty"));
  await act(async () => { typeInto(dom, input, "market analyst"); });
  await submit();
  expect(host.querySelector("[data-agent-create-error]")?.textContent).toBe(t("agent.error.nameTaken"));
  expect(selected).toEqual([]);
  await act(async () => { typeInto(dom, input, "x".repeat(60)); });
  expect([...input.value]).toHaveLength(40);
  expect(host.querySelector("[data-agent-create-counter]")?.textContent).toBe("40/40");
  await act(async () => { typeInto(dom, input, "short"); });
  expect(host.querySelector("[data-agent-create-counter]")).toBeNull();
});

test("a lost answer retried with the same name is the same create; a new name is a new one", async () => {
  const host = await renderRail();
  await click(host.querySelector("[data-rail-agent-create]"));
  const input = host.querySelector("[data-agent-create-input]")!;
  let calls = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    if (String(url) === "/api/agents" && init?.method === "POST" && calls++ === 0) throw new Error("offline");
    return real(url as string, init as RequestInit);
  }) as unknown as typeof fetch;
  await act(async () => { typeInto(dom, input, "Lost Answer"); });
  const submit = async () => { await act(async () => { submitForm(dom, host.querySelector("[data-agent-create-form]")); }); await settle(); };
  await submit();
  expect(host.querySelector("[data-agent-create-error]")?.textContent).toBe(t("agent.error.network"));
  await submit();
  const ids = fixture.requests.filter((request) => request.method === "POST" && request.url === "/api/agents").map((request) => (request.body as { clientRequestId: string }).clientRequestId);
  expect(ids).toHaveLength(1);
  expect(agentNames(host)).toContain("Lost Answer");
});

test("a row's menu posts the right bodies: archive and duplicate on an active row, restore and a typed delete on an archived one", async () => {
  const host = await renderRail();
  const marketId = idOf("Market Analyst");
  const revision = fixture.agents().find((agent) => agent.id === marketId)!.revision;
  await click(host.querySelector(`[data-rail-row-menu="${marketId}"]`));
  const items = [...dom.document.querySelectorAll("[data-agent-menu-item]")].map((item) => item.getAttribute("data-agent-menu-item"));
  expect(items).toEqual(["crown", "duplicate", "archive"]);
  await click(dom.document.querySelector("[data-agent-menu-item='archive']"));
  expect(posts("/archive")[0]!.body).toEqual({ expectedRevision: revision });
  expect(agentNames(host)).not.toContain("Market Analyst");

  await click(host.querySelector(`[data-rail-row-menu="${idOf("Copy Editor")}"]`));
  await click(dom.document.querySelector("[data-agent-menu-item='duplicate']"));
  expect((posts("/duplicate")[0]!.body as { clientRequestId: string }).clientRequestId).toMatch(/^dup-/);

  await click(host.querySelector("[data-rail-agents-archive]"));
  const retiredId = idOf("Retired Helper");
  await click(host.querySelector(`[data-rail-row-menu="${retiredId}"]`));
  expect([...dom.document.querySelectorAll("[data-agent-menu-item]")].map((item) => item.getAttribute("data-agent-menu-item"))).toEqual(["restore", "delete"]);
  await click(dom.document.querySelector("[data-agent-menu-item='delete']"));
  const confirm = dom.document.querySelector("[data-agent-delete-confirm]") as unknown as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  await act(async () => { typeInto(dom, dom.document.querySelector("[data-agent-delete-input]"), "retired"); });
  expect(confirm.disabled).toBe(true);
  await act(async () => { typeInto(dom, dom.document.querySelector("[data-agent-delete-input]"), " retired helper "); });
  expect(confirm.disabled).toBe(false);
  await act(async () => { submitForm(dom, dom.document.querySelector("[data-agent-delete]")); });
  await settle();
  const deleted = fixture.requests.find((request) => request.method === "DELETE")!;
  expect(deleted.body).toEqual({ expectedRevision: fixture.agents().find((agent) => agent.id === retiredId)!.revision, confirmName: " retired helper " });
  expect(host.querySelector("[data-rail-agents-archived]")?.textContent).not.toContain("Retired Helper");
  expect(host.querySelector("[data-rail-agents-archived]")?.textContent).toContain("Market Analyst");
});

test("a 403 from the agents list leaves the rail without the section", async () => {
  globalThis.fetch = (async (url: unknown) => (String(url).startsWith("/api/agents") ? { ok: false, status: 403, json: async () => ({}) } : { ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(<ProjectRail files={projectFiles} projectCatalog={[]} pipelines={[]} archivedProjects={new Set()} selected="shop-app" loaded now={2_000} onSelect={() => {}} />);
  });
  await settle();
  expect(host.querySelector("[data-rail-agents]")).toBeNull();
});

test("an unreachable list says so with Retry, and Retry reads again", async () => {
  fixture = agentsFixture({ seeds: WORKED_SEEDS });
  let online = false;
  const answering = fixtureFetch(fixture);
  globalThis.fetch = (async (url: unknown, init?: unknown) => (online || !String(url).startsWith("/api/agents")
    ? answering(url as string, init as RequestInit)
    : ({ ok: false, status: 503, json: async () => ({}) } as Response))) as unknown as typeof fetch;
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host as unknown as Element);
    root.render(<ProjectRail files={projectFiles} projectCatalog={[]} pipelines={[]} archivedProjects={new Set()} selected="shop-app" loaded now={2_000} onSelect={() => {}} />);
  });
  await settle();
  expect(host.querySelector("[data-rail-agents-unavailable]")?.textContent).toContain(t("rail.agentsUnavailable"));
  expect(host.querySelector("[data-rail-agent-create-empty]")).toBeNull();
  /* 1b note 6: no "Agents 0" beside "could not be loaded". */
  expect(host.querySelector("[data-rail-agents] [data-rail-section] [data-rail-label]")?.textContent).toBe(t("rail.agents"));
  expect(host.querySelector("[data-rail-agents] [data-rail-section] [data-rail-count]")).toBeNull();
  online = true;
  await click(host.querySelector("[data-rail-agents-retry]"));
  expect(host.querySelector("[data-rail-agents-unavailable]")).toBeNull();
  expect(host.querySelector("[data-rail-agents] [data-rail-section] [data-rail-count]")?.textContent).toBe("3");
  expect(agentNames(host as unknown as HTMLElement)).toHaveLength(3);
});

async function dropOn(element: unknown, files: File[], types: string[] = ["Files"]): Promise<boolean> {
  const event = new dom.Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, files } });
  await act(async () => { (element as Element).dispatchEvent(event as unknown as Event); });
  await settle();
  return event.defaultPrevented;
}
const knowledgePosts = (id: string) => fixture.requests.filter((request) => request.method === "POST" && request.url === `/api/agents/${id}/knowledge`);

test("R1: a file dropped on an active agent's row is posted to that agent's shelf, says so with Open, and Open selects the agent", async () => {
  const selected: string[] = [];
  const host = await renderRail({ onSelect: (key) => selected.push(key) });
  const id = idOf("Market Analyst");
  const row = host.querySelector(`[data-rail-agent-row="${id}"]`)!;
  expect(await dropOn(row, [new File(["# Notes"], "notes.md")])).toBe(true);
  const sent = knowledgePosts(id);
  expect(sent).toHaveLength(1);
  expect(((sent[0]!.body as FormData).get("file") as File).name).toBe("notes.md");
  expect(String((sent[0]!.body as FormData).get("clientRequestId"))).toMatch(/^k-/);
  expect(host.querySelector("[data-rail-row-added]")?.textContent).toContain(t("agent.knowledge.added", { count: 1, name: "Market Analyst" }));
  await click(host.querySelector("[data-rail-row-added-open]"));
  expect(selected).toEqual([id]);
  expect(host.querySelector("[data-rail-row-added]")).toBeNull();
});

test("a refused drop says why under the row, and a file of the wrong type or size is refused without a request", async () => {
  const host = await renderRail();
  const id = idOf("Market Analyst");
  const row = host.querySelector(`[data-rail-agent-row="${id}"]`)!;
  await dropOn(row, [new File(["MZ"], "tool.exe")]);
  expect(knowledgePosts(id)).toHaveLength(0);
  expect(host.querySelector("[data-rail-row-error]")?.textContent).toContain(t("agent.knowledge.error.type", { filename: "tool.exe" }));
  fixture.knowledge.refuseNext("add", { status: 422, body: { error: "no text", code: "agent_knowledge_extraction_failed", reason: "encrypted" } });
  await dropOn(row, [new File(["%PDF"], "locked.pdf")]);
  expect(knowledgePosts(id)).toHaveLength(1);
  expect(host.querySelector("[data-rail-row-error]")?.textContent).toContain(t("agent.knowledge.error.encrypted", { filename: "locked.pdf" }));
  expect(host.querySelector("[data-rail-row-added]")).toBeNull();
});

test("an archived agent's row takes no drop, and a drag that carries no files is left alone", async () => {
  const host = await renderRail();
  await click(host.querySelector("[data-rail-agents-archive]"));
  const archivedId = idOf("Retired Helper");
  const archivedRow = host.querySelector(`[data-rail-agent-row="${archivedId}"]`)!;
  expect(await dropOn(archivedRow, [new File(["x"], "a.txt")])).toBe(false);
  expect(knowledgePosts(archivedId)).toHaveLength(0);
  const activeId = idOf("Market Analyst");
  expect(await dropOn(host.querySelector(`[data-rail-agent-row="${activeId}"]`), [], ["text/plain"])).toBe(false);
  expect(knowledgePosts(activeId)).toHaveLength(0);
});

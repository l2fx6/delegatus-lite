import { afterEach, expect, test } from "bun:test";

import { KNOWLEDGE_LIMITS } from "@/lib/agents/knowledgeLimits";
import { translate } from "@/lib/i18n";

import { agentRequest } from "./agentsClient";
import { addFile, adderSelector, countByAdder, isOwnerRefusal, precheckFile, refusalText, whoLabel } from "./knowledgeClient";
import { fixtureSource } from "./knowledgeEvidence.fixture";

/*
 * What the Knowledge tab sends and says: a file is checked before any request,
 * every refusal code the operator's write can meet has its own words, and the
 * adder selector of "Remove everything added by" is built from the provenance.
 */

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const t = (key: string, values?: Record<string, string | number>) => translate("en", key as never, values);
const refusal = (code: string, body: Record<string, unknown> = {}, status = 409) => ({ status, code, error: `server: ${code}`, body });

test("the pre-check refuses a wrong type or a file over the limit, whatever the case of the extension", () => {
  expect(precheckFile({ name: "notes.MD", size: 10 })).toBeNull();
  expect(precheckFile({ name: "tool.exe", size: 10 })).toBe("unsupported_type");
  expect(precheckFile({ name: "noextension", size: 10 })).toBe("unsupported_type");
  expect(precheckFile({ name: "big.pdf", size: KNOWLEDGE_LIMITS.fileBytes })).toBeNull();
  expect(precheckFile({ name: "big.pdf", size: KNOWLEDGE_LIMITS.fileBytes + 1 })).toBe("too_large");
});

test("each refusal code the operator's write can meet has its own words, and the rest fall to the server's line", () => {
  const say = (answer: ReturnType<typeof refusal>, context: { filename?: string; text?: boolean } = {}) => refusalText(t, answer, { ...context, locale: "en" });
  expect(say(refusal("agent_knowledge_too_large", { bytes: 30 * 1024 * 1024 }, 413), { filename: "a.pdf" })).toBe(t("agent.knowledge.error.tooLarge", { filename: "a.pdf", size: "31.5 MB" }));
  expect(say(refusal("agent_knowledge_too_large", { bytes: 2_000_000 }, 413), { text: true })).toContain("2");
  expect(say(refusal("agent_knowledge_unsupported_type", {}, 415), { filename: "a.exe" })).toBe(t("agent.knowledge.error.type", { filename: "a.exe" }));
  expect(say(refusal("agent_knowledge_extraction_failed", { reason: "no_text" }, 422), { filename: "s.pdf" })).toBe(t("agent.knowledge.error.noText", { filename: "s.pdf" }));
  expect(say(refusal("agent_knowledge_extraction_failed", { reason: "encrypted" }, 422), { filename: "s.pdf" })).toBe(t("agent.knowledge.error.encrypted", { filename: "s.pdf" }));
  expect(say(refusal("agent_knowledge_extraction_failed", { reason: "timeout" }, 422), { filename: "s.pdf" })).toBe(t("agent.knowledge.error.timeout", { filename: "s.pdf" }));
  expect(say(refusal("agent_knowledge_extraction_failed", { reason: "anything" }, 422), { filename: "s.pdf" })).toBe(t("agent.knowledge.error.extraction", { filename: "s.pdf" }));
  expect(say(refusal("agent_knowledge_full", { limit: "sources" }))).toBe(t("agent.knowledge.error.fullSources"));
  expect(say(refusal("agent_knowledge_full", { limit: "originalBytes" }))).toBe(t("agent.knowledge.error.fullOriginals"));
  expect(say(refusal("agent_knowledge_full", { limit: "textBytes" }))).toBe(t("agent.knowledge.error.fullText"));
  expect(say(refusal("agent_knowledge_budget"))).toBe(t("agent.knowledge.error.budget"));
  expect(say(refusal("agent_knowledge_revision_conflict"))).toBe(t("agent.knowledge.changed"));
  expect(say(refusal("agent_knowledge_not_found", {}, 404))).toBe(t("agent.knowledge.gone"));
  expect(say(refusal("network", {}, 0))).toBe(t("agent.error.network"));
  expect(say(refusal("agent_forbidden", {}, 403))).toBe(t("agent.knowledge.ownerOnly"));
  /* Tool-side refusals never reach an operator write; they get no words of their own and no "owner only" either. */
  for (const code of ["agent_feed_quota", "agent_feed_closed", "agent_knowledge_locked"]) {
    expect(say(refusal(code, {}, 403))).toBe(t("agent.error.invalid", { detail: `server: ${code}` }));
  }
  expect(isOwnerRefusal(refusal("agent_knowledge_locked", {}, 403))).toBe(false);
  expect(isOwnerRefusal(refusal("agent_forbidden", {}, 403))).toBe(true);
});

test("the adder selector is the version's provenance with the empty fields dropped, and its count is the store's own matching", () => {
  const source = fixtureSource("agent-x", {
    id: "s", title: "S",
    versions: [{ by: "user" }, { by: "orchestrator", project: "shop-app", conversationId: "c1" }, { by: "orchestrator", project: "shop-app", conversationId: "c2" }, { by: "project", project: "shop-app" }],
  });
  const [user, , second, project] = source.versions;
  expect(adderSelector(user!.provenance)).toEqual({ kind: "user" });
  expect(adderSelector(second!.provenance)).toEqual({ kind: "orchestrator", project: "shop-app", conversationId: "c2" });
  expect(adderSelector(project!.provenance)).toEqual({ kind: "project", project: "shop-app" });
  expect(countByAdder([source], { kind: "orchestrator", project: "shop-app" })).toBe(2);
  expect(countByAdder([source], { conversationId: "c2" })).toBe(1);
  expect(countByAdder([source], { kind: "agent" })).toBe(0);
  source.versions[1]!.removed = { at: "", removalId: "r" } as never;
  expect(countByAdder([source], { kind: "orchestrator", project: "shop-app" })).toBe(1);
});

test("who added it reads as the design words, and a missing project falls to the kind's word", () => {
  expect(whoLabel(t, { kind: "user", project: null })).toBe(t("agent.who.you"));
  expect(whoLabel(t, { kind: "agent", project: null })).toBe(t("agent.who.agent"));
  expect(whoLabel(t, { kind: "orchestrator", project: "shop-app" })).toBe(t("agent.who.orchestrator", { project: "shop-app" }));
  expect(whoLabel(t, { kind: "project", project: "shop-app" })).toBe(t("agent.who.project", { project: "shop-app" }));
  expect(whoLabel(t, { kind: "project", project: null })).toBe(t("agent.knowledge.filter.projects"));
  expect(whoLabel(t, { kind: "orchestrator", project: null })).toBe(t("agent.knowledge.filter.orchestrators"));
});

test("a file is sent as multipart without a JSON content type, carrying the request id, and a new version goes to the source's versions route", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { seen.push({ url: String(url), init: init! }); return { ok: true, status: 201, json: async () => ({ outcome: "added", shelfRevision: 1, version: 1 }) } as Response; }) as unknown as typeof fetch;
  await addFile("agent-1", new File(["x"], "n.md"), { clientRequestId: "k-1", effectiveDate: "2026-10", allowCredential: true });
  await addFile("agent-1", new File(["x"], "n.md"), { clientRequestId: "k-2", expectedRevision: 3 }, "src 1");
  expect(seen[0]!.url).toBe("/api/agents/agent-1/knowledge");
  expect(seen[0]!.init.headers).toBeUndefined();
  const first = seen[0]!.init.body as FormData;
  expect([first.get("clientRequestId"), first.get("effectiveDate"), first.get("allowCredential")]).toEqual(["k-1", "2026-10", "true"]);
  expect(seen[1]!.url).toBe("/api/agents/agent-1/knowledge/src%201/versions");
  expect((seen[1]!.init.body as FormData).get("expectedRevision")).toBe("3");
  expect((seen[1]!.init.body as FormData).get("allowCredential")).toBeNull();
  await agentRequest("/x", { body: { a: 1 } });
  expect((seen[2]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
});

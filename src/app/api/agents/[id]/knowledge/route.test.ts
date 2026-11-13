import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";

/* A private state directory per test; every agent, title and file is invented. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-agents-knowledge-route-"));
let n = 0;
beforeEach(() => {
  n += 1;
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  setSystemTime(new Date("2026-11-12T10:00:00.000Z"));
});
afterAll(async () => {
  setSystemTime();
  (await import("@/lib/agent/operatorAuthority")).setCallerConversationResolverForTests(null);
  (await import("@/lib/agents/knowledgeStore")).closeKnowledgeStoreForTests();
  (await import("@/lib/agents/store")).closeAgentStoreForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const shelfRoute = await import("./route");
const sourceRoute = await import("./[sourceId]/route");
const versionsRoute = await import("./[sourceId]/versions/route");
const versionRoute = await import("./[sourceId]/versions/[version]/route");
const byAdderRoute = await import("./remove-by-adder/route");
const trashRoute = await import("./trash/[removalId]/route");
const runsRoute = await import("./runs/route");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { createAgent, agentDirectory } = await import("@/lib/agents/store");
const knowledge = await import("@/lib/agents/knowledgeStore");
const { prepareTextContent } = await import("@/lib/agents/knowledgeIntake");
const { prepareRunKnowledge } = await import("@/lib/agents/knowledgeSnapshot");
const { KNOWLEDGE_LIMITS } = await import("@/lib/agents/knowledgeLimits");
const { credentialLine, syntheticPdf } = await import("@/lib/agents/knowledge.fixture");

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- response bodies are read loosely
const ORIGIN = { origin: "http://127.0.0.1", host: "127.0.0.1", "sec-fetch-site": "same-origin" };
const JSON_HEADERS = { ...ORIGIN, "content-type": "application/json" };
let agents = 0;

function agent(name = "Game Designer") {
  const id = `agent-${(++agents).toString(16).padStart(32, "0")}`;
  return createAgent({ fields: { name }, mintId: () => id }).agent;
}
function jsonRequest(method: string, url: string, body?: unknown, headers: Record<string, string> = JSON_HEADERS): NextRequest {
  return new NextRequest(`http://127.0.0.1${url}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
function fileRequest(url: string, file: File, fields: Record<string, string> = {}, headers: Record<string, string> = ORIGIN): NextRequest {
  const form = new FormData();
  form.set("file", file);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new NextRequest(`http://127.0.0.1${url}`, { method: "POST", headers, body: form });
}
const pdf = (text: string, name: string) => new File([syntheticPdf([text])], name, { type: "application/pdf", lastModified: Date.parse("2026-10-31T00:00:00Z") });
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never;
async function read(response: Response): Promise<{ status: number; body: Json }> {
  return { status: response.status, body: await response.json() as Json };
}
const list = async (id: string) => (await read(await shelfRoute.GET(jsonRequest("GET", `/api/agents/${id}/knowledge`), ctx({ id })))).body;

test("acceptance: a PDF and a text, a second PDF version, the list with as-of and provenance, Make current, remove, remove-by-adder and undo", async () => {
  const designer = agent();
  const base = `/api/agents/${designer.id}/knowledge`;
  const added = await read(await shelfRoute.POST(fileRequest(base, pdf("October: puzzle games rose", "market-2026-10.pdf"), { title: "Market insights", effectiveDate: "2026-10", pinned: "true" }), ctx({ id: designer.id })));
  expect(added).toMatchObject({ status: 201, body: { outcome: "added", version: 1, source: { kind: "file", title: "Market insights", pinned: true, inContext: true } } });
  const reportId = added.body.source.id as string;
  const text = await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Design pillars", text: "Short sessions; daily puzzles.", summary: "What we keep" }), ctx({ id: designer.id })));
  expect(text).toMatchObject({ status: 201, body: { source: { kind: "text", title: "Design pillars", summary: "What we keep" } } });
  const second = await read(await versionsRoute.POST(fileRequest(`${base}/${reportId}/versions`, pdf("November: card games rose", "market-2026-11.pdf"), { effectiveDate: "2026-11", expectedRevision: "1" }), ctx({ id: designer.id, sourceId: reportId })));
  expect(second).toMatchObject({ status: 201, body: { version: 2, source: { current: 2, revision: 2 } } });
  const replay = await read(await versionsRoute.POST(fileRequest(`${base}/${reportId}/versions`, pdf("November: card games rose", "again.pdf")), ctx({ id: designer.id, sourceId: reportId })));
  expect(replay).toMatchObject({ status: 200, body: { outcome: "unchanged", version: 2 } });

  const shelf = await list(designer.id);
  expect(shelf).toMatchObject({ shelfRevision: 3, feeding: "anyone", addedByOthersSinceSeen: 0, usage: { sources: 2 }, budget: { limit: KNOWLEDGE_LIMITS.contextCharacters }, trash: [] });
  expect(shelf.sources.map((source: Json) => [source.title, source.current, source.versions.map((version: Json) => [version.version, version.effectiveDate, version.provenance.kind, version.provenance.via, version.current])])).toEqual([
    ["Market insights", 2, [[1, "2026-10", "user", "ui", false], [2, "2026-11", "user", "ui", true]]],
    ["Design pillars", 1, [[1, "2026-11-12", "user", "ui", true]]],
  ]);
  expect(shelf.sources[0].versions[1]).toMatchObject({ original: { filename: "market-2026-11.pdf", mime: "application/pdf" }, extraction: { method: "pdf", pages: 1 }, provenance: { addedAt: "2026-11-12T10:00:00.000Z", conversationId: null, runId: null } });

  const stale = await read(await sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${reportId}`, { expectedRevision: 1, current: 1 }), ctx({ id: designer.id, sourceId: reportId })));
  expect(stale).toMatchObject({ status: 409, body: { code: "agent_knowledge_revision_conflict", currentRevision: 2 } });
  const reverted = await read(await sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${reportId}`, { expectedRevision: 2, current: 1 }), ctx({ id: designer.id, sourceId: reportId })));
  expect(reverted).toMatchObject({ status: 200, body: { source: { current: 1, revision: 3, events: [{ kind: "revert", from: 2, to: 1 }] } } });
  const current = await versionRoute.GET(jsonRequest("GET", `${base}/${reportId}/versions/1`), ctx({ id: designer.id, sourceId: reportId, version: "1" }));
  expect(await current.text()).toContain("October: puzzle games rose");
  const original = await versionRoute.GET(jsonRequest("GET", `${base}/${reportId}/versions/2?as=original`), ctx({ id: designer.id, sourceId: reportId, version: "2" }));
  expect(original.headers.get("content-type")).toBe("application/pdf");
  expect(original.headers.get("content-disposition")).toContain("market-2026-11.pdf");
  expect(Buffer.from(await original.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");

  const removed = await read(await sourceRoute.DELETE(jsonRequest("DELETE", `${base}/${reportId}`, { expectedRevision: 3 }), ctx({ id: designer.id, sourceId: reportId })));
  expect(removed).toMatchObject({ status: 200, body: { removal: { reason: "source", expiresAt: "2026-12-12T10:00:00.000Z", items: [{ sourceId: reportId, wholeSource: true }] } } });
  expect((await list(designer.id)).sources.map((source: Json) => source.title)).toEqual(["Design pillars"]);
  const restored = await read(await trashRoute.POST(jsonRequest("POST", `${base}/trash/${removed.body.removal.id}`, {}), ctx({ id: designer.id, removalId: removed.body.removal.id })));
  expect(restored.status).toBe(200);
  expect((await list(designer.id)).sources.map((source: Json) => source.title)).toEqual(["Market insights", "Design pillars"]);

  /* An orchestrator's addition (through the store API, as lane 1d's feed_agent will call it) is removed by adder through the API, and undone. */
  const pillars = (await list(designer.id)).sources[1];
  knowledge.addKnowledgeVersion(designer.id, pillars.id, {
    content: prepareTextContent(designer.id, { text: "Seat rewrite.", sourceId: pillars.id }),
    adder: { kind: "orchestrator", project: "puzzle-game", conversationId: "conversation_seat01", runId: "run-seat-1" },
  });
  const withSeat = await list(designer.id);
  expect(withSeat.addedByOthersSinceSeen).toBe(1);
  expect(withSeat.sources[1].versions[1].provenance).toMatchObject({ kind: "orchestrator", project: "puzzle-game", conversationId: "conversation_seat01", runId: "run-seat-1", via: "feed_agent" });
  const byAdder = await read(await byAdderRoute.POST(jsonRequest("POST", `${base}/remove-by-adder`, { expectedShelfRevision: withSeat.shelfRevision, adder: { kind: "orchestrator", project: "puzzle-game" } }), ctx({ id: designer.id })));
  expect(byAdder).toMatchObject({ status: 200, body: { removal: { reason: "adder", items: [{ sourceId: pillars.id, versions: [2], wholeSource: false }] } } });
  expect((await list(designer.id)).sources[1]).toMatchObject({ current: 1 });
  expect((await list(designer.id)).trash).toHaveLength(1);
  await trashRoute.POST(jsonRequest("POST", `${base}/trash/${byAdder.body.removal.id}`, {}), ctx({ id: designer.id, removalId: byAdder.body.removal.id }));
  expect((await list(designer.id)).sources[1]).toMatchObject({ current: 2 });
  /* Past its 30 days, the trash entry cannot be restored. */
  const again = await read(await byAdderRoute.POST(jsonRequest("POST", `${base}/remove-by-adder`, { expectedShelfRevision: (await list(designer.id)).shelfRevision, adder: { conversationId: "conversation_seat01" } }), ctx({ id: designer.id })));
  setSystemTime(new Date("2026-12-12T10:00:00.001Z"));
  const late = await read(await trashRoute.POST(jsonRequest("POST", `${base}/trash/${again.body.removal.id}`, {}), ctx({ id: designer.id, removalId: again.body.removal.id })));
  expect(late).toMatchObject({ status: 404, body: { code: "agent_knowledge_not_found" } });
  expect((await list(designer.id)).trash).toEqual([]);
  /* The next write purges it, with the version's files. */
  const seatVersion = (await list(designer.id)).sources[1];
  expect(fs.existsSync(knowledge.versionDirectory(designer.id, pillars.id, (knowledge.readKnowledgeShelf(designer.id).sources[1]!.versions[1]!).id))).toBe(true);
  await shelfRoute.POST(jsonRequest("POST", base, { title: "Later", text: "later" }), ctx({ id: designer.id }));
  expect(knowledge.readKnowledgeShelf(designer.id).removals).toEqual([]);
  expect(knowledge.readKnowledgeShelf(designer.id).sources[1]!.versions.map(version => version.version)).toEqual([1]);
  expect(seatVersion.current).toBe(1);
});

test("refusals carry a named reason: oversized, unsupported, credential-bearing, unreadable PDF, and a missing agent", async () => {
  const designer = agent();
  const base = `/api/agents/${designer.id}/knowledge`;
  const big = new File([new Uint8Array(KNOWLEDGE_LIMITS.fileBytes + 1)], "big.txt", { type: "text/plain" });
  expect(await read(await shelfRoute.POST(fileRequest(base, big), ctx({ id: designer.id })))).toMatchObject({ status: 413, body: { code: "agent_knowledge_too_large", limit: KNOWLEDGE_LIMITS.fileBytes } });
  const declared = jsonRequest("POST", base, { title: "x", text: "y" }, { ...JSON_HEADERS, "content-length": String(9 * KNOWLEDGE_LIMITS.textBytesPerAddition) });
  if (declared.headers.get("content-length")) expect((await shelfRoute.POST(declared, ctx({ id: designer.id }))).status).toBe(413);
  expect(await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Huge", text: "x".repeat(KNOWLEDGE_LIMITS.textBytesPerAddition + 1) }), ctx({ id: designer.id })))).toMatchObject({ status: 413, body: { code: "agent_knowledge_too_large" } });
  expect(await read(await shelfRoute.POST(fileRequest(base, new File(["x"], "sheet.xlsx")), ctx({ id: designer.id })))).toMatchObject({ status: 415, body: { code: "agent_knowledge_unsupported_type" } });
  const leaky = await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Leaky", text: `notes\n${credentialLine()}` }), ctx({ id: designer.id })));
  expect(leaky).toMatchObject({ status: 422, body: { code: "agent_knowledge_credential", classes: ["credential"] } });
  const broken = await read(await shelfRoute.POST(fileRequest(base, new File(["%PDF-1.4\nbroken\n%%EOF\n"], "broken.pdf")), ctx({ id: designer.id })));
  expect(broken).toMatchObject({ status: 422, body: { code: "agent_knowledge_extraction_failed", reason: "invalid_pdf" } });
  expect((await list(designer.id)).sources).toEqual([]);
  expect(fs.existsSync(knowledge.knowledgeDirectory(designer.id))).toBe(false);
  /* The operator may dismiss the credential warning for their own text; the scan stays on the version. */
  const dismissed = await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Leaky", text: `notes\n${credentialLine()}`, allowCredential: true }), ctx({ id: designer.id })));
  expect(dismissed).toMatchObject({ status: 201, body: { source: { versions: [{ scan: ["credential"] }] } } });

  const ghost = `agent-${"f".repeat(32)}`;
  expect(await read(await shelfRoute.POST(jsonRequest("POST", `/api/agents/${ghost}/knowledge`, { title: "x", text: "y" }), ctx({ id: ghost })))).toMatchObject({ status: 404, body: { code: "agent_not_found" } });
  expect(fs.existsSync(agentDirectory(ghost))).toBe(false);
  expect((await shelfRoute.GET(jsonRequest("GET", `/api/agents/${ghost}/knowledge`), ctx({ id: ghost }))).status).toBe(404);
  expect((await shelfRoute.GET(jsonRequest("GET", "/api/agents/not-an-agent/knowledge"), ctx({ id: "not-an-agent" }))).status).toBe(404);
});

test("writes refuse an agent session and a cross-site request; the body cannot claim another adder", async () => {
  const designer = agent();
  const base = `/api/agents/${designer.id}/knowledge`;
  const source = (await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Notes", text: "x" }), ctx({ id: designer.id })))).body.source;
  setCallerConversationResolverForTests(digest => digest ? "conversation_agent_session" : null);
  try {
    const agentHeaders = { ...JSON_HEADERS, "x-llv-spawn-capability": "c".repeat(43) };
    const attempts = [
      shelfRoute.POST(jsonRequest("POST", base, { title: "Forged", text: "x" }, agentHeaders), ctx({ id: designer.id })),
      shelfRoute.PATCH(jsonRequest("PATCH", base, { expectedRevision: 1, feeding: "only-me" }, agentHeaders), ctx({ id: designer.id })),
      versionsRoute.POST(jsonRequest("POST", `${base}/${source.id}/versions`, { text: "y" }, agentHeaders), ctx({ id: designer.id, sourceId: source.id })),
      sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${source.id}`, { expectedRevision: 1, pinned: true }, agentHeaders), ctx({ id: designer.id, sourceId: source.id })),
      sourceRoute.DELETE(jsonRequest("DELETE", `${base}/${source.id}`, { expectedRevision: 1 }, agentHeaders), ctx({ id: designer.id, sourceId: source.id })),
      byAdderRoute.POST(jsonRequest("POST", `${base}/remove-by-adder`, { expectedShelfRevision: 1, adder: { kind: "user" } }, agentHeaders), ctx({ id: designer.id })),
      trashRoute.POST(jsonRequest("POST", `${base}/trash/kr-0000000000000001`, {}, agentHeaders), ctx({ id: designer.id, removalId: "kr-0000000000000001" })),
    ];
    for (const attempt of await Promise.all(attempts)) expect(await read(attempt)).toMatchObject({ status: 403, body: { code: "agent_forbidden" } });
  } finally { setCallerConversationResolverForTests(null); }
  const crossSite = await shelfRoute.POST(jsonRequest("POST", base, { title: "Cross", text: "x" }, { ...JSON_HEADERS, origin: "http://elsewhere.example", "sec-fetch-site": "cross-site" }), ctx({ id: designer.id }));
  expect(crossSite.status).toBe(403);
  const claimed = await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Claim", text: "x", adder: { kind: "orchestrator" } }), ctx({ id: designer.id })));
  expect(claimed).toMatchObject({ status: 400, body: { code: "agent_knowledge_invalid" } });
  expect((await list(designer.id)).sources.map((row: Json) => row.addedBy.kind)).toEqual(["user"]);
});

test("the feeding switch, pin, lock and keep-out-of-project-work, seen, and the run records", async () => {
  const designer = agent();
  const base = `/api/agents/${designer.id}/knowledge`;
  const feeding = await read(await shelfRoute.PATCH(jsonRequest("PATCH", base, { expectedRevision: 1, feeding: "only-me" }), ctx({ id: designer.id })));
  expect(feeding).toMatchObject({ status: 200, body: { feeding: "only-me", agent: { revision: 2 } } });
  expect((await shelfRoute.PATCH(jsonRequest("PATCH", base, { expectedRevision: 1, feeding: "anyone" }), ctx({ id: designer.id }))).status).toBe(409);
  expect((await shelfRoute.PATCH(jsonRequest("PATCH", base, { expectedRevision: 2, feeding: "everyone" }), ctx({ id: designer.id }))).status).toBe(400);
  expect(() => knowledge.addKnowledgeSource(designer.id, {
    title: "Seat", content: prepareTextContent(designer.id, { text: "x" }), adder: { kind: "agent", conversationId: "conversation_self01" },
  })).toThrow(knowledge.KnowledgeError);

  const source = (await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Bible", text: "b".repeat(100) }), ctx({ id: designer.id })))).body.source;
  const flags = await read(await sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${source.id}`, { expectedRevision: 1, pinned: true, locked: true, projectWork: false }), ctx({ id: designer.id, sourceId: source.id })));
  expect(flags).toMatchObject({ status: 200, body: { source: { pinned: true, inContext: true, locked: true, projectWork: false, revision: 2 }, budget: { inContext: [source.id] } } });
  const tooBig = (await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Big", text: "c".repeat(KNOWLEDGE_LIMITS.contextCharacters) }), ctx({ id: designer.id })))).body.source;
  expect(await read(await sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${tooBig.id}`, { expectedRevision: 1, pinned: true }), ctx({ id: designer.id, sourceId: tooBig.id })))).toMatchObject({ status: 409, body: { code: "agent_knowledge_budget" } });
  expect((await sourceRoute.PATCH(jsonRequest("PATCH", `${base}/${source.id}`, { expectedRevision: 2, owner: "me" }), ctx({ id: designer.id, sourceId: source.id }))).status).toBe(400);
  expect((await versionsRoute.POST(jsonRequest("POST", `${base}/${source.id}/versions`, { text: "v2", title: "renamed" }), ctx({ id: designer.id, sourceId: source.id }))).status).toBe(400);

  const seen = await read(await shelfRoute.PATCH(jsonRequest("PATCH", base, { seen: true }), ctx({ id: designer.id })));
  expect(seen).toMatchObject({ status: 200, body: { seenAt: "2026-11-12T10:00:00.000Z" } });
  expect((await list(designer.id)).seenAt).toBe("2026-11-12T10:00:00.000Z");

  await prepareRunKnowledge({ id: designer.id, definitionRevision: 2 }, "conversation_chat01");
  const runs = await read(await runsRoute.GET(jsonRequest("GET", `${base}/runs`), ctx({ id: designer.id })));
  expect(runs).toMatchObject({ status: 200, body: { runs: [{ conversationId: "conversation_chat01", startedWith: { definitionRevision: 2, knowledge: [{ sourceId: source.id, version: 1, inContext: true }, { sourceId: tooBig.id, version: 1, inContext: false }] } }] } });
});

test("the trash names each removed source by its title, also when the whole source went and is no longer among the live ones", async () => {
  const designer = agent();
  const base = `/api/agents/${designer.id}/knowledge`;
  const added = await read(await shelfRoute.POST(jsonRequest("POST", base, { title: "Retired pillars", text: "Short sessions." }), ctx({ id: designer.id })));
  const sourceId = added.body.source.id as string;
  await read(await sourceRoute.DELETE(jsonRequest("DELETE", `${base}/${sourceId}`, { expectedRevision: 1 }), ctx({ id: designer.id, sourceId })));
  const shelf = await list(designer.id);
  expect(shelf.sources).toEqual([]);
  expect(shelf.trash).toHaveLength(1);
  expect(shelf.trash[0].items).toMatchObject([{ sourceId, wholeSource: true, title: "Retired pillars" }]);
});

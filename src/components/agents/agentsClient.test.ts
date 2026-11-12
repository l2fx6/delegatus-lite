import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { translate } from "@/lib/i18n";

import { agentsFixture, fixtureFetch, WORKED_SEEDS } from "./agentsEvidence.fixture";
import {
  agentErrorText,
  createAgentCall,
  deleteAgentCall,
  getAgentsState,
  noteUnknownAgentKeys,
  patchAgentCall,
  refreshAgents,
  refreshForSelection,
  resetAgentsClientForTests,
  startAgentChatCall,
} from "./agentsClient";

const realFetch = globalThis.fetch;
const t = (key: string, values?: Record<string, string | number>) => translate("en", key as never, values);
const listReads = (fixture: ReturnType<typeof agentsFixture>) => fixture.requests.filter((request) => request.method === "GET" && request.url.startsWith("/api/agents?")).length;

beforeEach(() => resetAgentsClientForTests());
afterEach(() => { globalThis.fetch = realFetch; });

test("the list is read on demand and reads archived agents too", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  await refreshAgents();
  expect(getAgentsState().loaded).toBe(true);
  expect(getAgentsState().agents?.map((agent) => agent.name)).toContain("Retired Helper");
  expect(fixture.requests[0]!.url).toBe("/api/agents?includeArchived=true");
});

test("nothing polls: no timer is armed by any call of the module", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  const interval = spyOn(globalThis, "setInterval");
  const timeout = spyOn(globalThis, "setTimeout");
  try {
    await refreshAgents();
    refreshForSelection();
    await createAgentCall("Game Designer", "create-0001-aaaa");
    expect(interval).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
  } finally {
    interval.mockRestore();
    timeout.mockRestore();
  }
});

test("a write reads the list once afterwards; a refused write reads nothing", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  await refreshAgents();
  const before = listReads(fixture);
  const created = await createAgentCall("Game Designer", "create-0002-aaaa");
  expect(created.ok).toBe(true);
  expect(listReads(fixture)).toBe(before + 1);
  expect(getAgentsState().agents?.some((agent) => agent.name === "Game Designer")).toBe(true);
  const taken = await createAgentCall("game designer", "create-0003-aaaa");
  expect(taken.ok).toBe(false);
  expect(listReads(fixture)).toBe(before + 1);
});

test("an agent key the files list names but the list lacks triggers one refresh, then never again", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  await refreshAgents();
  const before = listReads(fixture);
  const ghost = `agent-${"ee".repeat(16)}`;
  noteUnknownAgentKeys([ghost]);
  await refreshAgents();
  expect(listReads(fixture)).toBeGreaterThanOrEqual(before + 1);
  const afterFirst = listReads(fixture);
  noteUnknownAgentKeys([ghost]);
  noteUnknownAgentKeys([ghost]);
  await Promise.resolve();
  expect(listReads(fixture)).toBe(afterFirst);
  /* A known key never asks. */
  noteUnknownAgentKeys([getAgentsState().agents![0]!.id]);
  expect(listReads(fixture)).toBe(afterFirst);
});

test("a 403 hides the section for good: no further reads from selection or unknown keys", async () => {
  let reads = 0;
  globalThis.fetch = (async () => { reads += 1; return { ok: false, status: 403, json: async () => ({}) } as Response; }) as unknown as typeof fetch;
  await refreshAgents();
  expect(getAgentsState()).toEqual({ agents: null, loaded: true, error: "forbidden" });
  refreshForSelection();
  noteUnknownAgentKeys([`agent-${"aa".repeat(16)}`]);
  expect(reads).toBe(1);
});

test("a failed read keeps the rows already drawn and says unavailable", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  await refreshAgents();
  const rows = getAgentsState().agents;
  globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  await refreshAgents();
  expect(getAgentsState().error).toBe("unavailable");
  expect(getAgentsState().agents).toBe(rows);
});

test("a stale revision comes back as a refusal carrying the current record", async () => {
  const fixture = agentsFixture({ seeds: WORKED_SEEDS });
  globalThis.fetch = fixtureFetch(fixture);
  const target = fixture.agents()[0]!;
  const readAt = target.revision;
  const first = await patchAgentCall(target.id, readAt, { description: "one" });
  expect(first.ok).toBe(true);
  const stale = await patchAgentCall(target.id, readAt, { description: "two" });
  expect(stale.ok).toBe(false);
  if (stale.ok) return;
  expect(stale.code).toBe("agent_revision_conflict");
  expect((stale.body.current as { revision: number }).revision).toBe(readAt + 1);
});

test("delete needs the typed name; chat refusals keep their conversation", async () => {
  const fixture = agentsFixture({ seeds: [{ name: "Gone", archived: true }, { name: "Talker", main: "conv-1" }] });
  globalThis.fetch = fixtureFetch(fixture);
  const [gone, talker] = fixture.agents();
  const wrong = await deleteAgentCall(gone!.id, gone!.revision, "nope");
  expect(wrong.ok === false && wrong.code).toBe("agent_confirm_mismatch");
  const exists = await startAgentChatCall(talker!.id, { clientAttemptId: "attempt-0001", prompt: "hi" });
  expect(exists.ok === false && exists.code).toBe("agent_chat_exists");
  expect(exists.ok === false && exists.body.conversationId).toBe("conv-1");
  const right = await deleteAgentCall(gone!.id, gone!.revision, " GONE ");
  expect(right.ok).toBe(true);
});

test("every refusal code has words in both languages; the server's English is only the detail", () => {
  for (const code of ["agent_name_taken", "agent_invalid", "agent_archived", "agent_not_archived", "agent_confirm_mismatch", "agent_revision_conflict", "agent_chat_exists", "agent_not_found", "network"]) {
    const en = agentErrorText(t, code, "DETAIL", "Zed");
    const uk = agentErrorText((key, values) => translate("uk", key as never, values), code, "DETAIL", "Zed");
    expect(en.length).toBeGreaterThan(0);
    expect(uk).not.toBe(en);
  }
  expect(agentErrorText(t, "agent_invalid", "name must be 1–40 characters")).toContain("name must be 1–40 characters");
  expect(agentErrorText(t, "agent_name_taken", "an agent already has this name")).not.toContain("an agent already has");
});

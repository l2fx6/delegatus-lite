import type { AgentDefinition } from "@/lib/agents/definition";

import type { AgentRow, AgentView } from "./agentsClient";
import { knowledgeFixture, type KnowledgeFixture } from "./knowledgeEvidence.fixture";

/*
 * An in-memory `/api/agents*` and account-bindings stub, the way
 * `team/workspacesEvidence.fixture.ts` stands in for the team routes. The DOM
 * tests and the phone evidence driver answer the agents' fetches through it;
 * it is a fixture, not a driver. It keeps the store's rules the UI relies on:
 * names are unique by folded name, every write checks `expectedRevision`, a
 * delete needs an archived agent and the typed name, and the first chat
 * message sets the main conversation.
 */

export interface FixtureRequest { method: string; url: string; body: unknown }
export interface FixtureAnswer { status: number; body: unknown }

const HEX = "0123456789abcdef";
export function fixtureAgentId(n: number): string {
  const digits = n.toString(16).padStart(4, "0");
  return `agent-${(digits + HEX).repeat(8).slice(0, 32)}`;
}

function definitionFor(name: string, over: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name,
    description: "",
    avatar: { kind: "monogram" },
    colour: "series-1",
    baseRole: null,
    instructions: `You are ${name}.`,
    engine: "claude",
    model: "opus",
    effort: null,
    account: "auto",
    level: "work",
    sandbox: "restricted",
    web: true,
    concurrency: 2,
    scope: "all",
    askable: true,
    feeding: "anyone",
    memory: true,
    ...over,
  };
}

export interface FixtureSeed { name: string; archived?: boolean; main?: string | null; definition?: Partial<AgentDefinition> }

/** The worked agents of the evidence plan, minus Game Designer, which the cases create through the UI. */
export const WORKED_SEEDS: FixtureSeed[] = [
  { name: "Market Analyst", definition: { description: "Reads the monthly market reports", colour: "series-2" } },
  { name: "Copy Editor", definition: { description: "Tightens drafts", colour: "series-3", baseRole: "reviewer", avatar: { kind: "costume", role: "reviewer" } } },
  { name: "Marketing Insights and Retention Analyst", definition: { colour: "series-4" } },
  { name: "Retired Helper", archived: true, definition: { colour: "series-5" } },
];

export interface AgentsFixture {
  requests: FixtureRequest[];
  /** `null` for a url this fixture does not own. */
  answer(url: string, init?: { method?: string; body?: unknown }): FixtureAnswer | null;
  agents(): AgentView[];
  /** The next PATCH answers 409 with this record as `current`, once. */
  conflictOnNextPatch(fields?: Partial<AgentDefinition>): void;
  /** The next chat start answers this refusal, once. */
  refuseNextChat(answer: FixtureAnswer): void;
  /** The agents' knowledge shelves and memories (`/knowledge*`, `/memory`), kept by their own stub. */
  knowledge: KnowledgeFixture;
}

export function agentsFixture({ seeds = [], accounts = [] }: { seeds?: FixtureSeed[]; accounts?: { engine: "claude" | "codex"; accountId: string; label: string }[] } = {}): AgentsFixture {
  const records = new Map<string, AgentView>();
  const requests: FixtureRequest[] = [];
  const allowed = new Set<string>();
  let counter = 0;
  let conflict: { fields: Partial<AgentDefinition> } | null = null;
  let chatRefusal: FixtureAnswer | null = null;
  const stamp = (offset = 0) => new Date(Date.UTC(2026, 10, 12, 9, 0, 0) + offset * 1000).toISOString();
  const fold = (name: string) => name.normalize("NFC").trim().toLocaleLowerCase("en");

  const make = (name: string, over: Partial<AgentDefinition> = {}, archived = false, main: string | null = null): AgentView => {
    counter += 1;
    const id = fixtureAgentId(counter);
    const view: AgentView = {
      id, revision: 1, definitionRevision: 1, state: archived ? "archived" : "active",
      definition: definitionFor(name, over), createdAt: stamp(counter), updatedAt: stamp(counter),
      archivedAt: archived ? stamp(counter) : null, deletedAt: null, mainConversationId: main, previousConversationIds: [], trashExpiresAt: null,
    };
    records.set(id, view);
    return view;
  };
  for (const seed of seeds) make(seed.name, seed.definition, seed.archived, seed.main ?? null);

  const row = (agent: AgentView): AgentRow => ({
    id: agent.id, revision: agent.revision, definitionRevision: agent.definitionRevision, state: agent.state === "archived" ? "archived" : "active",
    name: agent.definition.name, description: agent.definition.description, avatar: agent.definition.avatar, colour: agent.definition.colour,
    baseRole: agent.definition.baseRole, engine: agent.definition.engine, model: agent.definition.model, effort: agent.definition.effort,
    level: agent.definition.level, askable: agent.definition.askable, updatedAt: agent.updatedAt, mainConversationId: agent.mainConversationId,
  });
  const clash = (name: string, except?: string) => [...records.values()].some((agent) => agent.id !== except && agent.state !== "deleted" && fold(agent.definition.name) === fold(name));
  const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): FixtureAnswer => ({ status, body: { error, code, ...extra } });
  const bump = (agent: AgentView, offset: number) => { agent.revision += 1; agent.updatedAt = stamp(offset); };
  const accountsView = (project: string) => ({
    project,
    engines: Object.fromEntries((["claude", "codex"] as const).map((engine) => [engine, {
      restricted: accounts.some((entry) => entry.engine === engine && allowed.has(`${project}:${engine}:${entry.accountId}`)),
      allowed: accounts.filter((entry) => entry.engine === engine && allowed.has(`${project}:${engine}:${entry.accountId}`)).map((entry) => ({ accountId: entry.accountId, label: entry.label })),
      carrying: [], outsidePool: [],
    }])),
  });

  const knowledge = knowledgeFixture({ agent: (id) => records.get(id), bumpAgent: (agent) => bump(agent, 40) });

  return {
    requests,
    knowledge,
    agents: () => [...records.values()],
    conflictOnNextPatch(fields = {}) { conflict = { fields }; },
    refuseNextChat(answer) { chatRefusal = answer; },
    answer(url, init = {}) {
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : (init.body as Record<string, unknown> | undefined) ?? {};
      if (url.startsWith("/api/account-project-bindings")) {
        requests.push({ method, url, body });
        if (method === "POST") {
          const key = `${body.project}:${body.engine}:${body.accountId}`;
          if (body.action === "add") allowed.add(key); else allowed.delete(key);
          return { status: 200, body: { ok: true, project: accountsView(String(body.project)) } };
        }
        return { status: 200, body: accountsView(new URL(url, "http://x").searchParams.get("project") ?? "") };
      }
      if (/^\/api\/agents\/agent-[0-9a-f]{32}\/(knowledge|memory)(?:[/?]|$)/.test(url)) {
        const raw = init.body;
        const answer = knowledge.answer(url, method, typeof raw === "string" ? JSON.parse(raw) : raw);
        if (answer) requests.push({ method, url, body: typeof raw === "string" ? JSON.parse(raw) : raw });
        return answer;
      }
      const match = url.match(/^\/api\/agents(?:\/(agent-[0-9a-f]{32}))?(?:\/(archive|restore|duplicate|chat))?(?:\?.*)?$/);
      if (!match) return null;
      requests.push({ method, url, body });
      const id = match[1];
      const action = match[2];
      if (!id) {
        if (method === "GET") {
          const includeArchived = url.includes("includeArchived=true");
          return { status: 200, body: { agents: [...records.values()].filter((agent) => agent.state !== "deleted" && (includeArchived || agent.state === "active")).map(row) } };
        }
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) return refuse(400, "agent_invalid", "name must be 1–40 characters");
        if ([...name].length > 40) return refuse(400, "agent_invalid", "name must be 1–40 characters");
        if (clash(name)) return refuse(409, "agent_name_taken", "an agent already has this name");
        return { status: 201, body: { agent: make(name, { colour: "series-1" }), created: true } };
      }
      const agent = records.get(id);
      if (!agent || agent.state === "deleted") return refuse(404, "agent_not_found", "agent not found");
      if (method === "GET") return { status: 200, body: { agent } };
      if (action === "duplicate") {
        let copyName = `${agent.definition.name} copy`;
        while (clash(copyName)) copyName += " 2";
        return { status: 201, body: { agent: make(copyName.slice(0, 40), agent.definition), created: true } };
      }
      if (action === "chat") {
        if (chatRefusal) { const answer = chatRefusal; chatRefusal = null; return answer; }
        if (agent.state === "archived") return refuse(409, "agent_archived", `${agent.definition.name} is archived`);
        const fresh = body.fresh === true;
        if (agent.mainConversationId && !fresh) return refuse(409, "agent_chat_exists", "this agent already has a chat", { conversationId: agent.mainConversationId });
        if (!body.prompt || typeof body.prompt !== "string") return refuse(400, "agent_invalid", "prompt is required");
        if (agent.mainConversationId) agent.previousConversationIds.push(agent.mainConversationId);
        agent.mainConversationId = `conv-${id.slice(6, 14)}-${agent.previousConversationIds.length + 1}`;
        return { status: 201, body: { conversationId: agent.mainConversationId, started: true, agent } };
      }
      if (body.expectedRevision !== agent.revision) return refuse(409, "agent_revision_conflict", "the agent changed", { current: agent });
      if (method === "PATCH") {
        if (conflict) {
          const forced = conflict; conflict = null;
          Object.assign(agent.definition, forced.fields);
          bump(agent, 100);
          return refuse(409, "agent_revision_conflict", "the agent changed", { current: agent });
        }
        const fields = (body.fields ?? {}) as Partial<AgentDefinition>;
        if (typeof fields.name === "string" && clash(fields.name, id)) return refuse(409, "agent_name_taken", "an agent already has this name");
        Object.assign(agent.definition, fields);
        agent.definitionRevision += 1;
        bump(agent, 10);
        return { status: 200, body: { agent } };
      }
      if (method === "DELETE") {
        if (agent.state !== "archived") return refuse(409, "agent_not_archived", "archive the agent before deleting it");
        if (fold(String(body.confirmName ?? "")) !== fold(agent.definition.name)) return refuse(400, "agent_confirm_mismatch", "the typed name does not match");
        agent.state = "deleted";
        agent.deletedAt = stamp(20);
        return { status: 200, body: { agent } };
      }
      if (action === "archive") { agent.state = "archived"; agent.archivedAt = stamp(30); bump(agent, 30); return { status: 200, body: { agent } }; }
      if (action === "restore") { agent.state = "active"; agent.archivedAt = null; bump(agent, 31); return { status: 200, body: { agent } }; }
      return null;
    },
  };
}

/** A `fetch` that answers through the fixture and everything else with `fallback`. */
export function fixtureFetch(fixture: AgentsFixture, fallback: (url: string) => FixtureAnswer = () => ({ status: 503, body: {} })): typeof fetch {
  return (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const answer = fixture.answer(url, init) ?? fallback(url);
    /* Over the wire a body is a fresh copy: a page holding an earlier answer must not see a later write in it. */
    const body = JSON.parse(JSON.stringify(answer.body)) as unknown;
    return { ok: answer.status < 400, status: answer.status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

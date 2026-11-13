import crypto from "node:crypto";

import { waitForStateLock } from "@/lib/state/lockWait";
import { isAgentProjectKey, UNRESOLVED_PROJECT } from "@/lib/projects/identity";

import { agentScopeAllows, askCallerFromSnapshot } from "./ask";
import { prepareTextContent } from "./knowledgeIntake";
import {
  addKnowledgeSource,
  addKnowledgeVersion,
  discardPreparedContent,
  KnowledgeError,
  knowledgeStoreBusy,
  validEffectiveDate,
  validTitle,
  type KnowledgeAdder,
  type KnowledgeAddResult,
  type PreparedKnowledgeContent,
} from "./knowledgeStore";
import { agentRunFromMemberships } from "./levels";
import { resolveAgentReference } from "./reference";

/**
 * Feeding an agent from a tool (`feed_agent`, docs/design/agents-entity.md
 * §4.1, §4.4–§4.6, §4.8, §6.1, §6.4): a title and markdown text, as a new
 * source on the agent's shelf or a new version of one of its sources.
 *
 * Who feeds is never an argument. The Viewer route takes the caller only from
 * the Delegatus MCP server's internal service claim, and this module checks it
 * once more against the registry, exactly as an ask is checked:
 *
 * - the agent's own run (its durable `agent` membership names this agent)
 *   adds as `agent`, with its ask's run id; a run of another agent is refused
 *   with `agent_tool_refused`;
 * - the project's designated seat adds as `orchestrator`, any other
 *   conversation in a project as `project`, each with that project;
 * - the operator's own session (the `gateway` attribution) adds as `user`,
 *   via feed_agent, in no project, whatever its folder: it reaches every
 *   agent, is not held by "only me" or a lock, and spends no tool quota;
 * - any other conversation in no project (a folder outside every repository)
 *   is refused with `agent_scope_refused`: the operator adds on the
 *   Knowledge tab.
 *
 * Only text is taken, never a path, so no caller can make the Viewer read a
 * file of its choosing (§8). The write is the knowledge store's own, in this
 * process, which holds the state owner (§4.8); the store keeps the quotas,
 * the lock, the feeding switch, the detector scan and the replay ring.
 *
 * The conversation quota (20 a day) counts per agent: a conversation may add
 * 20 times a day to any one agent's shelf, and a shelf takes 50 a day in all.
 *
 * Every refusal is made before anything is stored and keeps nothing, so the
 * same `clientRequestId` lands once its cause is gone. The ring is keyed per
 * calling conversation, so another caller reusing a key never replays this
 * caller's addition or loses its own.
 */

export interface TrustedFeedCaller {
  kind: "agent" | "manager" | "gateway" | "unidentified";
  conversationId: string | null;
  deputyConversationId?: string | null;
}

export interface FeedInput {
  clientRequestId?: unknown;
  agent?: unknown;
  title?: unknown;
  text?: unknown;
  source?: unknown;
  asOf?: unknown;
}

export interface FeedDependencies {
  now(): string;
  /** The caller's conversation as the registry records it; null when unknown. */
  callerConversation(conversationId: string): { project: string | null; memberships: readonly { kind: string; containerId: string; role: string; slot: string }[] } | null;
}

export type FeedRefusalCode =
  | "agent_invalid" | "agent_caller_unidentified" | "agent_caller_unknown" | "agent_not_found" | "agent_archived"
  | "agent_scope_refused" | "agent_tool_refused" | "agent_feed_closed" | "agent_feed_locked" | "agent_feed_quota"
  | "agent_feed_credential" | "agent_feed_busy" | "agent_knowledge_invalid" | "agent_knowledge_too_large"
  | "agent_knowledge_not_found" | "agent_knowledge_full" | "agent_knowledge_request_conflict" | "agent_knowledge_forbidden";

/** What the answer tells every caller about where its text goes (§4.5, §6.4). */
export const FEED_SHARED_NOTE = "shared with every project in scope";

export interface FeedView {
  agentId: string;
  agentName: string;
  sourceId: string;
  version: number;
  /** added: a new source or version; unchanged: the text equals the current version; replayed: this key already landed. */
  outcome: KnowledgeAddResult["outcome"];
  /** Whether this version is the source's current one. */
  current: boolean;
  asOf: string;
  addedBy: { kind: "orchestrator" | "project" | "agent" | "user"; project: string | null; conversationId: string; runId: string | null };
  /** Privacy detector classes found in the text, recorded on the version. */
  scan: string[];
  shared: typeof FEED_SHARED_NOTE;
}

export type FeedResult =
  | { ok: true; status: 200 | 201; feed: FeedView }
  | { ok: false; status: number; code: FeedRefusalCode; error: string; detail?: Record<string, unknown> };

const refuse = (status: number, code: FeedRefusalCode, error: string, detail?: Record<string, unknown>): FeedResult =>
  ({ ok: false, status, code, error, ...(detail ? { detail } : {}) });

const SOURCE_ID = /^ks-[0-9a-f]{16}$/;
const CLIENT_REQUEST_ID = /^[A-Za-z0-9_.:-]{8,128}$/;

/** The store's replay key: one per calling conversation and client key. */
export function feedRequestKey(conversationId: string, clientRequestId: string): string {
  return `feed-${crypto.createHash("sha256").update(`${conversationId}\0${clientRequestId}`).digest("hex").slice(0, 48)}`;
}

/** The store's refusals, as a tool caller reads them. */
const STORE_REFUSALS: Partial<Record<KnowledgeError["code"], { status: number; code: FeedRefusalCode }>> = {
  agent_not_found: { status: 404, code: "agent_not_found" },
  agent_archived: { status: 409, code: "agent_archived" },
  agent_feed_closed: { status: 403, code: "agent_feed_closed" },
  agent_knowledge_locked: { status: 403, code: "agent_feed_locked" },
  agent_feed_quota: { status: 429, code: "agent_feed_quota" },
  agent_knowledge_credential: { status: 422, code: "agent_feed_credential" },
  agent_knowledge_invalid: { status: 400, code: "agent_knowledge_invalid" },
  agent_knowledge_too_large: { status: 413, code: "agent_knowledge_too_large" },
  agent_knowledge_not_found: { status: 404, code: "agent_knowledge_not_found" },
  agent_knowledge_full: { status: 409, code: "agent_knowledge_full" },
  agent_knowledge_request_conflict: { status: 409, code: "agent_knowledge_request_conflict" },
  agent_knowledge_forbidden: { status: 403, code: "agent_knowledge_forbidden" },
};

const FEED_MESSAGES: Partial<Record<FeedRefusalCode, string>> = {
  agent_feed_locked: "the operator locked this source; only the operator adds versions to it. Add a new source instead",
  agent_feed_credential: "the text looks like it holds a credential, so it was not added; remove the secret and feed it again",
};

function storeRefusal(error: KnowledgeError): FeedResult {
  const mapped = STORE_REFUSALS[error.code];
  if (!mapped) return refuse(400, "agent_knowledge_invalid", error.message);
  const detail = error.code === "agent_knowledge_credential"
    ? { classes: error.detail.classes }
    : Object.keys(error.detail).length ? error.detail : undefined;
  return refuse(mapped.status, mapped.code, FEED_MESSAGES[mapped.code] ?? error.message, detail);
}

/** A store operation under the state lock; a refusal is an answer, not a lock failure. */
async function locked<T>(site: string, operation: () => T): Promise<T> {
  const outcome = await waitForStateLock(site, (): { value: T } | { refusal: KnowledgeError } => {
    try { return { value: operation() }; }
    catch (error) {
      if (error instanceof KnowledgeError) return { refusal: error };
      throw error;
    }
  });
  if ("refusal" in outcome) throw outcome.refusal;
  return outcome.value;
}

/** A read a verdict stands on: one that fails is a retryable refusal, never an
    absent record, so an unreadable registry neither admits nor wrongly refuses. */
function guardedRead<T>(read: () => T, what: string): T | FeedResult {
  try { return read(); }
  catch (error) {
    console.warn(`[agents] feed refused: ${what} could not be read (${error instanceof Error ? error.name : typeof error})`);
    return refuse(503, "agent_feed_busy", `Delegatus could not read ${what} just now; repeat the same call shortly`);
  }
}

/** Who adds, from the registry's record of the attributed caller. */
function adderFor(trusted: TrustedFeedCaller, dependencies: FeedDependencies, agentId: string): KnowledgeAdder | FeedResult {
  if (trusted.kind === "unidentified" || !trusted.conversationId?.startsWith("conversation_")) {
    return refuse(403, "agent_caller_unidentified", "Delegatus cannot tell which conversation is feeding, so it cannot record who added the text");
  }
  const conversation = guardedRead(() => dependencies.callerConversation(trusted.conversationId!), "the feeding conversation");
  if (conversation && "ok" in conversation) return conversation;
  /* The operator's own session is the operator, wherever its cwd is (§6.4,
     Q6 c): an addition of theirs, in no project, outside the tool quotas. A
     claim that is really an agent's run is held to the run's rules below. */
  if (trusted.kind === "gateway" && !(conversation && agentRunFromMemberships(conversation.memberships))) {
    return { kind: "user", project: null, conversationId: trusted.conversationId, runId: null, via: "feed_agent" };
  }
  if (!conversation) return refuse(403, "agent_caller_unknown", "the feeding conversation is not one Delegatus knows");
  const run = agentRunFromMemberships(conversation.memberships);
  if (run) {
    if (run.agentId !== agentId) {
      return refuse(403, "agent_tool_refused", "An agent's run feeds only its own agent; feed_agent named another agent, so Delegatus refused it.");
    }
    /* A home run works in no project (§4.4); Work asks (lane 1e) record theirs. */
    return { kind: "agent", project: null, conversationId: trusted.conversationId, runId: run.runId, via: "feed_agent" };
  }
  const project = conversation.project;
  if (!project || project === UNRESOLVED_PROJECT || isAgentProjectKey(project)) {
    return refuse(403, "agent_scope_refused", "feeding takes a project's orchestrator, a conversation in a project, or the agent's own run; this conversation is in no project. The operator adds knowledge on the agent's Knowledge tab");
  }
  return { kind: trusted.kind === "manager" ? "orchestrator" : "project", project, conversationId: trusted.conversationId, runId: null, via: "feed_agent" };
}

export async function feedAgent(input: FeedInput, trusted: TrustedFeedCaller, dependencies: FeedDependencies): Promise<FeedResult> {
  if (typeof input.clientRequestId !== "string" || !CLIENT_REQUEST_ID.test(input.clientRequestId)) {
    return refuse(400, "agent_invalid", "clientRequestId must be 8–128 URL-safe characters");
  }
  if (typeof input.agent !== "string" || !input.agent.trim()) return refuse(400, "agent_invalid", "agent must name an agent by id or name");
  if (typeof input.text !== "string") return refuse(400, "agent_invalid", "text is required: the markdown to add");
  const sourceId = input.source === undefined || input.source === null ? null : input.source;
  if (sourceId !== null && (typeof sourceId !== "string" || !SOURCE_ID.test(sourceId))) {
    return refuse(400, "agent_invalid", "source must be the id of one of the agent's sources (ks-…)");
  }
  const now = dependencies.now();
  try {
    validTitle(input.title);
    validEffectiveDate(input.asOf, now.slice(0, 10));
  } catch (error) {
    if (error instanceof KnowledgeError) return storeRefusal(error);
    throw error;
  }

  const reference = input.agent;
  const target = guardedRead(() => resolveAgentReference(reference), "the agent");
  if (target && "ok" in target) return target;
  if (!target || target.state === "deleted") return refuse(404, "agent_not_found", "no agent has that id or name");
  const adder = adderFor(trusted, dependencies, target.id);
  if ("ok" in adder) return adder;
  if (target.state === "archived") return refuse(409, "agent_archived", `${target.definition.name} is archived; the operator restores it before it takes knowledge`);
  const operator = adder.kind === "user";
  if (!operator && !agentScopeAllows(target.definition, adder.project ?? null)) return refuse(403, "agent_scope_refused", `${target.definition.name} does not take knowledge from this project`);
  if (!operator && target.definition.feeding === "only-me") return refuse(403, "agent_feed_closed", `only the operator adds knowledge to ${target.definition.name}`);

  const clientRequestId = feedRequestKey(adder.conversationId!, input.clientRequestId);
  let content: PreparedKnowledgeContent | null = null;
  try {
    /* The size and the credential scan are checked before anything is written. */
    content = prepareTextContent(target.id, { text: input.text, ...(sourceId ? { sourceId } : {}) });
    const prepared = content;
    const result = sourceId
      ? await locked("agents.feed.add-version", () => addKnowledgeVersion(target.id, sourceId, { effectiveDate: input.asOf, content: prepared, adder, clientRequestId, now }))
      : await locked("agents.feed.add-source", () => addKnowledgeSource(target.id, { title: input.title, effectiveDate: input.asOf, content: prepared, adder, clientRequestId, now }));
    content = null;
    const { version, source } = result;
    return {
      ok: true,
      status: result.outcome === "added" ? 201 : 200,
      feed: {
        agentId: target.id, agentName: target.definition.name, sourceId: source.id, version: version.version, outcome: result.outcome,
        current: source.current === version.version && !version.removed, asOf: version.effectiveDate,
        addedBy: { kind: version.provenance.kind as FeedView["addedBy"]["kind"], project: version.provenance.project, conversationId: version.provenance.conversationId!, runId: version.provenance.runId },
        scan: [...version.scan], shared: FEED_SHARED_NOTE,
      },
    };
  } catch (error) {
    /* The store removes a refused version's folder itself, except after a busy
       store, which it leaves for a retry; this call is not retrying. */
    if (content) discardPreparedContent(target.id, content);
    if (knowledgeStoreBusy(error)) return refuse(503, "agent_feed_busy", "the knowledge store is busy; repeat the same call shortly");
    if (error instanceof KnowledgeError) return storeRefusal(error);
    throw error;
  }
}

/** The Viewer's own dependencies: the registry, read by key. */
export async function productionFeedDependencies(): Promise<FeedDependencies> {
  const [{ agentRegistry }, { conversationProjectKey }] = await Promise.all([
    import("@/lib/agent/registry"), import("@/lib/accounts/conversationProject"),
  ]);
  return {
    now: () => new Date().toISOString(),
    callerConversation: conversationId => askCallerFromSnapshot(agentRegistry().curatorConversationSnapshot(conversationId), conversationId, conversationProjectKey),
  };
}

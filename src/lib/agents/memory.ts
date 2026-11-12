import type { LaunchProfile, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { roleIsClean } from "@/lib/memory/eligibility";
import { leavingOrder } from "@/lib/memory/roleConsolidate";
import { renderAgentRulesSelection } from "@/lib/memory/roleRender";
import { lessonUsage, parseLessons, type LessonAnswerArgs } from "@/lib/memory/roleStage";
import {
  activeRules,
  deleteRule,
  leaveAgentLessons,
  projectViewAsync,
  restoreRule,
  revertRule,
  rewriteRuleByOperator,
  roleMemoryCollection,
  RoleMemoryRefusal,
  type ScopeRevisionGuard,
} from "@/lib/memory/roleStore";
import { roleMemoryEnabled } from "@/lib/memory/settings";
import type { RoleMemoryRule, RuleView } from "@/lib/memory/roleTypes";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { stateDatabaseBusy, stateLockDeferral } from "@/lib/state/lockWait";

import { agentIdForConversation } from "./block";
import type { AgentDefinition } from "./definition";
import { agentIdFromHomePath, isAgentProjectKey } from "./key";
import { getAgent, type AgentRecord } from "./store";

/**
 * Agent memory (docs/design/agents-entity.md §6.5, §2.4, §3.4): the agent's
 * learned rules are the scope `project:agent-<id>` of the existing role-memory
 * store, because the agent's key is project-like (docs/adr/0003). The store,
 * its bound, the curator's eviction, restore and the launch selector need no
 * new scope kind. This module adds the three agent-specific edges:
 *
 * - reading: the selector an agent's run starts with, derived from its durable
 *   `agent` membership at every engine start (`withAgentMemorySelector`);
 * - writing: the `agent` level of `leave_lesson`, resolved from that same
 *   membership, never from an argument (`leaveLessonForAgent`);
 * - the operator's Memory tab: list, edit, remove, restore and revert, each
 *   checked against the scope revision the tab read (`changeAgentMemory`).
 */

export function agentMemoryScope(agentId: string): string {
  return `project:${agentId}`;
}

type MembershipRegistry = Parameters<typeof agentIdForConversation>[0];

/** A busy or deferred state store: the start retries instead of going on without memory. */
function storeBusy(error: unknown): boolean {
  return stateLockDeferral(error) !== null || error instanceof FileTransactionBusyError || stateDatabaseBusy(error);
}

/** The cause class only: store diagnostics can carry private text. */
function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The selector of an agent's home run: the agent's key as the project, so
    `readableScopes` returns the agent's scope, the base role's scopes and the
    machine scope. A clean base role (a reviewer, say) reads no role rules, but
    the agent's own memory still arrives, so its role is dropped, not the agent. */
export function agentMemorySelector(agent: Pick<AgentRecord, "id"> & { definition: Pick<AgentDefinition, "baseRole"> }): { project: string; roleId: string | null } {
  const role = agent.definition.baseRole;
  return { project: agent.id, roleId: role && !roleIsClean(role) ? role : null };
}

/** A selector on an agent's key that this start cannot prove is the agent's own run is dropped. */
function withoutAgentSelector<P extends Pick<LaunchProfile, "learnedRules">>(profile: P): P {
  if (!profile.learnedRules || !isAgentProjectKey(profile.learnedRules.project)) return profile;
  return { ...profile, learnedRules: undefined };
}

/**
 * The launch profile one engine start of a conversation reads its learned
 * rules from. Every start path calls it (a fresh spawn, a resume, startup
 * adoption, an account migration), so chats started before this lane gain
 * their agent's memory at their next start too.
 *
 * An agent's run in its home (a chat run now, a home ask in lane 1d: §3.3,
 * both run with the agent home as their cwd) starts with its agent's
 * selector, derived from the run's durable `agent` membership and the agent's
 * current base role. Every other conversation's profile is returned as it is,
 * including a Work ask in a project checkout, which keeps its project's
 * selector (lane 1e adds the agent's scope with `agentRulesForWorkAsk`).
 *
 * A deleted or unreadable agent, and an agent whose `memory` switch is off,
 * starts without agent memory, as its block does; a busy store throws the
 * deferral so the start retries.
 */
export function withAgentMemorySelector<P extends Pick<LaunchProfile, "learnedRules" | "cwd">>(
  registry: MembershipRegistry | null | undefined,
  conversationId: string | null | undefined,
  profile: P | null | undefined,
): P | null | undefined {
  if (!profile) return profile;
  if (!registry) return withoutAgentSelector(profile);
  let id: string | null;
  try { id = agentIdForConversation(registry, conversationId); }
  catch (error) {
    if (storeBusy(error)) throw error;
    console.warn(`[agents] agent membership unavailable at engine start (${errorClass(error)}); starting without agent memory`);
    return withoutAgentSelector(profile);
  }
  if (!id || typeof profile.cwd !== "string" || agentIdFromHomePath(profile.cwd) !== id) return withoutAgentSelector(profile);
  let agent: AgentRecord | null;
  try { agent = getAgent(id); }
  catch (error) {
    if (storeBusy(error)) throw error;
    console.warn(`[agents] agent definition unavailable at engine start (${errorClass(error)}); starting without agent memory`);
    return withoutAgentSelector(profile);
  }
  if (!agent || agent.state === "deleted") return withoutAgentSelector(profile);
  /* The agent's own `memory` switch (§3.2 row 18): off reads nothing. */
  if (!agent.definition.memory) return withoutAgentSelector(profile);
  return { ...profile, learnedRules: agentMemorySelector(agent) };
}

/**
 * For lane 1e: the agent's own rules as one block, for a Work ask whose start
 * reads its project's rules through the project's selector (§6.5, "the lane
 * adds the agent's scope to that start, inside the same 120 000-byte
 * ceiling"). `maxBytes` is what the project's rules and the agent block leave;
 * rules past it leave lowest-ranked first. Undefined while role memory is off,
 * and while the agent is deleted or its own `memory` switch is off.
 */
export function agentRulesForWorkAsk(agentId: string, maxBytes: number): { block: string; ruleIds: string[] } | undefined {
  if (!isAgentProjectKey(agentId) || !roleMemoryEnabled()) return undefined;
  const agent = getAgent(agentId);
  if (!agent || agent.state === "deleted" || !agent.definition.memory) return undefined;
  const scope = agentMemoryScope(agentId);
  const rules = leavingOrder(activeRules(scope).filter(rule => rule.state === "active" && !rule.versionOf)).reverse();
  const rendered = renderAgentRulesSelection([{ scope, rules }], maxBytes, scope);
  return { block: rendered.block, ruleIds: rendered.rules.map(rule => rule.id) };
}

/** A run of an agent as the MCP caller resolves it: the agent from the run's
    durable membership, the project from its recorded ownership. */
export interface AgentRunCaller {
  agentId: string;
  conversationId: string;
  /** The run's own project: the agent's key for a home run, the asking
      project for a Work ask (lane 1e). */
  project: string | null;
}

/** The run a conversation is, read from the registry's own records. */
export function agentRunOfConversation(
  registry: { conversationMemberships(id: ViewerConversationId): readonly { kind: string; containerId: string }[] },
  conversationId: string | null | undefined,
  project: string | null,
): AgentRunCaller | null {
  if (!conversationId) return null;
  const agentId = agentIdForConversation(registry, conversationId);
  return agentId ? { agentId, conversationId, project } : null;
}

/**
 * `leave_lesson` from a run of an agent. The level `agent` writes the agent's
 * scope; in a home run the level `project` means the same scope, because the
 * run's project is the agent's key. Refused: a caller that is not a run of an
 * agent (no membership, or memberships of two agents), a run whose agent was
 * deleted or is archived, the levels role and machine, and an unasked `none`.
 * A rewrite may change only a rule in the agent's own scope (roleStore).
 */
export function leaveLessonForAgent(run: AgentRunCaller | null, args: LessonAnswerArgs, now = new Date().toISOString()) {
  if (!run) throw new RoleMemoryRefusal("LESSON_NOT_AN_AGENT_RUN", "level agent writes the memory of the agent this run belongs to; this conversation is not a run of an agent");
  const agent = getAgent(run.agentId);
  if (!agent || agent.state === "deleted") throw new RoleMemoryRefusal("LESSON_AGENT_NOT_FOUND", "this run's agent was deleted; its memory takes no new lessons");
  if (agent.state === "archived") throw new RoleMemoryRefusal("LESSON_AGENT_ARCHIVED", `${agent.definition.name} is archived; its memory takes new lessons again once it is restored`);
  if (!agent.definition.memory) throw new RoleMemoryRefusal("LESSON_AGENT_MEMORY_OFF", `memory is switched off for ${agent.definition.name}; it takes no lessons until the switch is turned on`);
  if (!roleMemoryEnabled()) throw new RoleMemoryRefusal("LESSON_SWITCHED_OFF", "learned rules are switched off on this installation, and agent memory with them");
  const usage = lessonUsage(args);
  if (usage.applied?.length || usage.misled?.length) throw new RoleMemoryRefusal("RULE_NOT_DELIVERED", "usage measurement belongs to a stage attempt's delivered rules");
  const home = run.project === null || run.project === agent.id;
  let answer = args;
  if (args.lesson !== undefined) {
    const lesson = args.lesson && typeof args.lesson === "object" && !Array.isArray(args.lesson) ? args.lesson as Record<string, unknown> : null;
    if (!lesson) throw new RoleMemoryRefusal("LESSON_INVALID", "answer must be an object");
    if (lesson.role !== undefined) throw new RoleMemoryRefusal("LESSON_WRONG_LEVEL", "a run of an agent leaves lessons at level agent, its agent's own memory");
    if (lesson.scope !== "agent" && !(lesson.scope === "project" && home)) {
      throw new RoleMemoryRefusal("LESSON_WRONG_LEVEL", "a run of an agent leaves lessons at level agent, its agent's own memory");
    }
    answer = { ...args, lesson: { ...lesson, scope: "project" } };
  }
  const parsed = parseLessons(answer, null);
  if (parsed.none !== null) throw new RoleMemoryRefusal("LESSON_INVALID", "an agent's run gives lesson or rewrite; there is no request to decline");
  if (parsed.problem) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", "a defect is not a rule: tell the operator in chat, or for a practice that holds on other tasks, express the generic check");
  const result = leaveAgentLessons({
    ...(args.correction === true ? { correction: true as const } : {}),
    source: { origin: "agent", project: agent.id, roleId: null, fixRound: false, conversationId: run.conversationId },
    lessons: parsed.lessons, rewrite: parsed.rewrite, now,
  });
  return { agentId: agent.id, scope: agentMemoryScope(agent.id), ...result };
}

/* ---- The Memory tab (docs/design/agents-entity.md §6.5, §9.2) ---- */

export interface AgentMemoryView {
  agentId: string;
  scope: string;
  /** False while learned rules are off on this installation, or while this
      agent's own `memory` switch is off: nothing is read or written for it. */
  enabled: boolean;
  /** Why it is off: the installation-wide switch wins over the agent's own. */
  pausedBy?: "memorySource" | "agentMemory";
  /** The scope revision every write names as `expectedRevision`; 0 before the first rule. */
  revision: number;
  chars: number;
  bound: number;
  /** In the injected list, in the order a start reads them. */
  active: RuleView[];
  /** Left the list (removed, merged, evicted for room), newest first; each can be restored. */
  left: RuleView[];
}

export class AgentMemoryError extends Error {
  constructor(readonly code: "agent_memory_invalid" | "agent_memory_not_found" | "agent_memory_revision_conflict" | "agent_memory_refused", message: string, readonly refusal?: string) {
    super(message);
    this.name = "AgentMemoryError";
  }
}

/** The agent's scope as the learned-rules window reads it, filtered to the agent. */
export async function agentMemoryView(agentId: string): Promise<AgentMemoryView> {
  const scope = agentMemoryScope(agentId);
  const project = await projectViewAsync(agentId);
  const held = project.scopes.find(entry => entry.scope === scope);
  const agentOff = getAgent(agentId)?.definition.memory === false;
  const pausedBy = project.pausedBy ?? (agentOff ? "agentMemory" as const : undefined);
  return {
    agentId, scope, enabled: project.enabled && !agentOff, ...(pausedBy ? { pausedBy } : {}),
    revision: held?.revision ?? 0, chars: held?.chars ?? 0, bound: held?.bound ?? 0,
    active: held?.active ?? [], left: held?.left ?? [],
  };
}

/** A rule id as the store draws it (eight random bytes), or the four-byte form it drew before. */
const RULE_ID = /^r_(?:[0-9a-f]{16}|[0-9a-f]{8})$/;

export type AgentMemoryAction = "edit" | "remove" | "restore" | "revert";

function storedRule(id: string): RoleMemoryRule | null {
  const row = roleMemoryCollection()?.get(`r:${id}`);
  return row?.kind === "rule" ? row : null;
}

/**
 * One operator change to the agent's memory, checked against the scope
 * revision the tab read, inside the store's own transaction:
 *
 * - `edit { ruleId, rule, why? }`: new text for an active rule; the text it
 *   replaces stays as an earlier version;
 * - `remove { ruleId }`: out of the injected list, kept as a record;
 * - `restore { ruleId }`: a rule that left goes back;
 * - `revert { ruleId: <earlier version id> }`: an earlier text goes back on
 *   its rule, and the text it replaces becomes an earlier version in turn.
 *
 * A rule of any other scope reads as not found, so this route can never touch
 * a project's or the machine's rules.
 */
export function changeAgentMemory(agentId: string, body: Record<string, unknown>, now = new Date().toISOString()): RoleMemoryRule {
  const action = body.action;
  if (action !== "edit" && action !== "remove" && action !== "restore" && action !== "revert") throw new AgentMemoryError("agent_memory_invalid", "action must be edit, remove, restore or revert");
  if (typeof body.ruleId !== "string" || !RULE_ID.test(body.ruleId)) throw new AgentMemoryError("agent_memory_invalid", "ruleId must be a rule id");
  if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) throw new AgentMemoryError("agent_memory_invalid", "expectedRevision must be the revision the memory was read at");
  if (action !== "edit" && (body.rule !== undefined || body.why !== undefined)) throw new AgentMemoryError("agent_memory_invalid", "rule and why go only with edit");
  const guard: ScopeRevisionGuard = { scope: agentMemoryScope(agentId), revision: body.expectedRevision as number };
  const ruleId = body.ruleId;
  try {
    if (action === "remove") return deleteRule(ruleId, now, guard);
    if (action === "restore") return restoreRule(ruleId, now, guard);
    if (action === "revert") return revertRule(ruleId, now, guard);
    const current = storedRule(ruleId);
    if (!current) throw new RoleMemoryRefusal("RULE_NOT_FOUND", "no such rule");
    if (body.why !== undefined && typeof body.why !== "string") throw new AgentMemoryError("agent_memory_invalid", "why must be text");
    /* The operator's text passes the same checks as an agent's rewrite: length,
       enough words to keep off outgoing text, no task identifiers or paths. */
    const parsed = parseLessons({ rewrite: { id: ruleId, rule: body.rule, why: body.why ?? current.why } }, null);
    return rewriteRuleByOperator(ruleId, { rule: parsed.rewrite!.rule, why: parsed.rewrite!.why }, now, guard);
  } catch (error) {
    if (!(error instanceof RoleMemoryRefusal)) throw error;
    if (error.code === "RULE_NOT_FOUND") throw new AgentMemoryError("agent_memory_not_found", "no such rule in this agent's memory");
    if (error.code === "SCOPE_REVISION_CONFLICT") throw new AgentMemoryError("agent_memory_revision_conflict", error.message);
    if (error.code === "LESSON_INVALID" || error.code === "LESSON_ABOUT_ONE_TASK" || error.code === "LESSON_IS_PROBLEM" || error.code === "LESSON_WRONG_LEVEL") {
      throw new AgentMemoryError("agent_memory_invalid", error.message, error.code);
    }
    throw new AgentMemoryError("agent_memory_refused", error.message, error.code);
  }
}

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { LaunchProfile } from "@/lib/accounts/migration/contracts";
import { statePath } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { roleIsClean } from "./eligibility";
import { learnedRulesSnapshot } from "./roleStore";
import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { recordMemoryDelivery, type MemoryEngineStart } from "./deliveryLedger";
import { roleMemoryEnabled } from "./settings";
import { applyOperatorMemorySelector, operatorMemoryEnabled } from "./operatorMemory";
import { memorySelection, prepareRoleSelection, selectionCandidate, frozenSelection, selectedSnapshot, legacySelectionBypass } from "./roleSelection";
import { MEMORY_SELECTION_DEADLINE_MS, selectRoleMemory } from "./roleSelect";
import { stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { emptySelectionEvidence } from "./roleSelectionProvider";
import { AGENT_BLOCK_MAX_BYTES } from "@/lib/agents/block";
import { isAgentProjectKey } from "@/lib/projects/identity";

/** Leave headroom below Linux's single-argument ceiling, including the notice. */
export const LEARNED_RULES_MAX_BYTES = 120_000;
/** "\n\n" between the learned rules and the agent block in the system channel. */
export const AGENT_CHANNEL_SEPARATOR_BYTES = 2;
/** Room for what a host appends after the agent block (the Claude host's
    Telegram notice and its separator); a test holds the notice inside it. */
export const AGENT_CHANNEL_NOTICE_RESERVE_BYTES = 512;
/**
 * An agent's run (docs/design/agents-entity.md §3.4, §6.5) carries its agent
 * block (at most `AGENT_BLOCK_MAX_BYTES`) and its learned rules in one system
 * channel that must stay under `LEARNED_RULES_MAX_BYTES`, so its rules get the
 * rest. Rules past it leave by the agent-run trim rule
 * (`renderAgentRulesSelection`): other scopes first, the agent's own last.
 */
export const AGENT_RUN_RULES_MAX_BYTES = LEARNED_RULES_MAX_BYTES - AGENT_BLOCK_MAX_BYTES - AGENT_CHANNEL_SEPARATOR_BYTES - AGENT_CHANNEL_NOTICE_RESERVE_BYTES;
const hashRule = (text: string) => createHash("sha256").update(text).digest("hex");

/** Rebuild the text-free selector only after durable seat membership proves
    adoption. A stage can use a seat role name and still retain its own clean
    memory fence and selector. */
export function roleMemoryProfileForIdentity(
  profile: LaunchProfile | null | undefined,
  roleId: "orchestrator" | "maintainer" | null | undefined,
  project: string | null | undefined,
  designatedSeat = false,
  /** Proven from the durable record (operatorRootConversation): the selector is re-derived for Delegatus mode. */
  operatorRoot = false,
): LaunchProfile | null | undefined {
  if (profile && !roleId && !designatedSeat) {
    const next = { ...profile };
    applyOperatorMemorySelector(next, project, operatorRoot);
    return next.learnedRules === profile.learnedRules ? profile : next;
  }
  if (!profile || !roleId || !project || project === "*") return profile;
  if (roleId !== "orchestrator" && roleId !== "maintainer") return profile;
  if (!designatedSeat) return profile;
  return {
    ...profile,
    cleanMemory: false,
    learnedRules: { project, roleId },
  };
}

/** Identity comes from durable membership, including resumed and migrated generations. */
export function memoryStartIdentity(registry: AgentRegistry, conversationId: string | undefined, transcriptPath?: string) {
  const id = conversationId ?? (transcriptPath ? registry.conversationForPath(transcriptPath)?.id : undefined);
  if (!id) throw Error("memory delivery requires a durable conversation identity");
  const members = registry.conversationMemberships(id as ViewerConversationId).filter(row => row.kind === "pipeline" && row.stageId && Number.isSafeInteger(row.round) && row.round! > 0);
  const member = members.length === 1 ? members[0] : undefined;
  return { conversationId: id, ...(member ? { attempt: { pipelineId: member.containerId, stageId: member.stageId!, attempt: member.round! } } : {}) };
}

/** The selector survives in receipts; only engine options carry its text.
 * A ledger refusal stops a start: a successfully started attempt must have evidence. */
export async function learnedRulesForLaunchProfile(profile: Pick<LaunchProfile, "cleanMemory" | "learnedRules"> & Partial<Pick<LaunchProfile, "title" | "goal">> | null | undefined, start?: MemoryEngineStart): Promise<string | undefined> {
  const marker = profile?.learnedRules;
  const clean = profile?.cleanMemory === true;
  /* A selector on an agent's key is an agent's run: only the agent's own
     launcher starts conversations under it (spawnCommand), and the selector is
     derived from the run's membership at each start (agents/memory.ts). */
  const agentRun = !!marker && isAgentProjectKey(marker.project);
  const ceiling = agentRun ? AGENT_RUN_RULES_MAX_BYTES : LEARNED_RULES_MAX_BYTES;
  const select = () => {
    if (!marker || clean || roleIsClean(marker.roleId) || !roleMemoryEnabled()) return undefined;
    // An operator selector reads rules only while the engines' memory is off.
    if (marker.reader === "operator" && !operatorMemoryEnabled()) return undefined;
    try { return learnedRulesSnapshot(marker.project, marker.roleId, ceiling, marker.reader === "operator" ? "operator" : undefined); }
    catch (error) {
      if (stateLockDeferral(error)) throw error;
      // Store diagnostics can contain private text; log only the cause class.
      console.warn("[role-memory] learned rules unavailable at engine start; starting without rules");
      return undefined;
    }
  };
  if (!marker || clean || roleIsClean(marker.roleId) || !roleMemoryEnabled()) return start ? recordMemoryDelivery(start, clean, select) : select()?.block;
  /* An agent's memory arrives whole, within its ceiling: a chat's title says
     too little to judge a lesson irrelevant, and Q3 shares every lesson with
     the agent's next run (agents-entity.md §6.5, §11). */
  if (agentRun) return start ? recordMemoryDelivery(start, clean, select) : (await waitForStateLock("memory.agent-snapshot", select))?.block;
  if (!start?.attempt) {
    const snapshot = await waitForStateLock("memory.selection-snapshot", select);
    if (!snapshot) return start ? recordMemoryDelivery(start, clean, select) : undefined;
    const selection = await selectRoleMemory(snapshot.candidates, [marker.roleId, profile?.title, profile?.goal?.objective].filter(Boolean).join("\n"));
    const projected = selectedSnapshot(snapshot, selection, marker.reader);
    const delivery = () => {
      if (!roleMemoryEnabled() || (marker.reader === "operator" && !operatorMemoryEnabled())) return undefined;
      // Decisions can take long enough for the operator to withdraw a rule.
      // Re-read the current scoped view under delivery admission, then retain
      // only the exact selected text that is still eligible for this launch.
      const current = learnedRulesSnapshot(marker.project, marker.roleId, ceiling, marker.reader === "operator" ? "operator" : undefined);
      const eligible = new Set(current.candidates.flatMap(scope => scope.rules.map(rule => `${rule.id}:${hashRule(rule.rule)}`)));
      const survivingIds = new Set([...projected.rules].filter(rule => eligible.has(`${rule.id}:${rule.hash}`)).map(rule => rule.id));
      const validated = selectedSnapshot(current, { ...selection, shadowIds: selection.shadowIds.filter(id => survivingIds.has(id)) }, marker.reader);
      return { ...validated, reason: selection.reason, shadowIds: selection.shadowIds.filter(id => survivingIds.has(id)), evidence: selection.evidence };
    };
    return start ? recordMemoryDelivery(start, clean, delivery) : delivery()?.block;
  }
  await prepareRoleSelection();
  const saved = await waitForStateLock("memory.selection-read", () => memorySelection(start.attempt!));
  const existing = saved && !legacySelectionBypass(saved) ? saved : null;
  const snapshot = existing ? undefined : await waitForStateLock("memory.selection-snapshot", select);
  if (!existing && !snapshot) return recordMemoryDelivery(start, clean, select);
  const candidate = existing ?? selectionCandidate(start.attempt, snapshot!);
  if (!existing && snapshot) {
    const started = performance.now();
    const deadline = started + MEMORY_SELECTION_DEADLINE_MS;
    try {
      const { findPipelineRecord } = await import("@/lib/pipelines/store");
      const pipeline = await waitForStateLock("memory.selection-brief", () => findPipelineRecord(start.attempt!.pipelineId), { waitMs: Math.max(0, deadline - performance.now()) });
      const stage = pipeline?.stages.find(stage => stage.id === start.attempt!.stageId);
      const brief = [pipeline?.task?.slice(0, 2000), pipeline?.spec?.slice(0, 8000), stage?.prompt?.slice(0, 3000)].filter(Boolean).join("\n");
      const preparationMs = Math.max(0, performance.now() - started);
      const selection = await selectRoleMemory(snapshot.candidates, brief, { timeoutMs: Math.max(0, deadline - performance.now()) });
      if (selection.evidence) {
        selection.evidence.timings.unshift(["brief", preparationMs]);
        selection.evidence.latencyMs += preparationMs;
      }
      const projected = selectedSnapshot(snapshot, selection, marker.reader);
      Object.assign(candidate, selection, { block: projected.block, entries: projected.entries, scores: projected.scores, mode: selection.selector, shadow: false });
    } catch {
      const elapsed = Math.max(0, performance.now() - started);
      const evidence = emptySelectionEvidence("brief", elapsed);
      evidence.timings.push(["brief", elapsed]);
      const fallback = await selectRoleMemory(snapshot.candidates, marker.roleId ?? "agent", { apiKey: null, timeoutMs: Math.max(0, MEMORY_SELECTION_DEADLINE_MS - elapsed) });
      const projected = selectedSnapshot(snapshot, fallback, marker.reader);
      Object.assign(candidate, fallback, { block: projected.block, entries: projected.entries, scores: projected.scores, mode: fallback.selector, shadow: false,
        reason: `${elapsed >= MEMORY_SELECTION_DEADLINE_MS ? "brief-timeout" : "brief-error"},${fallback.reason}`, evidence });
    }
  }
  return recordMemoryDelivery(start, clean, () => {
    if (!roleMemoryEnabled()) return undefined;
    return frozenSelection(candidate, snapshot);
  });
}

/** Retire old pointer files only at activation by the state owner. */
export function sweepOldLearnedRulesFiles(now = Date.now()): void {
  const directory = statePath("role-memory", "launch");
  assertStateStartupMutation(directory, "retire learned-rule launch files");
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^learned-rules-[a-f0-9]{64}\.md$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (now - fs.lstatSync(file).mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(file);
  }
  if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
}

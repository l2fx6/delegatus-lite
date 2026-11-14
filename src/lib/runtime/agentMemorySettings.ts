import type { LaunchProfile } from "@/lib/accounts/migration/contracts";
import { projectAgentMemoryMax } from "@/lib/projects/settings";
import { configForParams, listRoles } from "@/lib/roles/registry";
import { projectForCwd } from "@/lib/scanner/describe";
import type { AgentMemoryScopes, AgentMemoryCap } from "./agentMemoryConfig";
import { agentMemoryCeiling, GIB, type AgentMemoryPlan } from "./agentMemory";
import { procBackend } from "@/lib/proc";

export type AgentMemoryScopeInput = {
  cwd: string; project?: string | null; role?: string | null;
  profile?: Pick<LaunchProfile, "agentMemoryMaxBytes" | "agentMemoryRoleParams"> | null;
};

/** A pipeline stage that names no role launches with Builder's cap; previews and OOM recovery use the same default. */
export const PIPELINE_MEMORY_DEFAULT_ROLE = "builder";

/** Gates can share the agent's ceiling when the namespace cannot reach systemd.
 * Keep this below explicit installation/project/role/stage choices. */
function automaticWorkloadCap(role: string | null | undefined, params: Record<string, string | number>): number | null {
  if (role === "merger" || role === "visual-critic"
    || (role === "builder" && (params.domain === "frontend" || params.mode === "prototype" || params.mode === "merge-resolve"))) return 8 * GIB;
  return null;
}

/** Re-read scoped defaults at the process launch boundary, including resumes. */
export function agentMemoryScopes(input: AgentMemoryScopeInput): AgentMemoryScopes {
  const project = input.project ?? projectForCwd(input.cwd);
  const role = input.role ? listRoles().find(row => row.id === input.role) : null;
  const params = input.profile?.agentMemoryRoleParams ?? {};
  const automatic = automaticWorkloadCap(input.role, params);
  return { ...(automatic === null ? {} : { automatic }),
    project: project ? projectAgentMemoryMax(project) : null,
    role: role ? configForParams(role, params).agentMemoryMaxBytes : null,
    stage: input.profile?.agentMemoryMaxBytes };
}

export function agentMemoryCapForPlan(plan: AgentMemoryPlan | null): AgentMemoryCap {
  return plan?.cap ?? { limitBytes: null, requestedBytes: null, source: "automatic", clamped: false, enforced: false,
    note: "Agent memory containment is off or unavailable." };
}

/** Prediction only: no scope probes, slice mutation or admission on a read. */
export function previewAgentMemoryCap(input: AgentMemoryScopeInput, liveAgents: number): AgentMemoryCap {
  const total = procBackend.systemMemory()?.ramTotal;
  const mode = process.env.DELEGATUS_AGENT_MEMORY ?? process.env.LLV_AGENT_MEMORY;
  if (!total || mode === "off" || process.platform === "win32") return agentMemoryCapForPlan(null);
  const limits = agentMemoryCeiling(total, liveAgents, {
    LLV_AGENT_MEMORY_MAX: process.env.DELEGATUS_AGENT_MEMORY_MAX ?? process.env.LLV_AGENT_MEMORY_MAX,
    LLV_AGENT_MEMORY_RESERVE: process.env.DELEGATUS_AGENT_MEMORY_RESERVE ?? process.env.LLV_AGENT_MEMORY_RESERVE,
  }, agentMemoryScopes(input));
  return { limitBytes: limits.limitBytes, requestedBytes: limits.requestedBytes ?? null,
    source: limits.source ?? "automatic", clamped: limits.clamped ?? false, enforced: false,
    note: limits.clamped ? "Preview: requested memory cap clamped to the shared machine budget." : "Preview; the effective cap is recorded at launch." };
}

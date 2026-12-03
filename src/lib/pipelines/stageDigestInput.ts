import type { PipelineStage } from "./types";

/** Canonical configuration shared by server digests and browser edit guards. */
export function stageDigestInput(stage: Pick<PipelineStage, "prompt" | "account" | "role" | "effectiveRole" | "next" | "onFail" | "runtime" | "agentMemoryMaxBytes">): string {
  const account = typeof stage.account === "string" && stage.account.trim() ? stage.account.trim() : null;
  const params = stage.role?.params && Object.keys(stage.role.params).length
    ? Object.fromEntries(Object.entries(stage.role.params).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
    : null;
  const runtime = stage.effectiveRole;
  return JSON.stringify({
    v: 3,
    ...(stage.runtime ? { stageRuntime: stage.runtime } : {}),
    "prompt": stage.prompt,
    account,
    ...(stage.agentMemoryMaxBytes != null ? { agentMemoryMaxBytes: stage.agentMemoryMaxBytes } : {}),
    role: stage.role ? { roleId: stage.role.roleId, params } : null,
    runtime: {
      roleId: runtime.roleId ?? null,
      engine: runtime.engine,
      model: runtime.model ?? null,
      effort: runtime.effort ?? null,
      ...(runtime.serviceTier ? { serviceTier: runtime.serviceTier, serviceTierSource: runtime.serviceTierSource } : {}),
      ...(runtime.preferredServiceTier ? { preferredServiceTier: runtime.preferredServiceTier } : {}),
      access: runtime.access ?? null,
      promptScaffold: runtime.promptScaffold ?? null,
    },
    next: stage.next ?? null,
    /* `onExhausted` joins only when named (#1868), so every digest taken
       before it existed still matches its stage. */
    onFail: stage.onFail
      ? { to: stage.onFail.to, maxRounds: stage.onFail.maxRounds, ...(stage.onFail.onExhausted ? { onExhausted: stage.onFail.onExhausted } : {}) }
      : null,
  });
}

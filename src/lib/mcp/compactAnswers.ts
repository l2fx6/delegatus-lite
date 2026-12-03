/**
 * Compact MCP answers (#1845, slice 1).
 *
 * Every answer lands in the caller's context, so the read tools return these
 * projections by default. Each one names where the full record still is:
 * `deployment_status` without `compact` for a deployment, `agent_activity`
 * without `compact` for a liveness row.
 */
import { liveFreshObservation } from "@/lib/accounts/accountProjection";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import type { AccountProjectBinding } from "@/lib/accounts/projectBindings";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import type { AgentLivenessRecord, AgentLivenessSnapshot } from "@/lib/lifecycle/liveness";
import type { ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { modelTierWindows, type LimitWindow } from "@/lib/types";

const ERROR_CHARS = 300;
const TITLE_CHARS = 80;

function clampLine(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  const line = value.split("\n", 1)[0]!.trim();
  return line.length <= limit ? line : `${line.slice(0, limit)}…`;
}

function clampChars(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function deploymentStartedAt(deployment: ViewerDeploymentStatus): number {
  const created = Date.parse(deployment.createdAt);
  if (Number.isFinite(created)) return created;
  const updated = Date.parse(deployment.updatedAt);
  return Number.isFinite(updated) ? updated : Number.NEGATIVE_INFINITY;
}

/**
 * Newest-first by the instant a deployment started (#1845 defect C). Deployment
 * ids are random UUIDs, so id order says nothing about time; the id only breaks
 * a tie between two deployments admitted in the same instant.
 */
export function newestDeploymentsFirst<T extends ViewerDeploymentStatus>(deployments: readonly T[]): T[] {
  return [...deployments].sort((left, right) =>
    deploymentStartedAt(right) - deploymentStartedAt(left)
    || right.deploymentId.localeCompare(left.deploymentId));
}

export function compactDeployment(deployment: ViewerDeploymentStatus) {
  return {
    deploymentId: deployment.deploymentId,
    phase: deployment.phase,
    sha: deployment.revision,
    terminal: deployment.terminal,
    startedAt: deployment.createdAt ?? null,
    finishedAt: deployment.terminal ? deployment.updatedAt ?? null : null,
    error: clampChars(deployment.error, ERROR_CHARS),
    ...(deployment.servingProgress ? { servingProgress: clampChars(deployment.servingProgress, ERROR_CHARS)! } : {}),
  };
}

function compactLivenessRow(row: AgentLivenessRecord) {
  return {
    conversationId: row.conversationId,
    title: clampLine(row.title, TITLE_CHARS) ?? "",
    turnState: row.turnState,
    lifecycle: row.lifecycle,
    /* Operator waits ride the compact row; diagnosing them must not require a
       second full read. */
    ...(row.reason === "permission_request" && row.permission
      ? {
          reason: row.reason,
          permission: { tool: row.permission.tool, command: row.permission.command, reason: row.permission.reason, since: row.permission.since },
        }
      : row.reason === "question" && row.question
        ? { reason: row.reason, question: row.question }
      : {}),
    verified: row.verified ?? row.evidenceSource === "transcript",
    ...(row.activity ? { activity: row.activity } : {}),
    ...(row.verified === false || row.evidenceSource !== "transcript" ? {} : { silentForMs: row.silentForMs, stalledForMs: row.stalledForMs }),
    pipeline: row.pipeline
      ? { pipelineId: row.pipeline.pipelineId, stageId: row.pipeline.stageId, attempt: row.pipeline.attempt }
      : null,
  };
}

/** The liveness answer without transcript paths, host detail or the selection
    and timing reports: which conversations are live, stalled or gone. */
export function compactLiveness(snapshot: AgentLivenessSnapshot) {
  return {
    observedAt: snapshot.observedAt,
    count: snapshot.count,
    ...(snapshot.unresolvedProjectCount ? { unresolvedProjectCount: snapshot.unresolvedProjectCount } : {}),
    stalledCount: snapshot.stalledCount,
    stalledConfirmedCount: snapshot.stalledConfirmedCount,
    conversations: snapshot.conversations.map(compactLivenessRow),
  };
}

export type AccountLimitEngine = "claude" | "codex" | "copilot";

export type AccountLimitsInput = {
  engine?: AccountLimitEngine;
  accountId?: string;
  accounts: Record<AccountLimitEngine, ReadonlyArray<{ accountId: string; authPresent?: boolean; spendCredits?: boolean }>>;
  active: Record<AccountLimitEngine, string | null>;
  observations: Record<AccountLimitEngine, Readonly<Record<string, DurableQuotaObservation>>>;
  /** Server-resolved project and bindings used by the actual automatic selector. */
  project?: string | null;
  bindings?: readonly AccountProjectBinding[];
  /** Model explicitly named by the current surface; absent uses launch defaults. */
  model?: string | null;
  now: number;
};

function windowRow(window: LimitWindow | null | undefined) {
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt === null || window.resetsAt === undefined ? null : new Date(window.resetsAt * 1000).toISOString(),
  };
}

/**
 * Per account, the usage the Viewer last observed (#1845 row 11): the session
 * and weekly windows, every metered model tier, and when each resets. Read from
 * the durable quota observations the accounts panel reads, so asking never
 * reaches a provider.
 */
export function accountLimitRows(input: AccountLimitsInput) {
  const engines: AccountLimitEngine[] = input.engine ? [input.engine] : ["claude", "codex", "copilot"];
  return engines.flatMap((engine) => {
    const engineAccounts = input.accounts[engine];
    const observationMap = input.observations[engine];
    const nextChosen = engine === "copilot" ? null : selectProjectAccount({
      project: input.project ?? null,
      engine,
      accounts: engineAccounts.map((account) => ({ id: account.accountId, authPresent: account.authPresent ?? true })),
      observations: Object.values(observationMap),
      bindings: [...(input.bindings ?? [])],
      preferredId: input.active[engine],
      model: input.model,
      now: input.now,
    });
    const nextChosenId = nextChosen?.kind === "available" ? nextChosen.accountId : null;
    return engineAccounts
      .filter((account) => !input.accountId || account.accountId === input.accountId)
      .map((account) => {
        const observation = observationMap[account.accountId];
        const limits = observation?.limits ?? null;
        return {
          engine,
          /* No label: it is free text the operator typed and may name a person;
             the account id is the one identity this answer carries. */
          accountId: account.accountId,
          ...(engine === "codex" ? { spendCredits: account.spendCredits === true, credits: limits?.credits ?? null } : {}),
          active: input.active[engine] === account.accountId,
          ...(nextChosenId ? { nextChosen: nextChosenId === account.accountId } : {}),
          /* Whether the observation is recent enough for the automatic switch to
             act on — the same test the accounts panel draws "stale" from. */
          fresh: liveFreshObservation(observation, input.now),
          plan: limits?.plan ?? null,
          session: windowRow(limits?.session),
          weekly: windowRow(limits?.weekly),
          tiers: modelTierWindows(limits).map((tier) => ({ tier: tier.tier, ...windowRow(tier)! })),
          observedAt: observation?.observedAt ?? null,
        };
      });
  });
}

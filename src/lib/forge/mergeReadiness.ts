import { isReviewStage, mergeEligible, parsePullRequestView } from "@/lib/forge/autoMerge";
import { rollupChecks, type CheckVerdict } from "@/lib/forge/checkRollup";
import { lanePullRequest } from "@/lib/forge/resolve";
import type { GithubRunner } from "@/lib/monitor/githubEvidence";
import type { Pipeline } from "@/lib/pipelines/types";
import { failEdgeExhaustion } from "@/lib/pipelines/failEdgeBudget";

/*
 * The read behind the review screen's "checks passed" (docs/design/board-
 * columns.md §7.3): the PR's state, head and check rollup, and the lane's own
 * review verdicts. One read per open, coalesced per lane and cached briefly;
 * no polling, no lock. The runner's head fence stays the authority: this is
 * only an early signal for the screen.
 */

export type ReviewVerdictKey = "passed" | "accepted" | "lastFix" | "failed" | "pending";

export interface ReviewVerdict {
  stageId: string;
  verdict: ReviewVerdictKey;
  /** The attempt's one-line result, else its summary. */
  summary: string | null;
}

export interface MergeReadiness {
  pr: { number: number; url: string; state: string; isDraft: boolean; head: string; title?: string } | null;
  reviewedHead: string | null;
  /** The PR head is the reviewed head or one the runner's updates produced. */
  headInChain: boolean | null;
  checks: Array<{ name: string; verdict: CheckVerdict }>;
  mergeStateStatus: string | null;
  reviewPassed: boolean;
  reviews: ReviewVerdict[];
  readAt: string;
  /** Why the PR could not be read; the review facts still answer. */
  error?: string;
}

const READINESS_FIELDS = "title,state,isDraft,headRefOid,mergeStateStatus,statusCheckRollup";

/** Each review stage's latest attempt, as the merge bar reads it. */
export function laneReviewVerdicts(pipeline: Pipeline): ReviewVerdict[] {
  const out: ReviewVerdict[] = [];
  for (const stage of pipeline.stages) {
    if (!isReviewStage(pipeline, stage)) continue;
    const latest = pipeline.runs.find((run) => run.stageId === stage.id)?.attempts.filter((attempt) => !attempt.historical).at(-1);
    if (!latest) continue;
    const accepted = latest.state === "skipped" || (pipeline.reviewAcceptances ?? []).some((row) => row.stageId === stage.id && row.attempt === latest.n);
    const lastFix = !pipeline.refreshOf && stage.next !== null && latest.budgetSpent && stage.onFail && failEdgeExhaustion(stage.onFail) !== "park"
      ? pipeline.runs.find((run) => run.stageId === stage.onFail!.to)?.attempts.some((attempt) => !attempt.historical
        && attempt.state === "passed" && attempt.activatedBy?.edge === "fail" && attempt.activatedBy.budgetSpent === true
        && attempt.activatedBy.stageId === stage.id && attempt.activatedBy.attempt === latest.n) : false;
    const verdict: ReviewVerdictKey = latest.state === "passed" ? "passed" : accepted ? "accepted" : lastFix ? "lastFix"
      : latest.state === "failed" ? "failed" : "pending";
    out.push({ stageId: stage.id, verdict, summary: latest.report?.result ?? latest.report?.summary ?? null });
  }
  return out;
}

export interface MergeReadinessReader {
  read(pipeline: Pipeline): Promise<MergeReadiness>;
}

/** One reader per server: in-flight reads coalesce per lane, answers last `ttlMs` per lane and reviewed head. */
export function createMergeReadinessReader({ run, now = () => Date.now(), ttlMs = 30_000, maxEntries = 64, pullRequest = lanePullRequest }: {
  run: GithubRunner;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
  pullRequest?: (pipeline: Pipeline) => { repository: string; number: number } | null;
}): MergeReadinessReader {
  const cache = new Map<string, { at: number; value: MergeReadiness }>();
  const inFlight = new Map<string, Promise<MergeReadiness>>();
  const keyOf = (pipeline: Pipeline) => `${pipeline.id}@${pipeline.state}@${pipeline.merge?.updatedAt ?? ""}@${JSON.stringify(laneReviewVerdicts(pipeline))}@${pipeline.lastPassedCommit ?? ""}@${pipeline.merge?.chain.join(",") ?? ""}@${JSON.stringify(pullRequest(pipeline))}`;

  async function readNow(pipeline: Pipeline): Promise<MergeReadiness> {
    const reviewedHead = pipeline.merge?.reviewedHead ?? pipeline.lastPassedCommit ?? null;
    const base = {
      pr: null,
      reviewedHead,
      headInChain: null,
      checks: [],
      mergeStateStatus: null,
      reviewPassed: mergeEligible(pipeline),
      reviews: laneReviewVerdicts(pipeline),
      readAt: new Date(now()).toISOString(),
    } satisfies MergeReadiness;
    const identity = pipeline.merge?.prNumber ? { repository: pipeline.merge.repository, number: pipeline.merge.prNumber } : pullRequest(pipeline);
    if (!identity) return { ...base, error: "no pull request is linked to this lane" };
    const chain = new Set([pipeline.lastPassedCommit, ...(pipeline.merge?.chain ?? [])].filter((head): head is string => Boolean(head)));
    let raw: string;
    try {
      raw = await run(["pr", "view", String(identity.number), "--repo", identity.repository, "--json", READINESS_FIELDS]);
    } catch (error) {
      return { ...base, error: error instanceof Error && error.message ? error.message.split("\n")[0]!.slice(0, 200) : "GitHub could not be read" };
    }
    const view = parsePullRequestView(raw);
    if (!view) return { ...base, error: "GitHub answered something unreadable" };
    let rollup: unknown = null;
    try { rollup = (JSON.parse(raw) as { statusCheckRollup?: unknown }).statusCheckRollup ?? null; } catch { /* parsed above */ }
    return {
      ...base,
      pr: {
        number: identity.number,
        url: `https://github.com/${identity.repository}/pull/${identity.number}`,
        state: view.state.toLowerCase(),
        isDraft: view.isDraft,
        head: view.headRefOid,
        title: (() => { try { return JSON.parse(raw).title ?? undefined; } catch { return undefined; } })(),
      },
      headInChain: chain.size ? chain.has(view.headRefOid) : null,
      checks: rollupChecks(rollup).map((check) => ({ name: check.name, verdict: check.verdict })),
      mergeStateStatus: view.mergeStateStatus,
    };
  }

  return {
    read(pipeline) {
      const key = keyOf(pipeline);
      const held = cache.get(key);
      if (held && now() - held.at < ttlMs) return Promise.resolve(held.value);
      const pending = inFlight.get(key);
      if (pending) return pending;
      if (inFlight.size >= maxEntries) return Promise.resolve({ pr: null, reviewedHead: pipeline.lastPassedCommit || null, headInChain: null, checks: [], mergeStateStatus: null, reviewPassed: mergeEligible(pipeline), reviews: laneReviewVerdicts(pipeline), readAt: new Date(now()).toISOString(), error: "GitHub reads are busy; try again shortly" });
      const promise = readNow(structuredClone(pipeline)).then((value) => {
        cache.delete(key);
        cache.set(key, { at: now(), value });
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
        return value;
      }).finally(() => inFlight.delete(key));
      inFlight.set(key, promise);
      return promise;
    },
  };
}

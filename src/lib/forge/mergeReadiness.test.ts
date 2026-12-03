import { describe, expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";

import { createMergeReadinessReader, laneReviewVerdicts } from "./mergeReadiness";

/* docs/design/board-columns.md §7.3: one PR read per open, coalesced per lane
   and cached 30 s; the head is checked against the reviewed chain; a gh
   failure answers with its reason and the lane's own review facts. */

const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-07T12:00:00Z");
const ROLE = { engine: "claude", model: null, effort: null, roleId: null, promptScaffold: null };
const attempt = (n: number, state: string, extra: Record<string, unknown> = {}) => ({ n, state, startedAt: new Date(T0 - 60_000).toISOString(), completedAt: new Date(T0 - 30_000).toISOString(), ...extra });

function lane(extra: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "l1", project: "fixture", state: "completed", closedAt: new Date(T0 - 1_000).toISOString(), lastPassedCommit: HEAD,
    stages: [
      { id: "build", kind: "run", next: "review", onFail: null, effectiveRole: { ...ROLE, access: "read-write" } },
      { id: "review", kind: "run", next: null, onFail: { to: "build", maxRounds: 2 }, effectiveRole: { ...ROLE, access: "read-only" }, access: "read-only" },
    ],
    runs: [
      { stageId: "build", attempts: [attempt(1, "passed", { effectiveRole: { ...ROLE, access: "read-write" } })] },
      { stageId: "review", attempts: [attempt(1, "passed", { effectiveRole: { ...ROLE, access: "read-only" }, reviewHeadSha: HEAD, report: { result: "Four columns hold; no findings", summary: "long" } })] },
    ],
    ...extra,
  } as unknown as Pipeline;
}

const view = (over: Record<string, unknown> = {}) => JSON.stringify({ state: "OPEN", isDraft: false, headRefOid: HEAD, mergeStateStatus: "CLEAN",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", startedAt: new Date(T0 - 5_000).toISOString() },
    { __typename: "CheckRun", name: "privacy", status: "IN_PROGRESS", conclusion: "", startedAt: new Date(T0 - 4_000).toISOString() },
  ], ...over });
const pr = () => ({ repository: "owner/repo", number: 24 });

describe("merge readiness", () => {
  test("green, pending and red checks, a draft, and the head inside or outside the reviewed chain", async () => {
    const answers = [view(), view({ isDraft: true }), view({ headRefOid: "b".repeat(40) }), view({ statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE" }] })];
    let now = T0;
    const reader = createMergeReadinessReader({ run: async () => answers.shift()!, now: () => now, pullRequest: pr });
    const first = await reader.read(lane());
    expect(first).toMatchObject({
      pr: { number: 24, url: "https://github.com/owner/repo/pull/24", state: "open", isDraft: false, head: HEAD },
      reviewedHead: HEAD, headInChain: true, mergeStateStatus: "CLEAN", reviewPassed: true,
      checks: [{ name: "build", verdict: "green" }, { name: "privacy", verdict: "pending" }],
      reviews: [{ stageId: "review", verdict: "passed", summary: "Four columns hold; no findings" }],
    });
    now += 31_000;
    expect((await reader.read(lane())).pr?.isDraft).toBe(true);
    now += 31_000;
    expect((await reader.read(lane())).headInChain).toBe(false);
    now += 31_000;
    expect((await reader.read(lane())).checks).toEqual([{ name: "build", verdict: "red" }]);
  });

  test("a gh failure answers with its reason and the review facts; no PR answers why", async () => {
    const failing = createMergeReadinessReader({ run: async () => { throw new Error("gh: not signed in\nmore"); }, now: () => T0, pullRequest: pr });
    expect(await failing.read(lane())).toMatchObject({ pr: null, error: "gh: not signed in", reviewPassed: true });
    const none = createMergeReadinessReader({ run: async () => view(), now: () => T0, pullRequest: () => null });
    expect((await none.read(lane())).error).toBe("no pull request is linked to this lane");
    const unreadable = createMergeReadinessReader({ run: async () => "not json", now: () => T0, pullRequest: pr });
    expect((await unreadable.read(lane())).error).toBe("GitHub answered something unreadable");
  });

  test("reads coalesce per lane and answers are kept 30 s per reviewed head", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let now = T0;
    const reader = createMergeReadinessReader({ run: async () => { calls += 1; await gate; return view(); }, now: () => now, pullRequest: pr });
    const [a, b] = [reader.read(lane()), reader.read(lane())];
    release();
    expect(await a).toBe(await b);
    expect(calls).toBe(1);
    now += 29_000;
    await reader.read(lane());
    expect(calls).toBe(1);
    /* A new reviewed head is a new answer. */
    await reader.read(lane({ lastPassedCommit: "c".repeat(40) }));
    expect(calls).toBe(2);
    now += 2_000;
    await reader.read(lane());
    expect(calls).toBe(3);
  });

  test("review verdicts: accepted by the operator, last fix passed, failed", () => {
    const accepted = lane({ reviewAcceptances: [{ stageId: "review", attempt: 1 }] as never, runs: [lane().runs[0]!, { stageId: "review", attempts: [attempt(1, "failed", { effectiveRole: { ...ROLE, access: "read-only" } })] }] as never });
    expect(laneReviewVerdicts(accepted)).toEqual([{ stageId: "review", verdict: "accepted", summary: null }]);
    const spent = lane({ stages: lane().stages.map(stage => stage.id === "review" ? { ...stage, next: "build" } : stage), runs: [
      { stageId: "build", attempts: [attempt(1, "passed"), attempt(2, "passed", { activatedBy: { edge: "fail", stageId: "review", attempt: 1, budgetSpent: true } })] },
      { stageId: "review", attempts: [attempt(1, "failed", { budgetSpent: true, effectiveRole: { ...ROLE, access: "read-only" } })] },
    ] as never });
    expect(laneReviewVerdicts(spent)[0]!.verdict).toBe("lastFix");
    for (const changed of [
      { ...spent, refreshOf: { pipelineId: "parent", base: HEAD } },
      { ...spent, stages: spent.stages.map(stage => stage.id === "review" ? { ...stage, next: null } : stage) },
      { ...spent, stages: spent.stages.map(stage => stage.id === "review" ? { ...stage, onFail: { ...stage.onFail!, onExhausted: "park" } } : stage) },
    ]) expect(laneReviewVerdicts(changed as Pipeline)[0]!.verdict).toBe("failed");
    const failed = lane({ runs: [lane().runs[0]!, { stageId: "review", attempts: [attempt(1, "failed", { effectiveRole: { ...ROLE, access: "read-only" } })] }] as never });
    expect(laneReviewVerdicts(failed)[0]!.verdict).toBe("failed");
  });
});


test("an old head's in-flight read never supplies a new head, and the read cache is bounded", async () => {
  const releases: Array<() => void> = [];
  let calls = 0;
  const reader = createMergeReadinessReader({ now: () => T0, maxEntries: 2, pullRequest: pr, run: async () => {
    calls += 1; await new Promise<void>(resolve => releases.push(resolve)); return view();
  } });
  const first = reader.read(lane());
  const second = reader.read(lane({ lastPassedCommit: "b".repeat(40) }));
  const busy = await reader.read(lane({ id: "other" }));
  expect(busy.error).toContain("busy"); expect(calls).toBe(2);
  releases.splice(0).forEach(release => release());
  expect((await first).headInChain).toBe(true);
  expect((await second).headInChain).toBe(false);
  await reader.read(lane()); expect(calls).toBe(2);
});

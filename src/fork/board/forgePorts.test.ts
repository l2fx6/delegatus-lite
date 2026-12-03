import { expect, test } from "bun:test";
import { finishedWorkIndex } from "@/lib/attention/finishedWork";
import { emptyRepositoryEntry, forgeViewOf } from "@/lib/forge/cache";
import { pipelineWorkLinks } from "@/lib/forge/resolve";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import { lanePullRequestOf } from "./boardColumns";
import { finishedWorkForgePorts, withDerivedDoneAt } from "./forgePorts";

const at = "2026-11-07T10:00:00.000Z";
const ended = "2026-11-07T11:00:00.000Z";
const lane = { id: "lane", project: "fixture", state: "completed", closedAt: ended, branch: "pipeline/lane", createdAt: at, runs: [], stages: [], taskIds: ["task"],
  delivery: { target: { repository: "fixture", remote: "https://github.com/acme/widgets.git", branch: "refs/heads/topic", pr: 24 } } } as unknown as Pipeline;
const task: BoardTask = { id: "task", project: "fixture", text: "Review the queue", status: "assigned", assignments: [], placement: "unplaced", createdAt: at, updatedAt: at };

test("server and client derive the same status from independent forge lookups across PR, lane and operator states", () => {
  for (const prState of ["open", "draft", "merged", "closed"] as const) for (const state of ["completed", "running"] as const) for (const moved of [false, true]) {
    const cache = forgeViewOf({ schemaVersion: 1, repositories: { "acme/widgets": { ...emptyRepositoryEntry(), completeSince: at, prs: { "24": { url: "https://github.com/acme/widgets/pull/24", headRefName: "topic", createdAt: at, checkedAt: ended, state: prState, closes: [] } } } } });
    const row = moved ? { ...task, statusBy: { actor: { kind: "operator" as const }, from: "assigned" as const, at: "2026-11-07T12:00:00.000Z" } } : task;
    const current = { ...lane, state, closedAt: state === "completed" ? ended : null };
    const server = finishedWorkIndex([row], [current], undefined, [], true, finishedWorkForgePorts(cache));
    const client = finishedWorkIndex([row], [current], undefined, [], true, {
      prMerged: lane => lanePullRequestOf(pipelineWorkLinks(lane, cache))?.state === "merged",
      prOpen: lane => ["open", "draft"].includes(lanePullRequestOf(pipelineWorkLinks(lane, cache))?.state ?? ""),
    });
    expect(server.taskStatus(row)).toBe(client.taskStatus(row));
    expect(server.taskStatus(row)).toBe(state === "running" || moved ? "assigned" : prState === "merged" ? "done" : "inbox");
    const derived = withDerivedDoneAt(row, server.taskStatus(row), server.mergedAt);
    if (derived.status === "done") expect(derived.doneAt).toBe(ended);
    expect(row.status).toBe("assigned"); expect(row.doneAt).toBeUndefined();
  }
});

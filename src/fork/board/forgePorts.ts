import type { FinishedWorkPorts } from "@/lib/attention/finishedWork";
import { forgeCacheView } from "@/lib/forge/cache";
import { pipelineWorkLinks } from "@/lib/forge/resolve";
import type { ForgeCacheView, PullRequestState } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

import { lanePullRequestOf } from "./boardColumns";

/*
 * The server's view of each lane's PR for derived Done
 * (docs/design/board-columns.md §5.2): map lookups against the forge cache
 * only, memoized per lane for one read, never a `gh` call.
 */
export function finishedWorkForgePorts(cache: ForgeCacheView = forgeCacheView()): FinishedWorkPorts {
  const states = new Map<string, PullRequestState | null>();
  const stateOf = (lane: Pipeline): PullRequestState | null => {
    if (!states.has(lane.id)) states.set(lane.id, lanePullRequestOf(pipelineWorkLinks(lane, cache))?.state ?? null);
    return states.get(lane.id)!;
  };
  return {
    prMerged: (lane) => stateOf(lane) === "merged",
    prOpen: (lane) => {
      const state = stateOf(lane);
      return state === "open" || state === "draft";
    },
  };
}

/** A task the read derives Done keeps the merge time as its `doneAt`, so the
 * board's Done retention counts from the merge and not from every poll. */
export function withDerivedDoneAt(task: BoardTask, status: TaskStatus, mergedAt: (task: BoardTask) => string | null): BoardTask {
  if (status !== "done" || task.status === "done" || task.doneAt) return { ...task, status };
  const at = mergedAt(task);
  return at ? { ...task, status, doneAt: at } : { ...task, status };
}

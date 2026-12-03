import type { FinishedWorkPorts } from "@/lib/attention/finishedWork";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

/*
 * The server's view of each lane's PR for derived Done
 * (docs/design/board-columns.md §5.2). This build resolves no pull requests,
 * so a read derives Done from task state alone.
 */
export function finishedWorkForgePorts(): FinishedWorkPorts {
  return {};
}

/** A task the read derives Done keeps the merge time as its `doneAt`, so the
 * board's Done retention counts from the merge and not from every poll. */
export function withDerivedDoneAt(task: BoardTask, status: TaskStatus, mergedAt: (task: BoardTask) => string | null): BoardTask {
  if (status !== "done" || task.status === "done" || task.doneAt) return { ...task, status };
  const at = mergedAt(task);
  return at ? { ...task, status, doneAt: at } : { ...task, status };
}

/**
 * Keys appear before any task changes (docs/design/task-keys.md §3): the
 * first write after an upgrade numbers every keyless task, and this runs that
 * write once per process when a row still lacks a trusted key. The numbering
 * itself happens in the store's serialized commit.
 */
import { mutateTasksFile, TASKS_FILE } from "./store";
import { taskKeysNeeded } from "./taskKey";

/** Write once when any task lacks its key; no write otherwise. */
export function backfillTaskKeys(filePath = TASKS_FILE): { written: boolean } {
  return mutateTasksFile<{ written: boolean }>(state => taskKeysNeeded(state.tasks)
    ? { state, result: { written: true } }
    : { state: undefined, result: { written: false } }, filePath);
}

let attempts = 0;
const ATTEMPT_LIMIT = 3;

/** {@link backfillTaskKeys} at most once per process; a failure retries on a
    later call, a bounded number of times, and then says so once. */
export function ensureTaskKeys(filePath = TASKS_FILE): void {
  if (attempts >= ATTEMPT_LIMIT) return;
  attempts += 1;
  try {
    backfillTaskKeys(filePath);
    attempts = ATTEMPT_LIMIT;
  } catch (error) {
    console.error(attempts >= ATTEMPT_LIMIT
      ? "[tasks] task key backfill abandoned for this process"
      : "[tasks] task key backfill deferred", error);
  }
}

/** Test seam: forget that this process already ran the backfill. */
export function resetTaskKeyBackfillGuard(): void {
  attempts = 0;
}

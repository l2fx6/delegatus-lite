import type { Pipeline } from "./types";

/** A pass edge freezes on traversal or settled pass evidence, even if the
 * following attempt has not formed yet. Historical imports are not evidence. */
export function passEdgeTaken(pipeline: Pipeline, stageId: string): boolean {
  if (pipeline.cursor?.activatedBy?.edge === "pass" && pipeline.cursor.activatedBy.stageId === stageId) return true;
  if (pipeline.runs.some((run) => run.attempts.some((attempt) => !attempt.historical && attempt.activatedBy?.edge === "pass" && attempt.activatedBy.stageId === stageId))) return true;
  return (pipeline.runs.find((run) => run.stageId === stageId)?.attempts ?? [])
    .some((attempt) => !attempt.historical && ["committing", "passed", "skipped"].includes(attempt.state));
}

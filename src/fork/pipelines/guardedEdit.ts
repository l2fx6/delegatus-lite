import { getLocale, translate } from "@/lib/i18n";
import { beginPipelineEdit } from "./editActivity";
import type { PipelinePorts, PipelineWriteResult } from "@/components/kanban/pipelinePorts";
import { stageDigestInput } from "@/lib/pipelines/stageDigestInput";
import type { PatchPipelineRequest, Pipeline } from "@/lib/pipelines/types";

export const GRAPH_WRITES = new Set(["add-stage", "remove-stage", "reorder-stage"]);

export function editSignature(pipeline: Pipeline, stageId?: string): string {
  const stages = stageId ? pipeline.stages.filter((stage) => stage.id === stageId) : pipeline.stages;
  return JSON.stringify(stages.map((stage) => [stage.id, stageDigestInput(stage)]));
}

/** Pin the displayed configuration, then let the server fence the read/write race.
 * A new digest is never adopted merely because another writer changed the stage. */
export async function guardedEdit(displayed: Pipeline, body: PatchPipelineRequest, ports: PipelinePorts): Promise<PipelineWriteResult> {
  const finish = beginPipelineEdit(displayed.id);
  try { return await writeDisplayed(displayed, body, ports); }
  finally { finish(); }
}

async function writeDisplayed(displayed: Pipeline, body: PatchPipelineRequest, ports: PipelinePorts): Promise<PipelineWriteResult> {
  const read = await ports.read(displayed.id);
  if (!read) return { ok: false, status: 503, error: translate(getLocale(), "kanban.draft.failedRead") };
  const stageId = GRAPH_WRITES.has(body.action) ? undefined : body.stageId;
  const digest = stageId ? read.stageDigests[stageId] : read.graphDigest;
  if (!digest || editSignature(displayed, stageId) !== editSignature(read.pipeline, stageId)) {
    ports.refresh();
    return { ok: false, status: 409, code: "STAGE_CHANGED", error: "The displayed configuration changed" };
  }
  const result = await ports.patch(displayed.id, { ...body, expectedStageDigest: digest });
  if (!result.ok && (result.unknown || result.code === "STAGE_CHANGED")) ports.refresh();
  return result;
}

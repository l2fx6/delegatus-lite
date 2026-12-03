import { expect, test } from "bun:test";
import type { Pipeline, PatchPipelineRequest } from "@/lib/pipelines/types";
import type { PipelinePorts } from "@/components/kanban/pipelinePorts";
import { stageDigests, graphDigest } from "@/lib/pipelines/stageDigest";
import { guardedEdit } from "./guardedEdit";

function pipeline(): Pipeline {
  return { id: "lane", stages: [{ id: "build", kind: "run", prompt: "{{task}}", next: null, onFail: null,
    effectiveRole: { engine: "claude", model: "sonnet", effort: "high", roleId: "builder", access: "read-write", promptScaffold: null } }], runs: [], state: "draft" } as unknown as Pipeline;
}
function harness(stored = pipeline()) {
  const writes: PatchPipelineRequest[] = [];
  let refreshes = 0;
  const ports: PipelinePorts = {
    read: async () => ({ pipeline: stored, stageDigests: stageDigests(stored.stages), graphDigest: graphDigest(stored.stages) }),
    patch: async (_id, body) => { writes.push(body); return { ok: true, pipeline: stored }; },
    refresh: () => { refreshes++; },
  };
  return { ports, writes, refreshes: () => refreshes };
}

test.each(["override-stage", "set-edge", "add-stage", "remove-stage", "reorder-stage"] as const)("%s uses the displayed stage or ordered graph guard", async action => {
  const displayed = pipeline();
  const h = harness();
  const body = { action, stageId: "build" } as PatchPipelineRequest;
  expect((await guardedEdit(displayed, body, h.ports)).ok).toBe(true);
  expect(h.writes[0]?.expectedStageDigest).toBe(["add-stage", "remove-stage", "reorder-stage"].includes(action) ? graphDigest(displayed.stages) : stageDigests(displayed.stages).build);
  const stored = pipeline(); stored.stages[0]!.prompt = "orchestrator edit";
  const conflict = harness(stored);
  expect(await guardedEdit(displayed, body, conflict.ports)).toMatchObject({ ok: false, status: 409, code: "STAGE_CHANGED" });
  expect(conflict.writes).toEqual([]);
  expect(conflict.refreshes()).toBe(1);
});

test("unrelated stage changes permit a stage edit but refuse structural edits", async () => {
  const shown = pipeline(); shown.stages.push({ ...shown.stages[0]!, id: "review" });
  const stored = structuredClone(shown); stored.stages[1]!.prompt = "new review";
  const h = harness(stored);
  expect((await guardedEdit(shown, { action: "override-stage", stageId: "build", effort: "low" }, h.ports)).ok).toBe(true);
  expect(await guardedEdit(shown, { action: "reorder-stage", stageId: "build", toIndex: 1 }, h.ports)).toMatchObject({ code: "STAGE_CHANGED" });
});

test("the server fences a change after the read without retrying or losing immediate-switch guards", async () => {
  const shown = pipeline(); const h = harness();
  h.ports.patch = async (_id, body) => {
    h.writes.push(body);
    return { ok: false, status: 409, code: "STAGE_CHANGED", error: "changed during await" };
  };
  expect(await guardedEdit(shown, { action: "override-stage", stageId: "build", applyNow: true, expectedAttempt: 2, expectedConversationId: "conversation_build", model: "opus" }, h.ports)).toMatchObject({ code: "STAGE_CHANGED" });
  expect(h.writes).toHaveLength(1);
  expect(h.writes[0]).toMatchObject({ applyNow: true, expectedAttempt: 2, expectedConversationId: "conversation_build", expectedStageDigest: stageDigests(shown.stages).build });
  expect(h.refreshes()).toBe(1);
});

test("a lost write refreshes once and never retries; a failed read sends nothing", async () => {
  const h = harness();
  h.ports.patch = async (_id, body) => { h.writes.push(body); return { ok: false, status: 0, unknown: true, error: "lost" }; };
  expect(await guardedEdit(pipeline(), { action: "override-stage", stageId: "build" }, h.ports)).toMatchObject({ unknown: true });
  expect(h.writes).toHaveLength(1); expect(h.refreshes()).toBe(1);
  h.ports.read = async () => null;
  expect(await guardedEdit(pipeline(), { action: "override-stage", stageId: "build" }, h.ports)).toMatchObject({ status: 503 });
  expect(h.writes).toHaveLength(1);
});

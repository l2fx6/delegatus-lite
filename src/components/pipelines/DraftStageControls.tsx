"use client";

import { useRef, useState } from "react";
import { Play, Plus, Settings2 } from "lucide-react";

import { guardedEdit } from "@/fork/pipelines/guardedEdit";
import { useEditActivity, usePipelineEditActivity } from "@/fork/pipelines/editActivity";
import { EditNotice } from "@/fork/pipelines/EditNotice";
import { passEdgeTaken } from "@/lib/pipelines/edgeFreeze";
import { roleNameById } from "@/components/builderCopy";
import type { PipelinePorts } from "@/components/kanban/pipelinePorts";
import type { StageDrafts } from "@/components/kanban/stageDrafts";
import { stageNames } from "@/components/kanban/PipelineSection";
import { useLocale } from "@/lib/i18n";
import type { PatchPipelineRequest, Pipeline, PipelineRoleId, PipelineStage } from "@/lib/pipelines/types";

import type { ConversationDrafts } from "./conversationDraftClient";
import { defaultStageWiring, deriveStageId, PIPELINE_ROLE_OPTIONS } from "./pipelineModel";
import { StagePlaceholderPane } from "./StagePlaceholderPane";
import { useDraftStart, useUnsavedStageEdit } from "./useConversationDraft";

/**
 * The controls a draft lane drawn from a conversation adds around the
 * existing ones (docs/design/start-pipeline-from-conversation/implementation.md):
 * Start, the stage a draft appends after its last one, and a waiting stage's
 * configuration, which is the existing `StagePlaceholderPane`. The desktop
 * card and sheet and the phone's pipeline screen draw the same controls over
 * the same requests.
 */

/** The last stage of the pass chain from the entry: where an appended stage goes. */
export function passTail(pipeline: Pipeline): PipelineStage | null {
  const byId = new Map(pipeline.stages.map((stage) => [stage.id, stage] as const));
  let stage = pipeline.stages[0] ?? null;
  const seen = new Set(stage ? [stage.id] : []);
  /* A pass edge back to a stage already walked ends the chain where it turned. */
  while (stage?.next && byId.has(stage.next) && !seen.has(stage.next)) {
    stage = byId.get(stage.next)!;
    seen.add(stage.id);
  }
  return stage;
}

/** The `add-stage` write for one more run stage of this role after the chain's last, guarded by the plan's digest. */
export function appendStageRequest(pipeline: Pipeline, roleId: PipelineRoleId, graphDigest: string): PatchPipelineRequest | null {
  const tail = passTail(pipeline);
  if (!tail) return null;
  const id = deriveStageId("run", roleId, new Set(pipeline.stages.map((stage) => stage.id)));
  return {
    action: "add-stage",
    stage: { id, kind: "run", role: { roleId }, "prompt": defaultStageWiring(1), next: null },
    after: tail.id,
    expectedStageDigest: graphDigest,
  };
}

/** Whether this lane is a draft this flow made: the only lanes these controls are drawn on. */
export function conversationDraftLane(pipeline: Pipeline): boolean {
  return pipeline.state === "draft" && Boolean(pipeline.conversationSource);
}

type Variant = "board" | "phone";

const PHONE_BUTTON = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[8px] px-3 text-body font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50";

/** «Start»: the engine's own `start`, sent once, after every first-message edit has settled. */
export function DraftStartButton({ pipeline, title, store, drafts, ports, variant }: {
  pipeline: Pipeline;
  title: string;
  store: ConversationDrafts;
  drafts: StageDrafts;
  ports: PipelinePorts;
  variant: Variant;
}) {
  const { t } = useLocale();
  const state = useDraftStart(store, pipeline.id);
  const configUnsaved = usePipelineEditActivity(pipeline.id);
  const unsaved = useUnsavedStageEdit(drafts, pipeline.id) || configUnsaved;
  const starting = state?.phase === "starting";
  const disabled = starting || unsaved || state?.phase === "unknown";
  const label = starting ? t("kanban.fromConversation.starting") : variant === "phone" ? t("pipelineStrip.start") : t("kanban.fromConversation.start");
  return (
    <button
      type="button"
      className={variant === "board" ? "btn primary draft-start" : `${PHONE_BUTTON} w-full bg-brand text-on-brand active:opacity-90`}
      data-draft-start={pipeline.id}
      data-draft-start-state={state?.phase ?? (unsaved ? "blocked" : "ready")}
      aria-label={t("kanban.fromConversation.startAria", { label, title })}
      aria-describedby={`draft-start-note-${pipeline.id}`}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        void store.startDraft(pipeline, ports);
      }}
    >
      <Play className={variant === "board" ? undefined : "h-4 w-4"} aria-hidden />
      {label}
    </button>
  );
}

/** What stands between the lane and its start, beside Start: an unsaved first message, a refusal, a Start with no answer. */
export function DraftStartNote({ pipeline, store, drafts, ports, variant }: {
  pipeline: Pipeline;
  store: ConversationDrafts;
  drafts: StageDrafts;
  ports: PipelinePorts;
  variant: Variant;
}) {
  const { t } = useLocale();
  const state = useDraftStart(store, pipeline.id);
  const configUnsaved = usePipelineEditActivity(pipeline.id);
  const unsaved = useUnsavedStageEdit(drafts, pipeline.id) || configUnsaved;
  const id = `draft-start-note-${pipeline.id}`;
  const text = state?.phase === "refused"
    ? t("kanban.fromConversation.startRefused", { reason: state.error ?? "" })
    : state?.phase === "unknown" ? t("kanban.fromConversation.startUnknown")
      : unsaved && state?.phase !== "starting" ? t(configUnsaved ? "fork.pipeline.startBlocked" : "kanban.fromConversation.startBlocked") : null;
  if (!text) return <span id={id} hidden />;
  const tone = state?.phase === "refused" ? "error" : state?.phase === "unknown" ? "warn" : "info";
  return (
    <p
      id={id}
      className={variant === "board" ? `draft-notice ${tone}` : `m-0 text-label ${tone === "error" ? "font-semibold text-danger" : tone === "warn" ? "font-semibold text-warning" : "text-muted"}`}
      role={tone === "error" ? "alert" : "status"}
      data-draft-start-note={state?.phase ?? "blocked"}
    >
      <span className={variant === "board" ? "msg-text" : undefined}>{text}</span>
      {state?.phase === "unknown" ? (
        <button type="button" className={variant === "board" ? undefined : `${PHONE_BUTTON} text-accent`} data-draft-start-check={pipeline.id} onClick={() => void store.checkStart(pipeline.id, ports)}>
          {t("kanban.pipelineAct.checkAgain")}
        </button>
      ) : null}
    </p>
  );
}

/** «+ Stage»: one more run stage after the chain's last, its role chosen from the catalog the pickers offer. */
export function AddStageControl({ pipeline, ports, variant }: { pipeline: Pipeline; ports: PipelinePorts; variant: Variant }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const [base, setBase] = useState(pipeline);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<"changed" | "unknown" | null>(null);
  const pending = useRef<PatchPipelineRequest | null>(null);
  useEditActivity(pipeline.id, busy || Boolean(problem));
  const displayed = open ? base : pipeline;
  const tail = passTail(displayed);
  if (!tail || pipeline.state === "completed" || pipeline.state === "closed") return null;
  const unconnected = passEdgeTaken(displayed, tail.id);
  const after = stageNames(t, displayed).get(tail.id) ?? tail.id;
  const write = async (body: PatchPipelineRequest, against = base) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    pending.current = body;
    const result = await guardedEdit(against, body, ports);
    saving.current = false;
    setBusy(false);
    if (result.ok) { setOpen(false); setProblem(null); pending.current = null; return; }
    if (result.unknown || result.code === "STAGE_CHANGED") setProblem(result.unknown ? "unknown" : "changed");
    else setError(t("kanban.fromConversation.addFailed", { error: result.error }));
  };
  const add = async (roleId: PipelineRoleId) => {
    if (problem || busy) return;
    const body = appendStageRequest(base, roleId, "");
    if (!body) return;
    delete body.expectedStageDigest;
    if (unconnected) delete body.after;
    await write(body);
  };
  const resolve = async (reapply: boolean) => {
    const read = await ports.read(pipeline.id);
    if (!read) { setError(t("kanban.draft.failedRead")); return; }
    ports.refresh();
    if (reapply && pending.current) await write(pending.current, read.pipeline);
    else { setBase(read.pipeline); setProblem(null); setError(null); pending.current = null; }
  };
  const listId = `add-stage-${pipeline.id}`;
  return (
    <div className={variant === "board" ? "draft-add-stage" : "flex flex-col gap-1.5"} data-draft-add-stage={pipeline.id}>
      <button
        type="button"
        className={variant === "board" ? "btn quiet" : `${PHONE_BUTTON} self-start bg-card text-secondary shadow-1 active:bg-sunken`}
        aria-expanded={open}
        aria-controls={listId}
        aria-label={unconnected ? t("fork.pipeline.unconnected") : t("kanban.fromConversation.addStageAria", { stage: after })}
        data-draft-add-stage-toggle=""
        disabled={busy || Boolean(problem)}
        onClick={() => { if (!open) setBase(pipeline); setOpen((value) => !value); }}
      >
        <Plus className={variant === "board" ? undefined : "h-4 w-4"} aria-hidden />
        {busy ? t("kanban.fromConversation.adding") : unconnected ? t("fork.pipeline.unconnected") : t("kanban.fromConversation.addStage")}
      </button>
      {open ? (
        <div id={listId} role="group" aria-label={t("kanban.fromConversation.addStageTitle", { stage: after })} className={variant === "board" ? "roles" : "flex flex-wrap gap-1.5"} data-draft-add-stage-roles="">
          {PIPELINE_ROLE_OPTIONS.map((roleId) => (
            <button
              key={roleId}
              type="button"
              className={variant === "board" ? "btn" : `${PHONE_BUTTON} bg-quiet text-primary ring-1 ring-inset ring-border active:bg-sunken`}
              data-draft-add-role={roleId}
              disabled={busy || Boolean(problem)}
              onClick={() => void add(roleId)}
            >
              {roleNameById(t, roleId)}
            </button>
          ))}
        </div>
      ) : null}
      {problem ? <EditNotice problem={problem} reload={() => void resolve(false)} reapply={() => void resolve(true)} /> : null}
      {error ? <p role="alert" className={variant === "board" ? "draft-notice error" : "m-0 text-label font-semibold text-danger"} data-draft-add-stage-error="">{error}</p> : null}
    </div>
  );
}

/** A waiting stage's role and runtime, edited in the existing placeholder pane. */
export function DraftStageConfigure({ pipeline, stage, ports }: { pipeline: Pipeline; stage: PipelineStage; ports?: PipelinePorts }) {
  return (
    <StagePlaceholderPane
      slot={{ key: `pipeline-config::${pipeline.id}::${stage.id}`, pipeline, stage, index: pipeline.stages.indexOf(stage), total: pipeline.stages.length, presentation: "placeholder", x: 0, y: 0, w: 0, h: 0 }}
      interactive
      editMode="configuration"
      ports={ports}
      flow
    />
  );
}

export function ConfigureToggle({ stage, name, open, onToggle }: { stage: PipelineStage; name: string; open: boolean; onToggle: () => void }) {
  const { t } = useLocale();
  return (
    <button type="button" className="btn quiet" aria-pressed={open} aria-label={t("kanban.fromConversation.configureAria", { stage: name })} data-draft-configure={stage.id} onClick={onToggle}>
      <Settings2 aria-hidden />
      {t("kanban.fromConversation.configure")}
    </button>
  );
}

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { ChevronRight } from "@/components/icons";
import { useLocale } from "@/lib/i18n";
import type { RuleView } from "@/lib/memory/roleTypes";

import { FOCUS } from "../railParts";
import type { AgentView } from "./agentsClient";
import { changeMemory, isOwnerRefusal, type AgentMemoryView, type MemoryChange } from "./knowledgeClient";
import { BTN, FIELD, PRIMARY, QUIET } from "./knowledgeRows";
import type { AgentRead } from "./useAgentRead";

export interface AgentMemoryTabProps {
  agent: AgentView;
  read: AgentRead<AgentMemoryView>;
}

type Edit = { ruleId: string; rule: string; why: string; notice: "conflict" | "invalid" | null; detail?: string };

/**
 * The agent's Memory tab (docs/design/agents-entity.md §6.5, §9.2): the rules
 * the agent learned, for its own scope only. Edit, Remove, Return and "earlier
 * text" write through the owner-only route with the revision the list was read
 * at; a moved revision answers with the current memory, which replaces the
 * list without a second request while the operator's edit stays in its boxes.
 */
export function AgentMemoryTab({ agent, read }: AgentMemoryTabProps) {
  const { t, locale } = useLocale();
  const name = agent.definition.name;
  const memory = read.state.status === "ready" ? read.state.value : null;
  const [edit, setEdit] = useState<Edit | null>(null);
  const [undo, setUndo] = useState<{ ruleId: string; index: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState<ReadonlySet<string>>(new Set());
  const [leftOpen, setLeftOpen] = useState(false);
  const setMemory = read.set;
  const latest = useRef(memory);
  useEffect(() => { latest.current = memory; });

  const paused = memory ? !memory.enabled : false;
  const writable = !paused && !readOnly;

  /** One change. Returns whether it landed; each refusal leaves its own words and, where the list moved, the fresh list. */
  async function change(body: MemoryChange): Promise<boolean> {
    const current = latest.current;
    if (!current) return false;
    setBusy(true);
    setNotice(null);
    const answer = await changeMemory(agent.id, current.revision, body);
    setBusy(false);
    if (answer.ok) { setMemory(() => answer.body.memory); return true; }
    if (isOwnerRefusal(answer)) { setReadOnly(true); setNotice(t("agent.knowledge.ownerOnly")); return false; }
    switch (answer.code) {
      case "agent_memory_revision_conflict": {
        const fresh = answer.body.memory as AgentMemoryView | undefined;
        if (fresh) setMemory(() => fresh); else await read.reload();
        if (body.action === "edit") setEdit((previous) => (previous && previous.ruleId === body.ruleId ? { ...previous, notice: "conflict" } : previous));
        else setNotice(t("agent.memory.conflictList"));
        return false;
      }
      case "agent_memory_invalid":
        if (body.action === "edit") setEdit((previous) => (previous ? { ...previous, notice: "invalid", detail: answer.error } : previous));
        else setNotice(t("agent.error.invalid", { detail: answer.error }));
        return false;
      case "agent_memory_refused":
        await read.reload();
        setNotice(t("agent.memory.refused", { detail: answer.error }));
        return false;
      case "agent_memory_not_found":
        await read.reload();
        setNotice(t("agent.memory.gone"));
        return false;
      case "network": setNotice(t("agent.error.network")); return false;
      default: setNotice(t("agent.error.invalid", { detail: answer.error })); return false;
    }
  }

  const save = async () => {
    if (!edit) return;
    const ok = await change({ action: "edit", ruleId: edit.ruleId, rule: edit.rule, why: edit.why });
    if (ok) setEdit(null);
  };
  const remove = async (rule: RuleView, index: number) => {
    setUndo(null);
    if (await change({ action: "remove", ruleId: rule.id })) setUndo({ ruleId: rule.id, index });
  };
  const returnRule = async (ruleId: string, action: "restore" | "revert") => {
    setUndo(null);
    await change({ action, ruleId });
  };
  const toggleVersions = (id: string) => setVersionsOpen((previous) => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next; });

  let body: ReactNode;
  if (read.state.status === "loading") {
    body = <p role="status" data-memory-loading="" className="py-6 text-ui text-muted"><span className="sr-only">{t("agent.tab.memory")}</span></p>;
  } else if (read.state.status === "failed") {
    body = read.state.ownerOnly ? (
      <p role="alert" data-memory-owner-only="" className="py-6 text-ui text-secondary">{t("agent.knowledge.ownerOnly")}</p>
    ) : (
      <div data-memory-load-failed="" role="alert" className="flex flex-wrap items-center gap-2 py-6 text-ui text-muted">
        <span>{t("agent.memory.loadFailed")}</span>
        <button type="button" data-memory-retry="" onClick={read.retry} className={BTN}>{t("agent.retry")}</button>
      </div>
    );
  } else if (memory) {
    const empty = memory.active.length === 0 && memory.left.length === 0;
    const near = memory.bound > 0 && memory.chars >= 0.8 * memory.bound;
    const items: ReactNode[] = memory.active.map((rule, index) => (
      <RuleRow
        key={rule.id}
        rule={rule}
        writable={writable}
        busy={busy}
        edit={edit?.ruleId === rule.id ? edit : null}
        versionsOpen={versionsOpen.has(rule.id)}
        onToggleVersions={() => toggleVersions(rule.id)}
        onEdit={() => setEdit({ ruleId: rule.id, rule: rule.rule, why: rule.why, notice: null })}
        onEditChange={(patch) => setEdit((previous) => (previous ? { ...previous, ...patch, notice: previous.notice === "conflict" ? "conflict" : null } : previous))}
        onCancel={() => setEdit(null)}
        onSave={() => void save()}
        onRemove={() => void remove(rule, index)}
        onRevert={(versionId) => void returnRule(versionId, "revert")}
      />
    ));
    /* An edit whose rule left the list meanwhile has no row: its notice stands at the top, with Save disabled. */
    const orphan = edit && !memory.active.some((rule) => rule.id === edit.ruleId) ? edit : null;
    if (undo) {
      items.splice(Math.min(undo.index, items.length), 0, (
        <li key="undo" data-memory-undo="" role="status" className="flex flex-wrap items-center gap-2 rounded-control border border-dashed border-border bg-sunken px-3 py-2 text-ui text-secondary">
          <span className="min-w-0 flex-1 break-words">{t("agent.memory.removed")}</span>
          <button type="button" data-memory-undo-button="" disabled={busy} onClick={() => void returnRule(undo.ruleId, "restore")} className={BTN}>{t("roleMemory.undo")}</button>
        </li>
      ));
    }
    body = (
      <>
        {paused ? <p role="status" data-memory-paused={memory.pausedBy ?? ""} className="rounded-control border border-border bg-sunken px-3 py-2 text-ui text-secondary">{memory.pausedBy === "memorySource" ? t("agent.memory.pausedInstall") : t("agent.memory.pausedAgent")}</p> : null}
        {empty ? (
          <div data-agent-empty="memory" className="flex flex-col items-center gap-2 px-2 py-8 text-center">
            <h3 className="text-ui font-bold text-primary">{t("agent.memory.emptyTitle")}</h3>
            <p className="max-w-[420px] text-ui leading-snug text-secondary">{t("agent.memory.emptyBody")}</p>
          </div>
        ) : (
          <header data-memory-heading="" className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="min-w-0 break-words text-ui font-bold text-primary">{t("agent.memory.title", { name })}</h2>
            <span data-memory-count="" className="text-caption text-secondary">{t("agent.memory.count", { count: memory.active.length })}</span>
            {near ? <span data-memory-size="" className="text-caption font-semibold tabular-nums text-warning">{t("agent.memory.size", { chars: new Intl.NumberFormat(locale).format(memory.chars), bound: new Intl.NumberFormat(locale).format(memory.bound) })}</span> : null}
          </header>
        )}
        {notice ? <p role="alert" data-memory-notice="" className="break-words text-ui font-semibold text-danger">{notice}</p> : null}
        {orphan ? (
          <div data-memory-orphan="" className="flex flex-col gap-2 rounded-control border border-warning/40 bg-warning-soft p-3">
            <p role="alert" className="break-words text-ui font-semibold text-primary">{t("agent.memory.ruleGone")}</p>
            <EditBoxes edit={orphan} disabled onChange={() => {}} />
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled className={PRIMARY}>{t("agent.memory.saveAgain")}</button>
              <button type="button" data-memory-cancel="" onClick={() => setEdit(null)} className={BTN}>{t("agent.memory.cancel")}</button>
            </div>
          </div>
        ) : null}
        {items.length ? <ul data-memory-list="" className="flex flex-col gap-2">{items}</ul> : null}
        {memory.left.length ? (
          <section data-memory-left="" className="flex flex-col gap-1">
            <button type="button" data-memory-left-toggle="" aria-expanded={leftOpen} onClick={() => setLeftOpen((open) => !open)} className={`flex min-h-8 items-center gap-1.5 self-start rounded-control px-1 text-ui font-semibold text-secondary hover:text-primary max-sm:min-h-11 ${FOCUS}`}>
              <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none ${leftOpen ? "rotate-90" : ""}`} aria-hidden />
              {t("agent.memory.left", { count: memory.left.length })}
            </button>
            {leftOpen ? (
              <ul className="flex flex-col gap-1">
                {memory.left.map((rule) => {
                  const reason = rule.reason ?? (rule.state === "merged" ? "merged" : undefined);
                  return (
                    <li key={rule.id} data-memory-left-rule={rule.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-border bg-card px-3 py-2">
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="break-words text-ui text-primary">{rule.rule}</span>
                        {reason ? <span data-memory-left-reason="" className="break-words text-caption text-secondary">{t(`roleMemory.left.${reason}`)}</span> : null}
                      </span>
                      {writable ? <button type="button" data-memory-return={rule.id} disabled={busy} onClick={() => void returnRule(rule.id, "restore")} className={BTN}>{t("roleMemory.restore")}</button> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        ) : null}
      </>
    );
  }

  return <div data-agent-memory="" className="mx-auto flex min-h-full w-full max-w-[860px] shrink-0 flex-col gap-3 px-4 py-4 max-sm:px-3">{body}</div>;
}

function EditBoxes({ edit, disabled, onChange }: { edit: Edit; disabled: boolean; onChange: (patch: Partial<Pick<Edit, "rule" | "why">>) => void }) {
  const { t } = useLocale();
  return (
    <>
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.memory.rule")}</span>
        <textarea data-memory-field="rule" disabled={disabled} className={`${FIELD} min-h-[72px] py-2 leading-relaxed [field-sizing:content]`} value={edit.rule} onChange={(event) => onChange({ rule: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.memory.why")}</span>
        <textarea data-memory-field="why" disabled={disabled} className={`${FIELD} min-h-[72px] py-2 leading-relaxed [field-sizing:content]`} value={edit.why} onChange={(event) => onChange({ why: event.target.value })} />
      </label>
    </>
  );
}

function RuleRow({ rule, writable, busy, edit, versionsOpen, onToggleVersions, onEdit, onEditChange, onCancel, onSave, onRemove, onRevert }: {
  rule: RuleView;
  writable: boolean;
  busy: boolean;
  edit: Edit | null;
  versionsOpen: boolean;
  onToggleVersions: () => void;
  onEdit: () => void;
  onEditChange: (patch: Partial<Pick<Edit, "rule" | "why">>) => void;
  onCancel: () => void;
  onSave: () => void;
  onRemove: () => void;
  onRevert: (versionId: string) => void;
}) {
  const { t } = useLocale();
  const versions = rule.versions ?? [];
  if (edit) {
    return (
      <li data-memory-rule={rule.id} data-memory-editing="" className="flex flex-col gap-2 rounded-control border border-border bg-card p-3 max-sm:p-2.5">
        <EditBoxes edit={edit} disabled={busy} onChange={onEditChange} />
        {edit.notice === "conflict" ? <p role="alert" data-memory-conflict="" className="break-words text-caption font-semibold text-warning">{t("agent.memory.conflict")}</p> : null}
        {edit.notice === "invalid" ? <p role="alert" data-memory-invalid="" className="break-words text-caption font-semibold text-danger">{t("agent.error.invalid", { detail: edit.detail ?? "" })}</p> : null}
        <div className="flex flex-wrap gap-2">
          <button type="button" data-memory-save="" disabled={busy || !edit.rule.trim()} onClick={onSave} className={PRIMARY}>{edit.notice === "conflict" ? t("agent.memory.saveAgain") : t("agent.memory.save")}</button>
          <button type="button" data-memory-cancel="" onClick={onCancel} className={BTN}>{t("agent.memory.cancel")}</button>
        </div>
      </li>
    );
  }
  return (
    <li data-memory-rule={rule.id} className="flex flex-col gap-1 rounded-control border border-border bg-card px-3 py-2 max-sm:px-2.5">
      <p data-memory-rule-text="" className="break-words text-ui font-semibold text-primary">{rule.rule}</p>
      {rule.why ? <p className="break-words text-caption text-secondary"><span className="font-semibold">{t("roleMemory.why")}</span> {rule.why}</p> : null}
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
        {writable ? <button type="button" data-memory-edit={rule.id} disabled={busy} onClick={onEdit} className={QUIET}>{t("agent.memory.edit")}</button> : null}
        {writable ? <button type="button" data-memory-remove={rule.id} disabled={busy} onClick={onRemove} className={QUIET}>{t("agent.memory.remove")}</button> : null}
        {versions.length ? (
          <button type="button" data-memory-versions-toggle={rule.id} aria-expanded={versionsOpen} onClick={onToggleVersions} className={`inline-flex min-h-8 items-center gap-1 rounded-control px-2 text-caption font-semibold text-secondary hover:text-primary max-sm:min-h-11 ${FOCUS}`}>
            <ChevronRight className={`h-3 w-3 shrink-0 transition-transform motion-reduce:transition-none ${versionsOpen ? "rotate-90" : ""}`} aria-hidden />
            {t("roleMemory.versions", { count: versions.length })}
          </button>
        ) : null}
      </div>
      {versionsOpen ? (
        <ul data-memory-versions="" className="flex flex-col divide-y divide-border border-t border-border">
          {versions.map((version) => (
            <li key={version.id} data-memory-version={version.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="break-words text-ui text-primary">{version.rule}</span>
                {version.why ? <span className="break-words text-caption text-secondary"><span className="font-semibold">{t("roleMemory.why")}</span> {version.why}</span> : null}
              </span>
              {writable ? <button type="button" data-memory-revert={version.id} disabled={busy} onClick={() => onRevert(version.id)} className={BTN}>{t("roleMemory.restore")}</button> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

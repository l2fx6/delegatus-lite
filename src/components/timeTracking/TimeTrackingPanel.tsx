"use client";

import { useCallback, useEffect, useState } from "react";

import { openKeys } from "@/components/keys/openKeys";
import { ProjectSettingRow } from "@/components/ProjectSettingRow";
import { useLocale } from "@/lib/i18n";
import type { TimeTrackingResponse } from "@/app/api/time-tracking/route";

/*
 * Time tracking (docs/design/time-tracking.md §8), in the project's ⋯ menu:
 * the project's own switch and targets first, then the installation's
 * settings, the last pass, the latest days and the board tasks' tickets.
 * Every field saves on its own; nothing here asks anything daily.
 */

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const FIELD = `h-7 min-w-0 rounded-control border border-border bg-canvas px-2 text-[12px] text-primary placeholder:text-muted ${FOCUS}`;
const BUTTON = `h-7 shrink-0 rounded-control border border-border bg-card px-2.5 text-[12px] font-semibold text-primary hover:bg-sunken disabled:opacity-45 ${FOCUS}`;
/* Monday first, as the operator's week reads. */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

type ProjectTime = { trackTime: { enabled: boolean }; ticketProject: string | null; defaultTicket: string | null };

async function json<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const response = await fetch(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

function readAll(project: string): Promise<[TimeTrackingResponse | null, ProjectTime | null]> {
  return Promise.all([
    json<TimeTrackingResponse>("/api/time-tracking"),
    json<ProjectTime>(`/api/projects/settings?project=${encodeURIComponent(project)}`),
  ]);
}

function hours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}:${String(m).padStart(2, "0")}` : `${h}`;
}

export function TimeTrackingPanel({ project }: { project: string }) {
  const { t } = useLocale();
  const [state, setState] = useState<TimeTrackingResponse | null>(null);
  const [own, setOwn] = useState<ProjectTime | null>(null);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(false);

  const apply = useCallback(([global, local]: [TimeTrackingResponse | null, ProjectTime | null]) => {
    if (global) setState(global);
    if (local) setOwn({ trackTime: local.trackTime ?? { enabled: true }, ticketProject: local.ticketProject ?? null, defaultTicket: local.defaultTicket ?? null });
    setFailed(!global);
  }, []);
  const load = useCallback(async () => apply(await readAll(project)), [apply, project]);

  useEffect(() => {
    let live = true;
    void readAll(project).then(answer => { if (live) apply(answer); });
    return () => { live = false; };
  }, [apply, project]);

  const save = async (change: Record<string, unknown>) => {
    const next = await json<TimeTrackingResponse>("/api/time-tracking", { method: "PUT", body: JSON.stringify(change) });
    if (next) setState(next);
    setFailed(!next);
  };
  const saveProject = async (change: Record<string, unknown>) => {
    const next = await json<ProjectTime>("/api/projects/settings", { method: "PUT", body: JSON.stringify({ project, ...change }) });
    if (next) setOwn({ trackTime: next.trackTime, ticketProject: next.ticketProject, defaultTicket: next.defaultTicket });
    setFailed(!next);
  };
  const runNow = async () => {
    setRunning(true);
    await json("/api/time-tracking/run", { method: "POST" });
    setRunning(false);
    await load();
  };
  const rebind = async (taskId: string, ticket: string | null) => {
    if (await json("/api/time-tracking/bindings", { method: "PUT", body: JSON.stringify({ taskId, ticket }) })) await load();
    else setFailed(true);
  };

  if (!state) return <p className="px-2 py-1 text-[11px] text-muted" data-time-tracking="loading">{failed ? t("fork.time.failed") : t("fork.time.loading")}</p>;
  const s = state.settings;
  const run = state.lastRun;

  return (
    <div className="flex max-h-[calc(100dvh-112px)] flex-col gap-2 overflow-y-auto overscroll-contain px-2 py-1 text-[12px]" data-time-tracking={s.enabled ? "on" : "off"}>
      {own ? (
        <section className="flex flex-col gap-1" data-time-project="">
          <ProjectSettingRow variant="inline" label={t("fork.time.project")} enabled={own.trackTime.enabled} disabled={false} failed={false}
            hint={t(own.trackTime.enabled ? "fork.time.project.on" : "fork.time.project.off")}
            switchProps={{ "data-time-project-switch": "", onClick: () => void saveProject({ trackTime: !own.trackTime.enabled }) }} />
          <TextSetting label={t("fork.time.ticketProject")} placeholder={t("fork.time.auto")} value={own.ticketProject ?? ""} data="ticket-project"
            onSave={value => saveProject({ ticketProject: value.trim().toLowerCase() || null })} />
          <TextSetting label={t("fork.time.defaultTicket")} placeholder={t("fork.time.none")} value={own.defaultTicket ?? ""} data="default-ticket"
            onSave={value => saveProject({ defaultTicket: value.trim().toUpperCase() || null })} />
        </section>
      ) : null}

      <section className="flex flex-col gap-1 border-t border-border pt-2" data-time-global="">
        <ProjectSettingRow variant="inline" label={t("fork.time.enabled")} enabled={s.enabled} disabled={false} failed={failed}
          hint={failed ? t("fork.time.saveFailed") : t(s.enabled ? "fork.time.enabled.on" : "fork.time.enabled.off", { time: s.runAt })}
          switchProps={{ "data-time-switch": "", onClick: () => void save({ enabled: !s.enabled }) }} />
        <TextSetting label={t("fork.time.baseUrl")} placeholder="https://tracker.example.com" value={s.baseUrl} data="base-url" onSave={value => save({ baseUrl: value.trim().replace(/\/+$/, "") })} />
        <div className="flex items-center gap-2" data-time-token={state.token}>
          <span className="min-w-0 flex-1 text-secondary">{t(state.token === "missing" || state.token === "failed" ? "fork.time.token.missing" : "fork.time.token.set")}</span>
          <button type="button" className={BUTTON} onClick={() => openKeys("taskflow")}>{t("fork.time.token.open")}</button>
        </div>
        <TextSetting label={t("fork.time.folder")} value={s.projectsRoot} data="folder" onSave={value => save({ projectsRoot: value.trim() })} />
        <div className="flex flex-col gap-1">
          <span className="text-secondary">{t("fork.time.workdays")}</span>
          <div className="flex flex-wrap gap-1" role="group" aria-label={t("fork.time.workdays")}>
            {WEEK.map(day => {
              const on = s.workdays.includes(day);
              return (
                <button key={day} type="button" aria-pressed={on} data-time-day={day}
                  className={`h-7 w-8 rounded-control border text-[11px] font-semibold ${FOCUS} ${on ? "border-accent bg-accent/15 text-primary" : "border-border bg-canvas text-muted"}`}
                  onClick={() => { const next = on ? s.workdays.filter(d => d !== day) : [...s.workdays, day]; if (next.length) void save({ workdays: next }); }}>
                  {t(`fork.time.day.${day}` as Parameters<typeof t>[0])}
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <label className="flex items-center justify-between gap-2 text-secondary">{t("fork.time.runAt")}
            <input type="time" className={`${FIELD} w-32 shrink-0`} defaultValue={s.runAt} key={s.runAt} data-time-run-at=""
              onBlur={event => { if (event.target.value && event.target.value !== s.runAt) void save({ runAt: event.target.value }); }} />
          </label>
          <label className="flex items-center justify-between gap-2 text-secondary">{t("fork.time.hours")}
            <input type="number" min={0.25} max={24} step={0.25} className={`${FIELD} w-16`} defaultValue={s.hoursPerDay} key={s.hoursPerDay} data-time-hours=""
              onBlur={event => { const value = Number(event.target.value); if (value && value !== s.hoursPerDay) void save({ hoursPerDay: Math.round(value * 4) / 4 }); }} />
          </label>
        </div>
        <ProjectSettingRow variant="inline" label={t("fork.time.autoCreate")} enabled={s.autoCreateTickets} disabled={false} failed={false}
          hint={t(s.autoCreateTickets ? "fork.time.autoCreate.on" : "fork.time.autoCreate.off")}
          switchProps={{ "data-time-auto-create": "", onClick: () => void save({ autoCreateTickets: !s.autoCreateTickets }) }} />
        <TextSetting label={t("fork.time.emails")} placeholder={t("fork.time.emails.placeholder")} value={s.extraAuthorEmails.join(", ")} data="emails"
          onSave={value => save({ extraAuthorEmails: value.split(/[\s,]+/).filter(Boolean) })} />
      </section>

      {failed ? <p role="alert" className="text-danger">{t("fork.time.saveFailed")}</p> : null}
      {state.ticketWrites?.length ? <section className="flex flex-col gap-1 border-t border-border pt-2" data-time-ticket-writes="">
        {state.ticketWrites.map((write, index) => <p key={index} className="text-danger" data-time-ticket-write={write.status}>
          {write.date} · {write.title}: {t(write.status === "failed" ? "fork.time.ticketFailed" : "fork.time.unknown")}
        </p>)}
      </section> : null}
      <section className="flex flex-col gap-1 border-t border-border pt-2" data-time-history="">
        <div className="flex flex-col items-start gap-2">
          <span className="min-w-0 flex-1 text-[11px] text-muted" data-time-last-run={run?.outcome ?? "never"}>
            {run?.detail === "unknown" ? t("fork.time.unknown") : run ? t(`fork.time.run.${run.outcome}` as Parameters<typeof t>[0], { at: new Date(run.at).toLocaleString(), detail: run.detail ?? "" }) : t("fork.time.run.never")}
          </span>
          <button type="button" className={BUTTON} disabled={running || !s.enabled} data-time-run="" onClick={() => void runNow()}>
            {running ? t("fork.time.running") : t("fork.time.runNow")}
          </button>
        </div>
        {state.days.slice(0, 10).map(day => (
          <div key={day.date} className="flex flex-col gap-0.5" data-time-day-row={day.date}>
            <span className="font-semibold text-primary">{day.date}
              <span className="font-normal text-muted"> · {t("fork.time.commits", { count: day.commits })}{day.untracked ? ` · ${t("fork.time.untracked", { count: day.untracked })}` : ""}</span>
            </span>
            {day.entries.map((entry, index) => (
              <span key={index} className={`grid grid-cols-[4rem_2.5rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 pl-2 ${entry.status === "failed" ? "text-danger" : entry.status === "pending" ? "text-muted" : "text-secondary"}`} data-time-entry={entry.status === "sending" ? "unknown" : entry.status}>
                <span className="w-16 shrink-0 font-mono">{entry.ticket}</span>
                <span className="w-10 shrink-0 text-right font-mono">{hours(entry.minutes)}</span>
                <span data-time-entry-status="" className="min-w-0 break-words">{t(`fork.time.status.${entry.status === "sending" ? "unknown" : entry.status}` as Parameters<typeof t>[0])}</span>
                <span className="col-span-3 min-w-0 break-words" title={entry.error ?? entry.description}>{entry.description}</span>
                {entry.status === "unknown" || entry.status === "sending" ? <span className="col-span-3 text-danger">{t("fork.time.unknown")}</span> : null}
              </span>
            ))}
          </div>
        ))}
      </section>

      {state.bindings.length ? (
        <section className="flex flex-col gap-1 border-t border-border pt-2" data-time-bindings="">
          <span className="text-secondary">{t("fork.time.bindings")}</span>
          {state.bindings.slice(0, 20).map(binding => (
            <TextSetting key={binding.taskId} label={binding.title || binding.taskId} value={binding.ticket} data={`binding-${binding.taskId}`}
              hint={t(`fork.time.source.${binding.source}` as Parameters<typeof t>[0])}
              onSave={value => rebind(binding.taskId, value.trim().toUpperCase() || null)} />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function TextSetting({ label, value, placeholder, hint, data, onSave }: { label: string; value: string; placeholder?: string; hint?: string; data: string; onSave: (value: string) => unknown }) {
  const [draft, setDraft] = useState(value);
  /* A saved value from the server replaces the draft, during render rather than in an effect. */
  const [seen, setSeen] = useState(value);
  if (seen !== value) { setSeen(value); setDraft(value); }
  const commit = () => { if (draft !== value) void onSave(draft); };
  return (
    <label className="flex flex-col gap-0.5 text-secondary" data-time-field={data}>
      <span className="flex gap-1"><span className="min-w-0 flex-1 truncate">{label}</span>{hint ? <span className="shrink-0 text-[11px] text-muted">{hint}</span> : null}</span>
      <input className={FIELD} value={draft} placeholder={placeholder} spellCheck={false} onChange={event => setDraft(event.target.value)} onBlur={commit}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commit(); } if (event.key === "Escape") { event.stopPropagation(); setDraft(value); } }} />
    </label>
  );
}

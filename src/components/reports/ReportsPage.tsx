"use client";

import { ArrowLeft, FileText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ClientNavLink } from "@/fork/addresses/clientNav";
import { useIsMobile } from "@/hooks/useIsMobile";
import { projectTitle } from "@/lib/displayNames";
import { useLocale, type Locale } from "@/lib/i18n";
import type { ReportCategory, ReportEntry } from "@/lib/reports/listReports";

import { ArtifactPreviewHost, type PreviewSheetBounds } from "../preview/ArtifactPreviewHost";
import { openArtifactPreview } from "../preview/previewBus";

export interface ReportsData {
  reports: ReportEntry[];
  truncated: boolean;
  names: Record<string, string>;
}

type Load = { state: "loading" } | { state: "failed" } | { state: "ready"; data: ReportsData };
const CATEGORIES = ["research", "task", "other"] as const;
const TAB_KEYS = { research: "fork.reports.researches", task: "fork.reports.tasks", other: "fork.reports.other" } as const;
const EMPTY_KEYS = { research: "fork.reports.emptyResearch", task: "fork.reports.emptyTask", other: "fork.reports.emptyOther" } as const;
const controlShape = "min-h-11 rounded-control border px-3 text-ui font-semibold hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40";
const control = `${controlShape} border-border bg-card text-secondary`;

async function readReports(): Promise<ReportsData | null> {
  try {
    const response = await fetch("/api/reports", { cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json() as Partial<ReportsData>;
    return Array.isArray(body.reports) ? { reports: body.reports, truncated: body.truncated === true, names: body.names ?? {} } : null;
  } catch { return null; }
}

export interface ReportGroup { project: string; name: string; reports: ReportEntry[] }
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Projects by their newest report, each project's reports newest first. */
export function groupReports(reports: readonly ReportEntry[], names: Record<string, string>, unnamed: string): ReportGroup[] {
  const groups = new Map<string, ReportEntry[]>();
  for (const report of [...reports].sort((a, b) => b.modifiedMs - a.modifiedMs || compare(a.project, b.project) || compare(a.id, b.id))) {
    const list = groups.get(report.project) ?? [];
    list.push(report);
    groups.set(report.project, list);
  }
  return [...groups].map(([project, list]) => ({ project, name: projectTitle(project, names[project]) ?? unnamed, reports: list }));
}

function dateText(locale: Locale, ms: number): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

export function ReportsPage({ initial }: { initial?: ReportsData }) {
  const { t, locale } = useLocale();
  const mobile = useIsMobile();
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const tabs = useRef(new Map<ReportCategory, HTMLButtonElement>());
  const [category, setCategory] = useState<ReportCategory>("research");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [activePath, setActivePath] = useState<string | null>(null);
  const [sheetSpace, setSheetSpace] = useState<number | null>(null);
  const onSheetBoundsChange = useCallback((bounds: PreviewSheetBounds | null) => {
    setSheetSpace(bounds ? Math.max(0, bounds.left - (scroller.current?.getBoundingClientRect().left ?? 0)) : null);
  }, []);
  const [load, setLoad] = useState<Load>(initial ? { state: "ready", data: initial } : { state: "loading" });
  const refresh = useCallback(async () => {
    setLoad((was) => (was.state === "ready" ? was : { state: "loading" }));
    const data = await readReports();
    setLoad(data ? { state: "ready", data } : { state: "failed" });
  }, []);
  useEffect(() => {
    if (initial) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- this page's initial read.
    void refresh();
  }, [initial, refresh]);

  const reports = load.state === "ready" ? load.data.reports : [];
  const selected = reports.find((report) => report.files.some((file) => file.path === activePath));
  const onOpenPathChange = useCallback((path: string | null) => {
    // Release before the preview trap restores focus, including on unmount.
    if (scroller.current) scroller.current.inert = path !== null;
    setActivePath(path);
  }, []);
  useEffect(() => {
    if (!selected) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reveal the host-owned selection, including fragment opens.
    setCategory(selected.category);
    if (selected.path !== activePath) setExpanded((old) => old.has(selected.id) ? old : new Set([...old, selected.id]));
  }, [selected, activePath]);

  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!activePath) { scrolled.current = null; return; }
    // Resizing the sheet can wrap tabs and earlier rows above this report.
    const scrollKey = JSON.stringify([activePath, sheetSpace]);
    if (!selected || category !== selected.category || scrolled.current === scrollKey) return;
    const frame = requestAnimationFrame(() => {
      rows.current.get(selected.id)?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
      scrolled.current = scrollKey;
    });
    return () => cancelAnimationFrame(frame);
  }, [activePath, selected, category, expanded, sheetSpace]);

  const groups = useMemo(() => load.state === "ready"
    ? groupReports(load.data.reports.filter((report) => report.category === category), load.data.names, t("dash.projectUnnamed")) : [], [load, category, t]);
  const toggle = (id: string) => setExpanded((old) => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const kindText = (kind: "html" | "md") => t(kind === "html" ? "fork.reports.kindHtml" : "fork.reports.kindMd");

  return <>
    <div ref={scroller} className="h-full overflow-y-auto bg-canvas" data-reports-page={load.state}
      style={!mobile && sheetSpace !== null ? { width: sheetSpace } : undefined}>
      <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-6 py-5 max-sm:px-3 max-sm:py-3">
        <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <ClientNavLink href="/" data-reports-back="" className={`flex items-center gap-1.5 ${control}`}>
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />{t("activity.back")}
          </ClientNavLink>
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-bold text-primary">{t("fork.reports.title")}</h1>
            <p className="text-[11.5px] text-muted max-sm:hidden">{t("fork.reports.subtitle")}</p>
          </div>
        </header>
        <div role="tablist" aria-label={t("fork.reports.title")} className="flex flex-wrap gap-2">
          {CATEGORIES.map((value, index) => <button key={value} ref={(node) => { if (node) tabs.current.set(value, node); else tabs.current.delete(value); }}
            type="button" role="tab" id={`reports-tab-${value}`} aria-controls="reports-panel" aria-selected={category === value} tabIndex={category === value ? 0 : -1}
            data-reports-tab={value} onClick={() => setCategory(value)}
            onKeyDown={(event) => {
              const next = event.key === "Home" ? 0 : event.key === "End" ? 2 : event.key === "ArrowRight" ? (index + 1) % 3 : event.key === "ArrowLeft" ? (index + 2) % 3 : -1;
              if (next < 0) return;
              event.preventDefault(); setCategory(CATEGORIES[next]!); tabs.current.get(CATEGORIES[next]!)?.focus();
            }} className={`${controlShape} ${category === value ? "border-accent bg-accent/10 text-primary" : "border-border bg-card text-secondary"}`}>
            {t(TAB_KEYS[value])}{load.state === "ready" ? <span className="ml-1.5 font-normal tabular-nums">{reports.filter((report) => report.category === value).length}</span> : null}
          </button>)}
        </div>
        <div role="tabpanel" id="reports-panel" aria-labelledby={`reports-tab-${category}`} className="flex flex-col gap-4">
          {load.state === "loading" ? <div className="py-10 text-center text-ui text-muted" role="status">{t("common.loadingCap")}</div>
            : load.state === "failed" ? <div className="flex flex-col items-center gap-3 py-10 text-center" role="alert" data-reports-failed="">
              <p className="text-ui text-secondary">{t("fork.reports.failed")}</p>
              <button type="button" onClick={() => void refresh()} data-reports-retry="" className={control}>{t("fork.reports.retry")}</button>
            </div> : groups.length === 0 ? <div className="mx-auto flex max-w-[440px] flex-col items-center gap-2 py-10 text-center" data-reports-empty={reports.length ? category : "all"}>
              <FileText className="h-6 w-6 text-muted" aria-hidden />
              <p className="text-ui font-semibold text-primary">{t(reports.length ? EMPTY_KEYS[category] : "fork.reports.empty")}</p>
              {!reports.length ? <p className="text-ui leading-relaxed text-secondary">{t("fork.reports.emptyHint")}</p> : null}
            </div> : groups.map((group, groupIndex) => <section key={group.project} data-reports-project={group.project} aria-labelledby={`reports-project-${groupIndex}`} className="flex flex-col gap-1.5">
              <h2 id={`reports-project-${groupIndex}`} className="px-1 text-label font-semibold text-secondary">{group.name} <span className="font-normal text-muted tabular-nums">· {group.reports.length}</span></h2>
              <ul className="divide-y divide-border overflow-hidden rounded-surface border border-border bg-card">
                {group.reports.map((report) => {
                  const reading = selected?.id === report.id;
                  const disclosureId = `report-files-${encodeURIComponent(report.id)}`;
                  return <li key={report.id} data-report-entry={report.id} data-report-selected={reading ? "true" : undefined}
                    className={reading ? "bg-accent/10 shadow-[inset_3px_0_0_var(--color-accent)]" : undefined}>
                    <button type="button" ref={(node) => { if (node) rows.current.set(report.id, node); else rows.current.delete(report.id); }}
                      data-report-row="" data-report-kind={report.kind} aria-current={reading ? "true" : undefined}
                      onClick={() => openArtifactPreview(report.path)}
                      className="flex min-h-11 w-full flex-col gap-0.5 px-3 py-2 text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40">
                      <span className="min-w-0 break-words text-ui font-semibold text-primary">{report.title}</span>
                      {reading ? <span data-report-reading="" className="text-label font-semibold text-accent">{t("fork.reports.reading")}</span> : null}
                      <span className={`text-[11px] ${reading ? "text-secondary" : "text-muted"}`}>{dateText(locale, report.modifiedMs)} · {kindText(report.kind)}</span>
                      <span className="break-all font-mono text-[10.5px] text-secondary">{report.file}</span>
                    </button>
                    {report.files.length > 1 ? <>
                      <button type="button" data-report-files-toggle="" aria-expanded={expanded.has(report.id)} aria-controls={disclosureId}
                        onClick={() => toggle(report.id)} className="mx-3 mb-2 min-h-11 text-ui font-semibold text-secondary underline decoration-border underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                        {t("fork.reports.files", { count: report.files.length })}
                      </button>
                      {expanded.has(report.id) ? <ul id={disclosureId} className="mx-3 mb-3 border-l border-border pl-2" data-report-files="">
                        {report.files.map((file) => <li key={file.file}><button type="button" data-report-file={file.file} aria-current={file.path === activePath ? "true" : undefined}
                          onClick={() => openArtifactPreview(file.path)}
                          className={`flex min-h-11 w-full flex-wrap items-center gap-x-2 rounded-control px-2 py-2 text-left text-ui hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${file.path === activePath ? "bg-accent/10 text-primary" : "text-secondary"}`}>
                          <span className="min-w-0 break-all">{file.file.slice("reports/".length)}</span>
                          <span className={`text-label ${file.path === activePath ? "text-secondary" : "text-muted"}`}>{kindText(file.kind)}</span>
                          {file.path === report.path ? <span className="text-label font-semibold">{t("fork.reports.main")}</span> : null}
                        </button></li>)}
                      </ul> : null}
                    </> : null}
                  </li>;
                })}
              </ul>
            </section>)}
          {load.state === "ready" && load.data.truncated ? <p data-reports-truncated="" className="text-ui text-muted">{t("fork.reports.truncated")}</p> : null}
        </div>
      </div>
    </div>
    <ArtifactPreviewHost mobile={mobile} onOpenPathChange={onOpenPathChange} onSheetBoundsChange={onSheetBoundsChange} />
  </>;
}

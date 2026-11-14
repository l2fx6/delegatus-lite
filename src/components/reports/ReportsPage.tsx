"use client";

import { ArrowLeft, FileText } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ClientNavLink } from "@/fork/addresses/clientNav";
import { useIsMobile } from "@/hooks/useIsMobile";
import { projectTitle } from "@/lib/displayNames";
import { useLocale, type Locale } from "@/lib/i18n";
import type { ReportEntry } from "@/lib/reports/listReports";

import { ArtifactPreviewHost } from "../preview/ArtifactPreviewHost";
import { openArtifactPreview } from "../preview/previewBus";

/*
 * `/reports`: every report the known projects keep in their top-level
 * `reports/` folder, grouped by project, newest first. A row opens in the
 * artifact preview the transcript links already use (HTML in its sandboxed
 * report frame, Markdown rendered); there is no viewer of its own here.
 */

export interface ReportsData {
  reports: ReportEntry[];
  truncated: boolean;
  names: Record<string, string>;
}

type Load = { state: "loading" } | { state: "failed" } | { state: "ready"; data: ReportsData };

async function readReports(): Promise<ReportsData | null> {
  try {
    const response = await fetch("/api/reports", { cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json() as Partial<ReportsData>;
    return Array.isArray(body.reports) ? { reports: body.reports, truncated: body.truncated === true, names: body.names ?? {} } : null;
  } catch {
    return null;
  }
}

export interface ReportGroup {
  project: string;
  name: string;
  reports: ReportEntry[];
}

/** Projects by their newest report, each project's reports newest first. */
export function groupReports(reports: readonly ReportEntry[], names: Record<string, string>, unnamed: string): ReportGroup[] {
  const groups = new Map<string, ReportEntry[]>();
  for (const report of [...reports].sort((a, b) => b.modifiedMs - a.modifiedMs)) {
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
  const [load, setLoad] = useState<Load>(initial ? { state: "ready", data: initial } : { state: "loading" });
  const refresh = useCallback(async () => {
    setLoad((was) => (was.state === "ready" ? was : { state: "loading" }));
    const data = await readReports();
    setLoad(data ? { state: "ready", data } : { state: "failed" });
  }, []);
  useEffect(() => {
    if (initial) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the one read on arrival; its answer is the page's content.
    void refresh();
  }, [initial, refresh]);
  const groups = useMemo(
    () => (load.state === "ready" ? groupReports(load.data.reports, load.data.names, t("dash.projectUnnamed")) : []),
    [load, t],
  );

  return (
    <div className="h-full overflow-y-auto bg-canvas" data-reports-page={load.state}>
      <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-6 py-5 max-sm:px-3 max-sm:py-3">
        <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <ClientNavLink
            href="/"
            data-reports-back=""
            className="flex h-8 items-center gap-1.5 rounded-control border border-border bg-card px-2.5 text-ui font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            {t("activity.back")}
          </ClientNavLink>
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-bold text-primary">{t("fork.reports.title")}</h1>
            <p className="text-[11.5px] text-muted max-sm:hidden">{t("fork.reports.subtitle")}</p>
          </div>
        </header>

        {load.state === "loading" ? (
          <div className="py-10 text-center text-ui text-muted" role="status">{t("common.loadingCap")}</div>
        ) : load.state === "failed" ? (
          <div className="flex flex-col items-center gap-3 py-10 text-center" role="alert" data-reports-failed="">
            <p className="text-ui text-secondary">{t("fork.reports.failed")}</p>
            <button
              type="button"
              onClick={() => void refresh()}
              data-reports-retry=""
              className="h-8 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11"
            >
              {t("fork.reports.retry")}
            </button>
          </div>
        ) : groups.length === 0 ? (
          <div className="mx-auto flex max-w-[440px] flex-col items-center gap-2 py-10 text-center" data-reports-empty="">
            <FileText className="h-6 w-6 text-muted" aria-hidden />
            <p className="text-ui font-semibold text-primary">{t("fork.reports.empty")}</p>
            <p className="text-ui leading-relaxed text-secondary">{t("fork.reports.emptyHint")}</p>
          </div>
        ) : (
          <>
            {groups.map((group) => (
              <section key={group.project} data-reports-project={group.project} aria-labelledby={`reports-${group.project}`} className="flex flex-col gap-1.5">
                <h2 id={`reports-${group.project}`} className="px-1 text-label font-semibold text-secondary">
                  {group.name} <span className="font-normal text-muted tabular-nums">· {group.reports.length}</span>
                </h2>
                <ul className="divide-y divide-border overflow-hidden rounded-surface border border-border bg-card">
                  {group.reports.map((report) => (
                    <li key={report.path}>
                      <button
                        type="button"
                        data-report-row=""
                        data-report-kind={report.kind}
                        onClick={() => openArtifactPreview(report.path)}
                        className="flex min-h-11 w-full flex-col gap-0.5 px-3 py-2 text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
                      >
                        <span className="min-w-0 break-words text-ui font-semibold text-primary">{report.title}</span>
                        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-label text-muted">
                          <span>{t(report.kind === "html" ? "fork.reports.kindHtml" : "fork.reports.kindMd")}</span>
                          <span aria-hidden>·</span>
                          <time dateTime={new Date(report.modifiedMs).toISOString()}>{dateText(locale, report.modifiedMs)}</time>
                          <span aria-hidden>·</span>
                          <span className="min-w-0 break-all">{report.file}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {load.data.truncated ? <p className="px-1 text-label text-muted" data-reports-truncated="">{t("fork.reports.truncated")}</p> : null}
          </>
        )}
      </div>
      <ArtifactPreviewHost mobile={mobile} />
    </div>
  );
}

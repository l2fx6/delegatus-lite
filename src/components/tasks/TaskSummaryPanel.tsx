"use client";

import { useLocale, type Locale, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { TaskNote, TaskSummary } from "@/lib/tasks/types";

/*
 * The task's «Summary» (the operator's variant 3 of 2026-10-26): a panel on
 * the well surface the card's details use, with the writer and time in its
 * head, a bold headline, two or three sentences and what is left. The last
 * stage of a finishing lane writes it, or the orchestrator through
 * update_task; nothing shows while nobody has written one.
 */

/** `14:05` today, `24 Sept, 14:05` on another day, in the browser's zone. */
function writtenAt(at: number, nowMs: number, locale: Locale): string {
  const sameDay = new Date(at).toDateString() === new Date(nowMs).toDateString();
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  return new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", options).format(new Date(at));
}

function writer(t: TFunction, summary: TaskSummary, pipelines: readonly Pipeline[]): string {
  const author = summary.author;
  if (author.kind === "stage") {
    const pipeline = pipelines.find((entry) => entry.id === author.pipelineId);
    /* The lite build has no stage names to draw on: the stage reads as its id. */
    return pipeline ? author.stageId : t("taskSummary.who.agent");
  }
  if (author.kind === "orchestrator") return t("taskSummary.who.seat");
  if (author.kind === "operator") return t("taskSummary.who.operator");
  return t("taskSummary.who.agent");
}

/** The agent note says less than a summary written after it: it hides until a newer note arrives. */
export function noteShownBesideSummary(note: TaskNote | undefined, summary: TaskSummary | undefined): TaskNote | undefined {
  if (!note || !summary) return note;
  return Date.parse(note.updatedAt) > Date.parse(summary.updatedAt) ? note : undefined;
}

export function TaskSummaryPanel({ summary, pipelines, nowMs, phone = false }: {
  summary?: TaskSummary;
  pipelines: readonly Pipeline[];
  nowMs: number;
  phone?: boolean;
}) {
  const { t, locale } = useLocale();
  if (!summary) return null;
  const at = Date.parse(summary.updatedAt);
  const time = writtenAt(at, nowMs, locale);
  const heading = t("taskSummary.heading");
  return (
    <section className={`task-summary${phone ? " phone" : ""}`} data-task-summary="" aria-label={heading}>
      <div className="task-summary-head">
        <h4 className="chronology-head">{heading}</h4>
        <span className="task-summary-by" data-task-summary-by="" title={summary.updatedAt}>{t("taskSummary.by", { who: writer(t, summary, pipelines), time })}</span>
      </div>
      <p className="task-summary-headline" data-task-summary-headline="">{summary.headline}</p>
      <p className="task-summary-text" data-task-summary-text="">{summary.text}</p>
      {summary.left ? (
        <p className="task-summary-left" data-task-summary-left="">
          <b>{t("taskSummary.left")}</b>{"\u00a0"}{summary.left}
        </p>
      ) : null}
    </section>
  );
}

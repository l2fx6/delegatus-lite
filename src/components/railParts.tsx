"use client";

import { User } from "lucide-react";
import type { ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

/* The pieces of a rail row and section label that the project rows and the
   agent rows draw alike: the focus ring, the mark columns, the short age. */

export const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/* A header control is an icon until the pointer is on it, so the first frame the eye meets is the filter. */
export const HEADER_SQUARE = `flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-canvas hover:text-primary ${FOCUS}`;
/* The columns at the right of a row's first line: who waits, who works, how old. */
export const SLOT_NEEDS = "flex w-8 shrink-0 items-center";
export const SLOT_LIVE = "flex w-6 shrink-0 items-center";
/* The age grows to its word: «19 год» is wider than 30 px in some fonts and broke over two lines. */
export const SLOT_AGE = "min-w-[30px] shrink-0 whitespace-nowrap text-right text-[10.5px] tabular-nums text-muted";

export type Translate = ReturnType<typeof useLocale>["t"];

/** An age short enough for a column: `31s`, `11m`, `3h`, `6d`. */
export function shortAge(smt: number, now: number, t: Translate): string {
  if (!Number.isFinite(smt) || smt <= 0) return "";
  const seconds = Math.max(0, now - smt);
  if (seconds < 90) return t("rail.ageSeconds", { n: Math.round(seconds) });
  if (seconds < 5_400) return t("rail.ageMinutes", { n: Math.round(seconds / 60) });
  if (seconds < 129_600) return t("rail.ageHours", { n: Math.round(seconds / 3_600) });
  return t("rail.ageDays", { n: Math.round(seconds / 86_400) });
}

/** How many wait on the operator: the person mark the board's Waiting cards carry, and a number. */
export function NeedsMark({ count }: { count: number }) {
  const { t } = useLocale();
  if (count <= 0) return null;
  return (
    <span data-rail-needs="" title={t("rail.rowNeedsYou", { count })} className="inline-flex h-[18px] shrink-0 items-center gap-[3px] rounded-full bg-warning-soft px-1 text-[10.5px] font-bold tabular-nums text-warning">
      <User className="h-2.5 w-2.5" strokeWidth={2.6} aria-hidden />
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** How many are working: the green dot of the board header's "N working", and a number. */
export function LiveMark({ count }: { count: number }) {
  const { t } = useLocale();
  if (count <= 0) return null;
  return (
    <span data-rail-live="" title={t("rail.rowWorking", { count })} className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold tabular-nums text-success">
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success motion-reduce:animate-none" />
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * The two marks of a row, each in a column of its own, so "waiting" and
 * "working" are read down the list. A column exists while some project carries
 * its mark. `own`: a project row gives its name the columns it does not use
 * itself; the marks stand at fixed distances from the row's right edge, so a
 * waiting mark keeps the working column to its right.
 */
export function MarkColumns({ needs, live, anyNeeds, anyLive, own = false }: { needs: number; live: number; anyNeeds: boolean; anyLive: boolean; own?: boolean }) {
  return (
    <>
      {anyNeeds && (!own || needs > 0) ? <span data-rail-slot="needs" className={SLOT_NEEDS}><NeedsMark count={needs} /></span> : null}
      {anyLive && (!own || needs > 0 || live > 0) ? <span data-rail-slot="live" className={SLOT_LIVE}><LiveMark count={live} /></span> : null}
    </>
  );
}

/* Every label in the list starts where a project's name starts: 11 px inside the list's own 8 px. */
export function SectionLabel({ children, count, icon, lead }: { children: ReactNode; count: number | null; icon?: ReactNode; lead?: ReactNode }) {
  return (
    <div data-rail-section="" className="flex h-6 items-center gap-1.5 px-[11px] text-[11px] font-bold text-muted">
      {lead}
      <span data-rail-label="" className={lead ? "min-w-0 truncate" : undefined}>{children}</span>
      {count === null ? null : <span data-rail-count="" className="font-semibold tabular-nums">{count}</span>}
      {icon}
    </div>
  );
}

import fs from "node:fs";
import path from "node:path";

import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";
import { timeTrackingDir } from "./settings";
import { validTicketKey } from "./tickets";

/*
 * What time tracking did (docs/design/time-tracking.md §6). A workday's plan
 * is fixed once and kept: each entry is sent at most once and records its
 * outcome the moment the ticket system answers, so a crash or a refusal
 * retries only what was never accepted and nothing is logged twice.
 *
 * Bindings remember which ticket a board task's work goes to, so a task that
 * runs for a week logs to one ticket, and the operator's correction sticks.
 */

export type EntryStatus = "pending" | "logged" | "failed";

export interface LedgerEntry {
  ticket: string;
  minutes: number;
  description: string;
  project: string;
  /** Why this ticket: the commit named it, its branch did, the board task's binding, the project's default. */
  via: "commit" | "branch" | "task" | "default" | "created";
  taskId?: string;
  status: EntryStatus;
  error?: string;
  logId?: string | null;
  loggedAt?: string;
}

export interface LedgerDay {
  plannedAt: string;
  /** Where the day's commits ended: its cutoff, or the moment it was closed early. */
  windowEnd?: string;
  commits: number;
  /** Commits no ticket covers, left out because ticket creation is off or failed. */
  untracked: number;
  entries: LedgerEntry[];
}

export type BindingSource = "text" | "matched" | "created" | "operator";

export interface TaskBinding {
  ticket: string;
  source: BindingSource;
  project: string;
  title: string;
  at: string;
}

export interface LedgerRun {
  at: string;
  outcome: "ok" | "partial" | "failed" | "skipped";
  /** A short machine word: "disabled", "no-token", "no-base-url", "unreachable"… */
  detail?: string;
  days: string[];
}

export interface Ledger {
  days: Record<string, LedgerDay>;
  bindings: Record<string, TaskBinding>;
  /** Tickets created for commits outside any board task, by `<repo>|<date>`. */
  repoTickets: Record<string, string>;
  /** Ticket prefix → the ticket system's project slug, learned from tickets that exist. */
  prefixSlugs: Record<string, string>;
  lastRun: LedgerRun | null;
}

export function ledgerFile(): string {
  return path.join(timeTrackingDir(), "ledger.json");
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function entryOf(value: unknown): LedgerEntry | null {
  const r = record(value);
  if (!r || !validTicketKey(r.ticket) || typeof r.minutes !== "number" || typeof r.description !== "string" || typeof r.project !== "string") return null;
  const status = r.status === "logged" || r.status === "failed" ? r.status : "pending";
  const via = ["commit", "branch", "task", "default", "created"].includes(r.via as string) ? r.via as LedgerEntry["via"] : "commit";
  return {
    ticket: r.ticket, minutes: r.minutes, description: r.description, project: r.project, via, status,
    ...(typeof r.taskId === "string" ? { taskId: r.taskId } : {}),
    ...(typeof r.error === "string" ? { error: r.error } : {}),
    ...(typeof r.logId === "string" ? { logId: r.logId } : {}),
    ...(typeof r.loggedAt === "string" ? { loggedAt: r.loggedAt } : {}),
  };
}

function strings(value: unknown, valid: (item: unknown) => boolean): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, item] of Object.entries(record(value) ?? {})) if (typeof item === "string" && valid(item)) out[key] = item;
  return out;
}

export function decodeLedger(raw: string | null): Ledger {
  const parsed = (() => { try { return record(JSON.parse(raw ?? "")); } catch { return null; } })();
  const ledger: Ledger = { days: Object.create(null), bindings: Object.create(null), repoTickets: Object.create(null), prefixSlugs: Object.create(null), lastRun: null };
  if (!parsed || parsed.schemaVersion !== 1) return ledger;
  for (const [date, value] of Object.entries(record(parsed.days) ?? {})) {
    const day = record(value);
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Array.isArray(day.entries)) continue;
    ledger.days[date] = {
      plannedAt: typeof day.plannedAt === "string" ? day.plannedAt : "",
      ...(typeof day.windowEnd === "string" ? { windowEnd: day.windowEnd } : {}),
      commits: typeof day.commits === "number" ? day.commits : 0,
      untracked: typeof day.untracked === "number" ? day.untracked : 0,
      entries: day.entries.map(entryOf).filter((entry): entry is LedgerEntry => !!entry),
    };
  }
  for (const [taskId, value] of Object.entries(record(parsed.bindings) ?? {})) {
    const b = record(value);
    if (!b || !validTicketKey(b.ticket) || !["text", "matched", "created", "operator"].includes(b.source as string)) continue;
    ledger.bindings[taskId] = { ticket: b.ticket, source: b.source as BindingSource, project: String(b.project ?? ""), title: String(b.title ?? ""), at: String(b.at ?? "") };
  }
  ledger.repoTickets = strings(parsed.repoTickets, validTicketKey);
  ledger.prefixSlugs = strings(parsed.prefixSlugs, item => typeof item === "string" && item.length > 0 && item.length <= 100);
  const run = record(parsed.lastRun);
  if (run && typeof run.at === "string" && ["ok", "partial", "failed", "skipped"].includes(run.outcome as string)) {
    ledger.lastRun = { at: run.at, outcome: run.outcome as LedgerRun["outcome"], ...(typeof run.detail === "string" ? { detail: run.detail } : {}), days: Array.isArray(run.days) ? run.days.filter((d): d is string => typeof d === "string") : [] };
  }
  return ledger;
}

export function readLedger(file = ledgerFile()): Ledger {
  try { return decodeLedger(fs.readFileSync(file, "utf8")); }
  catch { return decodeLedger(null); }
}

/** One read-modify-write under the file's lock. */
export function mutateLedger<T>(change: (ledger: Ledger) => T, file = ledgerFile()): T {
  return withFileTransactionSync(file, "time tracking ledger is busy", () => {
    const ledger = readLedger(file);
    const result = change(ledger);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeJsonDurably(file, { schemaVersion: 1, ...ledger });
    return result;
  });
}


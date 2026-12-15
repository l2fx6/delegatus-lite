import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { FileTransactionBusyError, withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { addDays, localDate, validRunAt, validWorkdays } from "./schedule";

/*
 * Time tracking's installation settings (docs/design/time-tracking.md §2): one
 * file in the state directory. Off until the operator turns it on. The ticket
 * system's address is the operator's to enter, so neither it nor any address
 * of a person is written into the code. The API token is a key
 * (`src/lib/keys`), never part of this file.
 */

export interface TimeTrackingSettings {
  enabled: boolean;
  /** Projects whose root lies under this folder are tracked. */
  projectsRoot: string;
  workdays: number[];
  runAt: string;
  hoursPerDay: number;
  /** The ticket system's origin, e.g. https://tracker.example.com; "" until set. */
  baseUrl: string;
  /** Create a ticket for work no ticket covers; off leaves that work untracked. */
  autoCreateTickets: boolean;
  /** Author addresses besides each repository's own user.email. */
  extraAuthorEmails: string[];
  /** Workdays up to and including this date are never logged. Set when tracking turns on. */
  closedThrough: string | null;
  changedAt: string | null;
}

export const DEFAULT_TIME_TRACKING: Omit<TimeTrackingSettings, "projectsRoot"> = {
  enabled: false,
  workdays: [1, 2, 3, 4, 5],
  runAt: "19:00",
  hoursPerDay: 7,
  baseUrl: "",
  autoCreateTickets: true,
  extraAuthorEmails: [],
  closedThrough: null,
  changedAt: null,
};

export function timeTrackingDir(): string {
  return statePath("time-tracking");
}

export function timeTrackingSettingsFile(): string {
  return path.join(timeTrackingDir(), "settings.json");
}

function defaultProjectsRoot(): string {
  return path.join(os.homedir(), "Projects");
}

export function validHoursPerDay(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 24 && Math.round(value * 4) === value * 4;
}

export function validBaseUrl(value: unknown): value is string {
  if (value === "") return true;
  if (typeof value !== "string" || value.length > 300) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
      && url.pathname.replace(/\/+$/, "") === "" && !url.search && !url.hash && !url.username;
  } catch {
    return false;
  }
}

export function validProjectsRoot(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && path.isAbsolute(value);
}

function validEmails(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 20 && value.every(item => typeof item === "string" && /^[^\s@]{1,128}@[^\s@]{1,253}$/.test(item));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** An absent or malformed file reads as off with the defaults; a malformed field reads as its default. */
export function readTimeTrackingSettings(file = timeTrackingSettingsFile()): TimeTrackingSettings {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).schemaVersion === 1) raw = parsed as Record<string, unknown>;
  } catch {
    // defaults
  }
  return {
    enabled: raw.enabled === true,
    projectsRoot: validProjectsRoot(raw.projectsRoot) ? raw.projectsRoot : defaultProjectsRoot(),
    workdays: validWorkdays(raw.workdays) ? [...raw.workdays].sort() : [...DEFAULT_TIME_TRACKING.workdays],
    runAt: validRunAt(raw.runAt) ? raw.runAt : DEFAULT_TIME_TRACKING.runAt,
    hoursPerDay: validHoursPerDay(raw.hoursPerDay) ? raw.hoursPerDay : DEFAULT_TIME_TRACKING.hoursPerDay,
    baseUrl: validBaseUrl(raw.baseUrl) ? raw.baseUrl.replace(/\/+$/, "") : "",
    autoCreateTickets: typeof raw.autoCreateTickets === "boolean" ? raw.autoCreateTickets : DEFAULT_TIME_TRACKING.autoCreateTickets,
    extraAuthorEmails: validEmails(raw.extraAuthorEmails) ? raw.extraAuthorEmails : [],
    closedThrough: typeof raw.closedThrough === "string" && DATE.test(raw.closedThrough) ? raw.closedThrough : null,
    changedAt: typeof raw.changedAt === "string" ? raw.changedAt : null,
  };
}

export type TimeTrackingSettingsChange = Partial<Omit<TimeTrackingSettings, "changedAt">>;

/** Whether every field present in the change is valid. */
export function validTimeTrackingChange(change: Record<string, unknown>): change is TimeTrackingSettingsChange {
  const known = new Set(["enabled", "projectsRoot", "workdays", "runAt", "hoursPerDay", "baseUrl", "autoCreateTickets", "extraAuthorEmails", "closedThrough"]);
  if (!Object.keys(change).length || Object.keys(change).some(key => !known.has(key))) return false;
  return (change.enabled === undefined || typeof change.enabled === "boolean")
    && (change.projectsRoot === undefined || validProjectsRoot(change.projectsRoot))
    && (change.workdays === undefined || validWorkdays(change.workdays))
    && (change.runAt === undefined || validRunAt(change.runAt))
    && (change.hoursPerDay === undefined || validHoursPerDay(change.hoursPerDay))
    && (change.baseUrl === undefined || validBaseUrl(change.baseUrl))
    && (change.autoCreateTickets === undefined || typeof change.autoCreateTickets === "boolean")
    && (change.extraAuthorEmails === undefined || validEmails(change.extraAuthorEmails))
    && (change.closedThrough === undefined || (typeof change.closedThrough === "string" && DATE.test(change.closedThrough)));
}

/**
 * The operator's write, under the file's lock. Every transition to enabled
 * closes everything before today, so it never logs days another
 * tool or the operator may already have logged. False when the write failed.
 */
export async function writeTimeTrackingSettings(change: TimeTrackingSettingsChange, now = new Date(), today?: string, file = timeTrackingSettingsFile()): Promise<TimeTrackingSettings | false> {
  try {
    return await withFileTransactionAsync(file, "time tracking settings are busy", () => {
      const current = readTimeTrackingSettings(file);
      const next: TimeTrackingSettings = { ...current, ...change, changedAt: now.toISOString() };
      if (next.enabled && !current.enabled) {
        const yesterday = addDays(today ?? localDate(now, null), -1);
        next.closedThrough = [current.closedThrough, next.closedThrough, yesterday].filter((value): value is string => !!value).sort().at(-1)!;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeJsonDurably(file, { schemaVersion: 1, ...next });
      return next;
    }, { waitMs: 2_000 });
  } catch (error) {
    logPersistenceFailure("settings-write", error);
    return false;
  }
}

/** The tracker's own advance: everything through `date` is closed. Never moves it back. */
export async function advanceClosedThrough(date: string, file = timeTrackingSettingsFile()): Promise<boolean> {
  try {
    return await withFileTransactionAsync(file, "time tracking settings are busy", () => {
      const current = readTimeTrackingSettings(file);
      if (current.closedThrough && current.closedThrough >= date) return true;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeJsonDurably(file, { schemaVersion: 1, ...current, closedThrough: date });
      return true;
    }, { waitMs: 2_000 });
  } catch (error) {
    logPersistenceFailure("settings-advance", error);
    return false;
  }
}

/** Never log exception messages, paths, submitted values or server bodies. */
export function logPersistenceFailure(operation: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const safeCodes = new Set(["EACCES", "EPERM", "ENOSPC", "EIO", "EROFS", "ENOENT", "ENOTDIR", "EISDIR", "EMFILE", "ENFILE"]);
  console.error(`[time-tracking] ${operation} failed`, { name: error instanceof FileTransactionBusyError ? "FileTransactionBusyError" : "Error", code: typeof code === "string" && safeCodes.has(code) ? code : "UNKNOWN" });
}

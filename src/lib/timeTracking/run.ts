import { bindTask, taskTitle, type BindableTask, type TicketMatcher } from "./bind";
import { type Ledger, type LedgerDay, type LedgerRun, type TaskBinding } from "./ledger";
import { planEntries, resolveCommit, type AttributedCommit, type TaskSession, type TrackedRepository } from "./plan";
import { addDays, dueWorkdays, localDate, previousWorkday, workdayWindow, type WorkSchedule } from "./schedule";
import type { TimeTrackingSettings } from "./settings";
import { TaskflowError, type TaskflowClient, type TicketInfo } from "./taskflowClient";
import { ticketCandidates, ticketPrefix } from "./tickets";

/*
 * One pass of time tracking (docs/design/time-tracking.md §3–§6): every
 * workday whose cutoff passed and that is not closed yet, oldest first. A
 * day's plan is made once and kept in the ledger; then each entry is sent.
 * A day closes when nothing of it is left to send. When the ticket system is
 * unreachable the pass stops, and the next one resumes from the same entry.
 */

export interface RunPorts {
  settings: () => TimeTrackingSettings;
  apiKey: () => string | null;
  client: (baseUrl: string, apiKey: string) => TaskflowClient;
  repositories: (settings: TimeTrackingSettings, window: { start: Date; end: Date }) => Promise<TrackedRepository[]>;
  sessions: () => Promise<TaskSession[]>;
  tasks: (ids: readonly string[]) => BindableTask[];
  /** The project's ticket-system slug the operator set, if any. */
  projectSlug: (project: string) => string | null;
  /** Ticket candidates from a repository's recent history, newest first. */
  historyKeys: (root: string) => Promise<string[]>;
  matcher: (project: string) => TicketMatcher | null;
  readLedger: () => Ledger;
  mutateLedger: <T>(change: (ledger: Ledger) => T) => T;
  advanceClosedThrough: (date: string) => boolean;
  now: () => Date;
  timeZone: () => string | null;
}

export interface RunResult extends LedgerRun {
  logged: number;
}

class Unreachable extends Error {}

function retryable(error: unknown): boolean {
  return error instanceof TaskflowError && (error.status === "unreachable" || error.status === 429 || error.status >= 500);
}

function errorText(error: unknown): string {
  return error instanceof TaskflowError ? `${error.status}: ${error.message}`.slice(0, 200) : "failed";
}

let inFlight: Promise<RunResult> | null = null;

/** One pass at a time: a second caller shares the pass already running. */
export function runTimeTracking(ports: RunPorts, options: { includeToday?: boolean } = {}): Promise<RunResult> {
  if (inFlight) return inFlight;
  inFlight = runOnce(ports, options).finally(() => { inFlight = null; });
  return inFlight;
}

async function runOnce(ports: RunPorts, options: { includeToday?: boolean }): Promise<RunResult> {
  const settings = ports.settings();
  const now = ports.now();
  const finish = (run: Omit<RunResult, "at">): RunResult => {
    const result = { at: now.toISOString(), ...run };
    const { logged: _logged, ...stored } = result;
    void _logged;
    ports.mutateLedger(ledger => { ledger.lastRun = stored; });
    return result;
  };
  if (!settings.enabled) return { at: now.toISOString(), outcome: "skipped", detail: "disabled", days: [], logged: 0 };
  if (!settings.baseUrl) return finish({ outcome: "skipped", detail: "no-base-url", days: [], logged: 0 });
  const apiKey = ports.apiKey();
  if (!apiKey) return finish({ outcome: "skipped", detail: "no-token", days: [], logged: 0 });

  const schedule: WorkSchedule = { workdays: settings.workdays, runAt: settings.runAt, timeZone: ports.timeZone() };
  const today = localDate(now, schedule.timeZone);
  const due = dueWorkdays(now, settings.closedThrough ?? addDays(today, -1), schedule, { includeToday: options.includeToday });
  /* Nothing due is most wakes: no write, so the last pass that did something stays shown. */
  if (!due.length) return { at: now.toISOString(), outcome: "ok", days: [], logged: 0 };

  const client = ports.client(settings.baseUrl, apiKey);
  const known = new Map<string, TicketInfo | null>();
  const ticket = async (key: string): Promise<TicketInfo | null> => {
    if (known.has(key)) return known.get(key)!;
    let info: TicketInfo | null;
    try { info = await client.getTicket(key); }
    catch (error) { if (retryable(error)) throw new Unreachable(); throw error; }
    known.set(key, info);
    if (info?.projectSlug) {
      const slug = info.projectSlug;
      if (ports.readLedger().prefixSlugs[ticketPrefix(key)] !== slug) ports.mutateLedger(ledger => { ledger.prefixSlugs[ticketPrefix(key)] = slug; });
    }
    return info;
  };
  const exists = async (key: string) => !!(await ticket(key));
  let sessions: TaskSession[] | null = null;

  const done: string[] = [];
  let logged = 0;
  try {
    for (const date of due) {
      let day = ports.readLedger().days[date];
      if (!day) {
        sessions ??= await ports.sessions();
        day = await planDay(date, settings, schedule, ports, client, sessions, ticket, exists);
        const planned = day;
        ports.mutateLedger(ledger => { ledger.days[date] ??= planned; });
        day = ports.readLedger().days[date];
      }
      const sent = await sendDay(date, day, client, ports);
      logged += sent.logged;
      if (sent.unreachable) return finish({ outcome: done.length || logged ? "partial" : "failed", detail: "unreachable", days: done, logged });
      ports.advanceClosedThrough(date);
      done.push(date);
    }
  } catch (error) {
    if (error instanceof Unreachable) return finish({ outcome: done.length || logged ? "partial" : "failed", detail: "unreachable", days: done, logged });
    return finish({ outcome: done.length ? "partial" : "failed", detail: error instanceof TaskflowError ? `api-${error.status}` : "error", days: done, logged });
  }
  return finish({ outcome: "ok", days: done, logged });
}

async function sendDay(date: string, day: LedgerDay, client: TaskflowClient, ports: RunPorts): Promise<{ logged: number; unreachable: boolean }> {
  let logged = 0;
  for (let index = 0; index < day.entries.length; index += 1) {
    const entry = day.entries[index];
    if (entry.status !== "pending") continue;
    try {
      const answer = await client.logTime(entry.ticket, { minutes: entry.minutes, description: entry.description, date });
      ports.mutateLedger(ledger => {
        const stored = ledger.days[date]?.entries[index];
        if (stored) Object.assign(stored, { status: "logged", logId: answer.id, loggedAt: answer.loggedAt ?? undefined, error: undefined });
      });
      logged += 1;
    } catch (error) {
      if (retryable(error)) return { logged, unreachable: true };
      ports.mutateLedger(ledger => {
        const stored = ledger.days[date]?.entries[index];
        if (stored) Object.assign(stored, { status: "failed", error: errorText(error) });
      });
    }
  }
  return { logged, unreachable: false };
}

async function planDay(
  date: string, settings: TimeTrackingSettings, schedule: WorkSchedule, ports: RunPorts, client: TaskflowClient,
  sessions: readonly TaskSession[], ticket: (key: string) => Promise<TicketInfo | null>, exists: (key: string) => Promise<boolean>,
): Promise<LedgerDay> {
  const repositories = await ports.repositories(settings, dayWindow(date, schedule, ports.readLedger(), ports.now()));
  const slugs = new Map<string, string | null>();
  /* The ticket-system project a repository's work belongs to: the operator's
     choice, else the project of a ticket its recent history names. */
  const slugFor = async (repository: TrackedRepository): Promise<string | null> => {
    if (slugs.has(repository.scan.root)) return slugs.get(repository.scan.root)!;
    let slug = ports.projectSlug(repository.project);
    if (!slug) {
      const prefixes = ports.readLedger().prefixSlugs;
      for (const key of (await ports.historyKeys(repository.scan.root)).slice(0, 40)) {
        if (prefixes[ticketPrefix(key)]) { slug = prefixes[ticketPrefix(key)]; break; }
      }
      if (!slug) for (const key of (await ports.historyKeys(repository.scan.root)).slice(0, 5)) {
        const info = await ticket(key);
        if (info?.projectSlug) { slug = info.projectSlug; break; }
      }
    }
    slugs.set(repository.scan.root, slug);
    return slug;
  };
  const openTickets = new Map<string, Promise<TicketInfo[]>>();
  const ticketsOf = (slug: string) => {
    if (!openTickets.has(slug)) openTickets.set(slug, client.listTickets(slug));
    return openTickets.get(slug)!;
  };

  const attributed: AttributedCommit[] = [];
  const pendingTasks = new Map<string, { repository: TrackedRepository; commits: AttributedCommit[] }>();
  const pendingRepos = new Map<string, { repository: TrackedRepository; commits: AttributedCommit[] }>();
  for (const repository of repositories) {
    for (const commit of repository.scan.commits) {
      const target = await resolveCommit(commit, repository, sessions, { exists });
      const item: AttributedCommit = { commit, project: repository.project, ticket: null, via: "commit" };
      attributed.push(item);
      if (target.kind === "ticket") { item.ticket = target.ticket; item.via = target.via; continue; }
      if (target.kind === "task") {
        item.taskId = target.taskId;
        const group = pendingTasks.get(target.taskId) ?? { repository, commits: [] };
        group.commits.push(item);
        pendingTasks.set(target.taskId, group);
        continue;
      }
      const group = pendingRepos.get(repository.scan.root) ?? { repository, commits: [] };
      group.commits.push(item);
      pendingRepos.set(repository.scan.root, group);
    }
  }

  const tasks = new Map(ports.tasks([...pendingTasks.keys()]).map(task => [task.id, task]));
  for (const [taskId, group] of pendingTasks) {
    const task = tasks.get(taskId);
    let binding: TaskBinding | null = ports.readLedger().bindings[taskId] ?? null;
    if (!binding && task) {
      const slug = await slugFor(group.repository);
      binding = await bindTask(task, {
        exists,
        openTickets: async () => slug ? ticketsOf(slug) : null,
        match: ports.matcher(group.repository.project),
        create: settings.autoCreateTickets && slug ? (title, description, sprintId) => client.createTicket({ projectSlug: slug, title, description, sprintId }) : null,
        defaultTicket: group.repository.defaultTicket,
        now: () => ports.now().toISOString(),
      });
      if (binding) { const kept = binding; ports.mutateLedger(ledger => { ledger.bindings[taskId] ??= kept; }); }
    }
    const label = task ? taskTitle(task.text) : undefined;
    for (const item of group.commits) {
      if (binding) { item.ticket = binding.ticket; item.via = binding.source === "created" ? "created" : "task"; }
      else if (group.repository.defaultTicket) { item.ticket = group.repository.defaultTicket; item.via = "default"; }
      if (label) item.label = label;
    }
  }

  for (const [root, group] of pendingRepos) {
    if (!settings.autoCreateTickets) continue;
    const memo = `${root}|${date}`;
    let key = ports.readLedger().repoTickets[memo] ?? null;
    if (!key) {
      const slug = await slugFor(group.repository);
      if (!slug) continue;
      const subjects = group.commits.map(item => `- ${item.commit.subject}`);
      const name = root.split("/").filter(Boolean).at(-1) ?? "";
      const title = `${group.commits[0].commit.subject}`.slice(0, 200) || `${name} work ${date}`;
      const sprint = (await ticketsOf(slug).catch(() => [])).find(info => info.sprint?.status === "ACTIVE")?.sprint?.id;
      key = await client.createTicket({ projectSlug: slug, title, description: [`Work in ${name} on ${date}.`, subjects.join("\n"), "Created by Delegatus time tracking."].join("\n\n"), sprintId: sprint });
      const created = key;
      ports.mutateLedger(ledger => { ledger.repoTickets[memo] ??= created; });
    }
    for (const item of group.commits) { item.ticket = key; item.via = "created"; }
  }

  const { entries, untracked } = planEntries(attributed, settings.hoursPerDay);
  const window = dayWindow(date, schedule, ports.readLedger(), ports.now());
  return { plannedAt: ports.now().toISOString(), windowEnd: window.end.toISOString(), commits: attributed.length, untracked, entries };
}

/**
 * The commits a day's plan reads. A day closed before its cutoff ("log now")
 * ends where its plan was made, and the next workday starts there, so the
 * commits between that moment and the cutoff count toward the next workday.
 */
export function dayWindow(date: string, schedule: WorkSchedule, ledger: Ledger, now: Date): { start: Date; end: Date } {
  const window = workdayWindow(date, schedule);
  const previous = previousWorkday(date, schedule);
  const previousEnd = previous ? ledger.days[previous]?.windowEnd : undefined;
  const start = previousEnd && Date.parse(previousEnd) < window.start.getTime() ? new Date(previousEnd) : window.start;
  const end = now.getTime() < window.end.getTime() ? now : window.end;
  return { start, end };
}

/** Ticket keys a repository's recent subjects and branches name, newest first, without repeats. */
export function keysFromHistory(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) for (const key of ticketCandidates(line)) if (!out.includes(key)) out.push(key);
  return out;
}

import path from "node:path";

import { allocateHours } from "./allocate";
import type { LedgerEntry } from "./ledger";
import type { RepositoryScan, ScannedCommit } from "./gitScan";
import { ticketCandidates } from "./tickets";

/*
 * Which ticket each commit's time goes to (docs/design/time-tracking.md §5).
 * In order, the first that answers wins:
 *   1. a ticket the commit subject names;
 *   2. a ticket the branch it was made on names;
 *   3. the board task whose agent made it (a session working in that
 *      repository at that moment), through the task's binding;
 *   4. the project's default ticket;
 *   5. a ticket created for the work, when the operator allows it.
 * There is no guessing beyond that: work nothing covers is left untracked.
 */

export interface TrackedRepository {
  scan: RepositoryScan;
  project: string;
  defaultTicket: string | null;
}

/** One agent conversation of a board task, as the scanner saw it. */
export interface TaskSession {
  taskId: string;
  project: string;
  cwd: string;
  /** The repository its cwd belongs to; null when the checkout is gone. */
  commonDir: string | null;
  startAt: number;
  endAt: number;
}

export type CommitTarget =
  | { kind: "ticket"; ticket: string; via: "commit" | "branch" | "default" }
  | { kind: "task"; taskId: string }
  | { kind: "repo" };

export interface ResolvePorts {
  /** Whether a ticket exists; the run caches it. */
  exists: (key: string) => Promise<boolean>;
}

/** Sessions may begin a little after the work they commit and end a little before their last commit lands. */
export const SESSION_SLACK_SECONDS = 15 * 60;

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The board task whose session made the commit, or null. */
export function taskForCommit(commit: ScannedCommit, repository: TrackedRepository, sessions: readonly TaskSession[]): string | null {
  const own = sessions.filter(session => session.commonDir ? session.commonDir === repository.scan.commonDir : session.project === repository.project);
  if (!own.length) return null;
  const worktree = commit.branch ? repository.scan.worktrees.get(commit.branch) : undefined;
  /* A branch checked out in an agent's own worktree names that agent outright. */
  if (worktree && worktree !== repository.scan.root) {
    const there = own.filter(session => inside(session.cwd, worktree));
    if (there.length) return there.reduce((best, session) => Math.abs(session.endAt - commit.at) < Math.abs(best.endAt - commit.at) ? session : best).taskId;
  }
  const live = own.filter(session => session.startAt - SESSION_SLACK_SECONDS <= commit.at && commit.at <= session.endAt + SESSION_SLACK_SECONDS);
  if (!live.length) return null;
  /* Several agents in one checkout: the one that started last before the commit. */
  const before = live.filter(session => session.startAt <= commit.at);
  const pick = (before.length ? before : live).reduce((best, session) => session.startAt > best.startAt ? session : best);
  return pick.taskId;
}

export async function resolveCommit(commit: ScannedCommit, repository: TrackedRepository, sessions: readonly TaskSession[], ports: ResolvePorts): Promise<CommitTarget> {
  for (const key of ticketCandidates(commit.subject)) if (await ports.exists(key)) return { kind: "ticket", ticket: key, via: "commit" };
  for (const key of ticketCandidates(commit.branch)) if (await ports.exists(key)) return { kind: "ticket", ticket: key, via: "branch" };
  const taskId = taskForCommit(commit, repository, sessions);
  if (taskId) return { kind: "task", taskId };
  if (repository.defaultTicket) return { kind: "ticket", ticket: repository.defaultTicket, via: "default" };
  return { kind: "repo" };
}

/** A commit with its final ticket, or none when nothing covers it. */
export interface AttributedCommit {
  commit: ScannedCommit;
  project: string;
  ticket: string | null;
  via: LedgerEntry["via"];
  taskId?: string;
  /** The board task's title, when the time came through one. */
  label?: string;
}

/**
 * The day's entries: the budget split by commits per ticket. The description
 * is the board task's title or the first commit subject for the ticket.
 */
export function planEntries(commits: readonly AttributedCommit[], budgetHours: number): { entries: LedgerEntry[]; untracked: number } {
  const weights = new Map<string, number>();
  const first = new Map<string, AttributedCommit>();
  let untracked = 0;
  for (const item of commits) {
    if (!item.ticket) { untracked += 1; continue; }
    weights.set(item.ticket, (weights.get(item.ticket) ?? 0) + 1);
    if (!first.has(item.ticket)) first.set(item.ticket, item);
  }
  const hours = allocateHours(weights, budgetHours);
  const entries: LedgerEntry[] = [...hours.entries()].sort((a, b) => b[1] - a[1]).map(([ticket, h]) => {
    const item = first.get(ticket)!;
    return {
      ticket, minutes: Math.round(h * 60), project: item.project, via: item.via, status: "pending",
      description: (item.label ?? item.commit.subject).split("\n")[0].slice(0, 200),
      ...(item.taskId ? { taskId: item.taskId } : {}),
    };
  });
  return { entries, untracked };
}

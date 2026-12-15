import fs from "node:fs";
import path from "node:path";

import { readApiKey } from "@/lib/keys/reading";
import { realExec } from "@/lib/proc/exec";
import { canonicalProject } from "@/lib/projects/aliases";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { projectTimeTargets, trackTimeSetting } from "@/lib/projects/settings";
import { operatorTimeZone } from "@/lib/operator/settings";
import { projectForCwd } from "@/lib/scanner/describe";
import { knownProjectRoots } from "@/lib/scanner/projectDirectories";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import type { BindableTask, TicketMatcher } from "./bind";
import { MATCH_SCHEMA, matchPrompt } from "./bind";
import { repositoryCommonDir, scanRepository } from "./gitScan";
import { mutateLedger, readLedger } from "./ledger";
import type { TaskSession, TrackedRepository } from "./plan";
import { keysFromHistory, type RunPorts } from "./run";
import { advanceClosedThrough, readTimeTrackingSettings, type TimeTrackingSettings } from "./settings";
import { taskflowClient } from "./taskflowClient";
import { validTicketKey } from "./tickets";

/*
 * The production side of a pass (docs/design/time-tracking.md §4): which
 * repositories count, which agent sessions belong to which board task, and
 * the small model that matches a task to an open ticket.
 */

/** Sessions older than this cannot have made a commit in any window still open. */
const SESSION_HORIZON_SECONDS = 40 * 24 * 60 * 60;
const MATCH_MODEL = "claude-haiku-5-5";

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Project roots under the folder: Delegatus's projects, then any repository directly inside it. */
export function candidateRoots(projectsRoot: string): string[] {
  const roots = new Set<string>();
  const add = (root: string | undefined | null) => { if (root && inside(root, projectsRoot) && root !== projectsRoot) roots.add(path.resolve(root)); };
  for (const root of knownProjectRoots(400)) add(root);
  for (const row of projectCurationSnapshot().manualProjects) add(row.root);
  for (const row of lastScannedProjectCatalog() ?? []) add(row.projectRoot);
  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(projectsRoot, entry.name, ".git"))) add(path.join(projectsRoot, entry.name));
    }
  } catch {
    // the folder may be gone; Delegatus's own roots still count
  }
  return [...roots].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

async function repositories(settings: TimeTrackingSettings, window: { start: Date; end: Date }): Promise<TrackedRepository[]> {
  const byCommonDir = new Map<string, TrackedRepository>();
  for (const root of candidateRoots(settings.projectsRoot)) {
    const project = canonicalProject(projectForCwd(root) ?? "");
    if (!project || !trackTimeSetting(project).enabled) continue;
    const commonDir = await repositoryCommonDir(root);
    /* The shortest root of a repository is its main checkout; its worktrees add nothing a scan of `--all` misses. */
    if (!commonDir || byCommonDir.has(commonDir)) continue;
    const scan = await scanRepository(root, window, settings.extraAuthorEmails);
    if (!scan) continue;
    byCommonDir.set(commonDir, { scan, project, defaultTicket: projectTimeTargets(project).defaultTicket });
  }
  return [...byCommonDir.values()];
}

async function sessions(): Promise<TaskSession[]> {
  const [{ loadTasksForList }, { listFiles }] = await Promise.all([import("@/lib/tasks/store"), import("@/lib/scanner")]);
  const files = new Map((await listFiles()).map(file => [file.path, file]));
  const horizon = Date.now() / 1000 - SESSION_HORIZON_SECONDS;
  const commonDirs = new Map<string, Promise<string | null>>();
  const out: TaskSession[] = [];
  for (const task of loadTasksForList()) {
    for (const assignment of task.assignments) {
      const file = assignment.path ? files.get(assignment.path) : undefined;
      if (!file?.cwd || file.mtime < horizon) continue;
      if (!commonDirs.has(file.cwd)) commonDirs.set(file.cwd, repositoryCommonDir(file.cwd).catch(() => null));
      const started = file.sessionStartedAt ? Date.parse(file.sessionStartedAt) / 1000 : Date.parse(assignment.at ?? "") / 1000;
      out.push({
        taskId: task.id, project: canonicalProject(task.project), cwd: file.cwd, commonDir: await commonDirs.get(file.cwd)!,
        startAt: Number.isFinite(started) ? started : file.mtime, endAt: file.mtime,
      });
    }
  }
  return out;
}

async function tasks(ids: readonly string[]): Promise<BindableTask[]> {
  const { loadTasksByIds } = await import("@/lib/tasks/store");
  return loadTasksByIds(new Set(ids)).map(task => ({ id: task.id, key: task.key, text: task.text, details: task.details, project: canonicalProject(task.project) }));
}

async function historyKeys(root: string): Promise<string[]> {
  const out = await realExec("git", ["log", "--all", "--source", "-n", "400", "--format=%s %S"], root, { LC_ALL: "C" }, { timeoutMs: 30_000 });
  return out.code === 0 ? keysFromHistory(out.stdout.split("\n")) : [];
}

function matcher(project: string): TicketMatcher {
  return async (task, tickets) => {
    const { prepareJsonCaller } = await import("@/lib/memory/profileModel");
    const call = await prepareJsonCaller(project, { model: MATCH_MODEL });
    const answer = await call({ prompt: matchPrompt(task, tickets), schema: MATCH_SCHEMA, maxTokens: 200, deadlineMs: 60_000 });
    const picked = (answer.answer as { ticket?: unknown }).ticket;
    return validTicketKey(picked) ? picked : null;
  };
}

/** Task ids are resolved synchronously by the pass, so the store is read up front. */
export async function productionRunPorts(): Promise<RunPorts> {
  const taskCache = new Map<string, BindableTask>();
  return {
    settings: () => readTimeTrackingSettings(),
    apiKey: () => readApiKey("taskflow").value,
    client: (baseUrl, apiKey) => taskflowClient(baseUrl, apiKey),
    repositories,
    sessions: async () => {
      const found = await sessions();
      for (const task of await tasks([...new Set(found.map(session => session.taskId))])) taskCache.set(task.id, task);
      return found;
    },
    tasks: ids => ids.map(id => taskCache.get(id)).filter((task): task is BindableTask => !!task),
    projectSlug: project => projectTimeTargets(project).ticketProject,
    historyKeys,
    matcher,
    readLedger: () => readLedger(),
    mutateLedger: change => mutateLedger(change),
    advanceClosedThrough: date => advanceClosedThrough(date),
    now: () => new Date(),
    timeZone: () => operatorTimeZone(),
  };
}

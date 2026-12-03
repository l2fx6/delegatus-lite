/**
 * Task keys (docs/design/task-keys.md): a short, stable, install-unique name
 * for every task, `<PREFIX>-<n>`, like `DLG-12`. The prefix is bound to one
 * project for good; `n` counts that project's tasks in creation order and is
 * never reused. Both live in one migration marker per project,
 * `taskKey:<project>` → `{"prefix":"DLG","last":33}`, which older releases
 * carry through every write as an opaque marker.
 *
 * The store calls {@link assignTaskKeys} inside its serialized commit; only
 * {@link taskKeyProjectName} reads settings.
 */
import { isOpaqueProjectKey, projectDisplayName } from "@/lib/displayNames";
import { githubRepositoryOfRemote } from "@/lib/projects/githubRemote";
import { projectAliasSnapshot, recordedProjectRemote } from "@/lib/projects/aliases";
import type { BoardTask } from "./types";

/** A stored key: 2–5 capital ASCII letters, a dash, a positive number. */
const STORED_KEY = /^[A-Z]{2,5}-[1-9]\d{0,6}$/;
/** What a person or an agent may type: any case, padding, leading zeros. */
const INPUT_KEY = /^\s*([A-Za-z]{2,5})-0*([1-9]\d{0,6})\s*$/;
export const TASK_KEY_MARKER_PREFIX = "taskKey:";
const FALLBACK_PREFIX = "TSK";

export function isStoredTaskKey(value: unknown): value is string {
  return typeof value === "string" && STORED_KEY.test(value);
}

/** The normalized key a typed value names, or null: `dlg-012` reads `DLG-12`.
    Task ids (UUIDs, `telegram-task:<hex>`) never match. */
export function parseTaskKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = INPUT_KEY.exec(value);
  return match ? `${match[1]!.toUpperCase()}-${Number(match[2])}` : null;
}

function keyNumber(key: string): number { return Number(key.slice(key.indexOf("-") + 1)); }
function keyPrefix(key: string): string { return key.slice(0, key.indexOf("-")); }

/** ASCII words of a name, split on non-letters and at camelCase boundaries. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z]+/)
    .filter(Boolean)
    .map(word => word.toUpperCase());
}

const VOWELS = new Set(["A", "E", "I", "O", "U"]);

/** The prefix a name gives before uniqueness: three initials for three or
    more words; otherwise the first letter and the next consonants of word 1,
    then word 2's initial, then word 1's remaining letters, up to three. */
export function basePrefix(name: string | null | undefined): string {
  const words = nameWords(name ?? "");
  if (!words.length) return FALLBACK_PREFIX;
  if (words.length >= 3) return words.slice(0, 3).map(word => word[0]).join("");
  const first = words[0]!;
  const used = new Set<number>([0]);
  let prefix = first[0]!;
  for (let i = 1; i < first.length && prefix.length < 3; i++) {
    if (!VOWELS.has(first[i]!)) { prefix += first[i]; used.add(i); }
  }
  if (prefix.length < 3 && words[1]) prefix += words[1][0];
  for (let i = 1; i < first.length && prefix.length < 3; i++) if (!used.has(i)) prefix += first[i];
  return prefix.length >= 2 ? prefix : FALLBACK_PREFIX;
}

/** The first free prefix for a name: the base; else the base plus each further
    letter of the name; else the base plus A…Z; else two more letters. */
export function prefixFor(name: string | null | undefined, taken: ReadonlySet<string>): string {
  const base = basePrefix(name);
  if (!taken.has(base)) return base;
  const letters = nameWords(name ?? "").join("");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const letter of letters + alphabet) if (!taken.has(base + letter)) return base + letter;
  const stem = base.slice(0, 3);
  for (const a of alphabet) for (const b of alphabet) if (!taken.has(stem + a + b)) return stem + a + b;
  throw new Error("no free task key prefix");
}

export interface TaskKeyMarker { prefix: string; last: number }

export function readTaskKeyMarker(value: string | undefined): TaskKeyMarker | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as Partial<TaskKeyMarker>;
    return typeof parsed.prefix === "string" && /^[A-Z]{2,5}$/.test(parsed.prefix)
      && Number.isSafeInteger(parsed.last) && parsed.last! >= 0 ? { prefix: parsed.prefix, last: parsed.last! } : null;
  } catch { return null; }
}

type KeyedRow = Pick<BoardTask, "id" | "project" | "createdAt" | "key">;

const byCreation = (a: KeyedRow, b: KeyedRow) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** Valid stored keys by task id, a duplicate kept only by its oldest holder. */
export function trustedTaskKeys(tasks: readonly KeyedRow[]): Map<string, string> {
  const holder = new Map<string, KeyedRow>();
  for (const task of tasks) {
    if (!isStoredTaskKey(task.key)) continue;
    const held = holder.get(task.key);
    if (!held || byCreation(task, held) < 0) holder.set(task.key, task);
  }
  return new Map([...holder].map(([key, task]) => [task.id, key]));
}

/** Whether a write would change any key: a row without a trusted key. */
export function taskKeysNeeded(tasks: readonly KeyedRow[]): boolean {
  const trusted = trustedTaskKeys(tasks);
  return tasks.some(task => trusted.get(task.id) !== task.key || task.key === undefined);
}

/**
 * Give every row its key inside one serialized commit and return the markers
 * to persist. An existing row keeps the key the committed baseline holds,
 * whatever the draft did to it; a new id always gets a fresh key; rows with no
 * trusted key are numbered per project by `createdAt`, then id. A marker never
 * moves backwards: its floor is the committed marker and every key in sight.
 */
export function assignTaskKeys(
  tasks: BoardTask[],
  baseline: { tasks: readonly KeyedRow[]; migrations: Readonly<Record<string, string>> },
  migrations: Readonly<Record<string, string>>,
  nameOf: (project: string) => string | null,
): Record<string, string> {
  const kept = trustedTaskKeys(baseline.tasks);
  const markers = new Map<string, TaskKeyMarker>();
  const mergeMarker = (name: string, value: string | undefined) => {
    const marker = readTaskKeyMarker(value);
    if (!marker) return;
    const held = markers.get(name);
    if (!held || held.last < marker.last) markers.set(name, held ? { prefix: held.prefix, last: marker.last } : marker);
  };
  for (const source of [baseline.migrations, migrations]) {
    for (const [name, value] of Object.entries(source)) if (name.startsWith(TASK_KEY_MARKER_PREFIX)) mergeMarker(name, value);
  }
  const lastByPrefix = new Map<string, number>();
  const seen = (key: string) => lastByPrefix.set(keyPrefix(key), Math.max(lastByPrefix.get(keyPrefix(key)) ?? 0, keyNumber(key)));
  for (const key of kept.values()) seen(key);
  const keyless: BoardTask[] = [];
  /* A project whose marker was lost keeps the prefix its own keys carry. */
  const heldPrefix = new Map<string, string>();
  for (const task of tasks) {
    const key = kept.get(task.id);
    if (key) { task.key = key; if (!heldPrefix.has(task.project)) heldPrefix.set(task.project, keyPrefix(key)); }
    else { delete task.key; keyless.push(task); }
  }
  const touched = new Set<string>();
  if (keyless.length) {
    const taken = new Set([...[...markers.values()].map(marker => marker.prefix), ...lastByPrefix.keys()]);
    const groups = new Map<string, BoardTask[]>();
    for (const task of keyless.sort(byCreation)) {
      const group = groups.get(task.project);
      if (group) group.push(task); else groups.set(task.project, [task]);
    }
    for (const [project, group] of groups) {
      const name = TASK_KEY_MARKER_PREFIX + project;
      let marker = markers.get(name);
      if (!marker) {
        const held = heldPrefix.get(project);
        const prefix = held && ![...markers.values()].some(other => other.prefix === held) ? held : prefixFor(nameOf(project), taken);
        taken.add(prefix);
        marker = { prefix, last: 0 };
      }
      let last = Math.max(marker.last, lastByPrefix.get(marker.prefix) ?? 0);
      for (const task of group) {
        // Never write a value the reader cannot accept, or wrap a counter.
        if (last >= 9_999_999) throw new Error("task key sequence exhausted");
        task.key = `${marker.prefix}-${++last}`;
      }
      markers.set(name, { prefix: marker.prefix, last });
      lastByPrefix.set(marker.prefix, last);
      touched.add(name);
    }
  }
  const next: Record<string, string> = { ...migrations };
  for (const [name, marker] of markers) {
    const floor = Math.max(marker.last, lastByPrefix.get(marker.prefix) ?? 0);
    const value = JSON.stringify({ prefix: marker.prefix, last: floor });
    if (touched.has(name) || next[name] !== value) next[name] = value;
  }
  return next;
}

/** The task a key names: the oldest holder of an exact, normalized key. */
export function taskIdForKey(tasks: readonly KeyedRow[], key: string): string | null {
  const normalized = parseTaskKey(key);
  if (!normalized) return null;
  let best: KeyedRow | null = null;
  for (const task of tasks) if (task.key === normalized && (!best || byCreation(task, best) < 0)) best = task;
  return best?.id ?? null;
}

/** The name a project's prefix is derived from, read once at its first
    allocation: the GitHub repository name; else the alias display name; else
    the readable project key. An opaque key or an unresolved project has none. */
export function taskKeyProjectName(project: string): string | null {
  try {
    const repository = githubRepositoryOfRemote(recordedProjectRemote(project))?.split("/")[1]?.trim();
    if (repository) return repository;
  } catch { /* An unreadable remote record names nothing. */ }
  try {
    const display = projectAliasSnapshot().displayNames[project]?.trim();
    if (display && !isOpaqueProjectKey(display)) return display;
  } catch { /* An unreadable alias record names nothing. */ }
  if (!project || project === "project_unresolved" || isOpaqueProjectKey(project)) return null;
  return projectDisplayName(project);
}

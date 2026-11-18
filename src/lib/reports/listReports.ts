import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";

import { openAdmitted, realAllowedRoots } from "@/lib/artifact/localFile";
import { projectInfoFromCwd } from "@/lib/scanner/describe";

/** One logical report, with safe copies resolved before response caps. */
export type ReportCategory = "research" | "task" | "other";
export interface ReportFile {
  path: string;
  file: string;
  kind: "html" | "md";
  modifiedMs: number;
}
export interface ReportEntry extends ReportFile {
  id: string;
  project: string;
  category: ReportCategory;
  title: string;
  /** Primary first, then companions in primary-preference order. */
  files: ReportFile[];
}

export interface ReportLimits {
  perProject: number;
  total: number;
  /** Directory entries read per folder, so a huge folder cannot hold the request. */
  perDirectory: number;
  /** Bytes read from a file to find its title. */
  titleBytes: number;
}

export const REPORT_LIMITS: ReportLimits = { perProject: 100, total: 400, perDirectory: 400, titleBytes: 32 * 1024 };

export interface ReportList {
  reports: ReportEntry[];
  /** A cap stopped the listing early; some reports are not shown. */
  truncated: boolean;
}

export interface ReportRoot {
  project: string;
  /** A real path (links already resolved). */
  root: string;
  /** Server-derived provenance; unknown roots do not win main preference. */
  isMainCheckout?: boolean;
}

const REPORTS_DIR = "reports";
const TITLE_MAX = 140;

function kindOf(name: string): "html" | "md" | null {
  if (/\.html?$/i.test(name)) return "html";
  if (/\.md$/i.test(name)) return "md";
  return null;
}

function skipped(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => safeCodePoint(parseInt(code, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function clean(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
}

/** The text of the first `<title>` in an HTML head, or null. */
export function htmlTitle(source: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(source);
  const title = match ? clean(decodeEntities(match[1]!.replace(/<[^>]*>/g, ""))) : "";
  return title || null;
}

/** The first Markdown heading outside a code fence, or null. */
export function markdownTitle(source: string): string | null {
  let fence: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      const mark = opening[1]![0]!;
      if (fence === null) fence = mark;
      else if (fence === mark) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    const title = heading ? clean(heading[1]!.replace(/[*_`]/g, "")) : "";
    if (title) return title;
  }
  return null;
}

function stem(name: string): string {
  return name.replace(/\.(?:html?|md)$/i, "");
}

interface Candidate extends ReportFile {
  root: ReportRoot;
  group: string;
  fallback: string;
}

/** Last-component links and nonregular files cannot become primaries or companions.
 * Recheck both directories after discovery; the artifact opener also detects parent swaps. */
async function withFile<T>(file: string, root: string, read: (handle: FileHandle) => Promise<T>): Promise<T | null> {
  let handle: FileHandle | undefined;
  try {
    if (!await isPlainDirectory(path.join(root, REPORTS_DIR)) || !await isPlainDirectory(path.dirname(file))) return null;
    handle = await openAdmitted(file);
    if (!(await handle.stat()).isFile()) return null;
    return await read(handle);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readTitle(candidate: Candidate, titleBytes: number): Promise<string | null> {
  return withFile(candidate.path, candidate.root.root, async (handle) => {
    const stat = await handle.stat();
    const head = Buffer.alloc(Math.min(titleBytes, stat.size));
    const { bytesRead } = head.length ? await handle.read(head, 0, head.length, 0) : { bytesRead: 0 };
    const text = head.subarray(0, bytesRead).toString("utf8");
    return (candidate.kind === "html" ? htmlTitle(text) : markdownTitle(text)) ?? clean(candidate.fallback);
  });
}

/** Directory entries read per folder before the read stops, whatever they are (hidden ones included). */
const READ_FACTOR = 10;

/**
 * A plain directory's entries, links and everything else that is no file or
 * folder left out. `limit` bounds the files and folders kept (hidden entries and
 * node_modules do not count toward it); `truncated` says the read stopped at a
 * bound with entries unread.
 */
async function plainEntries(directory: string, limit: number): Promise<{ files: string[]; folders: string[]; truncated: boolean }> {
  const files: string[] = [];
  const folders: string[] = [];
  let truncated = false;
  let handle: Awaited<ReturnType<typeof fs.opendir>> | undefined;
  try {
    handle = await fs.opendir(directory);
    let read = 0;
    for await (const entry of handle) {
      if (++read > limit * READ_FACTOR) { truncated = true; break; }
      if (skipped(entry.name)) continue;
      const isFile = entry.isFile();
      if (!isFile && !entry.isDirectory()) continue;
      if (files.length + folders.length >= limit) { truncated = true; break; }
      if (isFile) files.push(entry.name);
      else folders.push(entry.name);
    }
  } catch {
    /* unreadable or gone: nothing to list here */
  } finally {
    await handle?.close().catch(() => {});
  }
  return { files: files.sort(), folders: folders.sort(), truncated };
}

async function isPlainDirectory(directory: string): Promise<boolean> {
  try {
    return (await fs.lstat(directory)).isDirectory();
  } catch {
    return false;
  }
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const taskKey = (name: string) => /^[a-z]{2,10}-[1-9][0-9]*$/i.test(name);
const groupKey = (name: string) => taskKey(name) ? `task:${name.toUpperCase()}` : `stem:${name}`;

function categoryOf(group: string, files: readonly ReportFile[]): ReportCategory {
  if (group.startsWith("task:")) return "task";
  const name = group.slice(5);
  if (/^\d{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])$/i.test(name) || /(?:^|[-_])(?:research(?:es)?|analysis|digest|ideas)(?:$|[-_])/i.test(name)) return "research";
  if (files.some((file) => /^(?:plan|design|implementation|results)\.md$/i.test(path.basename(file.file)))) return "task";
  return "other";
}

function primaryRank(file: ReportFile): number {
  const name = path.basename(file.file).toLowerCase();
  if (/^index\.html?$/.test(name)) return 0;
  if (/^report\.html?$/.test(name)) return 1;
  const beforeHtml = ["report.md", "results.md", "summary.md"].indexOf(name);
  if (beforeHtml >= 0) return 2 + beforeHtml;
  if (file.kind === "html") return 5;
  const afterHtml = ["implementation.md", "index.md", "readme.md"].indexOf(name);
  return afterHtml >= 0 ? 6 + afterHtml : 9;
}
const primaryOrder = (a: ReportFile, b: ReportFile) => primaryRank(a) - primaryRank(b) || b.modifiedMs - a.modifiedMs || compare(a.file, b.file);
const copyOrder = (a: Candidate, b: Candidate) => Number(!!b.root.isMainCheckout) - Number(!!a.root.isMainCheckout) || b.modifiedMs - a.modifiedMs || compare(a.root.root, b.root.root);
const reportOrder = (a: ReportEntry, b: ReportEntry) => b.modifiedMs - a.modifiedMs || compare(a.project, b.project) || compare(a.id, b.id);

/** Discover compact metadata only, with no project/report cutoff during discovery. */
async function rootReports(root: ReportRoot, limits: ReportLimits): Promise<{ candidates: Candidate[]; truncated: boolean }> {
  const base = path.join(root.root, REPORTS_DIR);
  const candidates: Candidate[] = [];
  if (!await isPlainDirectory(base)) return { candidates, truncated: false };
  let truncated = false;
  const add = async (directory: string, name: string, group: string, fallback: string) => {
    const kind = kindOf(name);
    if (!kind) return;
    const file = path.join(directory, name);
    const modifiedMs = await withFile(file, root.root, async (handle) => Math.round((await handle.stat()).mtimeMs));
    if (modifiedMs !== null) candidates.push({ root, group, fallback, path: file, file: path.relative(root.root, file).split(path.sep).join("/"), kind, modifiedMs });
  };
  const top = await plainEntries(base, limits.perDirectory);
  truncated ||= top.truncated;
  for (const name of top.files) await add(base, name, groupKey(stem(name)), stem(name));
  for (const folder of top.folders) {
    const directory = path.join(base, folder);
    if (!await isPlainDirectory(directory)) continue;
    const inside = await plainEntries(directory, limits.perDirectory);
    truncated ||= inside.truncated;
    for (const name of inside.files) await add(directory, name, groupKey(folder), /^index\.html?$/i.test(name) ? folder : stem(name));
  }
  return { candidates, truncated };
}

const publicFile = ({ path, file, kind, modifiedMs }: ReportFile): ReportFile => ({ path, file, kind, modifiedMs });

interface LogicalGroup { project: string; group: string; copies: Map<string, Candidate[]> }

export async function listReportsIn(roots: readonly ReportRoot[], limits: ReportLimits = REPORT_LIMITS): Promise<ReportList> {
  const groups = new Map<string, LogicalGroup>();
  let truncated = false;
  for (const root of roots) {
    const read = await rootReports(root, limits);
    truncated ||= read.truncated;
    for (const candidate of read.candidates) {
      const id = JSON.stringify([root.project, candidate.group]);
      const group = groups.get(id) ?? { project: root.project, group: candidate.group, copies: new Map<string, Candidate[]>() };
      groups.set(id, group);
      const copies = group.copies.get(candidate.file) ?? [];
      copies.push(candidate);
      group.copies.set(candidate.file, copies);
    }
  }
  const describe = (id: string, group: LogicalGroup): ReportEntry | null => {
    const retained = [...group.copies.values()].map((copies) => copies[0]!).sort(primaryOrder);
    const primary = retained[0];
    if (!primary) return null;
    if (retained.length > 400) truncated = true;
    const files = retained.slice(0, 400).map(publicFile);
    return { ...publicFile(primary), id, project: group.project, title: "", category: categoryOf(group.group, files), files, modifiedMs: Math.max(...files.map((file) => file.modifiedMs)) };
  };
  const pending: ReportEntry[] = [];
  for (const [id, group] of groups) {
    for (const copies of group.copies.values()) copies.sort(copyOrder);
    const entry = describe(id, group);
    if (entry) pending.push(entry);
  }
  pending.sort(reportOrder);
  const counts = new Map<string, number>();
  const reports: ReportEntry[] = [];
  while (pending.length && reports.length < limits.total) {
    const entry = pending.shift()!;
    const count = counts.get(entry.project) ?? 0;
    if (count >= limits.perProject) { truncated = true; continue; }
    const group = groups.get(entry.id)!;
    const copies = group.copies.get(entry.file)!;
    const title = await readTitle(copies[0]!, limits.titleBytes);
    if (title === null) {
      // A later failure may change both primary and ordering. Reinsert its
      // next safe copy before applying any report budget.
      copies.shift();
      if (!copies.length) group.copies.delete(entry.file);
      const next = describe(entry.id, group);
      if (next) { pending.push(next); pending.sort(reportOrder); }
      continue;
    }
    reports.push({ ...entry, title });
    counts.set(entry.project, count + 1);
  }
  if (pending.length) truncated = true;
  // A fallback can be newer than reports accepted before its title was read.
  reports.sort(reportOrder);
  return { reports, truncated };
}

/** Only admitted roots participate; main provenance never adds another root. */
export async function listReports(): Promise<ReportList> {
  const roots: ReportRoot[] = [];
  const seen = new Set<string>();
  for (const root of (await realAllowedRoots()).projects) {
    const info = projectInfoFromCwd(root);
    if (!info || seen.has(root)) continue;
    seen.add(root);
    roots.push({ project: info.project, root, isMainCheckout: !info.worktree && info.repo === root });
  }
  return listReportsIn(roots);
}

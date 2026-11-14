import { constants as FS } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { realAllowedRoots } from "@/lib/artifact/localFile";
import { projectForCwd } from "@/lib/scanner/describe";

/*
 * The Reports tab's read: the HTML and Markdown reports a project keeps in the
 * `reports/` folder at its top level, across the project roots /api/artifact
 * admits (so every path listed here opens in the existing artifact preview).
 *
 *   reports/<name>.html | .md            one report each
 *   reports/<folder>/index.html          a folder report, listed once as its index
 *   reports/<folder>/<name>.html | .md   the folder's own files when it has no index.html
 *
 * Nothing deeper is read. A link is never followed (a linked folder or file is
 * skipped, so no entry can lead out of the root), hidden entries and
 * node_modules are skipped, and every count is bounded.
 */

export interface ReportEntry {
  /** The project's canonical key (the artifact route's own `projectForCwd`). */
  project: string;
  /** Absolute path of the file to open in the preview. */
  path: string;
  /** The same file relative to the project root, with `/` separators (`reports/2026-W46/index.html`). */
  file: string;
  kind: "html" | "md";
  title: string;
  modifiedMs: number;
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

/** One file, opened without following a link at its last component and read through that descriptor. */
async function readEntry(file: string, kind: "html" | "md", fallback: string, titleBytes: number): Promise<{ title: string; modifiedMs: number } | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const head = Buffer.alloc(Math.min(titleBytes, stat.size));
    const { bytesRead } = head.length > 0 ? await handle.read(head, 0, head.length, 0) : { bytesRead: 0 };
    const text = head.subarray(0, bytesRead).toString("utf8");
    const title = (kind === "html" ? htmlTitle(text) : markdownTitle(text)) ?? fallback;
    return { title, modifiedMs: Math.round(stat.mtimeMs) };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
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

/** Every report under one root's `reports/`, newest first, at most `limit`. */
async function rootReports(entry: ReportRoot, limit: number, limits: ReportLimits): Promise<{ reports: ReportEntry[]; truncated: boolean }> {
  const base = path.join(entry.root, REPORTS_DIR);
  if (!await isPlainDirectory(base)) return { reports: [], truncated: false };
  const found: ReportEntry[] = [];
  let truncated = false;
  const add = async (file: string, kind: "html" | "md", fallback: string): Promise<void> => {
    if (found.length >= limit) { truncated = true; return; }
    const read = await readEntry(file, kind, fallback, limits.titleBytes);
    if (read) found.push({ project: entry.project, path: file, file: path.relative(entry.root, file).split(path.sep).join("/"), kind, ...read });
  };
  const top = await plainEntries(base, limits.perDirectory);
  if (top.truncated) truncated = true;
  for (const name of top.files) {
    const kind = kindOf(name);
    if (kind) await add(path.join(base, name), kind, stem(name));
  }
  for (const folder of top.folders) {
    const directory = path.join(base, folder);
    const inside = await plainEntries(directory, limits.perDirectory);
    if (inside.truncated) truncated = true;
    const index = inside.files.find((name) => name.toLowerCase() === "index.html");
    if (index) {
      await add(path.join(directory, index), "html", folder);
      continue;
    }
    for (const name of inside.files) {
      const kind = kindOf(name);
      if (kind) await add(path.join(directory, name), kind, stem(name));
    }
  }
  return { reports: found, truncated };
}

/**
 * The reports of the given project roots. A project reached by several roots
 * (its folder and its checkouts) lists a report once: the same path under the
 * `reports/` folder keeps the newest copy.
 */
export async function listReportsIn(roots: readonly ReportRoot[], limits: ReportLimits = REPORT_LIMITS): Promise<ReportList> {
  const perProject = new Map<string, Map<string, ReportEntry>>();
  let truncated = false;
  for (const root of roots) {
    const kept = perProject.get(root.project) ?? new Map<string, ReportEntry>();
    perProject.set(root.project, kept);
    const room = limits.perProject - kept.size;
    if (room <= 0) { truncated = true; continue; }
    const read = await rootReports(root, room, limits);
    truncated ||= read.truncated;
    for (const report of read.reports) {
      const key = path.relative(path.join(root.root, REPORTS_DIR), report.path);
      const earlier = kept.get(key);
      if (!earlier || earlier.modifiedMs < report.modifiedMs) kept.set(key, report);
    }
  }
  const all = [...perProject.values()].flatMap((kept) => [...kept.values()]);
  all.sort((a, b) => b.modifiedMs - a.modifiedMs || a.project.localeCompare(b.project) || a.path.localeCompare(b.path));
  if (all.length > limits.total) truncated = true;
  return { reports: all.slice(0, limits.total), truncated };
}

/** The reports of every project root the artifact route admits. */
export async function listReports(): Promise<ReportList> {
  const roots: ReportRoot[] = [];
  const seen = new Set<string>();
  for (const root of (await realAllowedRoots()).projects) {
    const project = projectForCwd(root);
    if (!project || seen.has(root)) continue;
    seen.add(root);
    roots.push({ project, root });
  }
  return listReportsIn(roots);
}

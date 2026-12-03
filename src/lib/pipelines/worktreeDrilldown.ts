import type { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";

import { statePath } from "@/lib/configDir";
/* The worktree sweep that produced this snapshot is removed in lite; the
   reader still serves a snapshot an earlier sweep left behind. */
export type WorktreeKeptReason =
  | "open-pipeline"
  | "not-created-by-delegatus"
  | "no-merged-pr"
  | "in-use"
  | "live-conversation"
  | "uncommitted"
  | "ignored-files"
  | "unmerged-commits"
  | "pr-head-unknown"
  | "holds-worktree"
  | "locked"
  | "missing"
  | "forge-unavailable"
  | "map-write-failed"
  | "remove-failed"
  | "deferred"
  | "retention"
  | "local-only-commits"
  | "self-update-release"
  | "recent-writes" | "mount-boundary" | "entry-limit" | "unreadable-tree" | "changed-during-inspection" | "interrupted-removal";
type WorktreeSweepMode = "on" | "dry-run";

export const WORKTREE_PAGE_SIZE = 4;
export type RetainedWorktree = {
  task: string | null;
  pipelineId: string | null;
  repository: string | null;
  checkout: string;
  reason: WorktreeKeptReason;
  bytes: number | null;
  observedAt: string | null;
};
export type WorktreePage = {
  at: string;
  mode: WorktreeSweepMode;
  total: number;
  start: number;
  rows: RetainedWorktree[];
  nextCursor: string | null;
  previousCursor: string | null;
};
type Meta = { generation: string; at: string; mode: WorktreeSweepMode; total: number };
const file = () => statePath("worktree-drilldown.sqlite");
const CURSOR = /^([0-9a-f-]{36}):([0-9]{1,10})$/;
const timestamp = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
// Sweep imports also reach routes that Next collects under Node.
function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("The worktree drilldown requires the Bun runtime");
  return sqlite.Database;
}

function validRow(row: RetainedWorktree): boolean {
  return !!row && typeof row.checkout === "string" && !path.isAbsolute(row.checkout)
    && typeof row.reason === "string" && /^[a-z-]{1,64}$/.test(row.reason)
    && (row.task === null || typeof row.task === "string") && (row.pipelineId === null || typeof row.pipelineId === "string")
    && (row.repository === null || typeof row.repository === "string")
    && (row.bytes === null || (Number.isSafeInteger(row.bytes) && row.bytes >= 0))
    && (row.observedAt === null || timestamp(row.observedAt));
}

/** No filesystem lookup: sibling checkouts may legitimately start with ../.
 * Across volumes, prefer home-relative display, then elide the parent path. */
export function relativeCheckout(checkout: string, repository?: string): string {
  if (repository) {
    const relative = path.relative(repository, checkout);
    if (!path.isAbsolute(relative)) return relative.split(path.sep).join("/") || ".";
  }
  const home = os.homedir();
  const relative = path.relative(home, checkout);
  if (path.isAbsolute(relative)) return `…/${path.basename(checkout)}`;
  return `~/${relative.split(path.sep).join("/")}`;
}

export class WorktreePageError extends Error {
  constructor(public readonly status: number, public readonly code: "invalid_cursor" | "snapshot_changed" | "unavailable") { super(code); }
}

/** Primary-key seek, fixed page size, no OFFSET, COUNT, report JSON read or
 * filesystem scan. Zero busy timeout: a writer never stalls the Viewer loop.
 * The read transaction binds metadata and rows to one persisted generation. */
export function readWorktreePage(cursor: string | null): WorktreePage {
  const parsed = cursor === null ? null : CURSOR.exec(cursor);
  if (cursor !== null && (!parsed || !Number.isSafeInteger(Number(parsed[2]))))
    throw new WorktreePageError(400, "invalid_cursor");
  let db: Database | undefined;
  try {
    const Database = sqliteDatabase();
    db = new Database(file(), { readonly: true });
    db.exec("PRAGMA busy_timeout = 0");
    const source = db;
    return source.transaction(() => {
      const meta = source.query("SELECT generation, at, mode, total FROM snapshot WHERE id = 1").get() as Meta | null;
      if (!meta || !/^[0-9a-f-]{36}$/.test(meta.generation) || !timestamp(meta.at)
        || !["on", "dry-run"].includes(meta.mode) || !Number.isSafeInteger(meta.total) || meta.total < 0)
        throw new WorktreePageError(503, "unavailable");
      if (parsed && parsed[1] !== meta.generation) throw new WorktreePageError(409, "snapshot_changed");
      const start = parsed ? Number(parsed[2]) : 0;
      if (start > meta.total || start % WORKTREE_PAGE_SIZE !== 0) throw new WorktreePageError(400, "invalid_cursor");
      const records = source.query("SELECT id, body FROM retained WHERE id > ? ORDER BY id LIMIT ?").all(start, WORKTREE_PAGE_SIZE) as { id: number; body: string }[];
      if (records.length !== Math.min(WORKTREE_PAGE_SIZE, meta.total - start)) throw new WorktreePageError(503, "unavailable");
      const rows = records.map((record, index) => {
        if (record.id !== start + index + 1 || Buffer.byteLength(record.body) > 65536) throw new WorktreePageError(503, "unavailable");
        const row = JSON.parse(record.body) as RetainedWorktree;
        if (!validRow(row)) throw new WorktreePageError(503, "unavailable");
        return row;
      });
      return { at: meta.at, mode: meta.mode, total: meta.total, start, rows,
        previousCursor: start > 0 ? `${meta.generation}:${Math.max(0, start - WORKTREE_PAGE_SIZE)}` : null,
        nextCursor: start + rows.length < meta.total ? `${meta.generation}:${start + rows.length}` : null };
    })();
  } catch (error) {
    if (error instanceof WorktreePageError) throw error;
    throw new WorktreePageError(503, "unavailable");
  } finally { db?.close(); }
}

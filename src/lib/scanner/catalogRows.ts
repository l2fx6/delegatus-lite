import type { Database } from "bun:sqlite";
import { cachePayloadBytes } from "@/lib/cacheTelemetry";
import type { ConversationCatalogEntry } from "./conversationCatalog";

/** Private, disposable inventory storage. Small catalogs stay cheap; larger
 * catalogs spill to SQLite's unnamed temporary database (deleted on close or
 * process exit). No shared writer, persistent schema or startup migration.
 * The existing validated scan artifact remains the restart authority. */
export const CATALOG_MEMORY_ROWS = 2048;
export const CATALOG_MEMORY_BYTES = 2 * 1024 * 1024;
export class CatalogRows {
  private rows?: readonly ConversationCatalogEntry[];
  private db?: Database;
  readonly length: number;

  constructor(rows: readonly ConversationCatalogEntry[]) {
    this.length = rows.length;
    let bytes = 0;
    if (rows.length <= CATALOG_MEMORY_ROWS) {
      for (const row of rows) {
        bytes += cachePayloadBytes(row);
        if (bytes > CATALOG_MEMORY_BYTES) break;
      }
      if (bytes <= CATALOG_MEMORY_BYTES) { this.rows = rows; return; }
    }
    const Sqlite = (process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined)?.Database;
    if (!Sqlite) throw new Error("conversation catalog requires Bun SQLite");
    const db = new Sqlite("");
    try {
      db.exec("PRAGMA cache_size=-2048");
      db.exec("PRAGMA mmap_size=0");
      db.exec("CREATE TABLE catalog (ordinal INTEGER PRIMARY KEY, path TEXT NOT NULL, project TEXT NOT NULL, payload TEXT NOT NULL)");
      db.exec("CREATE INDEX catalog_path ON catalog(path)");
      db.transaction(() => {
        const insert = db.query("INSERT INTO catalog VALUES (?,?,?,?)");
        rows.forEach((row, ordinal) => insert.run(ordinal, row.path, row.project, JSON.stringify(row)));
      })();
      this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  get(path: string): ConversationCatalogEntry | null {
    if (this.rows) return this.rows.findLast(row => row.path === path) ?? null;
    const row = this.db!.query<{ payload: string }, [string]>("SELECT payload FROM catalog WHERE path=? ORDER BY ordinal DESC LIMIT 1").get(path);
    return row ? JSON.parse(row.payload) : null;
  }

  slice(start = 0, end = this.length): ConversationCatalogEntry[] {
    if (this.rows) return this.rows.slice(start, end);
    return this.db!.query<{ payload: string }, [number, number]>("SELECT payload FROM catalog WHERE ordinal>=? AND ordinal<? ORDER BY ordinal").all(start, end).map(row => JSON.parse(row.payload));
  }

  *[Symbol.iterator](): IterableIterator<ConversationCatalogEntry> {
    if (this.rows) { yield* this.rows; return; }
    // Decode only one page at a time for aggregate readers on polling paths.
    for (let start = 0; start < this.length; start += 128) yield* this.slice(start, start + 128);
  }

  projects(): ReadonlySet<string> {
    return new Set(this.rows ? this.rows.map(row => row.project)
      : this.db!.query<{ project: string }, []>("SELECT DISTINCT project FROM catalog").all().map(row => row.project));
  }

  close(): void { this.db?.close(); this.db = undefined; this.rows = undefined; }
}

import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { cacheSizes } from "@/lib/cacheTelemetry";
import { discoverFilesWithProjectCatalog } from "./discover";
import { conversationCatalogEntry, conversationCatalogSnapshot, loadConversationCatalogPage, replaceConversationCatalog } from "./conversationCatalog";
import { ConversationSearchProjection } from "./conversationSearchProjection";

test("metadata eviction and catalog spill keep old search, deleted-worktree grouping and recent sessions complete", async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-memory-"));
  const projection = new ConversationSearchProjection(path.join(scratch, "search.sqlite"));
  try {
    const root = path.join(scratch, "sessions");
    const repository = path.join(scratch, "sample");
    await fs.mkdir(repository);
    const git = Bun.spawn(["git", "init", "-q", repository], { stdout: "pipe", stderr: "pipe" });
    expect(await git.exited).toBe(0);
    await fs.mkdir(root);
    const epoch = 1_797_206_400_000;
    for (let n = 0; n < 2101; n++) {
      const file = path.join(root, `${String(n).padStart(6, "0")}.jsonl`);
      await fs.writeFile(file, [
        JSON.stringify({ type: "session_meta", payload: { cwd: path.join(repository, "worktrees", "deleted"), id: `fixed-${n}` } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: n === 0 ? "Бурштин orchard" : `Session ${n}` } }),
      ].join("\n") + "\n");
      await fs.utimes(file, new Date(epoch + n * 1000), new Date(epoch + n * 1000));
    }
    // Injected no-op feed and worker flag prevent unjoined background search.
    const oldFlag = process.env.LLV_FILE_SCANNER_WORKER;
    process.env.LLV_FILE_SCANNER_WORKER = "1";
    let scan;
    try { scan = await discoverFilesWithProjectCatalog([["codex-sessions", root]], undefined, { persist: false }); }
    finally {
      if (oldFlag === undefined) delete process.env.LLV_FILE_SCANNER_WORKER;
      else process.env.LLV_FILE_SCANNER_WORKER = oldFlag;
    }
    expect(scan.complete).toBe(true);
    expect(scan.projectCatalog).toHaveLength(1);
    expect(scan.projectCatalog[0].conversations).toBe(2101);
    expect(scan.projectCatalog[0].displayName).toBe("sample");
    const catalog = conversationCatalogSnapshot();
    expect(catalog).toHaveLength(2101);
    expect(conversationCatalogEntry(path.join(root, "000000.jsonl"))?.project).toBe(scan.projectCatalog[0].project);
    const hits = await projection.search(catalog, "БУРШТИН orchard");
    expect(hits.map(row => row.path)).toEqual([path.join(root, "000000.jsonl")]);
    const missing = await projection.search(catalog, "absent search term");
    expect(missing).toEqual([]);
    const recent = await loadConversationCatalogPage(catalog, { limit: 2 });
    expect(recent.items.map(row => row.name)).toEqual(["002100.jsonl", "002099.jsonl"]);
    expect(recent.total).toBe(2101);
    for (const row of cacheSizes().caches.filter(row => ["meta-transcript-v7", "project-overlay-v2", "title-v5", "claude-cwd-v3", "session-started-at-v1"].includes(row.name))) {
      expect(row.count).toBeLessThanOrEqual(2048);
    }
  } finally { projection.close(); replaceConversationCatalog([]); await fs.rm(scratch, { recursive: true, force: true }); }
}, 30_000);

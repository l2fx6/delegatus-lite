/** Historical in-process scanner probe, not a live Viewer memory model.
 * Use measure-memory-comparison.py for retained catalog RSS and page latency.
 * Run in private HOME/XDG/TMPDIR/LLV_STATE_DIR.
 * seed <corpus> [count]; measure <corpus>; imports this checkout's scanner.
 * JSON output deliberately contains no machine paths or process identities. */
import fs from "node:fs/promises";
import path from "node:path";
import { heapStats } from "bun:jsc";

const [mode, corpus, countText = "10000"] = process.argv.slice(2);
if (!corpus || !process.env.LLV_STATE_DIR || process.env.LLV_STATE_OWNER) throw new Error("private corpus and state required");
const epoch = 1_797_206_400_000;
if (mode === "idle-import-migration" || mode === "idle-import-mcp") {
  if (mode === "idle-import-migration") await import("../src/lib/accounts/migration/controller");
  else {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    Object.assign(globalThis, { AsyncLocalStorage });
    await import("../src/lib/mcp/server");
    await import("../src/lib/mcp/bindings");
  }
  Bun.gc(true);
  console.log(JSON.stringify({ label: mode, heapBytes: heapStats().heapSize, rssBytes: process.memoryUsage().rss }));
} else if (mode === "seed") {
  const count = Number(countText);
  for (let i = 0; i < count; i++) {
    const engine = i % 2 ? "claude" : "codex";
    const root = path.join(corpus, engine);
    await fs.mkdir(root, { recursive: true });
    const cwd = `/synthetic/projects/project-${i % 40}`;
    const title = `Investigate orchard ${i}`;
    const head = engine === "codex"
      ? { type: "session_meta", payload: { id: `session-${i}`, cwd, timestamp: "2026-12-13T00:00:00Z" } }
      : { type: "user", cwd, sessionId: `session-${i}`, message: { role: "user", content: title } };
    const prompt = engine === "codex" ? { type: "event_msg", payload: { type: "user_message", message: title } } : head;
    const event = engine === "codex"
      ? { type: "event_msg", payload: { type: "agent_message", message: "x".repeat(4000) } }
      : { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(4000) }] } };
    const file = path.join(root, `${String(i).padStart(6, "0")}.jsonl`);
    await fs.writeFile(file, [JSON.stringify(head), JSON.stringify(prompt), ...Array(132).fill(JSON.stringify(event))].join("\n") + "\n");
    await fs.utimes(file, new Date(epoch + i * 1000), new Date(epoch + i * 1000));
  }
  console.log(JSON.stringify({ count, mode }));
} else if (mode === "measure") {
  const { discoverFilesWithProjectCatalog } = await import("../src/lib/scanner/discover");
  const { conversationCatalogSnapshot, paginateConversationCatalog, replaceConversationCatalog } = await import("../src/lib/scanner/conversationCatalog");
  const { conversationSearchProjection } = await import("../src/lib/scanner/conversationSearchProjection");
  const { cacheSizes } = await import("../src/lib/cacheTelemetry");
  const sample = async (label: string) => {
    Bun.gc(true);
    await new Promise(resolve => setImmediate(resolve));
    Bun.gc(true);
    const heap = heapStats();
    console.log(JSON.stringify({ label, heapBytes: heap.heapSize, heapCapacity: heap.heapCapacity,
      objects: heap.objectCount, objectTypes: heap.objectTypeCounts,
      rssBytes: process.memoryUsage().rss, externalBytes: process.memoryUsage().external,
      caches: cacheSizes().caches.filter(row => row.count) }));
  };
  await sample("imports");
  const start = performance.now();
  // The Viewer uses this discovery path in its scanner worker, publishes the
  // catalog in the parent, then prepares search. Disable the unjoined prepare
  // here and await that same production projection explicitly below.
  process.env.LLV_FILE_SCANNER_WORKER = "1";
  let result = await discoverFilesWithProjectCatalog([
    ["codex-sessions", path.join(corpus, "codex")],
    ["claude-projects", path.join(corpus, "claude")],
  ], undefined, { persist: false, transportConversationCatalog: true });
  if (!result.complete) throw new Error("incomplete synthetic scan");
  replaceConversationCatalog(result.conversationCatalog!);
  console.log(JSON.stringify({ label: "scan", conversations: result.conversationCatalog!.length,
    cards: result.files.length, projects: result.projectCatalog.length, durationMs: performance.now() - start }));
  result = null!;
  await sample("catalog-and-scanner-caches");
  await conversationSearchProjection().prepare(conversationCatalogSnapshot());
  await sample("search-prepared");
  for (let i = 0; i < 3; i++) paginateConversationCatalog(conversationCatalogSnapshot(), { limit: 40 });
  await sample("pagination");
  // Controlled release deltas explain retained heap, not exclusive attribution
  // of shared strings. Native SQLite and allocator bytes are outside JS heap.
  replaceConversationCatalog([]);
  const host = globalThis as typeof globalThis & { __llvConversationPagination?: Map<number, unknown>; __llvCaches?: Record<string, Map<string, unknown>> };
  host.__llvConversationPagination?.clear();
  await sample("catalog-released");
  for (const cache of Object.values(host.__llvCaches ?? {})) cache.clear();
  await sample("scanner-caches-released");
  conversationSearchProjection().close();
} else throw new Error("expected seed or measure");

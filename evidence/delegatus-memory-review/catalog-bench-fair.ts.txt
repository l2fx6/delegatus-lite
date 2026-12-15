// usage: bun catalog-bench.ts <export-root> <rows>
const [root, rowsText = "10000"] = process.argv.slice(2);
const mod = await import(root + "/src/lib/scanner/conversationCatalog.ts");
const n = Number(rowsText);
Bun.gc(true);
const { heapStats } = await import("bun:jsc");
const heap0 = heapStats().heapSize;
const rssBase = process.memoryUsage().rss;
let rows: any[] | null = Array.from({ length: n }, (_, i) => ({
  path: `/synthetic/projects/project-${i % 40}/sessions/${String(i).padStart(6, "0")}-${"a".repeat(36)}.jsonl`,
  root: "codex-sessions", name: `${String(i).padStart(6, "0")}.jsonl`, project: `-synthetic-projects-project-${i % 40}`,
  projectName: `project-${i % 40}`, title: `Investigate orchard ${i} and the related build failure in module ${i % 97}`,
  firstPrompt: "", engine: i % 2 ? "claude" : "codex", kind: "session", fmt: i % 2 ? "claude" : "codex", mtime: 1797206400 + i, size: 538749,
}));
const rss0 = process.memoryUsage().rss;
mod.replaceConversationCatalog(rows!);
rows = null; const rowsRef = [];
Bun.gc(true);
const rssAfterPublish = process.memoryUsage().rss - rssBase; const heapAfterPublish = heapStats().heapSize - heap0;
const times: number[] = [];
for (let r = 0; r < 25; r++) {
  const t = performance.now();
  const snap = mod.conversationCatalogSnapshot();
  const page = mod.paginateConversationCatalog(snap, { limit: 40 });
  times.push(performance.now() - t);
  if (page.items.length !== 40 || page.total !== n) throw new Error("bad page");
}
times.sort((a, b) => a - b);
Bun.gc(true);
console.log(JSON.stringify({ root: root.split("/").pop(), rows: n, firstPageMs: { min: +times[0].toFixed(2), median: +times[12].toFixed(2), max: +times[24].toFixed(2) }, heapDeltaAfterPublishMiB: +(heapAfterPublish/1048576).toFixed(2), rssDeltaAfterPublishMiB: +(rssAfterPublish / 1048576).toFixed(1), rssDeltaAfter16CursorsMiB: +((process.memoryUsage().rss - rssBase) / 1048576).toFixed(1), kept: rowsRef.length }));

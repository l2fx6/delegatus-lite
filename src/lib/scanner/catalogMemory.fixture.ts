import { cacheSizes } from "@/lib/cacheTelemetry";
import { globalCache } from "./caches";
import { conversationCatalogEntry, conversationCatalogSnapshot, replaceConversationCatalog } from "./conversationCatalog";
const rows = Array.from({ length: 4097 }, (_, n) => ({
  path: `/synthetic/${n}.jsonl`, root: "codex-sessions" as const, name: `${n}.jsonl`,
  project: `project-${n % 3}`, title: `Conversation ${n}`, firstPrompt: "",
  engine: "codex" as const, kind: "session", fmt: "codex" as const, mtime: n, size: 100,
}));
replaceConversationCatalog(rows);
for (let n = 0; n < rows.length; n++) globalCache("title-v5").set(rows[n].path, rows[n].title);
console.log(JSON.stringify({ first: conversationCatalogEntry(rows[0].path),
  count: conversationCatalogSnapshot().length,
  retained: cacheSizes().caches.find(row => row.name === "title-v5")!.count }));

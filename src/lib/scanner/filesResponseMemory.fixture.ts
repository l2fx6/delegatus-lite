import { buildFilesResponseInWorker, filesResponseWorkerExitForTests, filesResponseWorkerPoolDiagnostics, shutdownFilesResponseWorker } from "./filesResponseWorker";
import { heapStats } from "bun:jsc";
// Production worker, private empty state, no live listeners or transcripts.
let expire: (() => void) | undefined;
const runtime = process.argv[2] === "timer" ? { idleMs: 50 } : {
  scheduleIdle: (run: () => void) => { expire = run; return () => {}; },
};
try {
  if (filesResponseWorkerPoolDiagnostics().pid !== null) throw new Error("unexpected preexisting worker");
  const request = { type: "project" as const, url: "http://127.0.0.1/api/files", headers: [],
    snapshot: { files: [], projectCatalog: [], complete: true } };
  await buildFilesResponseInWorker(request, runtime);
  const before = filesResponseWorkerPoolDiagnostics();
  const exit = filesResponseWorkerExitForTests();
  expire?.();
  await exit;
  const after = filesResponseWorkerPoolDiagnostics();
  await buildFilesResponseInWorker(request, runtime);
  const restarted = filesResponseWorkerPoolDiagnostics();
  console.log(JSON.stringify({ rssBytes: before.rssBytes, idleRssBytes: after.rssBytes,
    idle: after.pid === null, exited: true, restarts: restarted.spawns - before.spawns,
    heapBytes: heapStats().heapSize }));
} finally {
  const exit = filesResponseWorkerExitForTests();
  shutdownFilesResponseWorker();
  await exit;
}

import { buildFilesResponseInWorker, filesResponseWorkerPoolDiagnostics, shutdownFilesResponseWorker } from "./filesResponseWorker";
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
  expire?.();
  if (process.argv[2] === "timer") await Bun.sleep(150);
  const after = filesResponseWorkerPoolDiagnostics();
  let exited = false;
  if (after.pid === null && before.pid !== null) {
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      try { process.kill(before.pid, 0); } catch { exited = true; break; }
      await Bun.sleep(5);
    }
    if (!exited) throw new Error("retired fixture worker did not exit");
  }
  await buildFilesResponseInWorker(request, runtime);
  const restarted = filesResponseWorkerPoolDiagnostics();
  console.log(JSON.stringify({ rssBytes: before.rssBytes, idleRssBytes: after.rssBytes,
    idle: after.pid === null, exited, restarts: restarted.spawns - before.spawns,
    heapBytes: heapStats().heapSize }));
} finally { shutdownFilesResponseWorker(); }

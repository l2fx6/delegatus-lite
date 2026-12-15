import { afterEach, expect, test } from "bun:test";
import { buildFilesResponseInWorker, filesResponseWorkerExitForTests, filesResponseWorkerPoolDiagnostics, shutdownFilesResponseWorker } from "./filesResponseWorker";

afterEach(async () => {
  const exit = filesResponseWorkerExitForTests();
  shutdownFilesResponseWorker();
  await exit;
});
const request = { type: "project" as const, url: "http://127.0.0.1/api/files", headers: [],
  snapshot: { files: [], projectCatalog: [], complete: true } };

test("projection worker is lazy, survives stale idle callbacks and restarts after idle retirement", async () => {
  expect(filesResponseWorkerPoolDiagnostics().pid).toBeNull();
  const callbacks: Array<() => void> = [];
  const delays: number[] = [];
  const runtime = { scheduleIdle: (run: () => void, delay: number) => {
    callbacks.push(run); delays.push(delay); return () => {};
  } };
  const base = filesResponseWorkerPoolDiagnostics().spawns;
  expect(JSON.parse((await buildFilesResponseInWorker(request, runtime)).body).files).toEqual([]);
  const firstPid = filesResponseWorkerPoolDiagnostics().pid;
  const next = buildFilesResponseInWorker(request, runtime);
  // Dispatch is queued; after it starts it has cancelled the old timer.
  await new Promise(resolve => setImmediate(resolve));
  callbacks[0]();
  await next;
  expect(filesResponseWorkerPoolDiagnostics().pid).toBe(firstPid);
  expect(filesResponseWorkerPoolDiagnostics().spawns).toBe(base + 1);
  expect(delays).toEqual([60_000, 60_000]);
  let exited = false;
  const exit = filesResponseWorkerExitForTests().then(() => { exited = true; });
  await Promise.resolve();
  expect(exited).toBe(false);
  callbacks[1]();
  await exit;
  expect(exited).toBe(true);
  expect(filesResponseWorkerPoolDiagnostics().pid).toBeNull();
  expect(filesResponseWorkerPoolDiagnostics().lastRetirement).toBe("idle");
  await buildFilesResponseInWorker(request, runtime);
  expect(filesResponseWorkerPoolDiagnostics().spawns).toBe(base + 2);
  callbacks[1]();
  expect(filesResponseWorkerPoolDiagnostics().pid).not.toBeNull();
}, 30_000);

test("a rejected projection also releases its idle worker and the next request recovers", async () => {
  let expire = () => {};
  const runtime = { scheduleIdle: (run: () => void) => { expire = run; return () => {}; } };
  await expect(buildFilesResponseInWorker({ ...request, snapshotFile: "/synthetic/missing-scan.json", snapshot: undefined }, runtime)).rejects.toThrow();
  const exit = filesResponseWorkerExitForTests();
  expire();
  await exit;
  expect(filesResponseWorkerPoolDiagnostics().pid).toBeNull();
  expect(JSON.parse((await buildFilesResponseInWorker(request, runtime)).body).files).toEqual([]);
}, 30_000);

test("real idle timers retire workers across independent parent-process restarts", async () => {
  for (let restart = 0; restart < 2; restart++) {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/filesResponseMemory.fixture.ts`, "timer"], { env: process.env, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    const err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(0);
    const result = JSON.parse(out);
    expect(result.idle).toBe(true);
    expect(result.exited).toBe(true);
    expect(result.idleRssBytes).toBe(0);
    expect(result.restarts).toBe(1);
  }
}, 30_000);

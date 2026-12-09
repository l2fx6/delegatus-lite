import { runtimeHostClient } from "@/lib/runtime/client";
import type { RuntimeReplay } from "@/lib/runtime/contracts";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { scheduleSpawnNoticeSweep } from "./production";
import { SPAWN_NOTICE_RETRY_MS } from "./sweep";

export { SPAWN_NOTICE_RETRY_MS } from "./sweep";

export interface SpawnNoticeEventSource {
  cursor(signal: AbortSignal): Promise<number>;
  wait(after: number, timeoutMs: number, signal: AbortSignal): Promise<RuntimeReplay>;
}

export interface SpawnNoticeControllerPorts {
  current(): boolean;
  source(): SpawnNoticeEventSource | null;
  sweep(): Promise<void>;
  now(): number;
  log(error: unknown): void;
}

/** The durable obligations, rather than a journal cursor or an in-memory
    signal, own delivery. Start from those rows; watch only new event pages.
    A quiet journal still retries held/coalesced/uncertain notices every 30 s. */
export class SpawnNoticeController {
  private readonly abort = new AbortController();
  private running: Promise<void> | null = null;

  constructor(private readonly ports: SpawnNoticeControllerPorts) {}

  start(): void {
    this.running ??= this.run();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.running;
  }

  private active(): boolean {
    return !this.abort.signal.aborted && this.ports.current();
  }

  private pause(): Promise<void> {
    const signal = this.abort.signal;
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, SPAWN_NOTICE_RETRY_MS);
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }

  private async run(): Promise<void> {
    let cursor: number | null = null;
    let nextSweep = 0;
    let requested = true;
    while (this.active()) {
      try {
        const source = this.ports.source();
        // Capture the cursor before sweeping so a completion during the pass
        // cannot disappear between the initial durable read and the wait.
        if (source && cursor === null) cursor = await source.cursor(this.abort.signal);
        if (!this.active()) break;
        if (requested || this.ports.now() >= nextSweep) {
          await this.ports.sweep();
          if (!this.active()) break;
          nextSweep = this.ports.now() + SPAWN_NOTICE_RETRY_MS;
          requested = false;
        }
        if (!source || cursor === null) { await this.pause(); continue; }
        const replay = await withViewerOperation("spawn-notice.wait", () => source.wait(
          cursor!, Math.max(10, nextSweep - this.ports.now()), this.abort.signal,
        ));
        if (!this.active()) break;
        if (replay.reset) { cursor = null; requested = true; continue; }
        cursor = replay.events.at(-1)?.seq ?? cursor;
        requested = replay.events.some(event => event.kind === "turn-ended");
      } catch (error) {
        if (!this.active()) break;
        this.ports.log(error);
        cursor = null;
        requested = true;
        await this.pause();
      }
    }
  }
}

const owner = process as typeof process & { __delegatusSpawnNoticeController?: SpawnNoticeController };

export function startSpawnNoticeController(): void {
  if (owner.__delegatusSpawnNoticeController) return;
  const controller = new SpawnNoticeController({
    current: viewerReleaseOwnsTraffic,
    source: () => {
      const client = runtimeHostClient();
      if (!client?.readSnapshot) return null;
      return {
        cursor: async signal => (await client.readSnapshot!("metadata", undefined, signal)).snapshotSeq,
        wait: (after, timeout, signal) => client.waitEvents(after, timeout, signal),
      };
    },
    sweep: scheduleSpawnNoticeSweep,
    now: Date.now,
    log: error => console.error("[spawn notice] controller failed; retrying", error instanceof Error ? error.name : "unknown"),
  });
  owner.__delegatusSpawnNoticeController = controller;
  controller.start();
}

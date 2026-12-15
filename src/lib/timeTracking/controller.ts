import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { readTimeTrackingSettings } from "./settings";
import { runTimeTracking, type RunResult } from "./run";

/*
 * Time tracking's clock (docs/design/time-tracking.md §3). It wakes every ten
 * minutes; off, a wake reads one small file and stops. A workday is logged at
 * the first wake after its cutoff, so a machine that was asleep at the cutoff
 * logs the day, with its own date, when it wakes. Only the release that owns
 * traffic runs it, so a deploy's two releases never log the same day.
 */

export const TIME_TRACKING_INTERVAL_MS = 10 * 60_000;
const FIRST_DELAY_MS = 2 * 60_000;

async function releaseOwnsTraffic(): Promise<boolean> {
  try {
    const { viewerReleaseOwnsTraffic } = await import("@/lib/viewerInstrumentation");
    return viewerReleaseOwnsTraffic();
  } catch {
    return true;
  }
}

/** One pass with the production sources; `includeToday` is the operator's "log now". */
export async function runTimeTrackingNow(options: { includeToday?: boolean } = {}): Promise<RunResult> {
  return withViewerOperation("time-tracking.run", async () => {
    const { productionRunPorts } = await import("./sources");
    return runTimeTracking(await productionRunPorts(), options);
  });
}

const host = globalThis as typeof globalThis & { __llvTimeTrackingTimer?: ReturnType<typeof setTimeout> };

export function startTimeTracking(ports: {
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  tick?: () => Promise<unknown>;
} = {}): void {
  if (host.__llvTimeTrackingTimer) return;
  const schedule = ports.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const tick = ports.tick ?? (async () => {
    if (!readTimeTrackingSettings().enabled || !(await releaseOwnsTraffic())) return;
    await runTimeTrackingNow();
  });
  const arm = (delayMs: number) => {
    const timer = schedule(() => {
      void tick()
        .catch((error) => console.error("[time tracking] pass failed", error instanceof Error ? error.name : "unknown"))
        .finally(() => { if (host.__llvTimeTrackingTimer === timer) arm(TIME_TRACKING_INTERVAL_MS); });
    }, delayMs);
    timer.unref?.();
    host.__llvTimeTrackingTimer = timer;
  };
  arm(FIRST_DELAY_MS);
}

/** Test seam: the timer is process-global. */
export function stopTimeTracking(): void {
  if (host.__llvTimeTrackingTimer) clearTimeout(host.__llvTimeTrackingTimer);
  host.__llvTimeTrackingTimer = undefined;
}

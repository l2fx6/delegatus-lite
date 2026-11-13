/**
 * What runs the agent ask pump in delegatus-lite (docs/design/agents-entity.md
 * §6.2). Upstream the pipeline controller called `scheduleAgentAskPump` on
 * every cycle: the runtime host's `turn-ended` signal (an HTTP tick to the
 * Viewer) and a 30 s watchdog. Lite has neither the controller nor that tick,
 * and the runtime host is left as it is, so a shorter watchdog stands in for
 * both: every 10 s, first right after startup, so an ask whose turn ended while
 * the Viewer was down still settles. A pass with no open ask reads one row and
 * stops; every admitted ask also wakes the pump itself.
 */

export const AGENT_ASK_WATCHDOG_MS = 10_000;
const FIRST_PASS_DELAY_MS = 1_000;

const host = globalThis as typeof globalThis & { __llvAgentAskWatchdog?: ReturnType<typeof setTimeout> };

/** Fire-and-forget: one pump pass, or one more after the pass running now. */
export function wakeAgentAskPump(): void {
  void import("@/lib/agents/ask")
    .then(({ scheduleAgentAskPump }) => scheduleAgentAskPump())
    .catch((error) => console.error("[agent asks] pump could not start", error instanceof Error ? error.name : typeof error));
}

export function startAgentAskPump(ports: {
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  wake?: () => void;
} = {}): void {
  if (host.__llvAgentAskWatchdog) return;
  const schedule = ports.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const wake = ports.wake ?? wakeAgentAskPump;
  const arm = (delayMs: number) => {
    const timer = schedule(() => {
      try {
        wake();
      } finally {
        if (host.__llvAgentAskWatchdog === timer) arm(AGENT_ASK_WATCHDOG_MS);
      }
    }, delayMs);
    timer.unref?.();
    host.__llvAgentAskWatchdog = timer;
  };
  arm(FIRST_PASS_DELAY_MS);
}

/** Test seam: the timer is process-global. */
export function stopAgentAskPump(): void {
  if (host.__llvAgentAskWatchdog) clearTimeout(host.__llvAgentAskWatchdog);
  host.__llvAgentAskWatchdog = undefined;
}

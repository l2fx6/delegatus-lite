"use client";

import { useSyncExternalStore } from "react";

import { activeBuilds, loadApiKey, onApiKeyChange } from "./client";
import type { BSBuild, BSBuildStatus } from "./types";

export const ACTIVE_POLL_MS = 30_000;

const ACTIVE_STATUSES: ReadonlySet<BSBuildStatus> = new Set<BSBuildStatus>(["scheduled", "pending", "queued", "running"]);

/** Builds that have not finished: the API's own list is the active ones, but a status outside it must not count. */
export function countActive(builds: readonly BSBuild[]): number {
  return builds.filter((build) => ACTIVE_STATUSES.has(build.status)).length;
}

export interface ActiveBuildsSnapshot {
  /** Null until the first answer, and while no key is configured. */
  count: number | null;
  /** The last poll failed; `count` still holds the last good answer. */
  failed: boolean;
}

/** The poller waits only through this, so a test drives it with a virtual clock. */
export interface PollClock {
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const realClock: PollClock = {
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
};

export interface PollerDeps {
  fetchActive: () => Promise<BSBuild[]>;
  hasKey: () => boolean;
  clock: PollClock;
  intervalMs: number;
  /** Fires when the key is saved, cleared or changed; returns the unsubscribe. */
  onKeyChange: (listener: () => void) => () => void;
}

const EMPTY: ActiveBuildsSnapshot = { count: null, failed: false };

/**
 * Counts the running builds across projects. It polls only while something
 * subscribes, one request per interval, and starts over when the key changes,
 * so an answer fetched with a key that has since changed is dropped.
 */
export function createActiveBuildsPoller(deps: PollerDeps) {
  let snapshot = EMPTY;
  const listeners = new Set<() => void>();
  let controller: AbortController | null = null;
  let offKey: (() => void) | null = null;

  const publish = (next: ActiveBuildsSnapshot) => {
    if (next.count === snapshot.count && next.failed === snapshot.failed) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  async function loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (!deps.hasKey()) {
        publish(EMPTY);
      } else {
        try {
          const builds = await deps.fetchActive();
          if (signal.aborted) return;
          publish({ count: countActive(builds), failed: false });
        } catch {
          if (signal.aborted) return;
          publish({ count: snapshot.count, failed: true });
        }
      }
      await deps.clock.sleep(deps.intervalMs, signal);
    }
  }

  /** Polls now and every interval after; an earlier loop is abandoned. */
  function restart(): void {
    controller?.abort();
    controller = new AbortController();
    void loop(controller.signal);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1) {
      offKey = deps.onKeyChange(restart);
      restart();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      controller?.abort();
      controller = null;
      offKey?.();
      offKey = null;
      snapshot = EMPTY;
    };
  }

  return {
    subscribe,
    getSnapshot: () => snapshot,
    /** Polls again now, when someone is watching: a build was just started. */
    refresh: () => { if (controller) restart(); },
  };
}

export const activeBuildsPoller = createActiveBuildsPoller({
  fetchActive: activeBuilds,
  hasKey: () => Boolean(loadApiKey()),
  clock: realClock,
  intervalMs: ACTIVE_POLL_MS,
  onKeyChange: onApiKeyChange,
});

export const refreshActiveBuilds = () => activeBuildsPoller.refresh();

export function useActiveBuilds(): ActiveBuildsSnapshot {
  return useSyncExternalStore(activeBuildsPoller.subscribe, activeBuildsPoller.getSnapshot, () => EMPTY);
}

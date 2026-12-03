import { describe, expect, test } from "bun:test";

import { ACTIVE_POLL_MS, countActive, createActiveBuildsPoller, type PollClock } from "./activeBuilds";
import type { BSBuild, BSBuildStatus } from "./types";

const build = (status: BSBuildStatus, n = 1): BSBuild => ({ id: `b${n}`, projectId: "p", buildNumber: n, status, platform: "android", branch: "main", createdAt: "2026-01-01T00:00:00Z" });

/** Time passes only when a test says so; a sleep ends on `tick()` or on abort. */
function virtualClock() {
  const sleeps: Array<{ ms: number; end: () => void }> = [];
  const clock: PollClock = {
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const entry = { ms, end: resolve };
      sleeps.push(entry);
      signal.addEventListener("abort", () => {
        sleeps.splice(sleeps.indexOf(entry), 1);
        resolve();
      }, { once: true });
    }),
  };
  return {
    clock,
    sleeps,
    /** One interval passes for every poller that is waiting. */
    tick: () => { for (const entry of sleeps.splice(0)) entry.end(); },
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(options: { keys?: () => boolean; fetchActive?: () => Promise<BSBuild[]> } = {}) {
  const time = virtualClock();
  let fetches = 0;
  let keyListener: (() => void) | null = null;
  const poller = createActiveBuildsPoller({
    fetchActive: options.fetchActive ?? (async () => { fetches++; return [build("running", 1), build("queued", 2), build("success", 3)]; }),
    hasKey: options.keys ?? (() => true),
    clock: time.clock,
    intervalMs: ACTIVE_POLL_MS,
    onKeyChange: (listener) => { keyListener = listener; return () => { keyListener = null; }; },
  });
  return { time, poller, fetches: () => fetches, changeKey: () => keyListener?.(), hasKeyListener: () => keyListener !== null };
}

describe("countActive", () => {
  test("counts the builds that have not finished", () => {
    expect(countActive([build("running"), build("pending"), build("scheduled"), build("queued"), build("success"), build("failed"), build("cancelled")])).toBe(4);
    expect(countActive([])).toBe(0);
  });
});

describe("active builds poller", () => {
  test("says nothing and asks nothing while no key is configured", async () => {
    const { poller, fetches, time } = setup({ keys: () => false });
    const off = poller.subscribe(() => {});
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: null, failed: false });
    expect(fetches()).toBe(0);
    expect(time.sleeps).toHaveLength(1);
    off();
  });

  test("polls when watched, then once per interval", async () => {
    const { poller, fetches, time } = setup();
    expect(fetches()).toBe(0);
    const off = poller.subscribe(() => {});
    await settle();
    expect(fetches()).toBe(1);
    expect(poller.getSnapshot()).toEqual({ count: 2, failed: false });
    expect(time.sleeps.map((s) => s.ms)).toEqual([ACTIVE_POLL_MS]);
    time.tick();
    await settle();
    expect(fetches()).toBe(2);
    off();
  });

  test("one loop serves every listener, and the last one to leave stops it", async () => {
    const { poller, fetches, time, hasKeyListener } = setup();
    const first = poller.subscribe(() => {});
    const second = poller.subscribe(() => {});
    await settle();
    expect(fetches()).toBe(1);
    first();
    time.tick();
    await settle();
    expect(fetches()).toBe(2);
    second();
    expect(hasKeyListener()).toBe(false);
    expect(poller.getSnapshot()).toEqual({ count: null, failed: false });
    time.tick();
    await settle();
    expect(fetches()).toBe(2);
    expect(time.sleeps).toHaveLength(0);
  });

  test("a failed poll keeps the last count and marks it; the next good one clears the mark", async () => {
    let fail = false;
    const { poller, time } = setup({ fetchActive: async () => { if (fail) throw new Error("down"); return [build("running")]; } });
    const off = poller.subscribe(() => {});
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: 1, failed: false });
    fail = true;
    time.tick();
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: 1, failed: true });
    fail = false;
    time.tick();
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: 1, failed: false });
    off();
  });

  test("a failure before any answer leaves the count unknown", async () => {
    const { poller } = setup({ fetchActive: async () => { throw new Error("down"); } });
    const off = poller.subscribe(() => {});
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: null, failed: true });
    off();
  });

  test("a key change polls at once, and an answer fetched for the old key is dropped", async () => {
    let release: ((builds: BSBuild[]) => void) | null = null;
    let calls = 0;
    const { poller, changeKey } = setup({
      fetchActive: () => {
        calls++;
        if (calls === 1) return new Promise<BSBuild[]>((resolve) => { release = resolve; });
        return Promise.resolve([build("running", 9)]);
      },
    });
    const off = poller.subscribe(() => {});
    await settle();
    expect(calls).toBe(1);
    changeKey();
    await settle();
    expect(calls).toBe(2);
    expect(poller.getSnapshot()).toEqual({ count: 1, failed: false });
    release!([build("running", 1), build("running", 2), build("running", 3)]);
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: 1, failed: false });
    off();
  });

  test("clearing the key resets the count", async () => {
    let key = true;
    const { poller, changeKey } = setup({ keys: () => key });
    const off = poller.subscribe(() => {});
    await settle();
    expect(poller.getSnapshot().count).toBe(2);
    key = false;
    changeKey();
    await settle();
    expect(poller.getSnapshot()).toEqual({ count: null, failed: false });
    off();
  });

  test("refresh polls now when watched and does nothing when not", async () => {
    const { poller, fetches } = setup();
    poller.refresh();
    await settle();
    expect(fetches()).toBe(0);
    const off = poller.subscribe(() => {});
    await settle();
    poller.refresh();
    await settle();
    expect(fetches()).toBe(2);
    off();
    poller.refresh();
    await settle();
    expect(fetches()).toBe(2);
  });

  test("listeners hear only changes", async () => {
    const { poller, time } = setup();
    let heard = 0;
    const off = poller.subscribe(() => { heard++; });
    await settle();
    expect(heard).toBe(1);
    time.tick();
    await settle();
    expect(heard).toBe(1);
    off();
  });
});

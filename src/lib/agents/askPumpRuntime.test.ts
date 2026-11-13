import { afterEach, expect, test } from "bun:test";

import { AGENT_ASK_WATCHDOG_MS, startAgentAskPump, stopAgentAskPump } from "./askPumpRuntime";

afterEach(() => stopAgentAskPump());

function fakeClock() {
  const pending: { callback: () => void; delayMs: number }[] = [];
  const schedule = (callback: () => void, delayMs: number) => {
    pending.push({ callback, delayMs });
    return setTimeout(() => undefined, 1_000_000);
  };
  return { pending, schedule };
}

test("the watchdog wakes the pump soon after start and then on every interval", () => {
  const clock = fakeClock();
  let wakes = 0;
  startAgentAskPump({ schedule: clock.schedule, wake: () => { wakes += 1; } });
  expect(clock.pending).toHaveLength(1);
  expect(clock.pending[0]!.delayMs).toBeLessThan(AGENT_ASK_WATCHDOG_MS);
  clock.pending.shift()!.callback();
  expect(wakes).toBe(1);
  expect(clock.pending.map((entry) => entry.delayMs)).toEqual([AGENT_ASK_WATCHDOG_MS]);
  clock.pending.shift()!.callback();
  expect(wakes).toBe(2);
  expect(clock.pending).toHaveLength(1);
});

test("a wake that throws keeps the watchdog armed, and a second start adds no clock", () => {
  const clock = fakeClock();
  startAgentAskPump({ schedule: clock.schedule, wake: () => { throw new Error("boom"); } });
  startAgentAskPump({ schedule: clock.schedule, wake: () => undefined });
  expect(clock.pending).toHaveLength(1);
  expect(() => clock.pending.shift()!.callback()).toThrow("boom");
  expect(clock.pending.map((entry) => entry.delayMs)).toEqual([AGENT_ASK_WATCHDOG_MS]);
});

test("a stopped watchdog does not rearm", () => {
  const clock = fakeClock();
  let wakes = 0;
  startAgentAskPump({ schedule: clock.schedule, wake: () => { wakes += 1; } });
  const first = clock.pending.shift()!;
  stopAgentAskPump();
  first.callback();
  expect(wakes).toBe(1);
  expect(clock.pending).toHaveLength(0);
});

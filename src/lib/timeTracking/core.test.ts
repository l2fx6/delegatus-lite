import { describe, expect, test } from "bun:test";

import { allocateHours } from "./allocate";
import { parseLog, parseWorktrees } from "./gitScan";
import { taskForCommit, type TaskSession, type TrackedRepository } from "./plan";
import { cutoff, dueWorkdays, workdayWindow, type WorkSchedule } from "./schedule";
import { ticketCandidates } from "./tickets";

const weekdays: WorkSchedule = { workdays: [1, 2, 3, 4, 5], runAt: "19:00", timeZone: "Europe/Kyiv" };

describe("workday schedule", () => {
  test("the cutoff is the wall-clock time in the operator's zone", () => {
    expect(cutoff("2026-12-10", weekdays).toISOString()).toBe("2026-12-10T17:00:00.000Z");
    expect(cutoff("2026-07-10", weekdays).toISOString()).toBe("2026-07-10T16:00:00.000Z");
  });

  test("Monday's window starts at Friday's cutoff, so weekend commits count on Monday", () => {
    const window = workdayWindow("2026-12-14", weekdays);
    expect(window.start.toISOString()).toBe("2026-12-11T17:00:00.000Z");
    expect(window.end.toISOString()).toBe("2026-12-14T17:00:00.000Z");
  });

  test("a six-day week makes Saturday a workday with its own window", () => {
    const six = { ...weekdays, workdays: [1, 2, 3, 4, 5, 6] };
    expect(workdayWindow("2026-12-14", six).start.toISOString()).toBe("2026-12-12T17:00:00.000Z");
    expect(dueWorkdays(new Date("2026-12-13T10:00:00Z"), "2026-12-10", six)).toEqual(["2026-12-11", "2026-12-12"]);
  });

  test("today is due only after its cutoff, unless the operator logs now", () => {
    const before = new Date("2026-12-10T15:00:00Z");
    expect(dueWorkdays(before, "2026-12-09", weekdays)).toEqual([]);
    expect(dueWorkdays(before, "2026-12-09", weekdays, { includeToday: true })).toEqual(["2026-12-10"]);
    expect(dueWorkdays(new Date("2026-12-10T17:30:00Z"), "2026-12-09", weekdays)).toEqual(["2026-12-10"]);
  });

  test("a machine asleep for days catches up every missed workday, oldest first", () => {
    expect(dueWorkdays(new Date("2026-12-16T08:00:00Z"), "2026-12-10", weekdays)).toEqual(["2026-12-11", "2026-12-14", "2026-12-15"]);
  });
});

describe("hours allocation", () => {
  test("splits by weight on a quarter-hour grid and keeps the exact total", () => {
    const hours = allocateHours(new Map([["A-1", 5], ["B-2", 1], ["C-3", 1]]), 7);
    expect([...hours.values()].reduce((sum, value) => sum + value, 0)).toBe(7);
    for (const value of hours.values()) expect(value * 4).toBe(Math.round(value * 4));
    expect(hours.get("A-1")!).toBeGreaterThan(hours.get("B-2")!);
  });

  test("nothing to split gives nothing", () => {
    expect(allocateHours(new Map(), 7).size).toBe(0);
    expect(allocateHours(new Map([["A-1", 1]]), 0).size).toBe(0);
  });
});

describe("ticket candidates", () => {
  test("reads the forms people write", () => {
    expect(ticketCandidates("TSK-10: caps")).toEqual(["TSK-10"]);
    expect(ticketCandidates("TSK 12 Slower timer")).toEqual(["TSK-12"]);
    expect(ticketCandidates("TSK-10,12 both")).toEqual(["TSK-10", "TSK-12"]);
    expect(ticketCandidates("feature/TSK-10-start-screen")).toEqual(["TSK-10"]);
    expect(ticketCandidates("GAMEX-36: Reuse particles")).toEqual(["GAMEX-36"]);
    expect(ticketCandidates("agent/project-manager-ask_34ae9d")).toEqual([]);
  });
});

describe("git output", () => {
  const authors = new Set(["dev@example.com"]);
  const line = (sha: string, at: number, email: string, source: string, subject: string) => [sha, at, email, source, subject].join("\x1f");

  test("keeps the operator's commits once, drops others and the controller's", () => {
    const out = [
      line("b", 200, "dev@example.com", "refs/heads/feature/TSK-1-x", "second"),
      line("a", 100, "Dev@Example.com", "refs/heads/main", "first"),
      line("a", 100, "dev@example.com", "refs/remotes/origin/main", "first"),
      line("c", 150, "someone@example.com", "refs/heads/main", "theirs"),
      line("d", 160, "noreply@delegatus.invalid", "refs/heads/main", "machine"),
    ].join("\n");
    expect(parseLog(out, authors)).toEqual([
      { sha: "a", at: 100, subject: "first", branch: "main" },
      { sha: "b", at: 200, subject: "second", branch: "feature/TSK-1-x" },
    ]);
  });

  test("maps each checked-out branch to its worktree", () => {
    const porcelain = "worktree /r/game\nHEAD 1\nbranch refs/heads/main\n\nworktree /r/game-agent-7\nHEAD 2\nbranch refs/heads/agent/dev-7\n";
    expect([...parseWorktrees(porcelain)]).toEqual([["main", "/r/game"], ["agent/dev-7", "/r/game-agent-7"]]);
  });
});

describe("commit to board task", () => {
  const repository: TrackedRepository = {
    project: "game", defaultTicket: null,
    scan: { root: "/r/game", commonDir: "/r/game/.git", commits: [], worktrees: new Map([["agent/dev-7", "/r/game-agent-7"]]) },
  };
  const session = (taskId: string, cwd: string, startAt: number, endAt: number, commonDir: string | null = "/r/game/.git"): TaskSession => ({ taskId, project: "game", cwd, commonDir, startAt, endAt });

  test("a commit on an agent's worktree branch belongs to that agent's task", () => {
    const sessions = [session("t-main", "/r/game", 0, 10_000), session("t-agent", "/r/game-agent-7", 0, 10_000)];
    expect(taskForCommit({ sha: "x", at: 5_000, subject: "s", branch: "agent/dev-7" }, repository, sessions)).toBe("t-agent");
  });

  test("in the main checkout, the session working at that moment, the latest started first", () => {
    const sessions = [session("early", "/r/game", 0, 10_000), session("late", "/r/game/src", 4_000, 10_000), session("gone", "/r/game", 0, 1_000)];
    expect(taskForCommit({ sha: "x", at: 5_000, subject: "s", branch: "main" }, repository, sessions)).toBe("late");
    expect(taskForCommit({ sha: "x", at: 50_000, subject: "s", branch: "main" }, repository, sessions)).toBeNull();
  });

  test("a deleted checkout still matches by project", () => {
    const sessions = [session("dead", "/r/game-agent-9", 0, 10_000, null)];
    expect(taskForCommit({ sha: "x", at: 5_000, subject: "s", branch: "agent/dev-9" }, repository, sessions)).toBe("dead");
  });

  test("a session in another repository never matches", () => {
    const sessions = [session("other", "/r/other", 0, 10_000, "/r/other/.git")];
    expect(taskForCommit({ sha: "x", at: 5_000, subject: "s", branch: "main" }, repository, sessions)).toBeNull();
  });
});

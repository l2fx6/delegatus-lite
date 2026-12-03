import { describe, expect, test } from "bun:test";

import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

import { boardColumnOf, columnOfStatus, lanePullRequestOf, readySubject, shiftTarget, type LanePullRequest, type ReadyInput } from "./boardColumns";

/* docs/design/board-columns.md §3.2, row by row. Fixed ids and times. */

const AT = "2026-11-07T10:00:00.000Z";
const CLOSED = "2026-11-07T12:00:00.000Z";
const task: BoardTask = { id: "t1", project: "fixture", text: "Board columns", status: "assigned", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT };

function lane(id: string, over: Partial<Pipeline> = {}): Pipeline {
  return { id, state: "completed", closedAt: CLOSED, runs: [], stages: [], taskIds: [task.id], ...over } as unknown as Pipeline;
}
function merge(state: string, prNumber: number | null = 24): Pipeline["merge"] {
  return { state, prNumber, repository: "owner/repo", requestedAt: CLOSED, chain: [] } as unknown as Pipeline["merge"];
}
function card(over: Partial<ReadyInput> = {}, lanes: Pipeline[] = [lane("l1")]): ReadyInput {
  return { task, status: "inbox", pipelines: lanes.map((pipeline) => ({ pipeline })), working: 0, reasons: [], ...over };
}
const open: LanePullRequest = { number: 24, url: "https://github.com/owner/repo/pull/24", state: "open" };
const prs = (map: Record<string, LanePullRequest>) => (id: string) => map[id] ?? null;

describe("boardColumnOf", () => {
  test("an optimistic write decides first; a write never targets Ready", () => {
    for (const [status, column] of [["done", "done"], ["assigned", "assigned"], ["blocked", "assigned"], ["inbox", "inbox"]] as const) {
      expect(boardColumnOf(card(), { override: status, pullRequest: prs({ l1: open }) }).column).toBe(column);
    }
  });

  test("derived Done is Done, even with an open PR on an older lane", () => {
    expect(boardColumnOf(card({ status: "done" }), { pullRequest: prs({ l1: open }) }).column).toBe("done");
  });

  test("a completed lane with an open or draft PR and no record is Ready, from Inbox and from In Progress", () => {
    for (const status of ["inbox", "assigned"] as TaskStatus[]) {
      const placed = boardColumnOf(card({ status }), { pullRequest: prs({ l1: open }) });
      expect(placed.column).toBe("ready");
      expect(placed.ready).toEqual({ pipelineId: "l1", pr: open, others: [] });
    }
    expect(boardColumnOf(card(), { pullRequest: prs({ l1: { ...open, state: "draft" } }) }).ready?.pr?.state).toBe("draft");
  });

  test("each live merge state and a blocked one is Ready; a blocked record with no PR yet too", () => {
    for (const state of ["queued", "checking", "waiting-checks", "updating", "merging", "blocked"]) {
      expect(boardColumnOf(card({}, [lane("l1", { merge: merge(state) })])).column).toBe("ready");
    }
    const noPr = boardColumnOf(card({}, [lane("l1", { merge: merge("blocked", null) })]));
    expect(noPr).toEqual({ column: "ready", ready: { pipelineId: "l1", pr: null, others: [] } });
  });

  test("a cancelled merge with an open PR is Ready; a refresh with its successor running is In Progress", () => {
    expect(boardColumnOf(card({}, [lane("l1", { merge: merge("cancelled") })]), { pullRequest: prs({ l1: open }) }).column).toBe("ready");
    const successor = lane("l2", { state: "running", closedAt: null });
    expect(boardColumnOf(card({ status: "assigned" }, [lane("l1", { merge: merge("refreshing") }), successor]), { pullRequest: prs({ l1: open }) }).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "assigned" }, [lane("l1", { merge: merge("refreshing") })]), { pullRequest: prs({ l1: open }) }).column).toBe("assigned");
  });

  test("a closed or merged PR without a live record leaves the derived status", () => {
    expect(boardColumnOf(card({ status: "inbox" }), { pullRequest: prs({ l1: { ...open, state: "closed" } }) }).column).toBe("inbox");
    expect(boardColumnOf(card({ status: "assigned" }), { pullRequest: prs({ l1: { ...open, state: "merged" } }) }).column).toBe("assigned");
    /* A record the runner holds while the forge already says closed. */
    expect(boardColumnOf(card({}, [lane("l1", { merge: merge("queued") })]), { pullRequest: prs({ l1: { ...open, state: "closed" } }) }).column).toBe("inbox");
    /* No PR and nothing to merge: today's derived return. */
    expect(boardColumnOf(card({ status: "inbox" })).column).toBe("inbox");
  });

  test("a hold, running work, a pending form or a conversation need keep the card In Progress", () => {
    const pr = { pullRequest: prs({ l1: open }) };
    expect(boardColumnOf(card({ status: "blocked", task: { ...task, status: "blocked", hold: { kind: "pr", note: "", ref: "31", by: "agent", since: AT } } as BoardTask }), pr).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "assigned", task: { ...task, hold: { kind: "operator", note: "x", by: "agent", since: AT } } as BoardTask }), pr).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "inbox", task: { ...task, hold: { kind: "operator", note: "Answer first", by: "operator", since: AT } } as BoardTask }), pr).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "assigned", working: 1 }), pr).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "assigned" }, [lane("l1"), lane("l2", { state: "running", closedAt: null })]), pr).column).toBe("assigned");
    const form = { ...task, prototypeReview: { waitingReviewId: "pr_1", latestReviewId: "pr_1", title: "Layout", rounds: 1, createdAt: AT } } as BoardTask;
    expect(boardColumnOf(card({ status: "assigned", task: form }), pr).column).toBe("assigned");
    expect(boardColumnOf(card({ status: "assigned", reasons: [{ subject: "conversation", key: "c1" }] }), pr).column).toBe("assigned");
  });

  test("the subject lane's own merge stop is allowed; another lane's stop is not", () => {
    const stopped = card({ reasons: [{ subject: "pipeline", key: "pipeline:l1:merge" }] }, [lane("l1", { merge: merge("blocked") })]);
    expect(boardColumnOf(stopped).column).toBe("ready");
    expect(boardColumnOf(card({ reasons: [{ subject: "pipeline", key: "pipeline:l9" }] }, [lane("l1", { merge: merge("blocked") })])).column).toBe("inbox");
  });

  test("a status write after the lane ended decides the column", () => {
    const later = { ...task, statusBy: { actor: { kind: "operator" }, from: "inbox", at: "2026-11-07T13:00:00.000Z" } } as BoardTask;
    expect(boardColumnOf(card({ status: "assigned", task: later }), { pullRequest: prs({ l1: open }) }).column).toBe("assigned");
    const earlier = { ...task, statusBy: { actor: { kind: "operator" }, from: "inbox", at: "2026-11-07T11:00:00.000Z" } } as BoardTask;
    expect(boardColumnOf(card({ status: "assigned", task: earlier }), { pullRequest: prs({ l1: open }) }).column).toBe("ready");
  });

  test("the newest completed lane is the subject and the others are named; a hidden lane is not one", () => {
    const older = lane("old", { closedAt: "2026-11-06T10:00:00.000Z" });
    const newer = lane("new", { closedAt: "2026-11-07T15:00:00.000Z" });
    const both = prs({ old: { ...open, number: 20 }, new: open });
    expect(readySubject(card({}, [older, newer]), both)).toEqual({ pipelineId: "new", pr: open, others: ["old"] });
    expect(readySubject(card({}, [older, { ...newer, hiddenAt: CLOSED } as Pipeline]), both)?.pipelineId).toBe("old");
    /* The newest lane is not awaiting a merge: the card is not Ready. */
    expect(readySubject(card({}, [older, newer]), prs({ old: open }))).toBeNull();
  });

  test("bands with no task keep today's place", () => {
    expect(boardColumnOf(card({ task: null, status: "inbox" })).column).toBe("inbox");
    expect(boardColumnOf(card({ task: null, status: "assigned" })).column).toBe("assigned");
  });
});

describe("column helpers", () => {
  test("written statuses map to writable columns", () => {
    expect((["inbox", "assigned", "blocked", "done"] as TaskStatus[]).map(columnOfStatus)).toEqual(["inbox", "assigned", "assigned", "done"]);
  });

  test("previous/next steps over the writable columns; Ready steps to In Progress and Done", () => {
    expect([shiftTarget("inbox", -1), shiftTarget("inbox", 1), shiftTarget("assigned", 1), shiftTarget("done", 1), shiftTarget("done", -1)]).toEqual([null, "assigned", "done", null, "assigned"]);
    expect([shiftTarget("ready", -1), shiftTarget("ready", 1)]).toEqual(["assigned", "done"]);
  });

  test("a lane's PR is its delivery PR, else its only PR", () => {
    const link = (number: number, via: string[]) => ({ key: `r#${number}`, kind: "pr" as const, repository: "r", number, url: `u${number}`, source: "auto" as const, via: via as never, state: "open" as const, checkedAt: null });
    expect(lanePullRequestOf({ links: [link(1, ["lane-branch"]), link(2, ["delivery-pr"])], noPr: false })?.number).toBe(2);
    expect(lanePullRequestOf({ links: [link(1, ["lane-branch"])], noPr: false })?.number).toBe(1);
    expect(lanePullRequestOf({ links: [link(1, ["manual"]), link(2, ["manual"])], noPr: false })).toBeNull();
    expect(lanePullRequestOf(null)).toBeNull();
  });
});

import { describe, expect, test } from "bun:test";

import { laneNeed } from "@/components/attention/needReason";
import type { KanbanCard } from "@/components/kanban/kanbanModel";
import { translate, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { TaskMotion } from "@/lib/tasks/motion";
import type { BoardTask, TaskHold } from "@/lib/tasks/types";

import { WAIT_HINT_MAX, dropRepeated, waitHint } from "./waitHint";

/* docs/design/board-columns.md §4: yellow exactly when there are words, and
   the words say what ends the wait, not the card line over again. */

const NOW = Date.parse("2026-11-07T12:00:00Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const en: TFunction = ((key: string, params?: Record<string, unknown>) => translate("en", key as never, params as never)) as TFunction;
const uk: TFunction = ((key: string, params?: Record<string, unknown>) => translate("uk", key as never, params as never)) as TFunction;
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

const motion = (key: TaskMotion["key"], reason: TaskMotion["reason"] = null): TaskMotion => ({ key, reason, since: iso(5), holdStillSet: false, due: false });
const hold = (kind: TaskHold["kind"], note = "", ref?: string): TaskHold => ({ kind, note, ...(ref ? { ref } : {}), by: "agent", since: iso(5) } as TaskHold);

const lane = (id: string, state: Pipeline["state"], extra: Partial<Pipeline> = {}): Pipeline => ({
  id, task: `Lane ${id}`, taskIds: ["t1"], project: "project-a", state, createdAt: iso(120), closedAt: state === "completed" ? iso(10) : null, stateDetail: null,
  stages: [{ id: "build", kind: "run", next: null, onFail: null }], cursor: { stageId: "build" }, srcConversationId: "conversation_seat",
  runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: iso(40), completedAt: iso(30), error: "committing the passed stage: fatal: index.lock exists" }] }],
  ...extra,
}) as unknown as Pipeline;

function card(extra: Partial<KanbanCard> = {}, pipelines: Pipeline[] = []): KanbanCard {
  const reasons = pipelines.flatMap((pipeline) => {
    const found = laneNeed(pipeline);
    return found && !found.cleared ? [found.need] : [];
  });
  return {
    needsYou: reasons.length > 0, reasons, members: [], working: 0, task: { id: "t1", status: "assigned" } as BoardTask, motion: motion("stopped"),
    pipelines: pipelines.map((pipeline) => ({ pipeline })),
    ...extra,
  } as unknown as KanbanCard;
}
const hint = (t: TFunction, value: KanbanCard, column: "inbox" | "assigned" | "ready" | "done" = "assigned", ready: Parameters<typeof waitHint>[2]["ready"] = null) =>
  waitHint(t, value, { column, ready, nowMs: NOW, clock });

describe("waitHint", () => {
  test("a pending decision form names its title, in en and uk", () => {
    const task = { id: "t1", status: "assigned", prototypeReview: { latestReviewId: "r1", waitingReviewId: "r1", title: "Board columns layout", rounds: 1, createdAt: iso(10) } } as unknown as BoardTask;
    const value = card({ task, needsYou: true, motion: motion("needs-you") });
    expect(hint(en, value)).toBe("Continues after your answer · Board columns layout");
    expect(hint(uk, value)).toBe("Продовжиться після вашої відповіді · Board columns layout");
  });

  test("a parked lane names its stop", () => {
    expect(hint(en, card({ motion: motion("needs-you") }, [lane("commit", "needs_decision")]))).toBe("Continues after your answer · the build commit failed");
  });

  test("a task hold names its kind and note, in en and uk", () => {
    const value = card({ task: { id: "t1", status: "blocked", hold: hold("pr", "rebase lands first", "31") } as BoardTask, motion: motion("waiting", hold("pr", "rebase lands first", "31")) });
    expect(hint(en, value)).toBe("Continues when PR #31 is merged · rebase lands first");
    expect(hint(uk, value)).toContain("#31");
    const limit = card({ task: { id: "t1", status: "blocked", hold: hold("limit") } as BoardTask, motion: motion("waiting", hold("limit")) });
    expect(hint(en, limit)).toBe("Resumes when the usage limit resets");
    const bare = card({ task: { id: "t1", status: "blocked", hold: hold("unstated") } as BoardTask, motion: motion("stopped", hold("unstated")) });
    expect(hint(en, bare)).toBe("Nothing says what ends the wait");
  });

  test("paused, and a draft PR on a Ready card", () => {
    expect(hint(en, card({ motion: motion("waiting", "paused") }))).toBe("Continues when you resume it");
    expect(hint(en, card(), "ready", { pipelineId: "l1", pr: { number: 3, url: "u", state: "draft" }, others: [] })).toBe("Mark the PR ready on GitHub");
    expect(hint(uk, card(), "ready", { pipelineId: "l1", pr: { number: 3, url: "u", state: "draft" }, others: [] })).toBe("Позначте PR готовим на GitHub");
  });

  test("a merge waiting on checks says so on a Ready card", () => {
    const waiting = lane("m1", "completed", { merge: { state: "waiting-checks", prNumber: 24, repository: "o/r", requestedAt: iso(12), chain: [] } as unknown as Pipeline["merge"] });
    expect(hint(en, card({ motion: motion("done") }, [waiting]), "ready")).toBe("Merges when the checks pass");
  });

  test("the form wins over a hold: the operator's answer comes first", () => {
    const task = { id: "t1", status: "blocked", hold: hold("pr", "", "31"), prototypeReview: { latestReviewId: "r1", waitingReviewId: "r1", title: "Pick one", rounds: 1, createdAt: iso(10) } } as unknown as BoardTask;
    expect(hint(en, card({ task, needsYou: true, motion: motion("needs-you", hold("pr", "", "31")) }))).toBe("Continues after your answer · Pick one");
  });

  test("no hint (so not yellow) for working, a hold still set while work runs, a stop with no reason, Inbox and Done", () => {
    expect(hint(en, card({ motion: motion("working"), working: 1 }))).toBeNull();
    expect(hint(en, card({ task: { id: "t1", status: "blocked", hold: hold("pr", "", "31") } as BoardTask, motion: { ...motion("working", hold("pr", "", "31")), holdStillSet: true }, working: 1 }))).toBeNull();
    expect(hint(en, card({ motion: motion("stopped") }))).toBeNull();
    expect(hint(en, card({ task: { id: "t1", status: "blocked" } as BoardTask, motion: motion("stopped") }))).toBe("Nothing says what ends the wait");
    const held = card({ task: { id: "t1", status: "blocked", hold: hold("pr", "", "31") } as BoardTask, motion: motion("waiting", hold("pr", "", "31")) });
    expect(hint(en, held, "inbox")).toBeNull();
    expect(hint(en, held, "done")).toBeNull();
    expect(hint(en, card({ motion: motion("done") }), "ready", { pipelineId: "l1", pr: { number: 3, url: "u", state: "open" }, others: [] })).toBeNull();
  });

  test("a long note without a clause break leaves the short lead", () => {
    const note = "word ".repeat(60).trim();
    const value = card({ task: { id: "t1", status: "blocked", hold: hold("external", note) } as BoardTask, motion: motion("waiting", hold("external", note)) });
    const line = hint(en, value)!;
    expect(line.length).toBeLessThanOrEqual(WAIT_HINT_MAX);
    expect(line).toBe("Continues when the outside party answers");
  });

  test("a long reason is cut at a whole clause and keeps the clause that names it", () => {
    const value = card({ task: { id: "t1", status: "blocked", hold: hold("external", "PR #2403 merge stopped: check privacy-publication failed on the shared runner for the third time") } as BoardTask, motion: motion("waiting", hold("external", "PR #2403 merge stopped: check privacy-publication failed on the shared runner for the third time")) });
    const line = hint(en, value)!;
    expect(line.length).toBeLessThanOrEqual(WAIT_HINT_MAX);
    expect(line.endsWith("…")).toBe(false);
    expect(line).toContain("PR #2403 merge stopped");
  });
});

describe("dropRepeated", () => {
  test("a clause the card already shows is left out, whatever its case and punctuation", () => {
    const visible = "Waiting for PR #31 · The shared dependency must land first";
    expect(dropRepeated("Continues when PR #31 is merged · The shared dependency must land first", visible)).toBe("Continues when PR #31 is merged");
    expect(dropRepeated("Continues after your answer · merge stopped: check privacy-publication failed", "Blocked. Merge stopped: check privacy-publication failed")).toBe("Continues after your answer");
  });

  test("what the card does not say stays, and a hint never empties", () => {
    expect(dropRepeated("Continues after your answer · Pick the wording", "Needs your answer")).toBe("Continues after your answer · Pick the wording");
    expect(dropRepeated("Mark the PR ready on GitHub", "Mark the PR ready on GitHub")).toBe("Mark the PR ready on GitHub");
    expect(dropRepeated("Continues after your answer · Keep the banner?", "Continues after your answer")).toBe("Keep the banner?");
  });
});

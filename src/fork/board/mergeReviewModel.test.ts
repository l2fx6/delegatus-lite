import { describe, expect, test } from "bun:test";

import type { MergeReadiness } from "@/lib/forge/mergeReadiness";
import { translate } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";

import { MAX_SCREENS, mediaState, mergeView, refusalOf, refusedView, reviewMedia, sameWords, type AlbumInput, type RoundInput } from "./mergeReviewModel";

/* docs/design/board-columns.md §6.3 and §7.2, from fixed facts. */

const lane = { id: "l1", stages: [{ id: "critic", effectiveRole: { roleId: "visual-critic" } }, { id: "build", effectiveRole: { roleId: "builder" } }] } as unknown as Pipeline;
const media = (url: string) => ({ url, available: true });
const round = (over: Partial<RoundInput> = {}): RoundInput => ({ createdAt: "2026-11-07T10:00:00Z", source: { pipelineId: "l1" }, variants: [{ frames: [], videos: [] }], ...over });
const album = (src: string, stageId: string, over: Partial<AlbumInput> = {}): AlbumInput => ({ src, name: decodeURIComponent(src.split("/").at(-1)!).split("/").at(-1)!, via: "named", source: { stage: { pipelineId: "l1", stageId } }, ...over });
const artifact = (name: string) => `/api/artifact?path=%2Fevidence%2F${name}`;

describe("review media", () => {
  test("paired originals make a compare; frames without one are screens; videos play", () => {
    const rounds = [round({ variants: [{ frames: [{ caption: "Board", image: media("/after.png"), original: media("/before.png") }, { caption: "New panel", image: media("/new.png") }], videos: [{ caption: "Card flight", media: media("/flight.webm") }] }] })];
    const found = reviewMedia(lane, rounds, []);
    expect(found).toEqual({ pairs: [{ before: "/before.png", after: "/after.png", caption: "Board" }], videos: [{ src: "/flight.webm", caption: "Card flight" }], screens: [{ src: "/new.png", caption: "New panel" }], more: 0 });
    expect(mediaState(found)).toBe("mixed");
  });

  test("each single kind names itself; nothing is summary-only; unloaded is loading", () => {
    expect(mediaState(reviewMedia(lane, [round({ variants: [{ frames: [{ caption: "a", image: media("/a.png"), original: media("/b.png") }], videos: [] }] })], []))).toBe("compare");
    expect(mediaState(reviewMedia(lane, [round({ variants: [{ frames: [], videos: [{ caption: "v", media: media("/v.mp4") }] }] })], []))).toBe("video");
    expect(mediaState(reviewMedia(lane, [], [album(artifact("frame.png"), "build")]))).toBe("screens");
    expect(mediaState(reviewMedia(lane, [], []))).toBe("summary-only");
    expect(mediaState(null)).toBe("loading");
  });

  test("only the subject lane's rounds and named album files count; references an agent read are left out", () => {
    const other = round({ source: { pipelineId: "l2" }, variants: [{ frames: [{ caption: "x", image: media("/x.png") }], videos: [] }] });
    const read = album(artifact("ref.png"), "build", { via: "read" });
    const pasted = album("/api/tasks/t1/album/image?id=1", "build", { via: "pasted" });
    const foreign = album(artifact("f.png"), "build", { source: { stage: { pipelineId: "l2", stageId: "build" } } });
    const missing = round({ variants: [{ frames: [{ caption: "gone", image: { url: null, available: false } }], videos: [] }] });
    expect(mediaState(reviewMedia(lane, [other, missing], [read, pasted, foreign]))).toBe("summary-only");
  });

  test("the visual critic's frames come before evidence files, album videos play, and caps leave the rest in the album", () => {
    const found = reviewMedia(lane, [], [album(artifact("e1.png"), "build"), album("/api/tasks/t1/album/image?id=9", "critic"), album(artifact("clip.mp4"), "build", { kind: "video" })]);
    expect(found.screens.map((screen) => screen.src)).toEqual(["/api/tasks/t1/album/image?id=9", artifact("e1.png")]);
    expect(found.videos).toEqual([{ src: artifact("clip.mp4"), caption: "clip.mp4" }]);
    const many = reviewMedia(lane, [], Array.from({ length: MAX_SCREENS + 3 }, (_, index) => album(artifact(`s${index}.png`), "build")));
    expect([many.screens.length, many.more]).toEqual([MAX_SCREENS, 3]);
  });
});

const ready: MergeReadiness = { pr: { number: 24, url: "https://github.com/o/r/pull/24", state: "open", isDraft: false, head: "a".repeat(40) }, reviewedHead: "a".repeat(40), headInChain: true,
  checks: [{ name: "build", verdict: "green" }, { name: "privacy-publication", verdict: "green" }], mergeStateStatus: "CLEAN", reviewPassed: true, reviews: [], readAt: "2026-11-07T12:00:00Z" };
const completed = { state: "completed" } as Pick<Pipeline, "merge" | "state">;
const withMerge = (state: string, extra: Record<string, unknown> = {}) => ({ state: "completed", merge: { state, prNumber: 24, requestedAt: "2026-11-07T11:48:00Z", reason: null, ...extra } } as unknown as Pick<Pipeline, "merge" | "state">);
const pr = { number: 24, url: "https://github.com/o/r/pull/24", state: "open" as const };

describe("merge state", () => {
  test("every footer state from fixed facts", () => {
    const cases: Array<[Parameters<typeof mergeView>[0], string, string | null, boolean]> = [
      [{ pipeline: completed, pr, readiness: ready }, "ready", "merge", true],
      [{ pipeline: completed, pr, readiness: { ...ready, checks: [{ name: "build", verdict: "pending" }] } }, "checks-pending", "merge", true],
      [{ pipeline: completed, pr, readiness: { ...ready, checks: [] } }, "no-checks", "merge", true],
      [{ pipeline: completed, pr, readiness: { ...ready, checks: [{ name: "privacy-publication", verdict: "red" }, { name: "build", verdict: "pending" }] } }, "checks-red", "merge", false],
      [{ pipeline: completed, pr, readiness: { ...ready, headInChain: false, pr: { ...ready.pr!, head: "b".repeat(40) } } }, "head-mismatch", "merge", false],
      [{ pipeline: completed, pr: { ...pr, state: "draft" }, readiness: ready }, "draft", "merge", false],
      [{ pipeline: completed, pr, readiness: { ...ready, pr: { ...ready.pr!, isDraft: true } } }, "draft", "merge", false],
      [{ pipeline: completed, pr, readiness: { ...ready, reviewPassed: false } }, "no-review", "merge", false],
      [{ pipeline: completed, pr, readiness: { ...ready, pr: null, error: "gh: not signed in" } }, "readiness-unknown", "merge", true],
      [{ pipeline: completed, pr: null, readiness: { ...ready, pr: null, error: "no pull request is linked to this lane" } }, "no-pr", "merge", false],
      [{ pipeline: completed, pr, readiness: null }, "loading", "merge", false],
      [{ pipeline: withMerge("queued"), pr, readiness: ready }, "waiting", null, false],
      [{ pipeline: withMerge("waiting-checks"), pr, readiness: ready }, "waiting", null, false],
      [{ pipeline: withMerge("updating"), pr, readiness: ready }, "updating", null, false],
      [{ pipeline: withMerge("merging"), pr, readiness: ready }, "merging", null, false],
      [{ pipeline: withMerge("blocked", { reason: "conflict with the base branch" }), pr, readiness: ready }, "blocked", "retry", true],
      /* A stopped merge whose read already shows the failed check offers what checks-red offers. */
      [{ pipeline: withMerge("blocked", { reason: "check privacy-publication failed" }), pr, readiness: { ...ready, checks: [{ name: "privacy-publication", verdict: "red" }] } }, "checks-red", "merge", false],
      [{ pipeline: withMerge("blocked", { reason: "conflict" }), pr: { ...pr, state: "draft" }, readiness: ready }, "draft", "merge", false],
      [{ pipeline: withMerge("blocked", { reason: "conflict" }), pr, readiness: null }, "blocked", "retry", true],
      [{ pipeline: completed, pr, readiness: ready, requested: true }, "requested", null, false],
      [{ pipeline: withMerge("merged"), pr, readiness: ready }, "merged", null, false],
      [{ pipeline: completed, pr: { ...pr, state: "merged" }, readiness: null }, "merged", null, false],
      [{ pipeline: completed, pr: { ...pr, state: "closed" }, readiness: ready }, "closed", null, false],
      /* A cancelled record (the setting went off) offers Merge again. */
      [{ pipeline: withMerge("cancelled"), pr, readiness: ready }, "ready", "merge", true],
    ];
    for (const [input, key, button, enabled] of cases) {
      const view = mergeView(input);
      expect([view.key, view.button, view.enabled]).toEqual([key as never, button as never, enabled]);
    }
    expect(mergeView(cases[3]![0]).check).toBe("privacy-publication");
    expect(mergeView(cases[4]![0])).toMatchObject({ head: "bbbbbbb", reviewed: "aaaaaaa" });
  });

  test("two neighbouring states never share their headline", () => {
    const keys = ["ready", "checksPending", "checksRed", "headMismatch", "draft", "noReview", "unknown", "waiting", "updating", "merging", "merged", "noPr", "closed", "blocked", "requested", "refused"] as const;
    for (const locale of ["en", "uk"] as const) {
      const words = keys.map((key) => translate(locale, `fork.review.title.${key}`));
      expect(new Set(words).size).toBe(words.length);
    }
  });
});

describe("refusals", () => {
  test("each server reason maps to its sentence; a stale record refreshes; an unknown reason keeps the server's words", () => {
    expect(refusalOf("only a completed pipeline can queue its merge")).toEqual({ key: "fork.review.refused.notFinished" });
    expect(refusalOf("only a completed pipeline can retry its merge")).toEqual({ key: "fork.review.refused.notFinished" });
    expect(refusalOf("lane is hidden")).toEqual({ key: "fork.review.refused.hidden" });
    expect(refusalOf("lane already has a merge record")).toEqual({ refresh: true });
    expect(refusalOf("lane has no passed commit")).toEqual({ key: "fork.review.refused.noReview" });
    expect(refusalOf("lane has not met the review merge bar")).toEqual({ key: "fork.review.refused.noReview" });
    expect(refusalOf("no pull request is required")).toEqual({ key: "fork.review.refused.nothingToMerge" });
    expect(refusalOf("comparison lane does not own publication")).toEqual({ key: "fork.review.refused.comparison" });
    expect(refusalOf("lane has no resolved repository")).toEqual({ key: "fork.review.refused.noRepository" });
    expect(refusalOf("the merge is waiting-checks; only a stopped merge can be tried again")).toEqual({ refresh: true });
    expect(refusalOf("only the operator can merge outside the merge setting")).toEqual({ key: "fork.review.refused.other", reason: "only the operator can merge outside the merge setting" });
  });
});

describe("the view after a refusal", () => {
  const view = mergeView({ pipeline: completed, pr, readiness: ready });
  test("a named refusal names itself and turns Merge off; one the screen has no word for keeps the press; a network failure changes nothing", () => {
    expect(refusedView(view, { key: "fork.review.refused.noReview" })).toMatchObject({ key: "refused", button: "merge", enabled: false });
    expect(refusedView(view, { key: "fork.review.refused.other", reason: "x" })).toMatchObject({ key: "refused", button: "merge", enabled: true });
    expect(refusedView(view, { key: "fork.review.refused.network" })).toBe(view);
    expect(refusedView(view, { refresh: true })).toBe(view);
    expect(refusedView(view, null)).toBe(view);
  });
});

describe("one line said twice", () => {
  test("inflected forms of the same words match; a different line does not", () => {
    expect(sameWords("Keep the queue receipt after a retry", "Keeps the queue receipt after a retry.")).toBe(true);
    expect(sameWords("Зберігати квитанцію черги", "Зберігає квитанцію черги")).toBe(true);
    expect(sameWords("Зберегти квитанцію черги після повтору", "Зберігає квитанцію черги після повтору")).toBe(true);
    expect(sameWords("Зберегти квитанцію черги", "Зберігає квитанцію черги після повтору")).toBe(false);
    expect(sameWords("Зберегти квитанцію черги", "Видаляє квитанцію черги")).toBe(false);
    expect(sameWords("Keep the queue receipt", "Keep the queue receipt after a retry")).toBe(false);
    expect(sameWords("Fix the export", "Fixture of the export")).toBe(false);
    expect(sameWords("", "")).toBe(false);
  });
});

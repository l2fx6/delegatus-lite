import type { MergeReadiness } from "@/lib/forge/mergeReadiness";
import type { MessageKey } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";

import type { LanePullRequest } from "./boardColumns";

/*
 * The review screen's states (docs/design/board-columns.md §6.3), from the
 * facts its reads loaded. Pure, so a test names every state without React.
 */

/* ── Media ────────────────────────────────────────────────────────────── */

export const MAX_PAIRS = 6;
export const MAX_VIDEOS = 4;
export const MAX_SCREENS = 12;

/** What the screen reads of a prototype round (`GET /api/tasks/[id]/prototypes`). */
export interface RoundInput {
  createdAt: string;
  source: { pipelineId?: string };
  variants: Array<{
    frames: Array<{ caption: string; image: { url: string | null; available: boolean }; original?: { url: string | null; available: boolean } }>;
    videos: Array<{ caption: string; media: { url: string | null; available: boolean } }>;
  }>;
}

/** What the screen reads of an album item (`GET /api/tasks/[id]/album`). */
export interface AlbumInput {
  src: string;
  name: string | null;
  via: "read" | "pasted" | "named";
  kind?: "image" | "video";
  source: { stage?: { pipelineId: string; stageId: string } };
}

export interface ReviewMedia {
  pairs: Array<{ before: string; after: string; caption: string }>;
  videos: Array<{ src: string; caption: string }>;
  screens: Array<{ src: string; caption: string }>;
  /** Media past the caps, which the album still holds. */
  more: number;
}

export type MediaState = "loading" | "compare" | "video" | "screens" | "mixed" | "summary-only";

const evidenceFile = (src: string) => src.startsWith("/api/artifact?");

/**
 * §6.2: paired originals from the subject lane's prototype rounds, newest
 * first; videos from those rounds, then album videos the lane named; screens
 * from round frames with no original, then the lane's own album pictures
 * (visual critic first, then evidence files). Pictures an agent only read or
 * was pasted are references, not the lane's result.
 */
export function reviewMedia(pipeline: Pick<Pipeline, "id" | "stages">, rounds: readonly RoundInput[], album: readonly AlbumInput[]): ReviewMedia {
  const own = [...rounds].filter((round) => round.source.pipelineId === pipeline.id)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const pairs: ReviewMedia["pairs"] = [];
  const videos: ReviewMedia["videos"] = [];
  const screens: ReviewMedia["screens"] = [];
  for (const round of own) for (const variant of round.variants) {
    for (const frame of variant.frames) {
      if (!frame.image.available || !frame.image.url) continue;
      if (frame.original?.available && frame.original.url) pairs.push({ before: frame.original.url, after: frame.image.url, caption: frame.caption });
      else screens.push({ src: frame.image.url, caption: frame.caption });
    }
    for (const video of variant.videos) if (video.media.available && video.media.url) videos.push({ src: video.media.url, caption: video.caption });
  }
  const roles = new Map(pipeline.stages.map((stage) => [stage.id, stage.effectiveRole?.roleId ?? stage.role?.roleId ?? null] as const));
  const lane = album.filter((item) => item.via === "named" && item.source.stage?.pipelineId === pipeline.id);
  const critic = (item: AlbumInput) => roles.get(item.source.stage!.stageId) === "visual-critic";
  for (const item of lane) if (item.kind === "video" && evidenceFile(item.src)) videos.push({ src: item.src, caption: item.name ?? "" });
  const pictures = lane.filter((item) => item.kind !== "video" && (critic(item) || evidenceFile(item.src)));
  for (const item of [...pictures.filter(critic), ...pictures.filter((item) => !critic(item))]) {
    if (!screens.some((screen) => screen.src === item.src)) screens.push({ src: item.src, caption: item.name ?? "" });
  }
  const more = Math.max(0, pairs.length - MAX_PAIRS) + Math.max(0, videos.length - MAX_VIDEOS) + Math.max(0, screens.length - MAX_SCREENS);
  return { pairs: pairs.slice(0, MAX_PAIRS), videos: videos.slice(0, MAX_VIDEOS), screens: screens.slice(0, MAX_SCREENS), more };
}

export function mediaState(media: ReviewMedia | null): MediaState {
  if (!media) return "loading";
  const kinds = [media.pairs.length > 0, media.videos.length > 0, media.screens.length > 0].filter(Boolean).length;
  if (kinds === 0) return "summary-only";
  if (kinds > 1) return "mixed";
  return media.pairs.length ? "compare" : media.videos.length ? "video" : "screens";
}

/* ── Merge ────────────────────────────────────────────────────────────── */

export type MergeStateKey =
  | "loading" | "ready" | "checks-pending" | "no-checks" | "checks-red" | "head-mismatch" | "draft" | "no-review" | "readiness-unknown"
  | "no-pr" | "waiting" | "updating" | "merging" | "blocked" | "requested" | "refused" | "merged" | "closed";

export interface MergeView {
  key: MergeStateKey;
  /** The footer's button: Merge, «Try the merge again», or none. */
  button: "merge" | "retry" | null;
  enabled: boolean;
  /** Values the footer's sentence names. */
  pr: number | null;
  check?: string;
  head?: string;
  reviewed?: string;
  reason?: string | null;
  /** When the runner started waiting, epoch ms. */
  since?: number | null;
}

const short = (sha: string | null | undefined) => (sha ?? "").slice(0, 7);

export function mergeView({ pipeline, pr, readiness, requested = false }: {
  pipeline: Pick<Pipeline, "merge" | "state">;
  pr: LanePullRequest | null;
  readiness: MergeReadiness | null;
  /** The operator's press was accepted and the board has not yet carried the record. */
  requested?: boolean;
}): MergeView {
  const merge = pipeline.merge;
  const number = merge?.prNumber ?? pr?.number ?? readiness?.pr?.number ?? null;
  const base = { pr: number };
  if (merge?.state === "merged" || pr?.state === "merged" || readiness?.pr?.state === "merged") return { ...base, key: "merged", button: null, enabled: false };
  if (pr?.state === "closed" || readiness?.pr?.state === "closed") return { ...base, key: "closed", button: null, enabled: false };
  if (merge && ["queued", "checking", "waiting-checks"].includes(merge.state)) return { ...base, key: "waiting", button: null, enabled: false, since: Date.parse(merge.requestedAt) || null };
  if (merge?.state === "updating" || merge?.state === "refreshing") return { ...base, key: "updating", button: null, enabled: false };
  if (merge?.state === "merging") return { ...base, key: "merging", button: null, enabled: false };
  /* What the readiness read says about the PR now: the same words whether or not a merge was tried and stopped. */
  const facts = (): MergeView => {
    if (!readiness) return { ...base, key: "loading", button: "merge", enabled: false };
    if (!readiness.reviewPassed) return { ...base, key: "no-review", button: "merge", enabled: false };
    if (!number) return { ...base, key: "no-pr", button: "merge", enabled: false };
    if (readiness.pr?.isDraft || pr?.state === "draft") return { ...base, key: "draft", button: "merge", enabled: false };
    if (readiness.error || !readiness.pr) return { ...base, key: "readiness-unknown", button: "merge", enabled: true, reason: readiness.error ?? null };
    if (readiness.headInChain === false) return { ...base, key: "head-mismatch", button: "merge", enabled: false, head: short(readiness.pr.head), reviewed: short(readiness.reviewedHead) };
    const red = readiness.checks.find((check) => check.verdict === "red");
    if (red) return { ...base, key: "checks-red", button: "merge", enabled: false, check: red.name };
    if (readiness.checks.some((check) => check.verdict === "pending")) return { ...base, key: "checks-pending", button: "merge", enabled: true };
    if (!readiness.checks.length) return { ...base, key: "no-checks", button: "merge", enabled: true };
    return { ...base, key: "ready", button: "merge", enabled: true };
  };
  if (merge?.state === "blocked") {
    /* A retry the read already knows will be refused is not offered. */
    const known = facts();
    return known.button && !known.enabled && known.key !== "loading" ? known : { ...base, key: "blocked", button: "retry", enabled: true, reason: merge.reason };
  }
  if (requested) return { ...base, key: "requested", button: null, enabled: false };
  return facts();
}

/* ── Refusals (§7.2) ──────────────────────────────────────────────────── */

export type Refusal = { key: MessageKey; reason?: string } | { refresh: true };

const REFUSALS: Array<[RegExp, MessageKey | "refresh"]> = [
  [/^only a completed pipeline can (?:queue|retry) its merge/, "fork.review.refused.notFinished"],
  [/^lane is hidden/, "fork.review.refused.hidden"],
  [/^lane already has a merge record/, "refresh"],
  [/^the merge is [\w-]+; only a stopped merge can be tried again/, "refresh"],
  [/^lane has no passed commit|^lane has not met the review merge bar/, "fork.review.refused.noReview"],
  [/^no pull request is required/, "fork.review.refused.nothingToMerge"],
  [/^comparison lane does not own publication/, "fork.review.refused.comparison"],
  [/^lane has no resolved repository/, "fork.review.refused.noRepository"],
];

/** The sentence a refusal shows; an unknown reason is shown in the server's words. */
export function refusalOf(error: string): Refusal {
  for (const [pattern, key] of REFUSALS) if (pattern.test(error)) return key === "refresh" ? { refresh: true } : { key };
  return { key: "fork.review.refused.other", reason: error };
}

/** The view once the server refused the press: a refusal it named for this lane stands until pressed again, so Merge is off; a reason this screen has no word for may pass, so the press stays. */
export function refusedView(view: MergeView, refusal: Refusal | null): MergeView {
  if (!refusal || !("key" in refusal) || refusal.key === "fork.review.refused.network") return view;
  return { ...view, key: "refused", button: "merge", enabled: refusal.key === "fork.review.refused.other" };
}

const wordsOf = (text: string) => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const sameWord = (a: string, b: string) => {
  if (a === b) return true;
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared += 1;
  return shared >= 3 && shared >= Math.max(a.length, b.length) - 3;
};

/** The infinitive and the third person of a Ukrainian verb ("зберегти" / "зберігає") change the stem's tail; the lead word of a line may differ that much when it is Cyrillic and the rest of the line is the same. */
const sameLeadVerb = (a: string, b: string) => {
  if (!/^\p{Script=Cyrillic}+$/u.test(a) || !/^\p{Script=Cyrillic}+$/u.test(b)) return false;
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared += 1;
  return shared >= 4 && shared * 2 >= Math.min(a.length, b.length);
};

/** Two lines that say one thing in inflected forms ("Keep the queue receipt" / "Keeps the queue receipt"): the screen draws it once. */
export function sameWords(a: string, b: string): boolean {
  const left = wordsOf(a), right = wordsOf(b);
  return left.length > 0 && left.length === right.length
    && left.every((word, index) => sameWord(word, right[index]!) || (index === 0 && left.length > 1 && sameLeadVerb(word, right[0]!)));
}

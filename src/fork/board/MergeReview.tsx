"use client";

import { GitMerge, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { ImageGalleryProvider, Lightbox, type GalleryImage } from "@/components/feed/Lightbox";
import { TaskAlbum } from "@/components/taskAlbum/TaskAlbum";
import { Z } from "@/components/layers";
import { mergeReasonText } from "@/components/pipelines/pipelineBlockModel";
import { stageChipLabel, stageNames } from "@/components/pipelines/pipelineModel";
import { fmtAgeSeconds } from "@/components/utils";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import type { MergeReadiness } from "@/lib/forge/mergeReadiness";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import type { LanePullRequest } from "./boardColumns";
import { mediaState, mergeView, refusedView, reviewMedia, sameWords, type MergeView, type ReviewMedia } from "./mergeReviewModel";
import { useMergeReview, type MergeReviewPorts } from "./useMergeReview";

/*
 * The Ready To Merge review screen (docs/design/board-columns.md §6): what
 * changed, the lane's media (before/after, video, screens), its review
 * verdicts and PR checks, the PR link and the Merge button, which asks the
 * existing merge runner for this one lane (§7). A dialog: focus stays inside,
 * Escape and the backdrop close it, and focus returns to the card.
 */

export interface MergeReviewProps {
  task: BoardTask;
  title: string;
  pipeline: Pipeline;
  pr: LanePullRequest | null;
  /** Other lanes of the card that qualify too. */
  others: number;
  nowMs: number;
  onClose: () => void;
  ports?: MergeReviewPorts;
}

const GITHUB_BUSY = /busy/i;
const upFirst = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);
const TITLE_KEY = {
  loading: "fork.review.title.loading", ready: "fork.review.title.ready", "checks-pending": "fork.review.title.checksPending", "no-checks": "fork.review.title.noChecks",
  "checks-red": "fork.review.title.checksRed", "head-mismatch": "fork.review.title.headMismatch", draft: "fork.review.title.draft", "no-review": "fork.review.title.noReview",
  "readiness-unknown": "fork.review.title.unknown", "no-pr": "fork.review.title.noPr", waiting: "fork.review.title.waiting", updating: "fork.review.title.updating",
  merging: "fork.review.title.merging", blocked: "fork.review.title.blocked", requested: "fork.review.title.requested", refused: "fork.review.title.refused", merged: "fork.review.title.merged", closed: "fork.review.title.closed",
} as const satisfies Record<MergeView["key"], MessageKey>;

function footerParts(t: TFunction, view: MergeView, pipeline: Pipeline, nowMs: number, refusal: string | null): { title: string; detail: string | null } {
  const title = t(TITLE_KEY[view.key]);
  switch (view.key) {
    case "checks-pending": return { title, detail: t("fork.review.detail.checksPending") };
    case "checks-red": return { title, detail: t("fork.review.detail.checksRed", { name: view.check ?? "" }) };
    case "head-mismatch": return { title, detail: t("fork.review.detail.headMismatch", { head: view.head ?? "", reviewed: view.reviewed ?? "" }) };
    case "draft": return { title, detail: t("fork.review.detail.draft") };
    case "no-review": return { title, detail: t("fork.review.detail.noReview") };
    case "readiness-unknown": return { title, detail: t(GITHUB_BUSY.test(view.reason ?? "") ? "fork.review.detail.unknownBusy" : "fork.review.detail.unknown") };
    case "no-pr": return { title, detail: t("fork.review.detail.noPr") };
    case "waiting": return { title, detail: t("fork.review.detail.waiting", { age: fmtAgeSeconds(Math.max(0, (nowMs - (view.since ?? nowMs)) / 1000)) }) };
    case "requested": return { title, detail: t("fork.review.detail.requested") };
    case "refused": return { title, detail: refusal };
    case "blocked": return { title, detail: upFirst(mergeReasonText(t, pipeline.merge?.reason ?? view.reason ?? null)) };
    default: return { title, detail: null };
  }
}

function ChecksSection({ readiness, names }: { readiness: MergeReadiness | null; names: Map<string, string> }) {
  const { t } = useLocale();
  const reviews = readiness?.reviews ?? [];
  const checks = readiness?.checks ?? [];
  const notGreen = checks.filter((check) => check.verdict !== "green");
  return (
    <section className="merge-review-section" aria-labelledby="merge-review-checks" data-merge-review-checks="">
      <h3 id="merge-review-checks">{t("fork.review.checks")}</h3>
      {!readiness ? <p className="merge-review-muted">{t("fork.review.prChecks.loading")}</p> : (
        <ul className="merge-review-rows">
          {reviews.length ? reviews.map((review) => (
            <li key={review.stageId} data-review-verdict={review.verdict}>
              <span className="merge-review-row-head"><strong>{names.get(review.stageId) ?? review.stageId}</strong> · <span className="merge-review-verdict">{t(`fork.review.verdict.${review.verdict}`)}</span></span>
              {review.summary ? <span className="merge-review-row-line" title={review.summary}>{review.summary}</span> : null}
            </li>
          )) : <li data-review-verdict="none">{t("fork.review.noReviewRan")}</li>}
          {readiness.error ? <li data-pr-checks="unread">{t("fork.review.prChecks.unread")}</li> : !checks.length ? <li data-pr-checks="none">{t("fork.review.prChecks.none")}</li>
            : !notGreen.length ? <li data-pr-checks="green">{t("fork.review.prChecks.allGreen", { count: checks.length, name: checks[0]!.name })}</li>
              : notGreen.map((check) => (
                <li key={check.name} data-pr-check={check.verdict}>{t(check.verdict === "red" ? "fork.review.prChecks.failed" : "fork.review.prChecks.pending", { name: check.name })}</li>
              ))}
        </ul>
      )}
    </section>
  );
}

function MediaSection({ media, state, indexing, failed, onOpen, onAlbum }: { media: ReviewMedia | null; state: ReturnType<typeof mediaState>; indexing: boolean; failed: boolean; onOpen: (image: GalleryImage, all: GalleryImage[]) => void; onAlbum: () => void }) {
  const { t } = useLocale();
  if (state === "loading") return <p className="merge-review-muted" data-merge-review-media="loading">{t("fork.review.loading")}</p>;
  const unavailable = failed ? <p role="alert" className="merge-review-muted" data-merge-review-media-error="">{t("fork.review.mediaUnavailable")} <button type="button" className="merge-review-link" onClick={onAlbum}>{t("fork.review.openAlbum")}</button></p> : null;
  if (!media || state === "summary-only") return unavailable ?? (indexing ? <p className="merge-review-muted" data-merge-review-media="indexing">{t("fork.review.indexing")}</p> : null);
  const gallery: GalleryImage[] = [
    ...media.pairs.map((pair) => ({ src: pair.after, alt: pair.caption, caption: pair.caption, before: { src: pair.before, alt: pair.caption, caption: t("fork.review.before") } })),
    ...media.screens.map((screen) => ({ src: screen.src, alt: screen.caption, caption: screen.caption })),
  ];
  return (
    <div className="merge-review-media" data-merge-review-media={state}>
      {unavailable}
      {media.pairs.length ? (
        <section className="merge-review-section" aria-labelledby="merge-review-compare">
          <h3 id="merge-review-compare">{t("fork.review.compare")}</h3>
          {media.pairs.map((pair, index) => (
            <figure key={`${pair.after}-${index}`} className="merge-review-pair" data-merge-review-pair="">
              {([["before", pair.before], ["after", pair.after]] as const).map(([side, src]) => (
                <button key={side} type="button" className="merge-review-shot" onClick={() => onOpen(gallery[index]!, gallery)}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- local evidence served by the Viewer */}
                  <img src={src} alt={`${pair.caption} — ${t(`fork.review.${side}`)}`} loading="lazy" />
                  <span className="merge-review-caption" data-compare-caption={side}>{t(`fork.review.${side}`)}</span>
                </button>
              ))}
              {pair.caption ? <figcaption>{pair.caption}</figcaption> : null}
            </figure>
          ))}
        </section>
      ) : null}
      {media.videos.length ? (
        <section className="merge-review-section" aria-labelledby="merge-review-video">
          <h3 id="merge-review-video">{t("fork.review.video")}</h3>
          {media.videos.map((video, index) => (
            <figure key={`${video.src}-${index}`} className="merge-review-video">
              <video src={video.src} controls preload="metadata" data-merge-review-video="" />
              {video.caption ? <figcaption>{video.caption}</figcaption> : null}
            </figure>
          ))}
        </section>
      ) : null}
      {media.screens.length ? (
        <section className="merge-review-section" aria-labelledby="merge-review-screens">
          <h3 id="merge-review-screens">{t("fork.review.screens")}</h3>
          <div className="merge-review-grid">
            {media.screens.map((screen, index) => (
              <button key={`${screen.src}-${index}`} type="button" className="merge-review-shot" onClick={() => onOpen(gallery[media.pairs.length + index]!, gallery)}>
                {/* eslint-disable-next-line @next/next/no-img-element -- local evidence served by the Viewer */}
                <img src={screen.src} alt={screen.caption || t("fork.review.new")} loading="lazy" />
                <span className="merge-review-caption">{media.pairs.length ? screen.caption : t("fork.review.new")}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {media.more ? <button type="button" className="merge-review-link" data-merge-review-more={media.more} onClick={onAlbum}>{t("fork.review.moreInAlbum", { count: media.more })}</button> : null}
    </div>
  );
}

const FOCUSABLE = "a[href], button:not([disabled]), video[controls], [tabindex]:not([tabindex='-1'])";

export function MergeReview({ task, title, pipeline, pr, others, nowMs, onClose, ports }: MergeReviewProps) {
  const { t } = useLocale();
  const data = useMergeReview(task.id, pipeline.id, ports);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<{ image: GalleryImage; all: GalleryImage[] } | null>(null);
  const [albumOpen, setAlbumOpen] = useState(false);
  useOverlayEscape(onClose, open === null && !albumOpen);
  /* Restore the background before returning focus: an inert opener cannot be focused. */
  useEffect(() => {
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overlay = dialogRef.current?.parentElement;
    if (!overlay) return;
    const previous = [...document.body.children].filter((node): node is HTMLElement => node instanceof HTMLElement && node !== overlay)
      .map(node => ({ node, inert: node.inert }));
    for (const { node } of previous) node.inert = true;
    dialogRef.current?.querySelector<HTMLElement>("[data-merge-review-close]")?.focus({ preventScroll: true });
    return () => {
      for (const { node, inert } of previous) node.inert = inert;
      if (from?.isConnected) from.focus({ preventScroll: true });
    };
  }, []);
  const fullLane = useMemo(() => {
    if (!data.pipeline) return pipeline;
    const loaded = data.pipeline.merge;
    const live = pipeline.merge;
    const merge = !live || loaded && Date.parse(loaded.updatedAt) > Date.parse(live.updatedAt) ? loaded : live;
    return { ...pipeline, merge, runs: data.pipeline.runs, stages: data.pipeline.stages };
  }, [pipeline, data.pipeline]);
  const media = useMemo(() => (data.rounds && data.album ? reviewMedia(fullLane, data.rounds, data.album) : null), [fullLane, data.rounds, data.album]);
  const state = mediaState(media);
  const view = refusedView(mergeView({ pipeline: fullLane, pr, readiness: data.readiness, requested: data.requested }), data.refusal);
  const names = useMemo(() => {
    const named = stageNames(t, fullLane);
    const roles = fullLane.stages.map((stage) => [stage.id, stageChipLabel(t, stage)] as const);
    /* A stage id is an English word; the localized role names a reviewer when no other stage of the lane shares it. */
    for (const [id, role] of roles) if (roles.filter(([, other]) => other === role).length === 1) named.set(id, role);
    return named;
  }, [t, fullLane]);
  const refusal = data.refusal && "key" in data.refusal ? t(data.refusal.key, { reason: data.refusal.reason ?? "" }) : null;
  const foot = footerParts(t, view, fullLane, nowMs, refusal);
  const summary = task.summary;
  const writable = new Set(fullLane.stages.filter(stage => stage.effectiveRole?.access === "read-write").map(stage => stage.id));
  const lastReport = fullLane.runs.filter(run => writable.has(run.stageId)).flatMap(run => run.attempts)
    .filter(attempt => attempt.state === "passed" && attempt.report).sort((a, b) => Date.parse(b.completedAt ?? "") - Date.parse(a.completedAt ?? ""))[0]?.report;
  const laneSummary = lastReport?.taskSummary ?? (lastReport?.summary ? { headline: lastReport.result ?? "", text: lastReport.summary } : null);
  const shown = summary ?? laneSummary;
  const fallbackTitle = task.summary ? null : data.readiness?.pr?.title;
  const prNumber = view.pr;
  const prUrl = pr?.url ?? data.readiness?.pr?.url ?? null;
  const trap = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (!items.length) return;
    const first = items[0]!, last = items.at(-1)!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className={`fixed inset-0 ${Z.modal} flex items-center justify-center bg-black/40 p-6`}
      data-merge-review={pipeline.id}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("fork.review.dialog", { title })}
        data-media-state={state}
        className="merge-review flex min-h-0 flex-col overflow-hidden rounded-surface border border-border bg-card shadow-2"
        onKeyDown={trap}
      >
        <header className="merge-review-head">
          <GitMerge className="h-4 w-4 shrink-0 text-accent" aria-hidden />
          <h2 className="merge-review-title" title={title}>{title}</h2>
          {prNumber ? (
            prUrl ? <a className="merge-review-pr" href={prUrl} target="_blank" rel="noreferrer" data-merge-review-pr={prNumber}>#{prNumber}</a>
              : <span className="merge-review-pr" data-merge-review-pr={prNumber}>#{prNumber}</span>
          ) : <span className="merge-review-pr" data-merge-review-pr="none">{t("fork.review.noPr")}</span>}
          <button type="button" className="merge-review-close" aria-label={t("fork.review.close")} title={t("fork.review.close")} data-merge-review-close="" onClick={onClose}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        <div className="merge-review-body">
          <section className="merge-review-section" aria-labelledby="merge-review-changed" data-merge-review-summary="">
            <h3 id="merge-review-changed">{t("fork.review.whatChanged")}</h3>
            {shown ? (
              <>
                {shown.headline && !sameWords(shown.headline, title) ? <p className="merge-review-headline">{shown.headline}</p> : null}
                {shown.text ? <p className="merge-review-text">{shown.text}</p> : null}
              </>
            ) : <p className="merge-review-muted">{fallbackTitle || t("fork.review.noSummary")}</p>}
            {others ? <p className="merge-review-muted" data-merge-review-others={others}>{t("fork.review.otherLanes", { count: others })}</p> : null}
          </section>
          <MediaSection media={media} state={state} indexing={data.indexing} failed={data.mediaFailed} onOpen={(image, all) => setOpen({ image, all })} onAlbum={() => setAlbumOpen(true)} />
          <ChecksSection readiness={data.readiness} names={names} />
        </div>
        <footer className="merge-review-foot" data-merge-state={view.key}>
          <div className="merge-review-state">
            <span className="merge-review-state-text" data-merge-review-state-text="">
              <strong data-merge-review-state-title="">{foot.title}</strong>
              {foot.detail ? <span className="merge-review-state-detail" data-merge-review-state-detail="" {...(view.key === "refused" ? { role: "alert", "data-merge-review-refusal": "" } : {})}>{foot.detail}</span> : null}
            </span>
            {refusal && view.key !== "refused" ? <span className="merge-review-refusal" role="alert" data-merge-review-refusal="">{refusal}</span> : null}
          </div>
          {view.button ? (
            <button
              type="button"
              className="merge-review-merge"
              data-quiet={view.key === "readiness-unknown" ? "" : undefined}
              data-merge-review-button={view.button}
              disabled={!view.enabled || data.sending}
              onClick={() => void data.merge()}
            >
              <GitMerge className="h-4 w-4" aria-hidden />
              {data.sending ? t("fork.review.sending") : view.button === "retry" ? t("kanban.pipelineAct.label.retry-merge") : view.key === "readiness-unknown" || view.key === "checks-pending" ? t("fork.review.mergeWhenChecks") : t("fork.review.merge")}
            </button>
          ) : null}
        </footer>
      </div>
      {albumOpen ? <TaskAlbum taskId={task.id} title={title} pipelines={[pipeline]} files={[]} onClose={() => setAlbumOpen(false)} /> : null}
      {open ? (
        <ImageGalleryProvider value={() => open.all}>
          <Lightbox src={open.image.src} alt={open.image.alt} caption={open.image.caption} onClose={() => setOpen(null)} />
        </ImageGalleryProvider>
      ) : null}
    </div>,
    document.body,
  );
}

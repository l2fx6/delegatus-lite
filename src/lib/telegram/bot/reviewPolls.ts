import path from "node:path";
import { waitForStateLock } from "@/lib/state/lockWait";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { prototypeRoot } from "@/lib/prototypeReview/store";
import { findSeatRound, mutateSeatRound } from "@/lib/prototypeReview/seatRounds";
import { mutateTaskTelegramPolls, taskFeedSource } from "@/lib/tasks/store";
import type { PrototypeQuestion, PrototypeReviewRound } from "@/lib/prototypeReview/types";

export interface ReviewPollInput { id: string; taskId: string | null; questions: PrototypeQuestion[] }
/** Preserve how older senders classified questions when recovering their
 * stored schedules. New forms never create or send polls. */
function legacyPollSupported(question: PrototypeQuestion): boolean {
  return Boolean(question.text.trim()) && question.options.length >= 1 && question.options.length <= 12
    && question.options.every(option => Boolean(option.label.trim()));
}

const state = <T>(work: () => T) => waitForStateLock("telegram.review-polls.state", work, { waitMs: 5000 });
const findRound = (review: Pick<ReviewPollInput, "id" | "taskId">) => review.taskId === null ? findSeatRound(review.id)
  : taskFeedSource()?.get(review.taskId)?.prototypeReviews?.find(round => round.id === review.id);
function mutatePolls(review: Pick<ReviewPollInput, "id" | "taskId">, change: (held: PrototypeReviewRound["telegramPolls"]) => PrototypeReviewRound["telegramPolls"]) {
  if (review.taskId !== null) mutateTaskTelegramPolls(review.taskId, review.id, change);
  else mutateSeatRound(review.id, round => { round.telegramPolls = change(round.telegramPolls); });
}

/** Only a persisted poll schedule for this publication can need recovery.
 * Older sent forms have no schedule, so absence does not imply interruption. */
export function reviewPollsNeedRecovery(round: PrototypeReviewRound): boolean {
  if (round.telegramPost?.state !== "sent" || !round.questions?.length || round.questions.length > 7) return false;
  if (round.telegramPolls?.key !== round.telegramPost.key) return false;
  const polls = round.telegramPolls.questions;
  return round.questions.some(question => {
    const poll = polls.find(p => p.questionId === question.id);
    return !poll || poll.state === "pending";
  });
}

/** Shares the sender's lock so an active send settles before reconciliation.
 * The delivery sweep admits at most 16 rounds, each under the existing finite
 * file-lock wait and five-second async state admission. No API call is made. */
export async function reconcileReviewPolls(review: Pick<ReviewPollInput, "id" | "taskId">): Promise<void> {
  await withViewerOperation("telegram.review-polls", () =>
    withFileTransaction(path.join(prototypeRoot(), `${review.id}.polls.lock`), "Telegram review polls are busy", () => state(() => {
      const round = findRound(review);
      if (!round || !reviewPollsNeedRecovery(round)) return;
      const key = round.telegramPost!.key;
      const questions = round.questions!;
      mutatePolls(review, held => ({ key, questions: questions.map(question => {
        const previous = held?.key === key ? held.questions.find(p => p.questionId === question.id) : undefined;
        if (previous && previous.state !== "pending") return previous;
        if (previous) return { questionId: question.id, state: "uncertain", reason: "interrupted" };
        return legacyPollSupported(question)
          ? { questionId: question.id, state: "failed", reason: "interrupted_before_send" }
          : { questionId: question.id, state: "text-only", reason: "poll_limits" };
      }) }));
    })));
}

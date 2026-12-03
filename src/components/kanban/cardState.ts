import { attentionReason } from "@/components/attention";
import { roleNameById } from "@/components/builderCopy";
import { needLabel } from "@/components/attention/decision";
import type { NeedReason } from "@/components/attention/needReason";
import type { TFunction } from "@/lib/i18n";
import type { PrototypeReviewTarget } from "@/hooks/usePrototypeReview";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import type { FileEntry } from "@/lib/types";

import type { KanbanCard } from "./kanbanModel";

/*
 * Who has a card now (docs/design/calm-task-cards-build.md §5): one owner per
 * card, from what the server already stamps (the route) and the client already
 * reads (the members' needs and the task's decision round). The cause only
 * picks the words. Pure: the closed card's state line, its dot and «Answer»
 * all read it, and a test reads it without React.
 */

export type CardOwner = "you" | "seat" | "waiting" | "working" | "done";

const parseMs = (stamp: string | null | undefined): number | null => {
  const value = Date.parse(stamp ?? "");
  return Number.isFinite(value) ? value : null;
};

export type CardSubject =
  /** A decision form waits: the task's own round. */
  | { kind: "form"; taskId: string | null; reviewId: string; title: string | null }
  /** The operator's own reason on a member conversation. */
  | { kind: "conversation"; need: Extract<NeedReason, { subject: "conversation" }> }
  /** A member's ask the seat answers first. */
  | { kind: "seat-conversation"; file: FileEntry }
  /** Nothing to name beyond the card's motion. */
  | { kind: "motion" };

export interface CardState {
  owner: CardOwner;
  subject: CardSubject;
  sinceMs: number | null;
}

type CardInput = Pick<KanbanCard, "needsYou" | "reasons" | "members" | "task" | "motion">;

/**
 * The card's one owner (§5.1): the operator when they owe an answer, else a
 * seat-routed member, else the card's motion. A card that has not started
 * draws no state line.
 */
export function cardState(card: CardInput, nowSeconds: number): CardState | null {
  const waitingRound = card.task && prototypeWaitsOnOperator(card.task.prototypeReview, card.task) ? card.task.prototypeReview! : null;
  const motionSince = parseMs(card.motion.since);
  if (card.needsYou) {
    const first = card.reasons[0];
    if (first?.subject === "conversation") return { owner: "you", subject: { kind: "conversation", need: first }, sinceMs: first.since * 1000 };
    if (waitingRound && card.task) {
      return { owner: "you", subject: { kind: "form", taskId: card.task.id, reviewId: waitingRound.waitingReviewId!, title: waitingRound.title }, sinceMs: parseMs(waitingRound.createdAt) };
    }
  }
  const seatMember = card.members.find((member) => attentionReason(member.file, nowSeconds)?.route?.owner === "seat");
  if (seatMember) {
    const reason = attentionReason(seatMember.file, nowSeconds);
    return { owner: "seat", subject: { kind: "seat-conversation", file: seatMember.file }, sinceMs: reason ? reason.since * 1000 : null };
  }
  if (card.motion.key === "working") return { owner: "working", subject: { kind: "motion" }, sinceMs: motionSince };
  switch (card.motion.key) {
    case "needs-you":
      return { owner: "you", subject: { kind: "motion" }, sinceMs: motionSince };
    case "waiting":
    case "stopped":
      return { owner: "waiting", subject: { kind: "motion" }, sinceMs: motionSince };
    case "done":
      return { owner: "done", subject: { kind: "motion" }, sinceMs: null };
    default:
      return null;
  }
}

/** Where «Answer» on a form subject goes: the task's round, or the seat's decision when the form has no task. */
export function formAnswerTarget(subject: Extract<CardSubject, { kind: "form" }>, project: string): PrototypeReviewTarget {
  return subject.taskId
    ? { kind: "prototype-review", taskId: subject.taskId, reviewId: subject.reviewId, from: "card" }
    : { kind: "seat-decision", project, reviewId: subject.reviewId, from: "card" };
}

/* ── Words (§5.3) ─────────────────────────────────────────────────────── */

/** The words of a role the seat answers for. */
function memberRole(t: TFunction, file: FileEntry): string {
  const role = file.durableLineage?.role?.trim();
  return role ? roleNameById(t, role) : "";
}

/**
 * The state line's sentence, or null when the card's motion line says it
 * (the component draws `TaskMotionLine` then).
 */
export function cardStateText(t: TFunction, state: CardState): string | null {
  const subject = state.subject;
  if (subject.kind === "form") return subject.title ? t("cardState.you.form", { title: subject.title }) : t("cardState.you.plain");
  if (subject.kind === "conversation") return t("cardState.you.conversation", { need: needLabel(t, subject.need) });
  if (subject.kind === "seat-conversation") {
    const role = memberRole(t, subject.file);
    return role ? t("cardState.seat.conversation", { role }) : t("cardState.seat.conversationPlain");
  }
  return null;
}

/** The dot's popover: the owner and how long. */
export function cardStatePopover(t: TFunction, state: CardState, age: string): string {
  return t(`cardState.popover.${state.owner}`, { age });
}

/** Whether the closed card offers «Answer»: only where the operator owes one
    and there is a place to give it. */
export function cardAnswers(state: CardState | null): boolean {
  if (!state || state.owner !== "you") return false;
  return state.subject.kind === "form" || state.subject.kind === "conversation";
}

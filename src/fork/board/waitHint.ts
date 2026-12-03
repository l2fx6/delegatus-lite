import { needLabel } from "@/components/attention/decision";
import { cardState, type CardState } from "@/components/kanban/cardState";
import type { KanbanCard } from "@/components/kanban/kanbanModel";
import type { TFunction } from "@/lib/i18n";
import type { TaskHold } from "@/lib/tasks/types";

import type { BoardColumnKey } from "./boardColumns";

/*
 * The waiting signal (docs/design/board-columns.md §4): a card in In Progress
 * is yellow exactly when this returns a line, so yellow
 * always comes with words. The card's own line says what state it is in; the
 * hint says what ends the wait, with the detail the line leaves out. Pure.
 */

export const WAIT_HINT_MAX = 80;
/** A cut is kept at a clause end only when that leaves enough words to name the reason. */
const CLAUSE_MIN = 24;

type HintCard = Pick<KanbanCard, "needsYou" | "reasons" | "members" | "task" | "motion" | "working" | "holdTarget">;

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= WAIT_HINT_MAX) return line;
  const clause = [...line.slice(0, WAIT_HINT_MAX + 1).matchAll(/:(?= )| · /g)].map(match => match.index).filter(at => at >= CLAUSE_MIN).at(-1);
  if (clause !== undefined) return line.slice(0, clause).trimEnd();
  const head = line.slice(0, WAIT_HINT_MAX);
  const word = head.lastIndexOf(" ");
  return `${(word >= CLAUSE_MIN ? head.slice(0, word) : head.slice(0, WAIT_HINT_MAX - 1)).trimEnd()}…`;
}

const plain = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The hint without the clauses its card already shows in its own words (compared by letters and digits only); the first clause stays, so a hint never empties. */
export function dropRepeated(hint: string, visible: string): string {
  const seen = ` ${plain(visible)} `;
  const clauses = hint.split(" · ");
  const kept = clauses.filter((clause, index) => index === 0 ? true : !seen.includes(` ${plain(clause)} `));
  const first = clauses[0]!;
  return (plain(first) && seen.includes(` ${plain(first)} `) && kept.length > 1 ? kept.slice(1) : kept).join(" · ");
}

/** What the operator or the seat owes, in the hint's words. */
function owed(t: TFunction, state: CardState): string | null {
  const subject = state.subject;
  const you = state.owner === "you";
  const lead = (what: string | null) => what ? t(you ? "fork.board.hint.you" : "fork.board.hint.seat", { what }) : t(you ? "fork.board.hint.youPlain" : "fork.board.hint.seatPlain");
  if (subject.kind === "form") return lead(subject.title || null);
  if (subject.kind === "conversation") return lead(needLabel(t, subject.need));
  if (subject.kind === "seat-conversation") return lead(null);
  return null;
}

const HOLD_KINDS: readonly TaskHold["kind"][] = ["operator", "task", "pr", "issue", "worker", "resource", "limit", "postponed", "external", "unstated"];

export function waitHint(
  t: TFunction,
  card: HintCard,
  { column, nowMs }: { column: BoardColumnKey; nowMs: number; locale?: string },
): string | null {
  if (column !== "assigned") return null;
  if (card.working > 0 || card.motion.key === "working") return null;
  const state = cardState(card, nowMs / 1000);
  /* The operator or the seat owes an answer: a form or a conversation. */
  if (state && (state.owner === "you" || state.owner === "seat")) {
    const text = owed(t, state);
    if (text) return clip(text);
  }
  /* Something works on it: not waiting, even with a hold still set. */
  if (state?.owner === "working") return null;
  const hold = typeof card.motion.reason === "object" ? card.motion.reason : card.task?.hold ?? null;
  if (hold) {
    const kind = HOLD_KINDS.includes(hold.kind) ? hold.kind : "unstated";
    const lead = (kind === "pr" || kind === "issue") && hold.ref ? t(`fork.board.hint.hold.${kind}Ref`, { ref: hold.ref }) : t(`fork.board.hint.hold.${kind}`);
    return clip([lead, hold.note].filter(Boolean).join(" · "));
  }
  if (card.task?.status === "blocked") return clip(t("fork.board.hint.hold.unstated"));
  if (card.motion.reason === "paused") return clip(t("fork.board.hint.paused"));
  /* A stopped card with no reason waits on nothing it can name; the Stopped divider gathers it. */
  if (card.motion.key === "needs-you" || card.motion.key === "waiting") return clip(t("fork.board.hint.unnamed"));
  return null;
}

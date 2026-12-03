import type { TFunction } from "@/lib/i18n";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

/*
 * The desktop board's four columns (docs/design/board-columns.md §3). Stored
 * status stays as it is: Inbox and In Progress follow it, Done follows it plus
 * finished work (derived on read in finishedWork), and Ready To Merge is
 * derived from lanes awaiting a merge, which this build does not run. Pure: the model, the board and a
 * test read it without React.
 */

export type BoardColumnKey = "inbox" | "assigned" | "ready" | "done";

export const BOARD_COLUMNS: readonly BoardColumnKey[] = ["inbox", "assigned", "ready", "done"];

/** The columns a write can target; Ready is derived and takes no drop. */
export const WRITABLE_COLUMNS: readonly Exclude<BoardColumnKey, "ready">[] = ["inbox", "assigned", "done"];

/** The column a written status lands in. A write never targets Ready. */
export function columnOfStatus(status: TaskStatus): Exclude<BoardColumnKey, "ready"> {
  if (status === "done") return "done";
  if (status === "inbox") return "inbox";
  return "assigned";
}

/** The status a drop or a menu choice on a writable column writes. */
export function statusOfColumn(column: Exclude<BoardColumnKey, "ready">): TaskStatus {
  return column;
}

/** Where the keyboard's previous/next column goes from `column`; null at an end. */
export function shiftTarget(column: BoardColumnKey, delta: -1 | 1): Exclude<BoardColumnKey, "ready"> | null {
  if (column === "ready") return delta < 0 ? "assigned" : "done";
  return WRITABLE_COLUMNS[WRITABLE_COLUMNS.indexOf(column) + delta] ?? null;
}

export function columnLabel(t: TFunction, column: BoardColumnKey): string {
  return t(`fork.board.column.${column}`);
}

/** §3.2: the first rule that matches decides. Ready To Merge is derived from
    a lane awaiting its merge, so without lanes no card stands there. */
export function boardColumnOf(card: { task: BoardTask | null; status: TaskStatus }, facts: { override?: TaskStatus } = {}): BoardColumnKey {
  if (facts.override) return columnOfStatus(facts.override);
  if (!card.task) return card.status === "assigned" ? "assigned" : "inbox";
  if (card.status === "done") return "done";
  if (card.task.hold) return "assigned";
  if (prototypeWaitsOnOperator(card.task.prototypeReview, card.task)) return "assigned";
  return card.status === "inbox" ? "inbox" : "assigned";
}

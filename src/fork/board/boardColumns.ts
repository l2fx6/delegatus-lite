import type { PullRequestState, ResolvedWorkLinks, WorkLink } from "@/lib/forge/workLinks";
import type { TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineMergeState } from "@/lib/pipelines/types";
import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";

/*
 * The desktop board's four columns (docs/design/board-columns.md §3). Stored
 * status stays as it is: Inbox and In Progress follow it, Done follows it plus
 * merged work (derived on read in finishedWork), and Ready To Merge is derived
 * from the newest completed lane and its PR. Pure: the model, the board and a
 * test read it without React.
 */

export type BoardColumnKey = "inbox" | "assigned" | "ready" | "done";

export const BOARD_COLUMNS: readonly BoardColumnKey[] = ["inbox", "assigned", "ready", "done"];

/** The columns a write can target; Ready is derived and takes no drop. */
export const WRITABLE_COLUMNS: readonly Exclude<BoardColumnKey, "ready">[] = ["inbox", "assigned", "done"];

/** One lane's pull request as the board's work links resolve it. */
export interface LanePullRequest {
  number: number;
  url: string;
  state: PullRequestState;
}

export type LanePullRequestLookup = (pipelineId: string) => LanePullRequest | null;

/** The lane's one PR: its delivery PR when the links name one, else the only PR they carry. */
export function lanePullRequestOf(resolved: ResolvedWorkLinks | null | undefined): WorkLink | null {
  const prs = resolved?.links.filter((link) => link.kind === "pr") ?? [];
  return prs.find((link) => link.via.includes("delivery-pr")) ?? (prs.length === 1 ? prs[0]! : null);
}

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

/** A lane that still runs: its card stays in In Progress. */
const RUNNING_LANE_STATES = new Set<Pipeline["state"]>(["provisioning", "running", "needs_decision", "needs_review", "paused"]);
/** A merge record the runner owns or that stopped: the lane awaits its merge. */
const AWAITING_MERGE_STATES = new Set<PipelineMergeState>(["queued", "checking", "waiting-checks", "updating", "merging", "blocked"]);

export interface ReadySubject {
  /** The lane the review screen opens: the newest completed lane of the card. */
  pipelineId: string;
  /** Its PR, from the work links or the merge record; null for a blocked record that has none yet. */
  pr: LanePullRequest | null;
  /** Other completed lanes of the card that qualify too, newest first. */
  others: string[];
}

/** What `readySubject` reads of a card. */
export interface ReadyInput {
  task: BoardTask | null;
  /** The derived status: overrides first, else `finished.taskStatus`. */
  status: TaskStatus;
  pipelines: readonly { pipeline: Pipeline }[];
  working: number;
  reasons: readonly { subject: string; key: string }[];
}

const finishedMs = (lane: Pipeline): number => {
  const closed = Date.parse(lane.closedAt ?? "");
  if (Number.isFinite(closed)) return closed;
  const ends = lane.runs.flatMap((run) => run.attempts.map((attempt) => Date.parse(attempt.completedAt ?? ""))).filter(Number.isFinite);
  return ends.length ? Math.max(...ends) : 0;
};

function qualifying(lane: Pipeline, pullRequest: LanePullRequestLookup | undefined): LanePullRequest | null | false {
  const linked = pullRequest?.(lane.id) ?? null;
  const merge = lane.merge;
  if (merge && AWAITING_MERGE_STATES.has(merge.state)) {
    if (linked && linked.state !== "merged" && linked.state !== "closed") return linked;
    if (linked) return false;
    return merge.prNumber ? { number: merge.prNumber, url: `https://github.com/${merge.repository}/pull/${merge.prNumber}`, state: "open" } : null;
  }
  if (merge && merge.state !== "cancelled") return false;
  return linked && (linked.state === "open" || linked.state === "draft") ? linked : false;
}

/**
 * §3.2 `ready(card)`: no declared wait, nothing running, nothing owed but the
 * merge, and the newest completed lane awaits a merge or has an open PR. A
 * status write after that lane ended decides the column instead.
 */
export function readySubject(card: ReadyInput, pullRequest?: LanePullRequestLookup): ReadySubject | null {
  const task = card.task;
  if (!task || task.hold) return null;
  if (card.status !== "inbox" && card.status !== "assigned") return null;
  const lanes = card.pipelines.map((summary) => summary.pipeline);
  if (card.working > 0 || lanes.some((lane) => RUNNING_LANE_STATES.has(lane.state) || lane.merge?.state === "refreshing")) return null;
  if (prototypeWaitsOnOperator(task.prototypeReview, task)) return null;
  const completed = lanes.filter((lane) => lane.state === "completed" && !lane.hiddenAt)
    .sort((a, b) => finishedMs(b) - finishedMs(a) || a.id.localeCompare(b.id));
  const subject = completed[0];
  if (!subject) return null;
  const pr = qualifying(subject, pullRequest);
  if (pr === false) return null;
  if (card.reasons.some((reason) => reason.key !== `pipeline:${subject.id}:merge`)) return null;
  if (Date.parse(task.statusBy?.at ?? "") > finishedMs(subject)) return null;
  const others = completed.slice(1).filter((lane) => qualifying(lane, pullRequest) !== false).map((lane) => lane.id);
  return { pipelineId: subject.id, pr, others };
}

export interface BoardPlacement {
  column: BoardColumnKey;
  ready: ReadySubject | null;
}

/** §3.2: the first rule that matches decides. */
export function boardColumnOf(card: ReadyInput & { drafts?: readonly string[] }, facts: { override?: TaskStatus; pullRequest?: LanePullRequestLookup } = {}): BoardPlacement {
  if (facts.override) return { column: columnOfStatus(facts.override), ready: null };
  if (!card.task) return { column: card.status === "assigned" ? "assigned" : "inbox", ready: null };
  if (card.status === "done") return { column: "done", ready: null };
  if (card.task.hold) return { column: "assigned", ready: null };
  if (prototypeWaitsOnOperator(card.task.prototypeReview, card.task)) return { column: "assigned", ready: null };
  const ready = readySubject(card, facts.pullRequest);
  if (ready) return { column: "ready", ready };
  return { column: card.status === "inbox" ? "inbox" : "assigned", ready: null };
}

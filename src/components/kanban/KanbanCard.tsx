"use client";

import { CardStatusBadge } from "@/components/CardStatusBadge";
import { isSettledLaunchPlaceholder } from "@/components/launchHistoryModel";

import { Bot } from "lucide-react";
import { memo, useRef, useState } from "react";

import { conversationIdentity } from "@/lib/accounts/identity";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { GroupResurfaceReason } from "@/lib/tasks/groupHide";
import type { TaskStatus, TaskHold } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { EngineMark } from "@/components/EngineMark";
import { cleanTitle, fmtAge } from "@/components/utils";
import { taskChipTitle } from "@/lib/selection/selectedContext";
import { needLabel } from "@/components/attention/decision";
import type { NeedReason } from "@/components/attention/needReason";

import { CardAlbumButton } from "@/components/taskAlbum/AlbumButton";
import { CardPrototypeButton } from "@/components/prototypeReview/PrototypeReviewButton";
import { TaskIcon } from "@/components/tasks/TaskIcon";
import { TASK_COLOR_HEX } from "@/components/tasks/taskColorHex";

import { TaskHoldEditor } from "./TaskHoldEditor";
import { TaskMotionLine } from "./TaskMotionLine";
import { TaskStepsLine } from "./TaskStepsLine";
import { isSeatTickNotice, requestSeatTickPanel } from "@/components/orchestrator/openSeatTick";
import { useSeatSignal } from "./kanbanSeatStore";
import { useTaskChipAttached, useTaskChipsFull, type TaskChip } from "@/components/orchestrator/taskChips";
import { askOrchestratorAboutTask } from "./askOrchestrator";
import { TaskStatusNote } from "@/components/tasks/TaskStatusNote";
import { noteShownBesideSummary, TaskSummaryPanel } from "@/components/tasks/TaskSummaryPanel";
import { CardInlineText, withinEdit, type CardEditField } from "./CardInlineText";
import { CardDrafts } from "./KanbanDrafts";
import { ChevronDown, ChevronRight, CloseGlyph, MoreGlyph, svgProps } from "./kanbanGlyphs";
import { cardAnswers, cardState, type CardState } from "./cardState";
import { CardStateLine, PriorityMark } from "./CardStateLine";
import { hasTaskMeta, TaskMeta } from "./TaskMeta";
import type { KanbanCard as KanbanCardModel, KanbanMember, KanbanRecordedConversation, KanbanUnstartedLaunch } from "./kanbanModel";
import { memberStateWord } from "./memberState";
import { TaskKeyButton } from "./TaskKeyButton";
import { RemoteAgents, type RemoteAgentView } from "./RemoteAgents";
import type { RemoteCard } from "./remoteFeed";
import { columnLabel, type BoardColumnKey } from "@/fork/board/boardColumns";
import { waitHint } from "@/fork/board/waitHint";
import { useWaitHint } from "@/fork/board/CardWaitHint";

/* One card of the kanban board, in the approved prototype's anatomy
   (`renderCard`) made flat (#2072, docs/design/desktop-flat-cards.md §4,
   variant B): colour label, saving bar, the task's icon (#2102), title and
   tools, description, the collapsed Details row carrying the agent's context
   (#1834), the conversations as rows, and the footer: the age, who is
   working and how many conversations the card holds.

   The column the card stands in names its status, so the card does not
   repeat it (#2148): status changes from the card's ⋯ ("Move to"), the S key
   or a drag. That ⋯ is the card's one menu.

   The card is the only frame, and a conversation is a row. "Needs you" is
   the amber edge; the working and conversation counts are the footer.

   A card is closed by default (docs/design/calm-task-cards-build.md §6.1):
   its head, one state line saying who has it and what stopped, and «Answer»
   only where the operator owes one. Opened, it keeps everything it shows
   today without a single answer button. Dismiss and its Undo are the card's ⋯. */

const LockGlyph = () => <svg {...svgProps}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>;

export { TASK_COLOR_HEX };

export function resurfaceText(t: TFunction, reason: GroupResurfaceReason): string {
  return t(`kanban.resurfaced.${reason.kind}`);
}

export function statusLabel(t: TFunction, status: TaskStatus): string {
  return t(`kanban.status.${status}`);
}

function memberRole(t: TFunction, member: KanbanMember): string {
  return cleanTitle(member.file.title ?? "", 80) || t("kanban.untitledConversation");
}

const MemberTile = memo(function MemberTile({ member, workspace, open, onOpen }: { member: KanbanMember; workspace: boolean; open: boolean; onOpen: (file: FileEntry) => void }) {
  const { t } = useLocale();
  const role = memberRole(t, member);
  /* A tile that needs the operator names why in its title. */
  const reason = member.needsYou && member.need ? needLabel(t, member.need) : undefined;
  const state = memberStateWord(t, { key: member.state, activity: member.activity, settledLaunch: isSettledLaunchPlaceholder(member.file) });
  const stateClass = member.needsYou ? "needs" : member.working ? "working" : member.state;
  return (
    <button
      type="button"
      role="listitem"
      className={`tile${workspace ? "" : " fill"}${member.working ? " working" : ""}${member.needsYou ? " needs" : ""}${open ? " open" : ""}`}
      data-member={member.file.path}
      data-member-open={open ? "" : undefined}
      title={reason}
      aria-label={t("kanban.openMember", { role, state })}
      onClick={() => onOpen(member.file)}
    >
      <span className="row">
        <EngineMark engine={member.file.engine} size={12} className="engine" label={member.file.engine} />
        <span className="role">{role}</span>
        {member.file.agentActivity && member.file.proc === "running" ? <CardStatusBadge file={member.file} /> : <span className={`state ${stateClass}`}>{state}</span>}
      </span>
      {member.latest ? <span className="latest">{member.latest}</span> : null}
      <span className="age">{fmtAge(member.file.mtime)}</span>
    </button>
  );
});

export interface KanbanCardProps {
  holdEditing?: boolean;
  onSaveHold?: (card: KanbanCardModel, hold: Partial<TaskHold> | null) => void;
  onCancelHold?: () => void;
  remoteAgents?: readonly RemoteAgentView[];
  /** The task runs on another linked machine: the card takes the remote
      look, draws that machine's lanes, and says where to manage it. */
  remote?: RemoteCard | null;
  card: KanbanCardModel;
  /** The desktop column it stands in (docs/design/board-columns.md §3.1). */
  status: BoardColumnKey;
  pending: boolean;
  collapsed: boolean;
  nowMs: number;
  onToggleCollapsed: (id: string) => void;
  onCardMenu: (card: KanbanCardModel, anchor: HTMLElement) => void;
  onKey: (card: KanbanCardModel, event: React.KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (card: KanbanCardModel, event: React.PointerEvent<HTMLElement>) => void;
  onOpenMember: (file: FileEntry) => void;
  onFocusCard: (cardId: string) => void;
  onOpenConversations: () => void;
  /** The title, description or details being edited on this card, with its draft. */
  editing: { field: CardEditField; draft: string } | null;
  /** A save the server refused: the draft is kept for Retry. */
  failedEdit: { field: CardEditField; draft: string; message: string } | null;
  /** Text an agent wrote to the field being edited, offered beside the draft. */
  incomingEdit: { field: CardEditField; value: string } | null;
  onStartEdit: (card: KanbanCardModel, field: CardEditField) => void;
  onEditDraft: (cardId: string, draft: string) => void;
  onCommitEdit: (cardId: string) => void;
  onCancelEdit: (cardId: string) => void;
  onRetryEdit: (cardId: string) => void;
  onDiscardEdit: (cardId: string) => void;
  onUseTheirs: (cardId: string) => void;
  onKeepMine: (cardId: string) => void;
  onHide: (card: KanbanCardModel) => void;
  /** The icon before the title opens the task icon picker (#2102). Absent,
      the icon is drawn and changes nothing. */
  onIconMenu?: (card: KanbanCardModel, anchor: HTMLElement) => void;
  /** Open a conversation the card holds that this board did not load. */
  onOpenAttempt: (conversation: { path: string | null; conversationId: string | null }) => void;
  /** Dismiss launches of this task that did not start: one row's, or all of
      them. Absent, the rows still say so and offer nothing. */
  onDismissLaunch?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
  /** This card's conversations open in the agent window's list, by
      conversation identity, one per line — a string so an unchanged set never
      re-renders the card. The card only marks them; it never hosts one. */
  readerKeys: string;
  /** «+ Agent» in the footer: a draft on this card, seeded with the task's text (K9a). */
  onAddAgent?: (card: KanbanCardModel) => void;
  /** «Ask» attached this task's chip: the board confirms it where the press was. */
  onAsked?: (project: string, chip: TaskChip) => void;
  /** Cross-project Overview (#1820): display name per project key. Cards from
      several projects share the columns there, so each one says which project
      it belongs to. Absent on a project's own board, where every card on
      screen is already that project's. */
  projectNames?: Readonly<Record<string, string>> | null;
  /** The card's project label opens that project's own board. */
  onOpenProject?: (project: string) => void;
  /** «Answer» on a closed card the operator owes an answer: the form or the
      conversation, by what the state line names. */
  onAnswerCard?: (card: KanbanCardModel, state: CardState, anchor: HTMLElement) => void;
}

/** The card's reason, for its label: the oldest one's, and how many more there are. */
function reasonsText(t: TFunction, reasons: readonly NeedReason[]): string {
  const first = needLabel(t, reasons[0]!);
  return reasons.length > 1 ? `${first} ${t("needs.more", { count: reasons.length - 1 })}` : first;
}



function ageLabel(t: TFunction, updatedAtMs: number, nowMs: number): string {
  if (!updatedAtMs) return "";
  if (nowMs - updatedAtMs < 60_000) return t("kanban.justNow");
  return fmtAge(updatedAtMs / 1000);
}

/** The launches of a task that did not start. One is its own row; more fold
    behind one summary row that opens on click, with Dismiss all beside it. */
function UnstartedLaunches({ card, title, nowMs, onOpen, onDismiss }: {
  card: KanbanCardModel;
  title: string;
  nowMs: number;
  onOpen: (file: FileEntry) => void;
  onDismiss?: (card: KanbanCardModel, launches: readonly KanbanUnstartedLaunch[]) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const launches = card.unstarted;
  const row = (launch: KanbanUnstartedLaunch) => (
    <div
      key={launch.key}
      role="listitem"
      className={`unstarted-row${launch.failed ? " failed" : ""}`}
      data-launch-not-started={launch.key}
      data-launch-failed={launch.failed ? launch.key : undefined}
      title={t(launch.failed ? "kanban.launchFailedHint" : "kanban.launchNotStartedHint")}
    >
      <span className="what">{t(launch.failed ? "kanban.launchFailed" : "kanban.launchNotStarted")}</span>
      <span className="age num">{ageLabel(t, launch.atMs, nowMs)}</span>
      {/* A failed launch opens its launch view: the error in full and Retry. */}
      {launch.failed ? (
        <button
          type="button"
          className="open"
          data-launch-open={launch.key}
          aria-label={t("kanban.openFailedLaunchAria", { title })}
          onClick={() => onOpen(launch.failed!.file)}
        >
          {t("kanban.openFailedLaunch")}
        </button>
      ) : null}
      {onDismiss && launch.dismissable ? (
        <button
          type="button"
          className="dismiss"
          data-launch-dismiss={launch.key}
          aria-label={t("kanban.dismissLaunchAria", { title })}
          onClick={() => onDismiss(card, [launch])}
        >
          {t("kanban.dismissLaunch")}
        </button>
      ) : null}
      {launch.failed?.error ? <span className="error" data-launch-error={launch.key}>{launch.failed.error}</span> : null}
    </div>
  );
  if (launches.length === 1) {
    return <div className="unstarted" role="list" aria-label={t("kanban.launchNotStarted")}>{row(launches[0]!)}</div>;
  }
  const dismissable = launches.filter((launch) => launch.dismissable);
  return (
    <div className="unstarted" data-launches-not-started={launches.length}>
      <div className={`unstarted-row summary${launches.some((launch) => launch.failed) ? " failed" : ""}`}>
        <button
          type="button"
          className="fold"
          aria-expanded={open}
          aria-label={t(open ? "kanban.launchesNotStartedHide" : "kanban.launchesNotStartedShow", { count: launches.length })}
          data-launches-toggle={card.id}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDown /> : <ChevronRight />}
          <span className="what">{t("kanban.launchesNotStarted", { count: launches.length })}</span>
        </button>
        {onDismiss && dismissable.length ? (
          <button
            type="button"
            className="dismiss"
            data-launches-dismiss-all={card.id}
            aria-label={t("kanban.dismissAllLaunchesAria", { count: dismissable.length, title })}
            onClick={() => onDismiss(card, dismissable)}
          >
            {t("kanban.dismissAllLaunches")}
          </button>
        ) : null}
      </div>
      {open ? <div className="unstarted-list" role="list" aria-label={t("kanban.launchNotStarted")}>{launches.map(row)}</div> : null}
    </div>
  );
}

/** The tick notice's «Tick settings» button. It is offered while a live seat
    holds the project, because that seat's chip is what answers; a folded seat
    unfolds to show it, and a project with no live seat has no chip to open. */
function SeatTickNoticeButton({ project }: { project: string }) {
  const { t } = useLocale();
  const live = useSeatSignal(project)?.live ?? false;
  if (!live) return null;
  return (
    <button
      type="button"
      className="btn quiet"
      data-open-seat-tick={project}
      onClick={() => requestSeatTickPanel(project)}
    >
      <span>{t("kanban.tickNotice.open")}</span>
      <ChevronRight />
    </button>
  );
}

export const KanbanCard = memo(function KanbanCard(props: KanbanCardProps) {
  const { card, status, pending, collapsed, nowMs, editing, failedEdit, incomingEdit } = props;
  /* The card holding the orchestrator's conversation stays on the board. */
  const protectedSeat = card.holdsSeat;
  const resurfaced = card.task && !card.hide.hidden ? card.hide.resurfaced : null;
  const { t } = useLocale();
  const workspace = status === "assigned";
  const footWorked = card.lastAgentWorkAtMs > 0;
  const title = card.titlePending ? t("kanban.untitled") : card.title;
  /* A placeholder's text is no title to guess an icon from: it gets the quiet default. */
  const iconTitle = card.titlePending ? "" : card.title;
  const statusText = columnLabel(t, status);
  const tiles = card.members;
  const readerKeys = props.readerKeys ? props.readerKeys.split("\n") : [];
  /* An agent opened from the card opens in the agent window and leaves the
     card as it was: only an agent draft, a launch form with no agent yet,
     stands in the card. */
  const reading = !collapsed && card.drafts.length > 0;
  const openKeys = new Set(readerKeys);
  /* A card that waits with no reason of its own waits on its prototype
     review: its review button says so in words, and the card's label names
     it for assistive tech. The choice clears it, so there is no dismissal. */
  const reasons = !card.needsYou ? "" : card.reasons.length ? reasonsText(t, card.reasons) : t(card.task?.prototypeReview?.asks === "questions" ? "proto.notice.questions" : "proto.notice.ready");
  const remote = card.task ? props.remote ?? null : null;
  /* The task's key (docs/design/task-keys.md §5): a stored `PREFIX-n` only. */
  const taskKey = card.task?.key && /^[A-Z]{2,5}-[1-9]\d{0,6}$/.test(card.task.key) ? card.task.key : null;
  const aria = [taskKey ? `${taskKey} ${title}` : title, statusText, card.working ? t("kanban.activityWorking", { count: card.working }) : "", reasons, collapsed ? t("kanban.collapsed") : "", remote ? t("kanban.remote.hint", { host: remote.host }) : ""]
    .filter(Boolean)
    .join(", ");
  /* The card's one status hue is its edge (§3.4): amber while it owes the
     operator an answer, which the foot names. A stalled member keeps its red
     state word on its tile and no longer colours the card. */
  const attention = card.motion.key === "needs-you" ? "needs" : undefined;
  /* The flag's Dismiss and its Undo live in the card's ⋯ (§2.2). */
  const dismissable = (card.needsYou && card.reasons.length > 0) || (!card.needsYou && card.cleared.length > 0);
  /* Who has the card now (§5): the state line, the dot and «Answer» read it. */
  const state = cardState(card, nowMs / 1000);
  const answers = collapsed && cardAnswers(state) && props.onAnswerCard ? props.onAnswerCard : null;
  /* The waiting signal (board-columns.md §4): yellow exactly when the hint has words. */
  const hintText = card.task ? waitHint(t, card, { column: status, nowMs }) : null;
  const waitAnchor = useRef<HTMLElement | null>(null);
  const hint = useWaitHint(hintText, `wait-hint-${card.id}`, waitAnchor);
  /* What is happening now, never a status, at the foot of the open card: who
     is working, and how many conversations it holds or that nothing is on it.
     Why it needs the operator, and who cleared it, the state line and the
     timeline say (§2.2). */
  const footMeta = (
    <>
      {card.working && !(card.motion.key === "working" && card.working > 0) ? <span className="foot-meta working num" data-foot-working={card.working}>{t("kanban.activityWorking", { count: card.working })}</span> : null}
      {card.conversations
        ? <span className="foot-meta num" data-foot-conversations={card.conversations}>{t("kanban.activityConversations", { count: card.conversations })}</span>
        : !remote ? <span className="foot-meta" data-foot-none="">{t("kanban.activityNoAgent")}</span> : null}
    </>
  );
  /* Agent-facing details (#1834): one row, closed on every fresh render of the
     board, which is what makes a reload show it closed again. Editing it opens
     the row, so a save that leaves the field still shows the text. */
  const [detailsOpen, setDetailsOpen] = useState(false);
  const editingDetails = editing?.field === "details";
  const detailsShown = detailsOpen || editingDetails;
  /* The foot dates the last agent work as a bare age, and a card nobody worked
     on as its last edit, worded as one so the two never read alike. An agent
     row on screen already states when its work moved, so the foot says it
     only where no row does. */
  const rowDatesWork = !collapsed && tiles.length > 0;
  const footAge = footWorked
    ? rowDatesWork ? "" : ageLabel(t, card.lastAgentWorkAtMs, nowMs)
    : card.updatedAtMs ? t("kanban.editedAge", { age: ageLabel(t, card.updatedAtMs, nowMs) }) : "";
  /* A summary written after the agent's note says more: the note shows only when newer. */
  const shownNote = noteShownBesideSummary(card.task?.note, card.task?.summary);
  /* A hold on a pull request or an issue links there when its ref is a URL. */
  const motionReference = card.task?.hold && ["pr", "issue"].includes(card.task.hold.kind) && /^https?:\/\//.test(card.task.hold.ref ?? "")
    ? card.task.hold.ref ?? null
    : null;
  const openHoldTask = card.holdTarget && card.task?.hold?.ref ? () => props.onFocusCard(`task:${card.task!.hold!.ref}`) : undefined;
  /* Under a state line the motion line is its sentence. */
  const motionLine = (plain: boolean) => (
    <TaskMotionLine finding={card.task?.finding} motion={card.motion} working={card.working} nowMs={nowMs} plain={plain}
      taskTitle={card.holdTarget ? `${card.holdTarget.title}${card.holdTarget.done ? ` (${statusLabel(t, "done")})` : ""}` : undefined}
      onOpenTask={openHoldTask}
      referenceUrl={motionReference}
    />
  );
  /* A motion line that links somewhere stays a link: the state line around it is then no toggle. */
  const motionLinks = state?.subject.kind === "motion" && Boolean(openHoldTask || motionReference);
  const projectName = props.projectNames?.[card.project] ?? null;
  const hex = card.color ? TASK_COLOR_HEX[card.color] : null;
  const style = hex ? ({ "--label": hex, "--label-strong": hex } as React.CSSProperties) : undefined;
  return (
    <article
      ref={waitAnchor}
      className={`card${status === "done" ? " done" : ""} ${workspace ? "work" : "shelf"}${collapsed ? " folded" : ""}${reading ? " has-reader" : ""}${remote ? " remote remote-surface" : ""}`}
      data-id={card.id}
      data-remote={remote ? remote.install : undefined}
      data-kanban-card={card.id}
      data-pending={pending ? "1" : "0"}
      data-collapsed={collapsed ? "1" : "0"}
      data-color={card.color ?? "none"}
      data-attention={attention}
      data-waiting={hintText ? "1" : undefined}
      data-protected={protectedSeat ? "1" : undefined}
      style={style}
      tabIndex={0}
      aria-label={protectedSeat ? `${aria}, ${t("kanban.staysOnBoard")}` : aria}
      aria-describedby={hint.describedBy}
      onKeyDown={(event) => props.onKey(card, event)}
      onPointerDown={(event) => props.onPointerDown(card, event)}
      {...hint.handlers}
    >
      {hint.description}
      {hint.bubble}
      <span className="label" aria-hidden="true" />
      <span className="saving" aria-hidden="true" />
      {projectName ? (
        /* #699's lesson holds: the card itself is inert, so this is one
           explicit target with its own bounds and nothing nests inside it. */
        <button
          type="button"
          className="project-chip"
          data-project-chip={card.project}
          aria-label={t("kanban.openProjectBoard", { project: projectName })}
          title={t("kanban.openProjectBoard", { project: projectName })}
          onClick={() => props.onOpenProject?.(card.project)}
        >
          <span className="clamp">{projectName}</span>
        </button>
      ) : null}
      <div className="head">
        {/* The icon leads the title in a fixed box and never takes the
            title's room (#2102): stored, else suggested by the title, else a
            quiet default. On a task it is the picker's button. */}
        {card.task && props.onIconMenu ? (
          <button
            type="button"
            className="task-icon"
            data-icon-menu={card.id}
            aria-haspopup="dialog"
            aria-label={t("kanban.iconChange", { title })}
            title={t("kanban.iconChange", { title })}
            onClick={(event) => props.onIconMenu?.(card, event.currentTarget)}
          >
            <TaskIcon icon={card.icon} title={iconTitle} />
          </button>
        ) : (
          <span className="task-icon">
            <TaskIcon icon={card.icon} title={iconTitle} />
          </span>
        )}
        {/* The key keeps its whole width beside the title, through a rename
            too; the title wraps and clamps in the room that is left. */}
        {taskKey ? <TaskKeyButton taskKey={taskKey} /> : null}
        {editing?.field === "title" ? (
          <CardInlineText
            field="title"
            draft={editing.draft}
            onDraft={(draft) => props.onEditDraft(card.id, draft)}
            onCommit={() => props.onCommitEdit(card.id)}
            onCancel={() => props.onCancelEdit(card.id)}
          />
        ) : (
          <h3 className={`title${card.titlePending ? " pending" : ""}`}>
            {card.task ? (
              <button
                type="button"
                className="title-trigger"
                data-rename={card.id}
                aria-label={card.titlePending ? t("kanban.renamePending") : t("kanban.renameAria", { title })}
                title={card.title.length > 80 ? card.title : t("kanban.renameHint")}
                onClick={() => props.onStartEdit(card, "title")}
              >
                <span className="clamp">{title}</span>
              </button>
            ) : (
              <span className="clamp" title={card.title.length > 80 ? card.title : undefined}>{title}</span>
            )}
          </h3>
        )}
        <div className="tools">
          <button
            type="button"
            className="icon-btn fold"
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? "kanban.expandCard" : "kanban.collapseCard", { title })}
            title={t(collapsed ? "kanban.expandCardShort" : "kanban.collapseCardShort")}
            onClick={() => props.onToggleCollapsed(card.id)}
          >
            {collapsed ? <ChevronRight /> : <ChevronDown />}
          </button>
          {card.task && protectedSeat ? (
            <span className="icon-btn lock" role="img" aria-label={t("kanban.seatProtected")} title={t("kanban.seatProtected")} data-lock="">
              <LockGlyph />
            </span>
          ) : card.task ? (
            <button
              type="button"
              className="icon-btn hide"
              data-hide={card.id}
              aria-label={t("kanban.hideAria", { title })}
              title={t("kanban.hideHint")}
              onClick={() => props.onHide(card)}
            >
              <CloseGlyph />
            </button>
          ) : null}
          {/* A task's card always has its ⋯; a card with no task has one only while it holds a flag to clear or restore. */}
          {card.task || dismissable ? (
            <button
              type="button"
              className="icon-btn"
              aria-label={t("kanban.cardActions", { title })}
              aria-haspopup="menu"
              data-menu={card.id}
              onClick={(event) => props.onCardMenu(card, event.currentTarget)}
            >
              <MoreGlyph />
            </button>
          ) : null}
        </div>
      </div>
      {state ? (
        <CardStateLine
          state={state}
          nowMs={nowMs}
          title={title}
          motion={motionLine(!motionLinks)}
          priority={card.task ? card.priority : undefined}
          onToggle={motionLinks ? undefined : () => props.onToggleCollapsed(card.id)}
          expanded={!collapsed}
          progress={card.task?.progress ? { progress: card.task.progress, running: card.workingSinceMs !== null, color: hex } : undefined}
        />
      ) : collapsed && card.task && card.priority !== "normal" ? (
        /* A closed card that has not started keeps its priority mark, which is how the Inbox reads at a glance. */
        <div className="card-state prio-only">{motionLine(false)}<PriorityMark priority={card.priority} /></div>
      ) : motionLine(false)}
      {/* The task's deadline and images, closed and open alike: the old Tasks panel's two facts. */}
      {card.task && hasTaskMeta(card.task) ? <div className="card-meta-line"><TaskMeta task={card.task} nowMs={nowMs} /></div> : null}
      {answers && state ? (
        <div className="card-answer-row">
          <button
            type="button"
            className="btn card-answer"
            data-card-answer={state.subject.kind}
            aria-label={t("cardState.answerAria", { title })}
            onClick={(event) => answers(card, state, event.currentTarget)}
          >
            {t("cardState.answer")}
          </button>
        </div>
      ) : null}
      {/* The task's summary, under its state: what a returning person reads first. */}
      {!collapsed && card.task?.summary ? <TaskSummaryPanel summary={card.task.summary} pipelines={[]} nowMs={nowMs} /> : null}
      {collapsed ? null : <TaskStepsLine summary={card.stepSummary} />}
      {props.holdEditing && props.onSaveHold && props.onCancelHold ? <TaskHoldEditor hold={card.task?.hold} onSave={hold => props.onSaveHold?.(card, hold)} onCancel={props.onCancelHold} /> : null}
      {/* Slot reserved for the needs-you question from the sibling card lane. */}
      {card.titlePending && editing?.field !== "title" ? <p className="pending-line">{t("kanban.namePending")}</p> : null}
      {collapsed ? null : <TaskStatusNote note={shownNote} nowMs={nowMs} />}
      {collapsed ? null : editing?.field === "description" ? (
        <CardInlineText
          field="description"
          draft={editing.draft}
          onDraft={(draft) => props.onEditDraft(card.id, draft)}
          onCommit={() => props.onCommitEdit(card.id)}
          onCancel={() => props.onCancelEdit(card.id)}
        />
      ) : card.task && (card.description || workspace) ? (
        <>
          {/* Under a summary the description carries its label, so it never reads as the summary's last sentence. */}
          {card.task.summary ? <h4 className="chronology-head desc-head" data-describe-head="">{t("mobile2.task.description")}</h4> : null}
          <button
            type="button"
            className={`desc${card.description ? "" : " placeholder"}`}
            data-describe={card.id}
            aria-label={card.description ? t("kanban.editDescription") : t("kanban.addDescription")}
            onClick={() => props.onStartEdit(card, "description")}
          >
            <span className="clamp">{card.description || t("kanban.addDescription")}</span>
          </button>
        </>
      ) : card.description ? (
        <p className="desc"><span className="clamp">{card.description}</span></p>
      ) : null}
      {!collapsed ? <TaskStatusNote note={shownNote} nowMs={nowMs} full /> : null}
      {/* The standing tick notice opens the panel that holds the setting it
          describes. */}
      {!collapsed && card.task && isSeatTickNotice(card.task.text) ? <SeatTickNoticeButton project={card.project} /> : null}

      {/* The agent's context, folded away: one row while closed, the whole text
          scrolling inside itself while open, and nothing at all when the task
          has no details (#1834). */}
      {!collapsed && (card.details || editingDetails) ? (
        <div className="details" data-details={card.id}>
          <button
            type="button"
            className="btn quiet details-toggle"
            aria-expanded={detailsShown}
            aria-label={t(detailsShown ? "kanban.detailsHide" : "kanban.detailsShow", { title })}
            data-details-toggle={card.id}
            onClick={() => setDetailsOpen((open) => (editingDetails ? open : !open))}
          >
            {detailsShown ? <ChevronDown /> : <ChevronRight />}
            <span>{t("kanban.details")}</span>
          </button>
          {editingDetails ? (
            <CardInlineText
              field="details"
              draft={editing.draft}
              onDraft={(draft) => props.onEditDraft(card.id, draft)}
              onCommit={() => props.onCommitEdit(card.id)}
              onCancel={() => props.onCancelEdit(card.id)}
            />
          ) : detailsShown ? (
            <button
              type="button"
              className="details-text"
              data-details-text={card.id}
              aria-label={t("kanban.editDetails")}
              onClick={() => props.onStartEdit(card, "details")}
            >
              {card.details}
            </button>
          ) : null}
        </div>
      ) : null}

      {!collapsed && failedEdit ? (
        <div className="notice error" role="alert" data-edit-failed={failedEdit.field}>
          <span className="msg">{t("kanban.notSaved", { error: failedEdit.message })}</span>
          <button type="button" onClick={() => props.onRetryEdit(card.id)}>{t("kanban.retry")}</button>
          <button type="button" onClick={() => props.onDiscardEdit(card.id)}>{t("kanban.discard")}</button>
        </div>
      ) : null}
      {!collapsed && incomingEdit ? (
        /* Part of the edit: pressing its buttons, however slowly, never counts
           as leaving the field, and only leaving both saves. */
        <div
          className="notice info"
          role="status"
          data-edit-incoming={incomingEdit.field}
          data-edit-scope=""
          onBlur={(event) => {
            const cardElement = event.currentTarget.closest<HTMLElement>("[data-kanban-card]");
            setTimeout(() => {
              if (!cardElement?.isConnected || withinEdit(cardElement, document.activeElement)) return;
              props.onCommitEdit(card.id);
            }, 0);
          }}
        >
          <span className="msg">{t(incomingEdit.field === "title" ? "kanban.incomingTitle" : "kanban.incomingDescription", { value: incomingEdit.value })}</span>
          <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => props.onUseTheirs(card.id)}>{t("kanban.useTheirs")}</button>
          <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => props.onKeepMine(card.id)}>{t("kanban.keepMine")}</button>
        </div>
      ) : null}
      {!collapsed && resurfaced ? (
        <div className="notice info resurfaced" role="status" data-resurfaced={resurfaced.kind}>
          <span className="msg">{t("kanban.resurfacedLine", { reason: resurfaceText(t, resurfaced) })}</span>
          {protectedSeat ? null : <button type="button" onClick={() => props.onHide(card)}>{t("kanban.hideAgain")}</button>}
        </div>
      ) : null}

      {!collapsed && tiles.length ? (
        <div className="members" role="list" aria-label={t("kanban.conversations")}>
          {tiles.map((member) => (
            <MemberTile key={member.key} member={member} workspace={workspace} open={openKeys.has(conversationIdentity(member.file))} onOpen={props.onOpenMember} />
          ))}
        </div>
      ) : null}
      {!collapsed && props.remoteAgents?.length ? <RemoteAgents rows={props.remoteAgents} nowMs={nowMs} /> : null}

      {!collapsed ? <CardDrafts ids={card.drafts} /> : null}

      {/* Conversations the card holds that this board did not load (§2.3). */}
      {!collapsed && card.notLoadedRefs.length ? (
        <ElsewhereConversations refs={card.notLoadedRefs} onOpen={props.onOpenAttempt} />
      ) : null}

      {!collapsed && card.unstarted.length ? (
        <UnstartedLaunches card={card} title={title} nowMs={nowMs} onOpen={props.onOpenMember} onDismiss={props.onDismissLaunch} />
      ) : null}

      {!collapsed && card.mirrors.length ? (
        <div className="refs">
          {card.mirrors.map((mirror) => (
            <button key={mirror.key} type="button" className="ref" onClick={() => props.onFocusCard(mirror.primaryCardId)}>
              {t("kanban.alsoOn", { title: cleanTitle(mirror.file.title ?? "", 48) || t("kanban.untitledConversation"), card: mirror.primaryTitle })}
            </button>
          ))}
        </div>
      ) : null}

      {collapsed ? null : card.task ? (
        <div className="foot">
          {/* High and low only, a status mark with no action, leading the
              foot so the title keeps its width in the narrow Inbox: normal
              draws nothing, and the ⋯ menu is where priority changes. With a
              state line, the mark ends that line instead. */}
          {state ? null : <PriorityMark priority={card.priority} />}
          {footAge ? <span className="age num" title={t(footWorked ? "kanban.worked" : "kanban.updated", { age: footWorked ? footAge : ageLabel(t, card.updatedAtMs, nowMs) })}>{footAge}</span> : null}
          {footMeta}
          <span className="spacer" />
          {/* The task's prototype review: highlighted while a round waits. */}
          <CardPrototypeButton task={card.task} title={title} />
          {/* The task's album: every picture its agents made or looked at. */}
          <CardAlbumButton
            taskId={card.task.id}
            title={title}
            pipelines={[]}
            files={card.members.map((member) => member.file)}
          />
          {/* The orchestrator's composer takes a reference to this task as a chip
              (never text in the input). Not on the Overview, where cards of
              several projects stand and no seat is on screen to take it. */}
          {/* «Ask» and «+ Agent» wrap together: neither is left alone on a line. */}
          {!props.projectNames || (!remote && props.onAddAgent) ? (
            <span className="foot-acts">
              {!props.projectNames ? <AskOrchestratorButton onAsked={props.onAsked} cardId={card.id} project={card.project} taskId={card.task.id} title={title} color={card.color} icon={card.icon} /> : null}
              {!remote && props.onAddAgent ? (
                <button type="button" className="add" data-add-agent={card.id} aria-label={t("kanban.addAgentAria", { title })} onClick={() => props.onAddAgent!(card)}>
                  <span className="plus" aria-hidden="true">+</span> {t("kanban.addAgent")}
                </button>
              ) : null}
            </span>
          ) : null}
          {remote ? (
            <span className="host-chip" data-remote-host={remote.install} title={t("kanban.remote.hint", { host: remote.host })}>
              <span className="host-chip-label">{t(remote.linked ? "kanban.remote.managedOn" : "kanban.remote.notLinked", { host: remote.host })}</span>
            </span>
          ) : null}
        </div>
      ) : (
        <div className="foot">
          <span className="origin-chip">{t(`kanban.origin.${card.origin}`)}</span>
          {footAge ? <span className="age num">{footAge}</span> : null}
          {footMeta}
        </div>
      )}
    </article>
  );
});

/** The card's one «Ask» button. It stays pressed while the task is attached to
    the orchestrator's composer, so the card itself says it took, even when the
    seat is scrolled out of sight above the column. */
function AskOrchestratorButton({ onAsked, cardId, project, taskId, title, color, icon }: {
  onAsked?: (project: string, chip: TaskChip) => void;
  cardId: string;
  project: string;
  taskId: string;
  title: string;
  color: KanbanCardModel["color"];
  icon: string | null;
}) {
  const { t } = useLocale();
  const attached = useTaskChipAttached(project, taskId);
  /* The wire carries a bounded list: a card not yet attached cannot join a full one. */
  const full = useTaskChipsFull(project) && !attached;
  return (
    <button
      type="button"
      className={`add ask${attached ? " on" : ""}`}
      data-ask-orchestrator={cardId}
      aria-pressed={attached}
      aria-label={t("taskChip.askAria", { title })}
      title={t(attached ? "taskChip.askOnHint" : full ? "taskChip.full" : "taskChip.askHint")}
      disabled={full}
      onClick={(event) => askOrchestratorAboutTask(event.currentTarget.closest<HTMLElement>(".card"), project, { id: taskId, title: taskChipTitle(title), color, icon }, attached, (chip) => onAsked?.(project, chip))}
    >
      <Bot aria-hidden /> {t("taskChip.ask")}
    </button>
  );
}

/** Conversations the card holds that this board did not load: each opens by
    its conversation id, or by its transcript path when it has none. */
function ElsewhereConversations({ refs, onOpen }: { refs: readonly KanbanRecordedConversation[]; onOpen: (conversation: { path: string | null; conversationId: string | null }) => void }) {
  const { t } = useLocale();
  const [listed, setListed] = useState(false);
  const head = t("kanban.past.elsewhereHead", { count: refs.length });
  return (
    <details className="history" data-elsewhere-conversations={refs.length}>
      <summary aria-label={head}>
        <ChevronRight />
        <span className="hl">{head}</span>
      </summary>
      <button type="button" className="helsewhere" data-elsewhere-toggle="" aria-expanded={listed} onClick={() => setListed((value) => !value)}>
        {t("kanban.past.elsewhere", { count: refs.length })} · {t(listed ? "kanban.past.elsewhereHide" : "kanban.past.elsewhereShow")}
      </button>
      {listed ? (
        <ul data-elsewhere="">
          {refs.map((ref, index) => (
            <li key={ref.key} data-elsewhere-row={ref.key}>
              <span className="lbl">{t("kanban.past.elsewhereRow", { n: index + 1 })}</span>
              <button type="button" className="hopen" aria-label={t("kanban.past.elsewhereOpenAria", { n: index + 1 })} onClick={() => onOpen({ path: ref.path, conversationId: ref.conversationId })}>
                {t("kanban.past.open")}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </details>
  );
}

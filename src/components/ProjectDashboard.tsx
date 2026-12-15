"use client";

import { Archive, Bot, Check, Clock, Users, GitMerge, MessageSquarePlus, PanelRight } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { queueColumnOpen, useBoardState } from "@/hooks/useBoardState";
import { FavoritesProvider, type FavoritesApi } from "./favorites/FavoritesContext";
import { BOARD_CLOCK_MS, useNowSeconds } from "@/hooks/useNowSeconds";
import { selectionInOrder, viewBus } from "@/hooks/viewPresenceBus";
import { DelegatusBadge } from "@/components/brand/BrandMark";
import { ProjectAccounts } from "@/components/ProjectAccounts";
import { projectTitle } from "@/lib/displayNames";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { reachLineText, useServerReach } from "@/hooks/serverReach";
import { useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import { MAX_VISIBLE_PATHS } from "@/lib/view/types";

import { createFocusEdgeGate } from "./focusRequestEdge";
import { onOrchestratorDraftRequest, takePendingBoardView } from "./orchestrator/draftPrefill";
import { seatRefsOf } from "./orchestrator/seatState";
import { DesktopConversations } from "./DesktopConversations";
import { clearDraftStorage, draftBand, draftCwd, draftParentConversationId, draftSrc, resolveSystemDraftCwd, setDraftBand, setDraftCwd, setDraftSrc, setDraftText } from "./DraftAgentPane";
import { useOrchestratorSeat } from "./orchestrator/useOrchestratorSeat";
import type { SeatRefs } from "@/lib/tasks/groupHide";
import { planBoardConvergence, planClose } from "./projectBoardMutations";
import { createProjectDashboardDerivation } from "./projectDashboardDerivation";
import { conversationIdentity, formatConversationHash } from "@/lib/accounts/identity";
import { recordFocusNavigation } from "@/lib/navigation/focusHistory";
import { launchHistoryClaimPaths } from "./launchHistoryModel";
import { pushTaskToast, scrollClearOfToasts, TaskToastHost } from "./tasks/taskToast";
import { cleanTitle } from "@/lib/title";
import { refusalText, type ProjectActionResult } from "./projectActions/rights";
import { navigateToFragment } from "@/lib/navigation/fragmentNavigation";
import { useStableCallback } from "./kanban/useStableCallback";
import { KanbanBoard, type BarTrailExtra } from "./kanban/KanbanBoard";
import { KanbanSeat } from "./kanban/KanbanSeat";
import { useKanbanSeat, useSeatSignal } from "./kanban/kanbanSeatStore";
import { onTaskChipOpen } from "./orchestrator/taskChips";
import { usePrototypeReviewJump, type PrototypeReviewTarget } from "@/hooks/usePrototypeReview";
import { CatalogFailureNotice } from "./CatalogFailureNotice";
import { KanbanSkeleton, TitleSkeleton } from "./skeletons";
import { Switchboard } from "./Switchboard";
import {
  buildArchiveBranchGroups,
  isChildConversation,
  projectDraftWorkingDirectory,
  projectKey,
  resolveProjectView,
  quietHistoryRows,
} from "./projectModel";
import { ArchiveRestore } from "./icons";
import { ArchiveProjectButton, DeleteProjectButton } from "./ProjectTrash";
import { AsksYouRow } from "./AsksYouRow";
import { BridgeReportsRow } from "./BridgeReportsRow";
import { TimeTrackingPanel } from "./timeTracking/TimeTrackingPanel";
import { ShareProjectRow } from "./links/ShareProjectRow";
import { LearnedRulesRow } from "./roleMemory/LearnedRules";
import { SoundToggle } from "./SoundToggle";
import { BAR_MENU_ROW, BarMenuGroup, BarMenuSection, BarMoreMenu, BarPanelToggles, DashboardBar, type BarFitStep } from "./ProjectBar";

/** How long an opened card keeps its highlight. */
const HIGHLIGHT_MS = 1800;

/* Stable empties for the board inputs: a fresh `[]` per render rebuilds the
   board's model (#1432). */
const EMPTY_MANUAL: FileEntry[] = [];
const EMPTY_DRAFTS: string[] = [];

interface Props {
  files: FileEntry[];
  tasks: BoardTask[];
  projectCatalog?: ProjectCatalogEntry[];
  projectName?: string;
  projectCwd?: string;
  project: string;
  loaded: boolean;
  /** The files are a restored earlier answer not yet confirmed (#2071). Only
      rendering reads `loaded || cached`; every effect that acts on the data
      (draft restore, presence reports, pruning) keeps waiting for `loaded`. */
  cached?: boolean;
  /** Consecutive `/api/files` failures (issue #696). A restored `#p=` or
      localStorage project lands straight here, so this is the surface a dead
      server reaches FIRST. */
  catalogFailures?: number;
  /** Bumped by Viewer on every openFile so a same-project open re-reads prefs
      even though `project` itself did not change. */
  openNonce: number;
  /** Attention-queue jump: put this card on the board and highlight it. The
      nonce re-flashes repeated jumps to the same path; prefs stay untouched — a
      read-only jump must not mutate manual column state.
      `catalog` marks the RESOLVER's opens — an `#f=` / `#c=` deep link, a
      catalog row — which name one conversation and must land on it (see
      `openedConversation` below). */
  focusRequest?: { path: string; nonce: number; catalog?: boolean } | null;
  /** Put this card on the board and DO NOT move to it. Same one-shot nonce
      discipline as `focusRequest`. */
  placeRequest?: { path: string; nonce: number } | null;
  /** The project is shelved: hidden from the rail and the overview. */
  archived: boolean;
  catalogKnown: boolean;
  catalogConversationCount: number;
  onArchive: (project: string) => void | Promise<ProjectActionResult>;
  onUnarchive: (project: string) => void | Promise<ProjectActionResult>;
  /** Desktop shell: the per-project orchestrator dock's toggle (PRD #976
      decision 6). The dock itself is pushed into the Viewer layout beside the
      board, so the header only owns the switch; absent, the button does not
      render. */
  orchestratorPanelOpen?: boolean;
  onToggleOrchestratorPanel?: () => void;
  /** Desktop shell: whether the kanban board, which seats the orchestrator
      above its own columns (#1695 K3), is the face on screen. The Viewer keeps
      its side dock closed while it is, so the seat has one composer. */
  onKanbanFace?: (active: boolean) => void;
  /** Dashboard-local navigation and focus (switchboard opens, drafts, task
      jumps) supersede any unresolved deep-link intent held above; the Viewer
      cancels its pending hash here. */
  onUserNavigate?: () => void;
  /** Full-catalog list open: pins the transcript through the file feed. */
  onOpenCatalogFile?: (file: FileEntry) => void;
  /** Releases any retained list pin when its displayed card closes. */
  onCloseFile?: (path: string) => void;
}

/** Manual additions and removals of board cards, persisted per project. */
interface ColumnPrefs {
  manual: string[];
  hidden: string[];
  /** Connected conversations the user expanded from a collapsed view: they
      are placed below their parent, surviving reloads. */
  expanded: string[];
}

/* Conversation drafts survive remounts and reloads within the tab: an agent
   booted from a draft keeps its waiting pane until the transcript arrives. They
   are unspawned composer state, not shared board arrangement, so they stay
   per-tab in sessionStorage and do not sync (#38). */
const draftsKey = (project: string) => `llvDrafts:${project}`;
const HANDOFF_CWD_RETRY_MS = 1_000;
const HANDOFF_CWD_MAX_RETRY_MS = 30_000;
const HANDOFF_CWD_MAX_ATTEMPTS = 4;
/** Drafts of the retired workflow editor carried this id prefix. */
const LEGACY_WORKFLOW_DRAFT_PREFIX = "wf-";

export function loadDrafts(project: string): string[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(draftsKey(project)) ?? "[]") as unknown;
    const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
    /* Legacy workflow drafts are fenced (#136): a persisted one must not
       relaunch as an agent draft. Drop them on restore and rewrite the list. */
    const kept = ids.filter((id) => !id.startsWith(LEGACY_WORKFLOW_DRAFT_PREFIX));
    if (kept.length !== ids.length) sessionStorage.setItem(draftsKey(project), JSON.stringify(kept));
    return kept;
  } catch {
    return [];
  }
}

/* Pre-adding a conversation to a project's board before it mounts is recorded
   against the shared board store (queued, then flushed on that project's next
   load), so cross-project opens survive across devices — see useBoardState. */
export { queueColumnOpen };

export function pendingFocusTarget(pending: string | null, files: readonly FileEntry[]): string | null {
  if (!pending) return null;
  if (pending.startsWith("draft::") || files.some((file) => file.path === pending)) return pending;
  return null;
}

/** The board may paint its real cards only once BOTH the first full scan and
    the persisted board state have resolved (#172). Painting before the
    persisted state lands shows the raw scan snapshot, which then culls to the
    settled set as closes and caps apply: the first-render flash. Until both are
    ready the dashboard holds a skeleton, so the first real frame already equals
    the settled arrangement. */
export function boardFirstPaintReady(scanLoaded: boolean, boardLoaded: boolean): boolean {
  return scanLoaded && boardLoaded;
}

/* Kept outside the component: the React Compiler's immutability check flags
   direct global mutation (location.hash = ...) inside a component body. */
function gotoProject(project: string) {
  navigateToFragment("#p=" + encodeURIComponent(project));
}

/**
 * The empty project's next step (issue #1162).
 *
 * It names the two ways work actually starts here: the orchestrator, which is
 * told what to get done, and one agent for one task. Both buttons steer
 * handlers the dashboard already owns; no third creation path exists.
 */
function EmptyProjectLeaf({
  projectName,
  onOrchestrator,
  onAgent,
  agentDisabled = false,
}: {
  projectName: string;
  onOrchestrator?: () => void;
  onAgent?: () => void;
  agentDisabled?: boolean;
}) {
  const { t } = useLocale();
  return (
    <div className="flex flex-1 items-center justify-center px-4 py-5 text-center" data-testid="project-empty">
      <div className="flex max-w-[440px] flex-col items-center gap-2">
        <DelegatusBadge size={88} className="mb-1" />
        <div className="text-[13.5px] font-semibold text-primary">{t("dash.emptyTitle")}</div>
        <div className="text-[12px] text-secondary">{t("dash.emptyStartHere", { project: projectName })}</div>
        <div className="text-[12px] text-secondary">{t("dash.emptyOneAgent")}</div>
        {onOrchestrator || onAgent ? (
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            {onOrchestrator ? (
              <button
                type="button"
                data-testid="project-empty-orchestrator"
                onClick={onOrchestrator}
                className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-[10px] border border-accent/45 bg-card px-4 text-[13px] font-bold text-accent shadow-1 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <Bot className="h-4 w-4" aria-hidden /> {t("orchPanel.title")}
              </button>
            ) : null}
            {onAgent ? (
              <button
                type="button"
                data-testid="project-empty-agent"
                onClick={onAgent}
                disabled={agentDisabled}
                title={t("dash.newConvo")}
                className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-[10px] border border-border bg-card px-4 text-[13px] font-bold text-primary shadow-1 hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {/* The visible copy is the header menu path this button stands
                    in for, so the route survives the empty state (issue #1162). */}
                <MessageSquarePlus className="h-4 w-4 shrink-0 text-accent" aria-hidden /> {t("dash.emptyAgentCta")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ProjectDashboardView({
  files,
  tasks,
  projectCatalog: projectCatalogEntries = [],
  projectName: providedProjectName,
  projectCwd,
  project,
  loaded,
  cached = false,
  catalogFailures = 0,
  openNonce,
  focusRequest,
  placeRequest,
  archived,
  catalogKnown,
  catalogConversationCount,
  onArchive,
  onUnarchive,
  orchestratorPanelOpen = false,
  onKanbanFace,
  onToggleOrchestratorPanel,
  onUserNavigate,
  onOpenCatalogFile,
  onCloseFile,
}: Props) {
  const { t, locale } = useLocale();
  const reach = useServerReach();
  const reachText = reachLineText(t, locale, reach);
  /* The seat read (#1841). It is not gated on a face: the board below is
     handed this answer (`seatRefs` and `seatRead`) and polls nothing itself;
     the dock beside it, which is a sibling of this dashboard and reads for
     itself, shares this one poll, because the poll belongs to the project and
     cwd rather than to a mount (`useOrchestratorSeat`). */
  const desktopSeatRead = useOrchestratorSeat(project, projectCwd);
  /* The header never shows the canonical key (#2071): the live name, then the
     one this browser remembered, then a readable key. */
  const knownProjectName = projectTitle(
    project,
    providedProjectName ?? projectCatalogEntries.find((entry) => entry.project === project)?.displayName,
    cachedProjectName(project),
  );
  const projectName = knownProjectName ?? (loaded ? t("dash.projectUnnamed") : "…");
  const projectTitleNode = knownProjectName ?? (loaded ? projectName : <TitleSkeleton />);
  /* Equal answers retain identity within this mounted project. */
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Retire the cache when this dashboard changes project.
  const derive = useMemo(() => createProjectDashboardDerivation(), [project]);
  const highlightTimer = useRef<number | null>(null);
  const pendingFocusRef = useRef<string | null>(null);
  /* Automatic focus is one-shot and edge-triggered: see `focusRequestEdge`. */
  const focusEdge = useRef(createFocusEdgeGate());
  /* Its own gate: placement and navigation are separate edges and one must
     never consume the other's nonce. */
  const placeEdge = useRef(createFocusEdgeGate());
  /* The board arrangement (which windows, hidden/expanded, view mode) lives in
     the shared server store, synced across devices (#38). Reads stay
     optimistic — a local edit shows at once, then PATCHes. */
  const board = useBoardState(project);
  /* Gate the board's real content on the settled state (#172). */
  const boardReady = boardFirstPaintReady(loaded || cached, board.loaded || board.cached);
  const prefs = useMemo<ColumnPrefs>(
    () => ({ manual: board.prefs.manual, hidden: board.prefs.hidden, expanded: board.prefs.expanded }),
    [board.prefs],
  );
  /* Crown favorites (issue #185): the durable id set, an API handed to every
     card through context, and the resolved rows. */
  const favoriteIds = board.prefs.favorites;
  const favoritesApi = useMemo<FavoritesApi>(
    () => ({
      has: (id) => favoriteIds.includes(id),
      toggle: (id) => board.setFavorite(id, !favoriteIds.includes(id)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- board.setFavorite is a stable hook setter
    [favoriteIds],
  );
  /* A close, a restore or a star the server refused for good was already drawn
     back by the outbox (audit B44); the board says which one and why, once. */
  const boardRejections = board.rejections;
  useEffect(() => {
    if (!boardRejections?.length) return;
    for (const rejection of boardRejections) {
      const file = rejection.target ? files.find((entry) => entry.path === rejection.target || entry.conversationId === rejection.target) : undefined;
      const name = (file ? cleanTitle(file.title ?? "", 48) : "") || t("kanban.untitledConversation");
      const key = rejection.kind === "close" ? "board.rejected.close" : rejection.kind === "restore" ? "board.rejected.restore" : rejection.kind === "set-favorite" ? "board.rejected.favorite" : "board.rejected.other";
      pushTaskToast("err", t(key, { conversation: name, code: rejection.code }));
      /* The toast floats over the board's foot: a closed or restored row drawn
         back there is brought up above it, once the toast has mounted. */
      if (rejection.target && (rejection.kind === "close" || rejection.kind === "restore")) {
        const target = rejection.target;
        window.requestAnimationFrame(() => {
          const pill = document.querySelector(`[data-attempt-path="${CSS.escape(target)}"]`);
          scrollClearOfToasts(pill?.closest(".pblock") ?? pill ?? null);
        });
      }
    }
    board.clearRejections(boardRejections.map((rejection) => rejection.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the files and the setter are read when a rejection arrives
  }, [boardRejections]);
  /* Opening a conversation — or explicitly closing its card — marks it read. */
  const markConversationSeen = (file: FileEntry) => board.markSeen(conversationIdentity(file));
  const markPathSeen = (path: string) => {
    const file = files.find((entry) => entry.path === path);
    if (file) markConversationSeen(file);
  };
  const [drafts, setDrafts] = useState<string[]>([]);
  const [pendingRestoredHandoffs, setPendingRestoredHandoffs] = useState<Set<string>>(() => new Set());
  const [highlight, setHighlight] = useState<string | null>(null);
  /* Counts the highlights asked for: the board opens on each request, and a
     second request for the path still highlighted changes nothing else. */
  const [highlightNonce, setHighlightNonce] = useState(0);
  /* Jump targets the board would otherwise skip (a stalled root builds no
     automatic group) materialize as ephemeral cards: React state only, never
     written to prefs, gone on reload — the queue can route to its quietest
     members while the manual column state stays untouched. */
  const [ephemeral, setEphemeral] = useState<string[]>([]);
  /* The conversation a RESOLVER open just landed (issue #1054 review): an
     `#f=`/`#c=` deep link, a catalog row. Such an open names one conversation,
     so the board must show it even when no card would otherwise exist. */
  const [openedConversation, setOpenedConversation] = useState<string | null>(null);
  /* Both units share one snapshot. Server rendering and hydration use zero;
     subsequent client snapshots carry the clock's full millisecond precision. */
  const nowSeconds = useNowSeconds(BOARD_CLOCK_MS);
  const nowMs = nowSeconds * 1000;
  const projectCwdFallbacks = useMemo(() => (projectCwd ? [projectCwd] : []), [projectCwd]);
  const resolvedDraftCwd = useMemo(
    () => projectDraftWorkingDirectory(files, project, projectCatalogEntries, undefined, projectCwdFallbacks, ""),
    [files, project, projectCatalogEntries, projectCwdFallbacks],
  );
  const initialDraftCwd = resolvedDraftCwd || "/";
  const initialDraftCwdVerified = Boolean(resolvedDraftCwd);
  useEffect(() => {
    if (!loaded) return;
    let cancelled = false;
    const retryTimers = new Set<number>();
    const restored = loadDrafts(project);
    const unresolved: Array<{ id: string; sourcePath: string }> = [];
    for (const id of restored) {
      const sourcePath = draftSrc(id) || undefined;
      if (draftCwd(id)) {
        if (!sourcePath && initialDraftCwdVerified) resolveSystemDraftCwd(id, initialDraftCwd);
        continue;
      }
      const sourceCwd = sourcePath
        ? files.find((file) => file.path === sourcePath)?.cwd?.trim()
        : undefined;
      if (sourceCwd) setDraftCwd(id, sourceCwd);
      else if (sourcePath) unresolved.push({ id, sourcePath });
      else setDraftCwd(id, initialDraftCwd);
    }
    /* Identity-preserving (#1432): this effect re-runs on every same-project
       open (`openNonce`), and a fresh array or set for unchanged content
       rebuilt the whole board through the drafts input. */
    /* eslint-disable-next-line react-hooks/set-state-in-effect */
    setDrafts((prev) => (prev.length === restored.length && prev.every((id, index) => id === restored[index]) ? prev : restored));
    setPendingRestoredHandoffs((prev) => {
      const next = new Set(unresolved.map(({ id }) => id));
      return prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next;
    });
    const resolveSourceCwd = (id: string, sourcePath: string, attempt = 0) => {
      void fetch("/api/spawn?project=" + encodeURIComponent(project) + "&src=" + encodeURIComponent(sourcePath))
        .then(async (response) => {
          if (!response.ok) throw new Error(`spawn suggestions failed: ${response.status}`);
          return response.json() as Promise<{ cwd?: string | null }>;
        })
        .then((body) => {
          const sourceCwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
          if (!sourceCwd) throw new Error("spawn suggestions omitted the source cwd");
          if (cancelled) return;
          setDraftCwd(id, sourceCwd);
          setPendingRestoredHandoffs((current) => {
            if (!current.has(id)) return current;
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        })
        .catch(() => {
          if (cancelled) return;
          if (attempt + 1 >= HANDOFF_CWD_MAX_ATTEMPTS) {
            setDraftCwd(id, initialDraftCwd);
            setPendingRestoredHandoffs((current) => {
              if (!current.has(id)) return current;
              const next = new Set(current);
              next.delete(id);
              return next;
            });
            return;
          }
          const delay = attempt < 2
            ? 0
            : Math.min(HANDOFF_CWD_RETRY_MS * (2 ** (attempt - 2)), HANDOFF_CWD_MAX_RETRY_MS);
          const timer = window.setTimeout(() => {
            retryTimers.delete(timer);
            resolveSourceCwd(id, sourcePath, attempt + 1);
          }, delay);
          retryTimers.add(timer);
        });
    };
    for (const { id, sourcePath } of unresolved) {
      resolveSourceCwd(id, sourcePath);
    }
    return () => {
      cancelled = true;
      for (const timer of retryTimers) window.clearTimeout(timer);
    };
  /* Source rows are sampled when restoration starts; the dedicated lookup
     retries independently and `initialDraftCwd` carries ordinary root changes. */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, openNonce, loaded, initialDraftCwd, initialDraftCwdVerified]);
  useEffect(
    () => () => {
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    },
    [],
  );

  /* The operator's own expansions: a connected conversation the user expanded
     is placed below its parent, like an active-group child. */
  const expandedConversations = useMemo(() => new Set(prefs.expanded), [prefs.expanded]);
  /* Terminal spawn receipts past the recent horizon (compact launch history):
     a pathless `spawn:` receipt has no transcript to mount, so it leaves the
     board. Only placeholder paths are CLAIMED off the board: a failed launch
     whose record rides on a real scanned transcript path must never hide that
     conversation. */
  const launchHistory = useMemo(() => derive.launchHistory(files, project, nowMs), [derive, files, project, nowMs]);
  const launchHistoryPaths = useMemo(() => launchHistoryClaimPaths(launchHistory), [launchHistory]);
  /* The board's file set with claimed launch receipts removed. Kept separate
     from `files` so board-membership reconciliation still sees the full
     catalog. */
  const sceneFiles = useMemo(() => derive.sceneFiles(files, launchHistoryPaths), [derive, files, launchHistoryPaths]);
  const groups = useMemo(
    () => derive.groups(sceneFiles, project, { expandedConversationPaths: expandedConversations, now: nowSeconds }),
    [derive, sceneFiles, project, expandedConversations, nowSeconds],
  );
  const autoPaths = useMemo(
    () => new Set(groups.flatMap((group) => group.columns.map((column) => column.file.path))),
    [groups],
  );
  const hiddenSet = useMemo(() => new Set(prefs.hidden), [prefs.hidden]);
  const projectTasks = useMemo(() => tasks.filter((task) => task.project === project), [tasks, project]);
  /* The seat as its owner read it (#1841): the board is handed this answer
     instead of polling the route a second time. */
  const seatRefs = seatRefsOf(desktopSeatRead.status, desktopSeatRead.failed);
  const seatKey = seatRefs ? JSON.stringify(seatRefs) : "";
  const seatRefsForBoard = useMemo<SeatRefs | null>(
    () => (seatKey ? (JSON.parse(seatKey) as SeatRefs) : null),
    [seatKey],
  );
  const manualNodes = useMemo(() => {
    const byPath = new Map(sceneFiles.map((file) => [file.path, file]));
    return prefs.manual
      .map((path) => byPath.get(path))
      .filter(
        (file): file is FileEntry =>
          file !== undefined && projectKey(file) === project && !autoPaths.has(file.path) && !hiddenSet.has(file.path),
      );
  }, [prefs.manual, sceneFiles, project, autoPaths, hiddenSet]);
  /* Ephemeral jump targets render exactly like manual cards; paths the board
     already draws (auto columns, manual entries) filter out. */
  const boardManual = useMemo(() => {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const manualPaths = new Set(manualNodes.map((file) => file.path));
    /* A hidden column's file still materializes: the user closed the column
       earlier, but a jump must land somewhere visible. */
    const extra = ephemeral
      .map((path) => byPath.get(path))
      .filter(
        (file): file is FileEntry =>
          file !== undefined &&
          projectKey(file) === project &&
          !manualPaths.has(file.path) &&
          (!autoPaths.has(file.path) || hiddenSet.has(file.path)),
      );
    return extra.length ? [...manualNodes, ...extra] : manualNodes;
  }, [ephemeral, files, project, autoPaths, hiddenSet, manualNodes]);

  /* The highlight drives the board: it reveals the card and rings it. */
  const flashNode = (path: string) => {
    onUserNavigate?.();
    setHighlight(path);
    setHighlightNonce((nonce) => nonce + 1);
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
  };

  /* Opening a task by intent (panel row, cross-project jump, chip) reveals
     its card. */
  const openTaskOnBoard = (id: string) => {
    flashNode("task::" + id);
  };

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    setEphemeral([]);
    /* Another project is another board with its own saved view: the landing
       that forced this one's conversation surface does not travel with it. */
    setOpenedConversation(null);
  }, [project]);

  /* A task chip in the orchestrator's composer or on a sent message was
     clicked: open that task on this board. A task of another project is not
     this board's to open. */
  const openChipTask = useRef(openTaskOnBoard);
  const projectTaskIds = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => { projectTaskIds.current = new Set(projectTasks.map((task) => task.id)); }, [projectTasks]);
  useEffect(() => { openChipTask.current = openTaskOnBoard; });
  useEffect(() => onTaskChipOpen((request) => {
    if (request.project === project) openChipTask.current(request.id);
  }), [project]);
  /* The orchestrator's «Go to prototype» takes the operator to the task
     first; the review itself opens over it from the page's host. A card's own
     button asks for nothing here: the operator is already at the task. */
  usePrototypeReviewJump(useCallback((target: PrototypeReviewTarget) => {
    /* A seat's own question has no task; it opens in the seat's column. */
    if (target.kind !== "prototype-review" || target.from === "card" || !projectTaskIds.current.has(target.taskId)) return;
    openChipTask.current(target.taskId);
  }, []));

  /* An attention jump rides the same channel as switchboard opens: the ref is
     set here and the every-render effect below flashes it, whether the card is
     already on the board or enters it on this render.

     Gated on the request's NONCE, not on its presence: `focusRequest` is state
     that outlives the move, while this effect's other dependencies get fresh
     identities on every scanner poll. Consuming the edge makes one explicit
     event exactly one move. Consumption waits until the target is somewhere
     this board can put it. */
  useEffect(() => {
    if (!focusRequest) return;
    const placeable = pendingFocusTarget(focusRequest.path, files) !== null;
    if (!placeable || !focusEdge.current.consume(focusRequest)) return;
    const { path } = focusRequest;
    /* Armed on the same edge that performs the move, so the override is exactly
       as one-shot as the navigation. */
    if (focusRequest.catalog) setOpenedConversation(path);
    pendingFocusRef.current = path;
    setEphemeral((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, [focusRequest, files]);

  /* Placement with no navigation: the same materialization as above, minus the
     line that arms `pendingFocusRef`. */
  useEffect(() => {
    if (!placeRequest) return;
    const placeable = pendingFocusTarget(placeRequest.path, files) !== null;
    if (!placeable || !placeEdge.current.consume(placeRequest)) return;
    const { path } = placeRequest;
    setEphemeral((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, [placeRequest, files]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* A card added from the switchboard enters the board on the next render;
     flash it then. */
  useEffect(() => {
    const pending = pendingFocusRef.current;
    const target = pendingFocusTarget(pending, files);
    if (!target) return;
    pendingFocusRef.current = null;
    flashNode(target);
  });

  /* A task link from another project switches the dashboard first; the
     target waits in sessionStorage until this project has the task. */
  useEffect(() => {
    const pending = sessionStorage.getItem("llvTaskFocus");
    if (!pending || !projectTasks.some((task) => task.id === pending)) return;
    sessionStorage.removeItem("llvTaskFocus");
    /* eslint-disable-next-line react-hooks/set-state-in-effect */
    openTaskOnBoard(pending);
  });

  const openTask = (task: BoardTask) => {
    if (task.project !== project) {
      sessionStorage.setItem("llvTaskFocus", task.id);
      gotoProject(task.project);
      return;
    }
    openTaskOnBoard(task.id);
  };

  useEffect(() => {
    const navigate = (rawEvent: Event) => {
      const detail = (rawEvent as CustomEvent<{ kind?: string; id?: string }>).detail;
      const id = detail?.id?.trim();
      if (!id || detail.kind !== "task") return;
      const task = tasks.find((candidate) => candidate.id === id);
      if (task) openTask(task);
    };
    window.addEventListener("llv:mcp-navigate", navigate);
    return () => window.removeEventListener("llv:mcp-navigate", navigate);
  });

  const persistDrafts = (next: string[]) => {
    setDrafts(next);
    sessionStorage.setItem(draftsKey(project), JSON.stringify(next));
  };

  /* The desktop has one view, the Board, which is the kanban (#1695). The setup
     guide still writes the board view mode with the kanban face (#2166 §3.3). */
  const openDesktopBoard = () => {
    setOpenedConversation(null);
    board.setDesktopBoard("kanban", "scheme");
  };
  const openDesktopBoardRef = useRef(openDesktopBoard);
  openDesktopBoardRef.current = openDesktopBoard;
  useEffect(() => {
    if (takePendingBoardView(project)) openDesktopBoardRef.current();
    return onOrchestratorDraftRequest((request) => {
      if (request.project === project && takePendingBoardView(project)) openDesktopBoardRef.current();
    });
  }, [project]);

  /* randomUUID needs a secure context; LAN http access gets the fallback. */
  const newDraftId = () =>
    typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  /* The «+ Agent» flow: a draft conversation lands on the board as a card —
     engine, directory and the first prompt are picked right inside that pane. */
  const addDraft = () => {
    if (!loaded) return;
    onUserNavigate?.();
    const id = newDraftId();
    setDraftCwd(id, initialDraftCwd);
    persistDrafts([...drafts, id]);
    pendingFocusRef.current = "draft::" + id;
  };

  /* Band-local «+ Agent» (#1586): the draft carries its band so the board
     seats it in that card, and the launch request carries the task id so the
     spawn route commits the membership before the agent starts. */
  const draftBands = useMemo(
    () => new Map(drafts.flatMap((id) => { const band = draftBand(id); return band ? [[id, band] as const] : []; })),
    [drafts],
  );
  const addBandAgentDraft = (band: { id: string; task: BoardTask | null; title: string }) => {
    if (!loaded) return;
    onUserNavigate?.();
    const id = newDraftId();
    if (band.task) setDraftText(id, band.task.text);
    setDraftBand(id, band.id);
    setDraftCwd(id, initialDraftCwd);
    persistDrafts([...drafts, id]);
    pendingFocusRef.current = "draft::" + id;
  };

  /* The handoff handle: a draft that continues this conversation, inheriting
     the transcript and its directory. A repeat click refocuses the existing
     draft instead of stacking duplicates. On the kanban board the draft sits on
     the card that holds the conversation (`bandId`). */
  const addHandoffDraft = (file: FileEntry, bandId: string | null = null) => {
    onUserNavigate?.();
    const existing = drafts.find((id) => (file.conversationId
      && draftParentConversationId(id) === file.conversationId)
      || draftSrc(id) === file.path);
    if (existing) {
      flashNode("draft::" + existing);
      return;
    }
    const id = newDraftId();
    setDraftSrc(id, file.path, file.conversationId);
    if (bandId) setDraftBand(id, bandId);
    const handoffCwd = projectDraftWorkingDirectory(files, project, projectCatalogEntries, file.path, projectCwdFallbacks, initialDraftCwd);
    setDraftCwd(id, handoffCwd);
    persistDrafts([...drafts, id]);
    pendingFocusRef.current = "draft::" + id;
  };

  const removeDraft = (id: string) => {
    clearDraftStorage(id);
    persistDrafts(drafts.filter((item) => item !== id));
  };

  /* Retry affordance for a failed pathless launch receipt: a fresh draft pane
     prefilled from the receipt's launch profile (goal text, launch directory).
     Nothing launches until the user reviews and sends it. */
  const retryLaunch = (file: FileEntry) => {
    onUserNavigate?.();
    const id = newDraftId();
    if (file.goal?.objective) setDraftText(id, file.goal.objective);
    setDraftCwd(id, file.cwd?.trim() || initialDraftCwd);
    persistDrafts([...drafts, id]);
    pendingFocusRef.current = "draft::" + id;
  };

  /* The draft's agent booted and its transcript arrived: the real card takes
     the draft's place (openSwitchboardFile also covers a cwd from another
     project by switching there). */
  const draftSpawned = (id: string, file: FileEntry) => {
    removeDraft(id);
    openSwitchboardFile(file);
  };

  /* The raw close behind an explicit user close. Card dismissal owns
     presentation only; runtime termination stays on the conversation's
     explicit process control. One durable close, independent of the card's
     current render class (#60). The matching ephemeral jump target, if any,
     clears locally. */
  const applyClose = (path: string) => {
    board.mutate([planClose(path, ephemeral).mutation]);
    setEphemeral((prev) => planClose(path, prev).ephemeral);
    onCloseFile?.(path);
  };

  const closeNode = (path: string) => {
    /* Closing the conversation a deep link landed on ends that landing. */
    if (path === openedConversation) setOpenedConversation(null);
    const closed = files.find((file) => file.path === path);
    if (closed) markConversationSeen(closed);
    applyClose(path);
  };
  const closeConversation = useStableCallback((file: FileEntry) => closeNode(file.path));

  /* Latest manual list behind a ref so the convergence effect below reads
     current board state without re-running on every prefs change. */
  const prefsSnapshotRef = useRef(prefs);
  useEffect(() => {
    prefsSnapshotRef.current = prefs;
  });

  /* Every hydrated conversation for this project, keyed by path. The full
     catalog count tells the planner whether absence proves deletion. */
  const projectCatalog = useMemo(
    () => new Map(files.filter((file) => projectKey(file) === project).map((file) => [file.path, file] as const)),
    [files, project],
  );
  const boardConversationCount = useMemo(
    () => files.filter((file) => projectKey(file) === project && file.root !== "claude-tasks").length,
    [files, project],
  );
  const catalogComplete = catalogKnown && boardConversationCount >= catalogConversationCount;
  /* Only the root key of each group matters to reconciliation. */
  const rootGroups = useMemo(() => groups.map((group) => ({ key: group.key })), [groups]);

  /* Board membership convergence, as one ordered mutation batch: succession
     remap, then root reconciliation. Both mutations are idempotent, so a batch
     that changes nothing is dropped by the store before transport. Runs only
     after the shared board has loaded. */
  useEffect(() => {
    if (!board.loaded || board.sync === "unavailable") return;
    /* A conversation request holds convergence until its file is scanned. */
    if (focusRequest && !pendingFocusTarget(focusRequest.path, files)) return;
    board.mutate(
      planBoardConvergence({
        files,
        groups: rootGroups,
        manual: prefsSnapshotRef.current.manual,
        catalog: projectCatalog,
        catalogComplete,
        project,
      }),
    );
    /* eslint-disable-next-line react-hooks/exhaustive-deps -- board.mutate is
       delegated to a ref-stable store; manual is read through that ref. */
  }, [rootGroups, files, projectCatalog, catalogComplete, project, board.loaded, board.sync, focusRequest]);

  /* Any open lands on the board: a card of another project pre-adds its card
     and switches the project; a conversation of this project joins the managed
     card list (or gets flashed when already there). */
  const openSwitchboardFile = (file: FileEntry) => {
    onUserNavigate?.();
    const fileProject = projectKey(file);
    if (fileProject !== project) {
      queueColumnOpen(fileProject, file.path, isChildConversation(file));
      /* Cross-project open navigates by CONVERSATION hash, not project hash:
         the shell's resolver switches the project and focuses the card — one
         deliberate gesture, one Back/Forward entry (issue #866). */
      navigateToFragment(formatConversationHash(file));
      return;
    }
    /* Every same-project branch below is a deliberate card focus: record the
       typed history entry once, up front. Repeats coalesce. */
    recordFocusNavigation(file, project);
    markConversationSeen(file);
    const visible =
      (autoPaths.has(file.path) && !hiddenSet.has(file.path)) || manualNodes.some((item) => item.path === file.path);
    if (visible) {
      flashNode(file.path);
      return;
    }
    /* An explicit open is a restore: it lifts any tombstone and places the card
       by role. A child conversation expands below its parent; a card that is
       already an auto column restores in place; everything else becomes a
       standalone manual card. */
    if (isChildConversation(file)) {
      board.restore(file.path, "expanded");
    } else if (autoPaths.has(file.path)) {
      board.restore(file.path, "auto");
    } else {
      board.restore(file.path, "manual");
    }
    pendingFocusRef.current = file.path;
  };
  /* The kanban board's Hidden tray restores a closed conversation where an
     explicit open would place it, without opening or focusing anything. */
  const restoreClosedConversation = (file: FileEntry) => {
    board.restore(file.path, isChildConversation(file) ? "expanded" : autoPaths.has(file.path) ? "auto" : "manual");
  };
  const openFullCatalogFile = onOpenCatalogFile ?? openSwitchboardFile;

  /* Memoised (#1432): these arrays are the board's model inputs. */
  const visibleGroups = useMemo(() => groups
    .map((group) => ({ ...group, columns: group.columns.filter((column) => !hiddenSet.has(column.file.path)) }))
    .filter((group) => group.columns.length), [groups, hiddenSet]);
  const visibleDrafts = useMemo(() => drafts.filter((id) => !pendingRestoredHandoffs.has(id)), [drafts, pendingRestoredHandoffs]);
  const hasNodes =
    visibleGroups.length > 0 || boardManual.length > 0 || visibleDrafts.length > 0 || projectTasks.length > 0;
  /* Board-visible project files, freshest first. They gate live activity for
     project actions; the deletion flow loads its complete target set from the
     uncapped conversation catalog before confirmation. */
  const projectFiles = useMemo(
    () => files.filter((file) => projectKey(file) === project).sort((a, b) => b.mtime - a.mtime),
    [files, project],
  );
  const historyRows = useMemo(() => quietHistoryRows(files, project), [files, project]);
  /* The archive fallback rebuilds from the full catalog, so it must honor the
     live board's closed and launch-history removals. */
  const archiveGroups = useMemo(
    () => (hasNodes
      ? []
      : buildArchiveBranchGroups(
        files.filter((file) => !hiddenSet.has(file.path) && !launchHistoryPaths.has(file.path)),
        project,
        100,
      )),
    [hasNodes, files, hiddenSet, launchHistoryPaths, project],
  );
  const hasArchiveNodes = archiveGroups.length > 0;
  const boardAvailable = hasNodes || hasArchiveNodes;
  const layoutGroups = hasNodes ? visibleGroups : archiveGroups;
  const layoutManual = hasNodes ? boardManual : EMPTY_MANUAL;
  const layoutDrafts = hasNodes ? visibleDrafts : EMPTY_DRAFTS;
  /* The board's placed conversation windows — the fallback the presence slice
     below reports as visible when the history list has no rows of its own
     (#771 requirement a). The newline-joined signature keeps that effect stable
     when file payloads change without moving any window. */
  const boardWindowSignature = [
    ...layoutGroups.flatMap((group) => group.columns.map((column) => column.file.path)),
    ...layoutManual.map((file) => file.path),
  ].join("\n");
  const listAvailable = catalogKnown || historyRows.length > 0;
  /* A landing from the resolver outranks the saved preference for as long as it
     stands (see `openedConversation`). */
  const landedOnConversation = openedConversation !== null && boardAvailable;
  /* The desktop has one view, the Board, whatever view was saved for the
     project: the list of every agent opens from the board's header instead.
     The Board is a view even before the project has a card (#1695 K9a). */
  const desktopEmptyBoard = !boardAvailable && listAvailable;
  const projectView = landedOnConversation || desktopEmptyBoard ? "scheme" : resolveProjectView({
    preferredView: "scheme",
    hasNodes,
    hasArchiveNodes,
    hasHistoryRows: listAvailable,
  });
  const [archiveError, setArchiveError] = useState<{ project: string; text: string } | null>(null);
  /* The leaf that is the board itself. */
  const kanbanLeaf = projectView === "scheme" && (boardAvailable || desktopEmptyBoard);
  const kanbanSeat = useKanbanSeat(project);
  const seatSignal = useSeatSignal(kanbanLeaf ? project : null);
  /* While the board is still loading, its face is taken to be the Board it
     almost always is, so the orchestrator dock does not mount a panel for one
     commit that the Board's seat then takes over. */
  const kanbanFaceReported = kanbanLeaf || !boardReady;
  useLayoutEffect(() => {
    onKanbanFace?.(kanbanFaceReported);
  }, [kanbanFaceReported, onKanbanFace]);
  useLayoutEffect(() => () => onKanbanFace?.(true), [onKanbanFace]);

  /* Presence context: which project is open and how its durable board is
     syncing. Reported here so every leaf's slice merges under it. */
  useEffect(() => {
    const revision = board.sync === "unavailable" ? null : board.revision;
    viewBus.reportContext({ project, board: { renderedRevision: revision, durableRevision: revision, sync: board.sync } });
  }, [project, board.revision, board.sync]);

  /* Card identities for the selected-card reference (#844). */
  useEffect(() => {
    if (!loaded) return;
    viewBus.reportCards(files.map((file) => ({
      path: file.path,
      ...(file.conversationId ? { conversationId: file.conversationId } : {}),
      ...(file.project ? { project: file.project } : {}),
      ...(file.title ? { label: file.title } : {}),
    })));
  }, [files, loaded]);

  /* THE ONLY LEGITIMATE PRUNE of the canonical selection (#771): a selected
     conversation that no longer exists. Never prunes against an empty or
     unloaded scan. */
  useEffect(() => {
    if (!loaded || files.length === 0) return;
    board.pruneSelectionTo(new Set(files.map((file) => file.path)));
    /* eslint-disable-next-line react-hooks/exhaustive-deps -- board is rebuilt
       every render; pruneSelectionTo delegates to the project-scoped store */
  }, [files, loaded]);

  /* Presence slice for the non-board leaves: an empty project reports the
     history list (or an empty view). When the Board is shown it owns the slice.
     `selectedPaths` is the SAME canonical set the board publishes, projected
     onto this view's order (see selectionInOrder). */
  useEffect(() => {
    if (projectView === "scheme" && boardAvailable) return;
    const rows = listAvailable ? historyRows.map((row) => row.path) : [];
    const order = rows.length > 0 ? rows : boardWindowSignature ? boardWindowSignature.split("\n") : [];
    const visiblePaths = order.slice(0, MAX_VISIBLE_PATHS);
    viewBus.reportSlice({ mode: "list", focusedPath: null, selectedPaths: selectionInOrder(order, board.selection, { includeUnordered: true }), visiblePaths, camera: null });
  }, [projectView, boardAvailable, listAvailable, historyRows, boardWindowSignature, board.selection]);

  const restoreProject = async () => {
    setArchiveError(null);
    const result = await onUnarchive(project);
    if (result && !result.ok) {
      setArchiveError({ project, text: refusalText(t, result.code, "rail.row.ownerArchives") });
      return false;
    }
    return true;
  };

  /* The header bar's two ends (#1801, docs/design/board-header.md), shared by the Board's bar and
     the other leaves' bar. Lead: the project and its account switches (#1331). Trail: the panel
     group and the ⋯ menu, which holds the board's own rows (Hidden), sound, archive, delete and,
     once the row gave them up, one row per account switch. */
  const barLead = () => (
    <>
      <h1 className="min-w-12 truncate text-[13.5px] font-bold" title={knownProjectName ?? undefined}>{projectTitleNode}</h1>
      <ProjectAccounts project={project} appearance="bar" />
    </>
  );
  const barTrail = (fit: readonly BarFitStep[], extra?: BarTrailExtra) => {
    const accountsInMenu = fit.includes("accounts");
    /* A short row (#1698) gives up the panel group and then `+`; ⋯ carries them as rows, first. */
    const panelsInMenu = fit.includes("panels");
    const orchestratorOpen = kanbanLeaf ? !kanbanSeat.collapsed : orchestratorPanelOpen;
    const orchestratorDot = kanbanLeaf && kanbanSeat.collapsed && seatSignal ? seatSignal : null;
    return (
    <>
      <BarPanelToggles
        tail={extra?.panelsTail}
        orchestrator={onToggleOrchestratorPanel ? {
          open: orchestratorOpen,
          onToggle: kanbanLeaf ? kanbanSeat.toggle : onToggleOrchestratorPanel,
          dot: orchestratorDot ? { tone: orchestratorDot.tone, label: orchestratorDot.label } : null,
        } : null}
      />
      <BarMoreMenu
        rows={(close) => (
          <>
            {extra && fit.includes("create") ? <BarMenuGroup name="create">{extra.createRows(close)}</BarMenuGroup> : null}
            {panelsInMenu && (onToggleOrchestratorPanel || extra?.recentRow) ? (
              <BarMenuGroup name="panels">
                {onToggleOrchestratorPanel ? (
                  <button
                    type="button"
                    className={BAR_MENU_ROW}
                    data-bar-more-orchestrator=""
                    aria-pressed={orchestratorOpen}
                    onClick={() => { close(); (kanbanLeaf ? kanbanSeat.toggle : onToggleOrchestratorPanel)(); }}
                  >
                    {/* The toggle's own name and a panel's icon: the seat's settings below are the section «Orchestrator», with the bot. */}
                    <PanelRight className="h-[15px] w-[15px] shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">{t("orchPanel.toggleAria")}</span>
                    {orchestratorDot ? <span className="min-w-0 truncate text-[11px] font-normal text-muted">{orchestratorDot.label}</span> : null}
                    {orchestratorOpen ? <Check className="h-[15px] w-[15px] shrink-0 text-accent" aria-hidden /> : null}
                  </button>
                ) : null}
                {extra?.recentRow?.(close)}
              </BarMenuGroup>
            ) : null}
            {extra ? <BarMenuGroup name="board">{extra.menuRows(close)}</BarMenuGroup> : null}
            <BarMenuGroup name="sound">
              <SoundToggle variant="menu" rowClassName={BAR_MENU_ROW} />
            </BarMenuGroup>
            {/* Role memory's rules window: always on, so a way in and no switch (docs/design/role-memory.md §3.1). */}
            <BarMenuGroup name="learned-rules">
              <LearnedRulesRow project={project} size="menu" onOpened={close} />
            </BarMenuGroup>
            <BarMenuGroup name="sections">
              {accountsInMenu ? (
                <BarMenuSection id="accounts" title={t("dash.menu.accounts")} icon={<Users className="h-[15px] w-[15px] shrink-0" aria-hidden />}>
                  <ProjectAccounts project={project} appearance="menu" />
                </BarMenuSection>
              ) : null}
              <BarMenuSection id="merging" title={t("dash.menu.merging")} icon={<GitMerge className="h-[15px] w-[15px] shrink-0" aria-hidden />} page>
                <ShareProjectRow project={project} variant="menu" />
              </BarMenuSection>
              <BarMenuSection id="seat" title={t("dash.menu.seat")} icon={<Bot className="h-[15px] w-[15px] shrink-0" aria-hidden />} page>
                <BridgeReportsRow project={project} variant="menu" />
                <AsksYouRow variant="menu" />
              </BarMenuSection>
              <BarMenuSection id="time" title={t("fork.time.menu")} icon={<Clock className="h-[15px] w-[15px] shrink-0" aria-hidden />} page>
                <TimeTrackingPanel project={project} />
              </BarMenuSection>
              <BarMenuSection id="project" title={t("dash.menu.project")} icon={<Archive className="h-[15px] w-[15px] shrink-0" aria-hidden />}>
                {archived ? (
                  <button type="button" className={BAR_MENU_ROW} data-project-unarchive="" onClick={async (event) => {
                    const menu = event.currentTarget.closest("[data-bar-more-menu]");
                    if (await restoreProject() && menu?.isConnected) close();
                  }}>
                    <ArchiveRestore className="h-[15px] w-[15px]" aria-hidden /> {t("dash.unarchive")}
                  </button>
                ) : (
                  <ArchiveProjectButton files={projectFiles} allowEmpty={catalogKnown} onArchive={() => { setArchiveError(null); return onArchive(project); }} onError={(text) => setArchiveError({ project, text })} rowClassName={BAR_MENU_ROW} />
                )}
                {archiveError?.project === project ? <p role="alert" className="px-2 py-1 text-[11px] text-danger">{archiveError.text}</p> : null}
                <DeleteProjectButton project={project} files={projectFiles} available={catalogKnown} rowClassName={BAR_MENU_ROW} />
              </BarMenuSection>
            </BarMenuGroup>
          </>
        )}
      />
    </>
    );
  };

  return (
    <FavoritesProvider value={favoritesApi}>
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {/* The header bar on every leaf the board does not draw (#1801): the loading skeleton and
          the empty project. The Board draws the same bar itself, with its own find and create
          groups between the same two ends. */}
      {boardReady && kanbanLeaf ? null : (
        <DashboardBar
          lead={barLead}
          status={(() => {
            /* Issue #696: the header borrows the affirmative idle line only
               when the catalog is actually known. Under a failing fetch it
               names the failure. A reconnect in progress is said quietly
               (#2071 D7); only a long outage turns this red. */
            const words = reach.kind === "reconnecting"
              ? reachText
              : catalogFailures > 0
              ? t("catalog.unreachable")
              /* Loading never borrows «nothing is running» (#2071 D6). */
              : !loaded ? t(cached ? "dash.updating" : "common.loadingCap")
              : !boardReady ? t("common.loadingCap")
              : t("common.nothingRunning");
            return (
              <span data-bar-group="status" data-bar-whole="" data-reach={reach.kind} title={words} className={`min-w-0 shrink truncate whitespace-nowrap text-[12px] ${reach.kind === "reconnecting" ? "text-muted" : catalogFailures > 0 ? "font-semibold text-danger" : "text-secondary"}`}>
                {words}
              </span>
            );
          })()}
          find={null}
          trail={(fit) => barTrail(fit)}
        />
      )}

      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {!boardReady ? (
            catalogFailures > 0 ? <CatalogFailureNotice failures={catalogFailures} className="mt-[12vh]" /> : <KanbanSkeleton project={project} />
          ) : kanbanLeaf ? (
            <KanbanBoard
              project={project}
              groups={layoutGroups}
              manual={layoutManual}
              files={files}
              now={nowSeconds}
              allTasks={projectTasks}
              drafts={layoutDrafts}
              draftBands={draftBands}
              loaded={loaded || cached}
              updating={cached && !loaded}
              catalogFailures={catalogFailures}
              selection={board.selection}
              focus={highlight}
              focusNonce={highlightNonce}
              onConversationOpened={markPathSeen}
              projectCwd={projectCwd}
              seatRefs={seatRefsForBoard}
              closedPaths={board.prefs.hidden}
              onRestoreConversation={restoreClosedConversation}
              seat={(boardId) => (
                <KanbanSeat project={project} projectName={projectName} projectCwd={projectCwd} files={files} tasks={projectTasks} boardId={boardId} seatRead={desktopSeatRead} />
              )}
              onNewAgent={addDraft}
              onAddAgent={addBandAgentDraft}
              onDraftClose={removeDraft}
              onDraftSpawned={draftSpawned}
              onHandoff={addHandoffDraft}
              onSpawnRetry={retryLaunch}
              onCloseConversation={closeConversation}
              barLead={barLead}
              barTrail={(fit, extra) => barTrail(fit, extra)}
              recentAgents={(close, countSlot) => (
                <DesktopConversations project={project} enabled={loaded} countSlot={countSlot} onOpen={(file) => { close(); openFullCatalogFile(file); }} />
              )}
            />
          ) : (
            <EmptyProjectLeaf
              projectName={projectName}
              onOrchestrator={onToggleOrchestratorPanel}
              onAgent={addDraft}
              agentDisabled={!loaded}
            />
          )}
        </div>
      </div>

      {boardReady ? <Switchboard files={files} project={project} loaded={loaded} catalogFailures={catalogFailures} onOpenFile={openSwitchboardFile} onOpenCatalogFile={openFullCatalogFile} /> : null}

      <TaskToastHost />
    </div>
    </FavoritesProvider>
  );
}

export const ProjectDashboard = memo(ProjectDashboardView);

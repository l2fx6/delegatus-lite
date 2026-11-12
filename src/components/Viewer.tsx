"use client";

import { ChevronRight, Crown, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { formatConversationHash, isArchivedPredecessor, parseConversationHash, resolveConversationTarget, withoutArchivedPredecessors, type ConversationHash } from "@/lib/accounts/identity";
import { navigateToFragment, NOTIFICATION_OPEN_MESSAGE } from "@/lib/navigation/fragmentNavigation";
import { createTraversalFence, parseFocusHistoryState, recordFocusNavigation, recordProjectNavigation, retargetRecordedProject } from "@/lib/navigation/focusHistory";
import { useFleetCues } from "@/hooks/useFleetCues";
import { useWorkCues } from "@/hooks/useWorkCues";
import { useArchivedProjects } from "@/hooks/useArchivedProjects";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useProjectCuration } from "@/hooks/useProjectCuration";
import { useFiles } from "@/hooks/useFiles";
import { ServerReachProvider, useDerivedServerReach } from "@/hooks/serverReach";
import { publishConversationAvailability } from "@/lib/mcp/availability";
import { useBoardState } from "@/hooks/useBoardState";
import { useViewPresence } from "@/hooks/useViewPresence";
import { OVERVIEW_CONTEXT, OVERVIEW_SLICE, viewBus } from "@/hooks/viewPresenceBus";
import { projectDisplayName, projectTitle } from "@/lib/displayNames";
import { cachedProjectName, rememberProjectNames } from "@/lib/client/projectNameCache";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import { syncOperatorLocale, useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { attentionExpiries, attentionId, type AttentionItem } from "./attention";
import { AttentionHost } from "./attention/AttentionHost";
import { PrototypeReviewHost } from "./prototypeReview/PrototypeReviewHost";
import { openPrototypeReview } from "@/hooks/usePrototypeReview";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import { useDismissalOverlay, usePrototypeDismissalOverlay } from "./attention/dismissalOverlay";
import { useDoneItems, useDoneItemsLoaded } from "./attention/doneItems";
import { BootShell } from "./BootShell";
import { AttentionIsland } from "./attention/AttentionIsland";
import { AttentionPanel, type AttentionPanelPlacement } from "./attention/AttentionPanel";
import { needsYouCounts } from "./attention/needsYouPanel";
import { AttentionToast } from "./attention/AttentionToast";
import { SoundCaptions } from "./SoundCaptions";
import type { CaptionTarget } from "@/lib/audio/captions";
import { attentionEntryProject, buildNeedsYouQueue, laneFocusId, laneFocusPath, type MobileAttentionEntry } from "./attention/attentionQueue";
import { purgeLegacyOperatorCredential } from "./operatorCredential";
import { ArtifactPreviewHost } from "./preview/ArtifactPreviewHost";
import { OnboardingHost } from "./onboarding/OnboardingDialog";
import { OnboardingWalk } from "./onboarding/OnboardingWalk";
import { publishBlockerNames, useWantedBlockerNames } from "./selfUpdate/blockerNames";
import { useSelfUpdateFeed } from "./selfUpdate/useSelfUpdateFeed";
import { openSelfUpdate } from "./selfUpdate/openSelfUpdate";
import { SelfUpdateHost } from "./selfUpdate/SelfUpdateDialog";
import { useDrainDecisionsLeaving } from "./selfUpdate/AutoDrainDecision";
import { TelemetrySettingsHost } from "./telemetry/TelemetrySettings";
import { ForkKeysHost } from "@/fork/keys/ForkKeysHost";
import { CommandPalette } from "@/fork/palette/CommandPalette";
import { EntityFragmentHost } from "@/fork/addresses/EntityFragmentHost";
import { parseEntityFragment } from "@/fork/addresses/entityFragment";
import { singleKeyBlocked } from "@/fork/keys/guard";
import { isKey } from "@/fork/keys/match";
import { advanceWaiting } from "@/fork/keys/waiting";
import { LearnedRulesWindowHost } from "./roleMemory/LearnedRules";
import { LinkedSettingsHost } from "./links/LinkedSettingsDialog";
import { onOpenKeys } from "./keys/openKeys";
import { focusHandoffBus } from "./attention/focusHandoffBus";
import { expandKanbanSeat } from "./kanban/kanbanSeatStore";
import { textField } from "./kanban/taskText";
import { ConnectionPill } from "./ConnectionPill";
import { resolveFavoriteRows, type FavoriteRow } from "./favorites/favoriteRows";
import { KeepAwakeProvider } from "./KeepAwakeControl";
import { dropPendingSeatConfirmOutside, onOrchestratorDraftRequest } from "./orchestrator/draftPrefill";
import { onOrchestratorFocusRequest } from "./orchestrator/taskChips";
import { OrchestratorDock, dockOpenFor, rememberDockOpen } from "./orchestrator/OrchestratorDock";
import { OverviewBoard } from "./OverviewBoard";
import { BarIslandProvider, BarNeedsFilterProvider, BoardPaneProvider, type BarNeedsFilter } from "./ProjectBar";
import { ProjectDashboard, queueColumnOpen } from "./ProjectDashboard";
import { TaskToastHost } from "./tasks/taskToast";
import { buildProjectSummaries, isChildConversation, OVERVIEW, projectKey, railProjectOrder } from "./projectModel";
import { workingAgentCounts } from "./workingAgents";
import { ProjectRail, RAIL_HIDDEN_STORAGE_KEY } from "./ProjectRail";
import { writeProjectPresentation } from "./projectActions/presentationClient";
import type { ProjectRowActions } from "./projectActions/rights";
import { useTeamView } from "./team/teamClient";
import type { WorkspaceRailState } from "./team/WorkspaceSwitch";
import { effectiveWorkspace, followSelection, workspaceScope } from "./team/workspaceFilter";
import { placeProject, useStoredWorkspace, useWorkspaces } from "./team/workspacesClient";
import { StateWritesAlert } from "./StateWritesAlert";
import { DeploymentStatusPill } from "./runtime/DeploymentStatusPill";
import { StagingBadge } from "./StagingBadge";
import { activityDot, cleanTitle } from "./utils";
import { formatAgentFragment, isAgentKey } from "@/lib/navigation/agentFragment";
import { AgentPage } from "./agents/AgentPage";
import { PRODUCT_NAME } from "@/lib/brand";

const PROJECT_KEY = "llvProject";
const NO_CLOSING: readonly string[] = [];

/** Reads the location hash into its conversation/file/project intent. Recognises
    the canonical `#c=<conversationId>` deep link alongside the legacy `#f=` /
    `#p=` forms (see parseConversationHash). */
function readHash(): ConversationHash {
  return parseConversationHash(location.hash);
}

export function initialProjectFromState(hash: string, storedProject: string | null): string {
  return parseConversationHash(hash).project ?? storedProject ?? OVERVIEW;
}

/** The transcript the catalog request pins, or null for the plain catalog.
    The plain catalog is the one every board poll already holds, so a request
    that changes nothing about it is answered by a version check or a delta; a
    pin is a new request scope with nothing cached behind it, so the whole
    catalog comes down again. A link therefore pins only what the plain catalog
    could not resolve: `hashPinWanted` says the plain catalog was asked and had
    no answer, and `retainedPath` is the open conversation that needed a pin of
    its own. */
export function filesRequestPin(pendingHash: ConversationHash | null, retainedPath: string | null, hashPinWanted = true): string | null {
  const hashPin = hashPinWanted ? pendingHash?.filePath ?? pendingHash?.conversationId : null;
  return hashPin ?? retainedPath;
}

/** Whether the plain catalog holds `file`, so opening it needs no pin of its
    own. An archived predecessor is held only while the catalog cap lets it
    stay, so it is pinned like a row the catalog lacks. */
export function catalogHoldsWithoutPin(file: FileEntry, unpinnedPaths: ReadonlySet<string>): boolean {
  return unpinnedPaths.has(file.path) && !isArchivedPredecessor(file);
}

/** Every fragment key this app speaks, each with a payload: conversation
    (`#c=`), transcript path (`#f=`), project (`#p=`), artifact preview
    (`#a=`, issue #884 — handled by ArtifactPreviewHost) — plus the empty
    hash, and while the phone layout is up a phone screen (`#task=`,
    `#pipeline=`, `#pipelines`, `#accounts`, #2105), which only the phone
    opens. A pasted URL outside this set means nothing here; quietly landing
    on the default view read as a broken deployment, so the shell says so. */
export function recognizedFragment(hash: string): boolean {
  if (hash === "" || /^#(?:c|f|p|a)=./.test(hash)) return true;
  /* A task's or a pipeline's address (src/fork/addresses). */
  return Boolean(parseEntityFragment(hash));
}

/** `requested`: the catalog request names this path. False while the plain
    catalog holds the conversation; it turns true when a confirmed payload no
    longer carries it, and the pinned payload that follows decides its fate. */
export type CatalogPinState = { path: string; hydrated: boolean; conversationId: string | null; requested: boolean } | null;
export type CatalogPinEvent =
  | { kind: "open"; path: string; conversationId?: string; unpinned?: boolean }
  | { kind: "resolve"; path: string; conversationId?: string; unpinned?: boolean }
  | { kind: "release"; path?: string }
  | { kind: "files"; paths: ReadonlySet<string>; pending: boolean; currentPath?: string };

export function reduceCatalogPin(state: CatalogPinState, event: CatalogPinEvent): CatalogPinState {
  if (event.kind === "open") return { path: event.path, hydrated: false, conversationId: event.conversationId ?? null, requested: !event.unpinned };
  if (event.kind === "resolve") return { path: event.path, hydrated: true, conversationId: event.conversationId ?? null, requested: !event.unpinned };
  if (event.kind === "release") return !event.path || state?.path === event.path ? null : state;
  if (!state) return state;
  const current = event.currentPath && event.currentPath !== state.path ? { ...state, path: event.currentPath } : state;
  if (current.hydrated && !event.pending && !event.paths.has(current.path)) return current.requested ? null : { ...current, requested: true };
  return current;
}

/** The URL a project selection lands on: the project hash, or the bare route
    for the overview. History semantics (push over a focused-card entry, replace
    otherwise) live in `recordProjectNavigation`. */
function projectUrl(project: string): string {
  if (isAgentKey(project)) return formatAgentFragment(project);
  return project !== OVERVIEW ? "#p=" + encodeURIComponent(project) : location.pathname;
}

/** How long an unresolved conversation intent — a Back/Forward replay (issue
    #866) or a pasted `#c=`/`#f=` deep link — waits for its pinned poll to
    resolve the target before it reports the entry stale: a few poll rounds,
    then the intent clears so the failure is visible and later history actions
    stay usable. */
const STALE_FOCUS_REPLAY_MS = 8_000;

/** How long the unknown-fragment notice stays up before it dismisses itself.
    The stale-conversation notice never self-dismisses: an unresolved deep link
    keeps its visible not-found state until the operator navigates, resolves a
    new target, or dismisses it — a notice that evaporates while the hash stays
    put lands the tab back on the silent default view this fix exists to kill. */
const UNKNOWN_FRAGMENT_NOTICE_MS = 6_000;

const noSubscription = () => () => {};

/* Client-mount gate for everything that reads the browser (#2071, D1). The
   server and the hydration render agree on `false` and draw the boot shell;
   the client re-renders with `true` right after hydrating and mounts the app,
   whose state then starts from the hash and storage instead of from a guess. */
function useMounted(): boolean {
  return useSyncExternalStore(noSubscription, () => true, () => false);
}

/** The storage the first frame reads, or null in private mode. */
function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/* «Waiting for you»: its width when docked, and the board width it leaves
   the columns (docs/design/needs-you-options.md, option B: short of room it
   floats over the board, as the popover did). */
const PANEL_WIDTH = 320;
const PANEL_MIN_BOARD = 760;
const PANEL_OPEN_KEY = "llvNeedsYouPanel";
const PANEL_PLACEMENT_KEY = "llvNeedsYouPlacement";

/** Whether the board keeps its minimum beside a docked panel, from the width
    the board and a docked panel share. */
function panelRoom(sharedWidth: number | null): boolean {
  return sharedWidth === null || sharedWidth - PANEL_WIDTH >= PANEL_MIN_BOARD;
}

function readPanelPref(key: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePanelPref(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts for the session */
  }
}

export function Viewer() {
  return useMounted() ? <ViewerApp /> : <BootShell />;
}

function ViewerApp() {
  const { t, locale } = useLocale();
  /* There is no operator credential to claim: same-origin IS the operator (see
     `operatorAuthority`), and no key, secret, cookie or paste exists anywhere in
     this app. This only erases what earlier rounds left on disk — a stored bearer,
     a stale startup fragment. */
  purgeLegacyOperatorCredential();
  /* The one presence publisher for the whole app: it reads the shared view bus
     that the board/scheme/mobile components report into and ships an ephemeral
     per-tab snapshot to the server. Renders nothing. */
  const reloadTo = useViewPresence();
  /* The interface language is the operator's, and agents write reports and
     board task text in it, so the server learns it from here once per load
     (docs/design/orchestrator-reports.md §4.2). */
  useEffect(() => { void syncOperatorLocale(); }, []);
  /* This tree only ever renders in the browser (the server draws the boot
     shell), so the first frame already stands on the hash or the stored
     project: no Overview frame before the project, no restore effect. */
  const [project, setProject] = useState<string>(() => initialProjectFromState(location.hash, readStored(PROJECT_KEY)));
  /* The project on screen, for callbacks that must not re-create per project. */
  const projectRef = useRef(project);
  useEffect(() => { projectRef.current = project; }, [project]);
  const [pendingHash, setPendingHash] = useState<ConversationHash | null>(() => {
    const initial = readHash();
    return initial.filePath || initial.conversationId ? initial : null;
  });
  const [catalogPin, dispatchCatalogPin] = useReducer(reduceCatalogPin, null);
  /* The link whose target the plain catalog could not resolve, and which
     therefore asks for the exact transcript. Held by identity: a new link is a
     new object and starts without a pin. */
  const [hashPinFor, setHashPinFor] = useState<ConversationHash | null>(null);
  const wantsHashPin = pendingHash !== null && hashPinFor === pendingHash;
  const { systemHealth, files: polledFiles, pinOverlayPaths, requestScope, projectCatalog: polledProjectCatalog, projectAliases, projectDisplayNames: polledProjectDisplayNames, crownedProjects: serverCrownedProjects, archivedProjects: serverArchivedProjects, projectCwds, pipelines: polledPipelines, tasks: polledTasks, seatDecisions, conversationAliases, launchRoutes, loaded, cached = false, scopeCertified, catalogFailures, failingSince, lastSuccessAt } = useFiles(project, filesRequestPin(pendingHash, catalogPin?.requested ? catalogPin.path : null, wantsHashPin));
  /* A dismissal is drawn the moment a card's Dismiss is clicked: layered over
     the polled rows here, the one place they are read, so the cards, the
     phone's ⚠ count and the queue stop flagging it in the same frame
     (docs/design/needs-attention.md §5). */
  const { files: allFiles, pipelines } = useDismissalOverlay(polledFiles, polledPipelines);
  const tasks = usePrototypeDismissalOverlay(polledTasks);
  /* Whether the server answers (#2071 D7): one reading for every surface, from
     the files streak above and the runtime stream; no request of its own. */
  const reach = useDerivedServerReach({ catalogFailures, failingSince, lastSuccessAt });
  /* Crown/create curation (server-durable): the optimistic client seam plus
     the overlay entries for projects created before the next catalog poll. */
  const { crownedProjects, toggleCrown, createProject, createdCatalog } = useProjectCuration(serverCrownedProjects, polledProjectCatalog);
  const projectCatalog = useMemo(
    () => (createdCatalog.length ? [...polledProjectCatalog, ...createdCatalog] : polledProjectCatalog),
    [polledProjectCatalog, createdCatalog],
  );
  const railCatalog = projectCatalog;
  const projectDisplayNames = useMemo(() => {
    if (!createdCatalog.length) return polledProjectDisplayNames;
    const merged = { ...polledProjectDisplayNames };
    for (const entry of createdCatalog) {
      if (entry.displayName) merged[entry.project] = entry.displayName;
    }
    return merged;
  }, [polledProjectDisplayNames, createdCatalog]);
  /* A committed account migration keeps the archived predecessor entry in the
     payload (for chain history) but it must never render as a second standalone
     card — every surface below sees only current generations. A no-op (same
     array identity) until something actually migrates.

     One carve-out: a `#c=`/`#f=` deep link can resolve to an archived
     predecessor that is the ONLY generation of its conversation in the payload
     (the successor transcript sits beyond the capped feed). Folding that row
     out left the pinned open with nothing to render — the board had no node
     for the focused path and the link silently opened nothing. Keeping the one
     pinned row cannot duplicate a card, and the moment a current generation
     arrives the pin retargets to it (see the catalog-pin files effect) and the
     predecessor folds away again. */
  /* The open conversation as the catalog last carried it. A conversation the
     plain catalog held can age out of a later payload; this keeps its row on
     the board for the one fetch that asks for it by name, instead of closing
     the pane under the reader and reopening it. */
  const openedRow = catalogPin ? allFiles.find((file) => file.path === catalogPin.path) : undefined;
  const [lastOpenedRow, setLastOpenedRow] = useState<FileEntry | null>(null);
  if (openedRow && openedRow !== lastOpenedRow) setLastOpenedRow(openedRow);
  const files = useMemo(() => {
    const folded = withoutArchivedPredecessors(allFiles);
    const pinnedPath = catalogPin?.path;
    if (!pinnedPath || folded.some((file) => file.path === pinnedPath)) return folded;
    const pinned = allFiles.find((file) => file.path === pinnedPath);
    if (!pinned) {
      return catalogPin?.hydrated && lastOpenedRow?.path === pinnedPath ? [...folded, lastOpenedRow] : folded;
    }
    if (!isArchivedPredecessor(pinned)) return folded;
    /* Another archived row standing in for the same conversation gives way to
       the pinned one, so the focus it was opened for stays on the board as the
       conversation's one card until a current generation arrives. */
    const standing = pinned.conversationId ? folded.find((file) => file.conversationId === pinned.conversationId) : undefined;
    if (!standing) return [...folded, pinned];
    return isArchivedPredecessor(standing) ? folded.map((file) => file === standing ? pinned : file) : folded;
  }, [allFiles, catalogPin, lastOpenedRow]);
  /* The paths the plain catalog carries: the payload without the rows only a
     pin admitted. */
  const unpinnedPaths = useMemo(() => {
    const pinOnly = new Set(pinOverlayPaths);
    return new Set(allFiles.filter((file) => !pinOnly.has(file.path)).map((file) => file.path));
  }, [allFiles, pinOverlayPaths]);
  const dashboardFilesRef = useRef<{ project: string; files: FileEntry[] } | null>(null);
  const dashboardFiles = useMemo(() => {
    if (project === OVERVIEW) return [];
    const selected = files.filter((file) => projectKey(file) === project);
    const previous = dashboardFilesRef.current;
    const stable = previous?.project === project
      && previous.files.length === selected.length
      && selected.every((file, index) => file === previous.files[index])
      ? previous.files
      : selected;
    dashboardFilesRef.current = { project: project, files: stable };
    return stable;
  }, [files, project]);
  /* Every certified answer refreshes the names this browser remembers, so
     the next cold start names the project before its first answer (#2071). */
  useEffect(() => {
    if (loaded) rememberProjectNames(polledProjectDisplayNames);
  }, [loaded, polledProjectDisplayNames]);
  useEffect(() => {
    publishConversationAvailability(new Set(allFiles.flatMap((file) => file.conversationId ? [file.conversationId] : [])));
  }, [allFiles]);
  const { archivedProjects, archiveProject, unarchiveProject } = useArchivedProjects(files, projectAliases, serverArchivedProjects);
  const catalogProjects = useMemo(() => new Set(projectCatalog.map((entry) => entry.project)), [projectCatalog]);
  /* The setup guide's Project step offers the projects the rail lists, the
     most recently active first, with the folder each one's orchestrator would
     work in; archived ones are left out (#1876 slice 3, #2166 §3.2). */
  const guideProjects = useMemo(() => projectCatalog
    .filter((entry) => !archivedProjects.has(entry.project) && !isAgentKey(entry.project))
    .sort((a, b) => b.smt - a.smt)
    .map((entry) => ({
      project: entry.project,
      name: projectDisplayName(entry.project, projectDisplayNames[entry.project] ?? entry.displayName),
      cwd: projectCwds[entry.project] ?? entry.projectRoot ?? null,
      conversations: entry.conversations,
    })),
  [projectCatalog, archivedProjects, projectDisplayNames, projectCwds]);
  const catalogConversationCounts = useMemo(
    () => new Map(projectCatalog.map((entry) => [entry.project, entry.conversations])),
    [projectCatalog],
  );
  /* The per-project orchestrator dock (PRD #976 slice A). Its open state is the
     operator's and belongs to the PROJECT (#1149), exactly as the dock's width
     does (#1011): the server render and the first client render agree on
     «closed» (the Overview, which has no dock), and every project that comes
     after answers for itself in the render below. */
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);
  /* The project the open state above was read for. A switch re-reads during
     render, so the dock the operator closed in one project stays closed there
     and nowhere else, with no frame of the previous project's answer. */
  const [orchestratorOpenProject, setOrchestratorOpenProject] = useState(OVERVIEW);
  /* The kanban face seats the orchestrator above its own columns (#1695 K3);
     the dock stays closed under it so one conversation has one composer. The
     desktop board is the kanban, so the dock waits until the dashboard says a
     project shows something else: the panel mounts once, where it is shown. */
  const [kanbanFace, setKanbanFace] = useState(true);
  if (orchestratorOpenProject !== project) {
    setOrchestratorOpenProject(project);
    setOrchestratorOpen(dockOpenFor(project));
  }
  const [toastPath, setToastPath] = useState<string | null>(null);
  const seenQuestionsRef = useRef<Set<string> | null>(null);
  /* Reopening a file whose project is already selected does not change
     `project`, so ProjectDashboard would never remount or re-read prefs.
     Bumping this on every same-project open gives it an explicit signal. */
  const [openNonce, setOpenNonce] = useState(0);
  /* The jump channel into the board: nonce so repeated jumps to the same node
     re-flash (D9); consumed by ProjectDashboard's pendingFocusRef path. */
  const [focusRequest, setFocusRequest] = useState<{ path: string; nonce: number; catalog: boolean } | null>(null);
  /* Monotonic across the whole session, never derived from the previous
     request: a project switch clears the request to null, and a nonce read
     back from `null` restarted at 1 — the value the board's edge gate had
     already consumed for the last focus in the previous project — so the
     first cross-project open after any focus moved nothing (#1432). */
  const focusNonceRef = useRef(0);
  /* Placement without navigation — see `placePath` below. Its own state and its
     own nonce, so a place and a focus can never consume each other's edge. */
  const [placeRequest, setPlaceRequest] = useState<{ path: string; nonce: number } | null>(null);
  /* A Back/Forward replay whose target never resolved (issue #866): the entry
     is stale — deleted, purged, or beyond this machine. Fails visibly, then the
     rest of the history stays usable. */
  const [staleFocusNotice, setStaleFocusNotice] = useState(false);
  /* A pasted URL whose fragment the app cannot interpret (issue #884): name
     the failure instead of quietly showing the default view. */
  const [unknownFragmentNotice, setUnknownFragmentNotice] = useState(() => !recognizedFragment(location.hash));
  /* Mirrors for the popstate replay path, which must read the latest values
     from stable event listeners without re-registering them per poll. */
  const filesRef = useRef<FileEntry[]>([]);
  const pendingHashRef = useRef<ConversationHash | null>(null);
  const staleTimerRef = useRef<number | null>(null);
  /* One history traversal fires `popstate` first, then `hashchange`. When the
     popstate half already replayed a typed focus entry, the hashchange half of
     that SAME traversal must not re-derive a weaker intent from the bare hash.
     Keyed to the traversal's target hash and self-clearing, so a same-URL
     multi-entry jump (which fires no hashchange) cannot leave a stale arm that
     swallows the next genuine hashchange — see `createTraversalFence`. */
  const traversalFenceRef = useRef(createTraversalFence());
  const unpinnedPathsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  useEffect(() => {
    unpinnedPathsRef.current = unpinnedPaths;
  }, [unpinnedPaths]);
  useEffect(() => {
    pendingHashRef.current = pendingHash;
  }, [pendingHash]);

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    const canonical = canonicalClientProject(project, projectAliases);
    if (canonical === project) return;
    setProject(canonical);
    localStorage.setItem(PROJECT_KEY, canonical);
    /* A rename, not a navigation: a typed focus entry keeps its place in the
       history stack and only re-labels its stored project. */
    retargetRecordedProject(canonical, projectUrl(canonical));
  }, [project, projectAliases]);

  useEffect(() => {
    const onHash = () => {
      /* The popstate half of this same traversal already replayed a typed
         focus entry with its full stored identity; deriving a second, weaker
         intent from the bare hash would drop the project and path support. */
      if (traversalFenceRef.current.swallows(location.hash)) return;
      /* Navigation is one of the two exits a durable not-found notice has
         (the other is its dismiss button): a new attempt starts clean. */
      setStaleFocusNotice(false);
      const next = readHash();
      if (next.filePath || next.conversationId) {
        dispatchCatalogPin({ kind: "release" });
        setFocusRequest(null);
        setPendingHash(next);
      }
      else {
        /* Navigation moved off the conversation link: the old target must
           stop pinning polls and must not open later out of nowhere. */
        setPendingHash(null);
        dispatchCatalogPin({ kind: "release" });
        setFocusRequest(null);
        if (next.project) setProject(next.project);
        /* Back cleared the hash entirely: that entry was the overview. */
        else if (!location.hash) setProject(OVERVIEW);
      }
      if (!recognizedFragment(location.hash)) setUnknownFragmentNotice(true);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /* Browser/mouse Back and Forward (issue #866): a typed entry replays through
     the SAME bounded resolver a live deep link uses — pendingHash pins the
     target into the ongoing poll, `resolveConversationTarget` resolves by
     stable conversation id (aliases, migrations, launch routes included), and
     `openPinnedFile` moves the existing camera. No reload, no route remount,
     no board rebuild, no snapshot: this handler only sets the two states the
     hashchange path already sets. Untyped entries fall through to it. */
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const entry = parseFocusHistoryState(event.state);
      if (!entry) return;
      /* The browser has already applied this traversal's URL, so the fragment
         read here is exactly the hash whose follow-up hashchange must skip. */
      traversalFenceRef.current.arm(location.hash);
      setStaleFocusNotice(false);
      dispatchCatalogPin({ kind: "release" });
      setFocusRequest(null);
      /* Cross-project entries select the stored project first, then resolve. */
      setProject(entry.project);
      localStorage.setItem(PROJECT_KEY, entry.project);
      const intent: ConversationHash = entry.conversationId
        ? { conversationId: entry.conversationId, filePath: null, project: entry.project }
        : { conversationId: null, filePath: entry.path, project: entry.project };
      setPendingHash(intent);
      /* A replay target the polls cannot produce is stale: report it and free
         the stack instead of pinning a dead intent forever. */
      if (staleTimerRef.current !== null) window.clearTimeout(staleTimerRef.current);
      staleTimerRef.current = window.setTimeout(() => {
        staleTimerRef.current = null;
        const pending = pendingHashRef.current;
        if (!pending) return;
        if ((pending.conversationId ?? pending.filePath) !== (intent.conversationId ?? intent.filePath)) return;
        setPendingHash(null);
        dispatchCatalogPin({ kind: "release" });
        setStaleFocusNotice(true);
      }, STALE_FOCUS_REPLAY_MS);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (staleTimerRef.current !== null) window.clearTimeout(staleTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!unknownFragmentNotice) return;
    const timer = window.setTimeout(() => setUnknownFragmentNotice(false), UNKNOWN_FRAGMENT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [unknownFragmentNotice]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* The state half of a project selection, shared by routes that write their
     own history entry (a card focus records `#c=`, which already names the
     project) and routes that record a plain project navigation. */
  const applyProject = useCallback((nextProject: string) => {
    setProject(nextProject);
    /* Explicit project navigation replaces the hash without a hashchange
       event, so any unresolved conversation intent is cancelled here — and a
       deliberate navigation retires the durable not-found notice. */
    setStaleFocusNotice(false);
    setPendingHash(null);
    dispatchCatalogPin({ kind: "release" });
    setFocusRequest(null);
    localStorage.setItem(PROJECT_KEY, nextProject);
  }, []);

  const selectProject = useCallback((nextProject: string) => {
    applyProject(nextProject);
    recordProjectNavigation(projectUrl(nextProject));
  }, [applyProject]);
  /* A project row's menu (the rail): the board's own
     archive and restore, and the display name, through the project settings. */
  const projectRowActions = useMemo<ProjectRowActions>(() => ({
    rename: async (target, name) => {
      const result = await writeProjectPresentation(target, { name });
      if (result.ok) requestFilesRefresh();
      return result;
    },
    archive: async (target) => {
      const result = await archiveProject(target);
      /* As the board's ⋯ does: the project on screen leaves for the Overview. */
      if (result.ok && target === projectRef.current) selectProject(OVERVIEW);
      return result;
    },
    unarchive: unarchiveProject,
  }), [archiveProject, unarchiveProject, selectProject]);

  /* Workspaces (docs/design/workspaces.md §13.4): on a team install with at
     least one, the rail, the phone's project sheet and the Overview show the
     chosen workspace's projects. Nothing else is filtered. Without one, none
     of them receives anything and each draws what it always drew. */
  const teamView = useTeamView({ load: false });
  const workspacesView = useWorkspaces({ enabled: teamView?.mode === "team" });
  const teamWorkspaces = workspacesView?.mode === "team" && workspacesView.workspaces.length ? workspacesView : null;
  const [storedWorkspace, setStoredWorkspace] = useStoredWorkspace();
  const currentWorkspace = effectiveWorkspace(teamWorkspaces, storedWorkspace);
  const workspaceState = useMemo<WorkspaceRailState | undefined>(() => (teamWorkspaces ? {
    view: teamWorkspaces,
    chosen: currentWorkspace,
    choose: (next) => {
      setStoredWorkspace(next);
      /* The board leaves a project the new choice does not list, for the
         Overview of the choice. */
      const scope = workspaceScope(teamWorkspaces, next);
      if (scope && project !== OVERVIEW && !scope.has(project)) selectProject(OVERVIEW);
    },
    place: placeProject,
    leave: (path) => window.location.assign(path),
  } : undefined), [teamWorkspaces, currentWorkspace, setStoredWorkspace, project, selectProject]);
  /* A link, a search result or a notification can select a project outside
     the chosen workspace: the choice follows it, so its row is in the rail. */
  useEffect(() => {
    if (!teamWorkspaces) return;
    const next = followSelection(teamWorkspaces, currentWorkspace, project);
    if (next !== currentWorkspace) setStoredWorkspace(next);
  }, [project, teamWorkspaces, currentWorkspace, setStoredWorkspace]);
  /* Opening or closing the dock is a statement about THIS project (#1149): it
     is remembered under the project's own key, so the projects the operator is
     not looking at keep the dock exactly as they had it. */
  const toggleOrchestrator = useCallback(() => {
    setOrchestratorOpen((open) => {
      const next = !open;
      rememberDockOpen(project, next);
      return next;
    });
  }, [project]);

  /* The setup guide hands the operator to a project's orchestrator draft
     (#1876 slice 3, #2166 §3.3): open the project on its Board with its seat
     expanded. The draft itself takes the prefill and the pending confirm; the
     dashboard takes the Board. */
  useEffect(() => onOrchestratorDraftRequest((request) => {
    selectProject(request.project);
    expandKanbanSeat(request.project);
    rememberDockOpen(request.project, true);
    setOrchestratorOpenProject(request.project);
    setOrchestratorOpen(true);
  }), [selectProject]);
  /* A card's «Ask» button attached a task to this project's orchestrator
     composer: show that composer. The kanban seat expands itself; here the
     dock opens for a board that has no seat on it. The shell stays on the
     project it is on, so the board does not move away from the card. */
  useEffect(() => onOrchestratorFocusRequest((requested) => {
    if (requested !== project) return;
    rememberDockOpen(project, true);
    setOrchestratorOpen(true);
  }), [project]);
  /* A confirm the guide asked for belongs to the project it named: moving to
     another one drops it, so a later visit designates nothing by itself. */
  useEffect(() => dropPendingSeatConfirmOutside(project), [project]);

  /* The whole rail goes away behind one control (issue #1819): while a stream
     is watching, no project name, count, limit or account name may be on the
     screen at all. Hidden means UNMOUNTED — the rail's footers stop fetching
     with it — and the choice is this browser's, read on the first client
     frame (the server draws the boot shell, which reads it too). A missing or
     unreadable value means shown. */
  const [railHidden, setRailHidden] = useState(() => readStored(RAIL_HIDDEN_STORAGE_KEY) === "hidden");
  const toggleRail = useCallback(() => {
    setRailHidden((hidden) => {
      const next = !hidden;
      try {
        window.localStorage.setItem(RAIL_HIDDEN_STORAGE_KEY, next ? "hidden" : "shown");
      } catch {
        /* private mode: the choice holds for this page only */
      }
      return next;
    });
  }, []);
  /* «Open Keys» from a place that asked for a key (docs/design/keys-settings.md
     §4): with the rail put away it comes back, whose ⋯ menu then opens on «Keys». */
  useEffect(() => onOpenKeys(() => setRailHidden(false)), []);

  /* The overview board has no project view state to report: presence publishes
     the overview context/slice here, and ProjectDashboard takes over the moment
     a project opens. */
  useEffect(() => {
    if (project !== OVERVIEW) return;
    viewBus.reportContext(OVERVIEW_CONTEXT);
    viewBus.reportSlice(OVERVIEW_SLICE);
  }, [project]);

  /* A file open (overview card, deep link) becomes a column of its project.
     One deliberate gesture, one typed history entry: the card focus record
     carries the project, so no separate project entry is written. */
  const openFile = useCallback(
    (file: FileEntry) => {
      const key = projectKey(file);
      queueColumnOpen(key, file.path, isChildConversation(file));
      applyProject(key);
      recordFocusNavigation(file, key);
      setOpenNonce((value) => value + 1);
    },
    [applyProject],
  );

  /* Full-catalog list/search rows can sit beyond the scheme window. Their path
     stays pinned for the displayed conversation so recurring polls preserve
     the node after the transient hash intent resolves. A conversation the
     plain catalog already carries is not pinned: the pin is a request scope of
     its own and brings the whole catalog down again. */
  const openPinnedFile = useCallback((file: FileEntry, hydrated = false) => {
    const key = projectKey(file);
    /* A resolution landing is the third exit for the not-found notice: the
       viewer is now showing a conversation, so the failure claim is over. */
    setStaleFocusNotice(false);
    queueColumnOpen(key, file.path, isChildConversation(file));
    dispatchCatalogPin({ kind: hydrated ? "resolve" : "open", path: file.path, conversationId: file.conversationId, unpinned: catalogHoldsWithoutPin(file, unpinnedPathsRef.current) });
    setProject(key);
    localStorage.setItem(PROJECT_KEY, key);
    setOpenNonce((value) => value + 1);
    focusNonceRef.current += 1;
    setFocusRequest({ path: file.path, nonce: focusNonceRef.current, catalog: true });
    /* A hydrated open is the RESOLVER arriving (deep link, hashchange,
       popstate replay): it re-types the entry the tab is standing on and never
       pushes, so initial restoration adds no duplicate and a replay cannot
       loop. A direct catalog click records the deliberate navigation. */
    recordFocusNavigation(file, key, { restore: hydrated });
  }, []);

  const openCatalogFile = useCallback((file: FileEntry) => {
    openPinnedFile(file);
    const hash = formatConversationHash(file);
    setPendingHash(parseConversationHash(hash));
  }, [openPinnedFile]);

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!pendingHash || allFiles.length === 0) return;
    /* Resolves against the UNFILTERED payload (finding 6): a legacy `#f=` path
       may point at an archived predecessor, which `withoutArchivedPredecessors`
       has already folded out of `files`. Resolving against `allFiles` keeps that
       predecessor visible long enough to redirect the link to its current
       generation; the canonical `#c=` id resolves the same way. */
    const hit = resolveConversationTarget(allFiles, pendingHash, conversationAliases, launchRoutes);
    /* A miss keeps the request pending: the pinned `path` param asks the
       scanner to include the exact transcript on the next poll, so a fresh
       `#f=` link to a demoted archived predecessor resolves once that poll
       lands instead of being cleared after the first cap-limited payload. */
    if (hit) {
      openPinnedFile(hit, true);
      setPendingHash(null);
    }
  }, [pendingHash, allFiles, conversationAliases, launchRoutes, openPinnedFile]);
  /* The plain catalog answered and does not carry the target (a conversation
     beyond its cap, an archived predecessor, an id it has never seen): only
     now does the link ask for the exact transcript. */
  useEffect(() => {
    if (!pendingHash || wantsHashPin || !loaded || !scopeCertified) return;
    if (resolveConversationTarget(allFiles, pendingHash, conversationAliases, launchRoutes)) return;
    setHashPinFor(pendingHash);
  }, [pendingHash, wantsHashPin, loaded, scopeCertified, allFiles, conversationAliases, launchRoutes]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* A deep-link intent no payload resolves (the id is absent from the corpus
     and from its own pinned request) must FAIL VISIBLY: sitting silently on the
     default view read as "the page just reloads and nothing opens". Same
     bounded deadline the Back/Forward replay uses; the countdown starts only
     once a payload certified for the pinned request scope exists, and a
     resolution clearing `pendingHash` cancels it. The last-known stand-in
     another scope lends while the pinned fetch is in flight (#1432) carries
     `loaded` and says nothing about the target, so it must not start the
     clock: a pinned fetch slower than the deadline would otherwise be reported
     stale before it could answer. The popstate path arms its own
     identity-checked timer — for a replayed entry both reach the same notice.
     The clock starts on the payload certified for the pinned scope, which only
     exists once the plain catalog has failed to resolve the target. */
  useEffect(() => {
    if (!pendingHash || !wantsHashPin || !loaded || !scopeCertified) return;
    const timer = window.setTimeout(() => {
      setPendingHash(null);
      dispatchCatalogPin({ kind: "release" });
      setStaleFocusNotice(true);
    }, STALE_FOCUS_REPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [pendingHash, wantsHashPin, loaded, scopeCertified]);

  const releaseCatalogFile = useCallback((path: string) => {
    dispatchCatalogPin({ kind: "release", path });
    setFocusRequest((current) => current?.path === path ? null : current);
    if (catalogPin?.path === path) recordProjectNavigation(projectUrl(project));
  }, [catalogPin, project]);

  useEffect(() => {
    if (!catalogPin?.hydrated || pendingHash) return;
    /* A scope transition (the pin just moved to a new request URL) is served
       by the previous scope's rows until its own fetch lands (#1432). That
       stand-in is not evidence the transcript disappeared — releasing the
       hydrated pin on it dropped every freshly resolved beyond-cap deep link
       right after it opened. Only a payload certified for THIS scope may
       retire the pin. */
    if (!loaded || !scopeCertified) return;
    const currentPath = catalogPin.conversationId
      ? files.find((file) => file.conversationId === catalogPin.conversationId)?.path
      : undefined;
    dispatchCatalogPin({
      kind: "files",
      paths: new Set(allFiles.map((file) => file.path)),
      pending: false,
      currentPath,
    });
  }, [catalogPin, pendingHash, allFiles, files, loaded, scopeCertified]);

  /* The one queue every counter shows: badge, popover and the tab title all
     read the same list, stalled tail included (D10). The clock advances at the
     nearest expiry of any kind — a stalled entry crossing its 2h TTL, an
     orchestrator's bridge ask crossing its own (#1168): useFiles keeps the
     array identity while the /api/files body is unchanged, and a cached
     projection does not move when a report merely gets old, so without this
     tick an expired item would sit in the badge until an unrelated change. */
  const [clock, setClock] = useState(() => Date.now() / 1000);
  /* No pipelines run in the lite build, so no lane is ever closing. */
  const closingPipelines: readonly string[] = NO_CLOSING;
  /* The lanes parked on the operator ride in the same list as the
     conversations (#2129): the header's «Waiting N», the needs-you panel's
     rows and the phone's ⚠ badge all read `needsYou`, so the header counts the
     lanes the cards and the columns already mark, and a lane dismissed on its
     card leaves every count at once. */
  const updateFeed = useSelfUpdateFeed(true, false);
  /* A «Keep waiting» on its way has already left every list and count. */
  const drainLeaving = useDrainDecisionsLeaving();
  const servedDecision = updateFeed.snapshot?.auto?.decision;
  const updateDecision = servedDecision && !drainLeaving.has(servedDecision.id) ? servedDecision : undefined;
  /* The update surface names the work it waits on by project name and
     conversation title; the server sends keys and ids. */
  const updateBlockers = updateFeed.snapshot?.auto?.blockers;
  /* The update confirmation reads the work from the dialog's own feed and
     asks for its names here: card titles by task and by conversation. */
  const wantedNames = useWantedBlockerNames();
  useEffect(() => {
    const wanted = new Set([...(updateBlockers?.turnList ?? []).map((turn) => turn.conversationId),
      ...(updateDecision?.blockers?.turnList ?? []).map((turn) => turn.conversationId), ...wantedNames.conversations]);
    const conversations: Record<string, string> = {};
    if (wanted.size) for (const file of allFiles) {
      if (file.conversationId && wanted.has(file.conversationId) && file.title) conversations[file.conversationId] = cleanTitle(file.title, 90);
    }
    const wantedTasks = new Set(wantedNames.tasks);
    const wantedCards = new Set(wantedNames.conversations);
    const taskTitles: Record<string, string> = {};
    const cards: Record<string, string> = {};
    if (wantedTasks.size || wantedCards.size) for (const task of tasks) {
      const title = textField(task.text, "title");
      if (!title) continue;
      if (wantedTasks.has(task.id)) taskTitles[task.id] = title;
      for (const assignment of task.assignments) {
        if (assignment.conversationId && wantedCards.has(assignment.conversationId)) cards[assignment.conversationId] ??= title;
      }
    }
    publishBlockerNames({ projects: projectDisplayNames, conversations, tasks: taskTitles, cards });
  }, [updateBlockers, updateDecision, wantedNames, allFiles, tasks, projectDisplayNames]);
  const needsYou = useMemo(() => buildNeedsYouQueue(files, pipelines, clock, closingPipelines, updateDecision, tasks, seatDecisions), [files, pipelines, clock, closingPipelines, updateDecision, tasks, seatDecisions]);
  /* «Готово» (docs/design/done-section.md §5): finished work still waiting to
     be accepted counts with the decisions on the header, the panel, the tab
     title and the phone's badge, until it is accepted. The rail's ⏸, «Dismiss
     all», the agents' read and the board report stay decisions only. */
  const doneItems = useDoneItems();
  const doneLoaded = useDoneItemsLoaded();
  const waitingCount = needsYou.length + doneItems.length;
  /* The sound map (docs/design/sound-redesign.md): what needs the operator,
     what landed and what was released, from the same queue and feed the badge
     reads, so a sound and the badge cannot disagree. A stand-in served for a
     scope still loading (#1432) is not planned on: it is the last certified
     payload under a new label, and planning on it would let the pinned
     answer's hydrated rows sound instead of seeding. */
  useWorkCues(needsYou, pipelines, doneItems, requestScope, loaded && scopeCertified, doneLoaded);
  /* Agents working off screen, and the answer to this tab's own message. */
  useFleetCues();
  /* The rail's ⏸, the Overview's rows and the phone's project sheet count
     this same grouping, one number per project with the panel's sections. */
  const needsYouByProject = useMemo(() => needsYouCounts(needsYou), [needsYou]);
  /* The panel's and the sheet's sections follow the rail's project order, the
     rail's own summaries over the same inputs the rail is handed. */
  const railOrder = useMemo(
    () => railProjectOrder(buildProjectSummaries(files, clock, projectCatalog, pipelines, projectDisplayNames, needsYouByProject, workingAgentCounts(files, clock)), crownedProjects, archivedProjects),
    [files, clock, projectCatalog, pipelines, projectDisplayNames, needsYouByProject, crownedProjects, archivedProjects],
  );
  useEffect(() => {
    const expiries = attentionExpiries(files).filter((at) => at > clock);
    if (!expiries.length) return;
    const delay = Math.max(0, (Math.min(...expiries) - Date.now() / 1000) * 1000) + 500;
    const timer = window.setTimeout(() => setClock(Date.now() / 1000), delay);
    return () => window.clearTimeout(timer);
  }, [files, clock]);
  /* «Waiting for you» (docs/design/needs-you-options.md, option B): open or
     closed, and docked beside the board or floating over it, both remembered
     on this device. It docks only while the board keeps room for its columns
     beside it (`panelRoom`); short of that it floats under the header control. */
  const [panelOpen, setPanelOpenState] = useState(() => readPanelPref(PANEL_OPEN_KEY) === "open");
  const [panelPlacement, setPanelPlacementState] = useState<AttentionPanelPlacement>(() => (readPanelPref(PANEL_PLACEMENT_KEY) === "overlay" ? "overlay" : "docked"));
  const setPanelOpen = useCallback((next: boolean | ((value: boolean) => boolean)) => {
    setPanelOpenState((value) => {
      const resolved = typeof next === "function" ? next(value) : next;
      writePanelPref(PANEL_OPEN_KEY, resolved ? "open" : "closed");
      return resolved;
    });
  }, []);
  const setPanelPlacement = useCallback((next: AttentionPanelPlacement) => {
    writePanelPref(PANEL_PLACEMENT_KEY, next);
    setPanelPlacementState(next);
  }, []);
  const queueRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  /* The width the board and a docked panel share: the board's own, plus the
     panel's while it is docked beside it. */
  const [sharedWidth, setSharedWidth] = useState<number | null>(null);
  const dockedRef = useRef(false);

  /* Crown favorites pinned atop the «Чекають» popover (issue #224): the same
     durable board prefs the dashboard reads, scoped to the current project so
     the section mirrors the pinned scheme row. The overview has no board, so it
     lists nothing. */
  const favoritesBoard = useBoardState(project === OVERVIEW ? null : project);
  const favoriteRows = useMemo(
    () => (project === OVERVIEW ? [] : resolveFavoriteRows(files, favoritesBoard.prefs.favorites).filter((row) => row.project === project)),
    [files, favoritesBoard.prefs.favorites, project],
  );

  useEffect(() => {
    document.title = waitingCount ? `(${waitingCount}) ${PRODUCT_NAME}` : PRODUCT_NAME;
  }, [waitingCount]);

  /* The width the board's columns have, for whether the panel can dock
     beside them: the kanban's own pane, which it hands in when it mounts (a
     seat open beside the board takes its width out of it),
     else the whole main column. Both are observed, so a window resize and a
     seat moving to the side each re-measure. */
  const [boardPane, setBoardPane] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const element = boardPane ?? mainRef.current;
    if (!element || typeof ResizeObserver !== "function") return;
    const apply = () => setSharedWidth(element.getBoundingClientRect().width + (dockedRef.current ? PANEL_WIDTH : 0));
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => observer.disconnect();
  }, [boardPane]);
  const panelDocked = panelOpen && panelPlacement === "docked" && panelRoom(sharedWidth);
  const panelFloating = panelOpen && !panelDocked;
  useLayoutEffect(() => {
    dockedRef.current = panelDocked;
  }, [panelDocked]);
  /* The one that floats is a popover: a click outside or Escape closes it.
     The docked one stays while the operator works through it. */
  useEffect(() => {
    if (!panelFloating) return;
    const onDown = (event: PointerEvent) => {
      /* A picture opened from the panel is a modal over it, not outside it. */
      if ((event.target as Element | null)?.closest?.('[aria-modal="true"]')) return;
      if (!queueRef.current?.contains(event.target as Node)) setPanelOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPanelOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [panelFloating, setPanelOpen]);

  /* «Show only needs me» filter: React-only state that turns itself off once
     nothing on the board waits (below, beside the queue it keeps lit) — a
     filter surviving reload would silently gray the whole board (D6). It is
     per tab, so per device, and it survives every re-render and poll. */
  const [needsOnly, setNeedsOnly] = useState(false);

  const cancelPendingIntent = useCallback(() => setPendingHash(null), []);
  const requestFocus = useCallback((path: string) => {
    /* A user-driven focus (N/Shift-N cycle, attention jump) supersedes any
       unresolved deep-link intent; a stale pin must never re-steal focus when
       its target shows up in a later poll. */
    setPendingHash(null);
    /* On the phone a focus opens the conversation's screen over the place the
       operator is (#2105), so Back returns there: an attention jump, an
       accepted handoff and an in-app link each push one entry. */
    /* Every route through here is a deliberate focus (attention jump, crown
       favorite, N-cycle, an accepted handoff's `openPath`): record it. A path
       with no scanned entry still navigates, it just leaves no history. */
    const file = filesRef.current.find((entry) => entry.path === path);
    if (file) recordFocusNavigation(file, projectKey(file));
    focusNonceRef.current += 1;
    setFocusRequest({ path, nonce: focusNonceRef.current, catalog: false });
  }, []);

  /* A focus request outlives the screen it was for; the next dashboard to
     mount over the Overview must not replay it. */
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the screen that asked is gone */
    if (project === OVERVIEW) setFocusRequest(null);
  }, [project]);

  /* In-app conversation links (#1432 addendum): «Open conversation» chips on
     MCP call cards, «Open it on the board» in the orchestrator panel, the
     lineage chip on a card, a report row — every one is an `#c=` / `#f=`
     anchor. Left to the browser, the click became a hash navigation and the
     resolver's pinned round trip, which blanked and rebuilt the board. A
     target the tab already knows is opened here instead, in the same tick as
     the click, through the SAME hand-off an accepted `request_attention`
     handoff and an attention jump use: switch the project only when the
     target lives elsewhere, then `requestFocus` — the card materializes on
     the board it is already showing, the camera glides, the ring lands, and
     the typed history entry is PUSHED (the URL still carries the link for
     reload and share). No hash navigation, no pinned refetch, no remount of
     the dashboard or the orchestrator panel. A target the current payload
     cannot name — beyond the capped feed, or not scanned yet — falls through
     to the browser, and the cold resolver path handles it exactly as before. */
  const openLinkedFile = useCallback((file: FileEntry) => {
    const key = projectKey(file);
    if (key !== project) applyProject(key);
    requestFocus(file.path);
  }, [project, applyProject, requestFocus]);
  const linkResolveRef = useRef({ allFiles, conversationAliases, launchRoutes });
  useEffect(() => {
    linkResolveRef.current = { allFiles, conversationAliases, launchRoutes };
  }, [allFiles, conversationAliases, launchRoutes]);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target as Element | null;
      const anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!/^#(?:c|f)=./.test(href)) return;
      const windowTarget = anchor.getAttribute("target");
      if (windowTarget && windowTarget !== "_self") return;
      const intent = parseConversationHash(href);
      const known = linkResolveRef.current;
      const hit = resolveConversationTarget(known.allFiles, intent, known.conversationAliases, known.launchRoutes);
      if (!hit) return;
      event.preventDefault();
      openLinkedFile(hit);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [openLinkedFile]);
  /* A notification the operator tapped (#2105): the service worker hands its
     link to the tab (`public/question-push-sw.js`), which opens it as any
     in-app link — one entry over the place the operator was — and says so;
     a tab that does not answer is navigated by the worker instead. */
  useEffect(() => {
    const worker = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!worker) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type !== NOTIFICATION_OPEN_MESSAGE || typeof data.url !== "string") return;
      let url: URL;
      try {
        url = new URL(data.url, location.href);
      } catch {
        return;
      }
      if (url.origin !== location.origin || url.pathname !== location.pathname || !url.hash) return;
      navigateToFragment(url.hash);
      event.ports[0]?.postMessage("taken");
    };
    worker.addEventListener("message", onMessage);
    /* A listener alone does not open the page's message queue. */
    worker.startMessages();
    return () => worker.removeEventListener("message", onMessage);
  }, []);

  /* Reveal a card without going to it. `requestFocus` above both materializes
     the node and arms the board's glide; a focus handoff wants only the first,
     because it frames its own destination at its own zoom through the board
     controller. Asking through `requestFocus` gave the handoff a competing
     camera move it then had to race. */
  const placeOnBoard = useCallback((path: string) => {
    setPlaceRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /* The history-recording half of `requestFocus` without the glide half: an
     `intent: "open"` handoff and a camera-exact Return both frame their own
     destination through the board controller, so what they still owe is the
     card in the layout and the typed history entry — never a second, competing
     camera move (#873 review). */
  const openPathQuiet = useCallback((path: string) => {
    setPendingHash(null);
    const file = filesRef.current.find((entry) => entry.path === path);
    if (file) recordFocusNavigation(file, projectKey(file));
    setPlaceRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /* #688: the shell half of a focus handoff. An accepted request opens the
     project it lives in and, when its intent is `open`, the conversation
     itself — the same hand-off an attention jump already uses, so a handoff and
     a tap can never land differently. The board half registers in SchemeBoard. */
  useEffect(() => focusHandoffBus.setShell({
    project: project === OVERVIEW ? null : project,
    openProject: selectProject,
    openPath: requestFocus,
    placePath: placeOnBoard,
    openPathQuiet,
    /* The overview is a project selection like any other here — it just is not
       a project. `selectProject` already speaks the sentinel; the bus should
       not have to. */
    openOverview: () => selectProject(OVERVIEW),
    /* One gesture, one entry: the quiet project half plus the recording focus
       half (`requestFocus` writes the typed entry, which stores the project). */
    openConversation: (targetProject, path) => {
      if (targetProject && targetProject !== project) applyProject(targetProject);
      if (path) requestFocus(path);
    },
    /* The typed entry a VERIFIED attention arrival owes (#866 production
       regression) — record only, no placement and no camera. Identity comes
       from the scanned entry when the poll has it; a path the polls have not
       produced yet still records by bounded path identity, so Back after a
       `show` handoff stays inside the document. The operator was moved, so a
       still-unresolved deep-link intent must not re-steal the camera later —
       the same rule `requestFocus` applies. */
    recordFocusArrival: (path, targetProject) => {
      setPendingHash(null);
      const file = filesRef.current.find((entry) => entry.path === path);
      if (file) recordFocusNavigation(file, projectKey(file));
      else recordFocusNavigation({ path }, targetProject);
    },
  }), [project, selectProject, requestFocus, placeOnBoard, openPathQuiet, applyProject]);

  /* The N-cycle position anchors to an id: an item answered elsewhere drops
     out without moving the pointer's neighbors (D12). */
  const cycleRef = useRef<string | null>(null);

  /* The board's slice of the queue: on a project, its own items; on the
     Overview, every project's. */
  const shellQueueCount = useMemo(
    () => (project === OVERVIEW ? needsYou.length : needsYou.filter((entry) => attentionEntryProject(entry) === project).length),
    [needsYou, project],
  );
  /* The filter is offered while anything on the board on screen waits, a
     parked lane (#2129) included: that card is what stays lit. Scoped to the
     board, so it never offers to dim a board where nothing would stay lit.
     The boards read it from one attribute on <main> (globals.css), so
     flipping it re-renders none of them. */
  const needsOnlyAvailable = shellQueueCount > 0;
  /* eslint-disable-next-line react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!needsOnlyAvailable) setNeedsOnly(false);
  }, [needsOnlyAvailable]);
  /* Where a desktop queue entry opens, switching the project first when it
     lives in another one: a conversation in its reader, and a lane on the
     card that holds it (#2129), which the board finds by the lane's own key
     as it does for a pipeline link. A lane has no conversation to type the
     history entry after, so a switch writes the project's own entry and Back
     returns to the board the operator left. */
  /* A waiting prototype review opens over its task. In another project the
     board is switched first and the review asked for once that project is the
     one on screen, so its dashboard is there to bring the task up. */
  const prototypeJump = useRef<PrototypeReviewNotice | null>(null);
  useEffect(() => {
    const waiting = prototypeJump.current;
    if (!waiting || waiting.project !== project) return;
    prototypeJump.current = null;
    openPrototypeReview({ ...waiting.target, from: "notice" });
  }, [project]);
  const openPrototypeEntry = useCallback((notice: PrototypeReviewNotice) => {
    if (notice.project === project) { openPrototypeReview({ ...notice.target, from: "notice" }); return; }
    prototypeJump.current = notice;
    selectProject(notice.project);
  }, [project, selectProject]);
  /* Lands on a lane's card, whichever project it is in. */
  const focusLane = useCallback(
    (pipelineId: string, laneProject: string) => {
      setPendingHash(null);
      if (laneProject !== project) selectProject(laneProject);
      focusNonceRef.current += 1;
      setFocusRequest({ path: laneFocusPath(pipelineId), nonce: focusNonceRef.current, catalog: false });
    },
    [project, selectProject],
  );
  const openAttentionEntry = useCallback(
    (entry: MobileAttentionEntry) => {
      if (entry.kind === "update") { openSelfUpdate(); return; }
      if (entry.kind === "prototype") { openPrototypeEntry(entry.notice); return; }
      if (entry.kind === "conversation") {
        if (entry.item.project !== project) applyProject(entry.item.project);
        requestFocus(entry.item.file.path);
        return;
      }
      focusLane(entry.row.pipeline.id, entry.row.pipeline.project);
    },
    [project, applyProject, requestFocus, openPrototypeEntry, focusLane],
  );

  useEffect(() => {
    /* One guard for the single keys, shared with the board: src/fork/keys/guard.ts.
       A focused button does not silence them; a field, a dialog or an open menu does. */
    const onDown = (event: KeyboardEvent) => {
      /* Only F is listed by the bar's filter menu, so only F works with it open. */
      if (singleKeyBlocked(event, isKey(event, "f"))) return;
      if (isKey(event, "n")) {
        const next = advanceWaiting(cycleRef, needsYou, project, railOrder, event.shiftKey ? -1 : 1);
        if (!next) return;
        event.preventDefault();
        /* The way a panel row steps aside: a floating panel closes for what it opened. */
        if (panelFloating) setPanelOpen(false);
        openAttentionEntry(next);
      } else if (isKey(event, "f")) {
        if (!needsOnlyAvailable) return;
        event.preventDefault();
        setNeedsOnly((value) => !value);
      } else if (isKey(event, "b")) {
        /* B for the rail (issue #1819). Free on both sides: the Viewer binds
           only N, F and / at window level, the kanban board U and /, and the
           browser binds no bare letter. */
        event.preventDefault();
        toggleRail();
      }
    };
    window.addEventListener("keydown", onDown);
    return () => window.removeEventListener("keydown", onDown);
  }, [needsYou, project, railOrder, panelFloating, setPanelOpen, needsOnlyAvailable, openAttentionEntry, toggleRail]);

  /* A panel row's click is a deliberate act that may switch the project; the
     focus hand-off glides the board to the node. A
     floating panel steps aside for what it opened; a docked one stays. */
  const jumpToItem = useCallback(
    (item: AttentionItem) => {
      if (panelFloating) setPanelOpen(false);
      /* One gesture, one history entry: the focus record below names the
         project, so the switch itself writes nothing. */
      if (item.project !== project) applyProject(item.project);
      cycleRef.current = item.id;
      requestFocus(item.file.path);
    },
    [project, applyProject, requestFocus, panelFloating, setPanelOpen],
  );

  /* A panel row that names a lane: the same deliberate act as a
     conversation's row, landing on the lane's card. */
  const jumpToEntry = useCallback(
    (entry: MobileAttentionEntry) => {
      if (entry.kind === "update") { openSelfUpdate(); return; }
      if (entry.kind === "conversation") {
        jumpToItem(entry.item);
        return;
      }
      if (panelFloating) setPanelOpen(false);
      cycleRef.current = entry.id;
      openAttentionEntry(entry);
    },
    [jumpToItem, openAttentionEntry, panelFloating, setPanelOpen],
  );

  /* A crowned row pinned in the panel focuses its conversation, switching
     project first if the favorite lives elsewhere — same hand-off as an
     attention jump. */
  const openFavorite = useCallback(
    (row: FavoriteRow) => {
      if (panelFloating) setPanelOpen(false);
      if (row.project !== project) applyProject(row.project);
      requestFocus(row.file.path);
    },
    [project, applyProject, requestFocus, panelFloating, setPanelOpen],
  );

  useEffect(() => {
    /* Toast fires on hard-blocked signals only — a stalled id must never enter
       this seen-set, so the guard narrows before the shared derivation. */
    const ids = files
      .map((file) => ({
        file,
        id: file.pendingQuestion || file.rateLimit || file.waitingInput ? attentionId(file) : null,
      }))
      .filter((item): item is { file: FileEntry; id: string } => item.id !== null);
    if (seenQuestionsRef.current === null) {
      seenQuestionsRef.current = new Set(ids.map((item) => item.id));
      return;
    }
    const next = ids.find((item) => !seenQuestionsRef.current!.has(item.id));
    for (const item of ids) seenQuestionsRef.current.add(item.id);
    if (next) queueMicrotask(() => setToastPath(next.file.path));
  }, [files]);

  const toastFile = toastPath ? files.find((file) => file.path === toastPath) : null;

  /* A sound caption's click (docs/design/sound-captions.md §4): the entry it
     announced when it is still waiting, else the conversation or lane behind it. */
  const openCaptionTarget = useCallback(
    (first: CaptionTarget): void => {
      let target: CaptionTarget | null = first;
      if (target.kind === "needs-you") {
        const { entryId } = target;
        const entry = needsYou.find((candidate) => candidate.id === entryId);
        if (entry) {
          jumpToEntry(entry);
          return;
        }
        target = target.then;
      }
      if (!target || target.kind === "needs-you") return;
      if (target.kind === "lane") {
        focusLane(target.pipelineId, target.project);
        return;
      }
      const { path, conversationId } = target;
      const file = allFiles.find((candidate) => (path && candidate.path === path) || (conversationId && candidate.conversationId === conversationId));
      if (file) openFile(file);
    },
    [needsYou, jumpToEntry, focusLane, allFiles, openFile],
  );
  /* A caption that names only a conversation takes that conversation's title. */
  const captionConversationTitle = useCallback(
    (conversationId: string): string | null => {
      const file = allFiles.find((candidate) => candidate.conversationId === conversationId);
      return file ? cleanTitle(file.title, 90) || null : null;
    },
    [allFiles],
  );

  /* Crowned conversations pinned atop the panel, mirroring the scheme's
     favorites row (issue #224). */
  const favoritesPinned = favoriteRows.length ? (
    <div className="mb-1 border-b border-border pb-1" data-needs-you-favorites="">
      <div className="flex items-center gap-1 px-2.5 pb-0.5 pt-1.5 text-label font-semibold text-secondary">
        <Crown className="h-3 w-3 fill-crown text-crown" aria-hidden />
        {t("favorites.sectionTitle")}
      </div>
      {favoriteRows.map((row) => (
        <div key={row.id} className="flex items-center gap-1 rounded-[8px] hover:bg-canvas">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[8px] px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            title={t("favorites.focusTitle", { title: cleanTitle(row.file.title, 60) })}
            onClick={() => openFavorite(row)}
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${activityDot(row.file.activity)}`} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-primary">
              {cleanTitle(row.file.title, 90)}
            </span>
          </button>
          <button
            type="button"
            className="mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-crown hover:bg-crown-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            aria-label={t("branch.unfavorite")}
            title={t("branch.unfavorite")}
            onClick={() => favoritesBoard.setFavorite(row.id, false)}
          >
            <Crown className="h-3.5 w-3.5 fill-crown" aria-hidden />
          </button>
        </div>
      ))}
    </div>
  ) : null;

  /* The row the operator is looking at: the last conversation or lane card a
     deliberate focus landed on. */
  const panelFocus = useMemo(() => {
    const path = focusRequest?.path ?? null;
    const laneId = path ? laneFocusId(path) : null;
    return { path: laneId ? null : path, laneId };
  }, [focusRequest]);

  const panel = (placement: AttentionPanelPlacement) => (
    <AttentionPanel
      queue={needsYou}
      current={project === OVERVIEW ? null : project}
      order={railOrder}
      projectNames={projectDisplayNames}
      pipelines={pipelines}
      placement={placement}
      canDock={panelRoom(sharedWidth)}
      onPlacement={setPanelPlacement}
      onClose={() => setPanelOpen(false)}
      onOpen={jumpToEntry}
      focus={panelFocus}
      pinned={favoritesPinned}
      done={doneItems}
    />
  );

  /* On a project the island is the last item of the board's one header row;
     on the Overview it keeps the fixed top-right anchor over that bar's right
     reserve, moved left by the panel's width while the panel is docked. The
     island renders in the zero state too — muted and inert — so the corner
     always answers "what needs me?" (issue #963). In the row the funnel is
     the first row of the bar's one filter menu (`barNeedsFilter`), so the
     island there is the chip alone. */
  const attentionBadge = (inRow: boolean) => (
    <div ref={queueRef} className="pointer-events-auto relative">
      <AttentionIsland
        count={waitingCount}
        panelOpen={panelOpen}
        filterActive={needsOnly && needsOnlyAvailable}
        onTogglePanel={() => setPanelOpen((value) => !value)}
        onToggleFilter={!inRow && needsOnlyAvailable ? () => setNeedsOnly((value) => !value) : undefined}
      />
      {panelFloating ? panel("overlay") : null}
    </div>
  );
  const needsOnlyActive = needsOnly && needsOnlyAvailable;
  const barNeedsFilter = useMemo<BarNeedsFilter>(
    () => ({ available: needsOnlyAvailable, active: needsOnlyActive, toggle: () => setNeedsOnly((value) => !value) }),
    [needsOnlyAvailable, needsOnlyActive],
  );

  const shell = (
    <div className="flex h-full">
      {reloadTo ? <div data-release-reload="" role="status" className="fixed left-1/2 top-16 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-[8px] border border-accent bg-card px-3 py-2 text-ui text-primary shadow-2">
        <span>{t("selfUpdate.reconnect.newVersion", { sha: reloadTo })}</span>
        <button type="button" className="rounded-[8px] bg-brand px-3 py-1.5 font-semibold text-on-brand pointer-coarse:min-h-11" onClick={() => window.location.reload()}>{t("selfUpdate.reconnect.reload")}</button>
      </div> : null}
      {railHidden ? null : (
        <ProjectRail onHide={toggleRail} files={files} projectCatalog={railCatalog} projectDisplayNames={projectDisplayNames} pipelines={pipelines} archivedProjects={archivedProjects} crownedProjects={crownedProjects} selected={project} now={clock} needsYouCounts={needsYouByProject} loaded={loaded} catalogFailures={catalogFailures} onSelect={selectProject} onToggleCrown={toggleCrown} onCreateProject={createProject} workspace={workspaceState} actions={projectRowActions} projectCwds={projectCwds} />
      )}
      {/* Hidden rail (issue #1819): one small control at the top-left edge of
          the main area brings it back, and nothing else of the rail is left on
          screen. It is a flex sibling of its own, ahead of the dock and the
          board, so it can never sit over the board header's first control or
          over the orchestrator dock. */}
      {railHidden ? (
        <div className="flex shrink-0 flex-col items-center px-1 pt-1.5">
          <button
            type="button"
            data-rail-restore=""
            className="flex h-[26px] w-[26px] items-center justify-center rounded-[8px] border border-border bg-card text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            title={t("rail.show")}
            aria-label={t("rail.show")}
            onClick={toggleRail}
          >
            <ChevronRight className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      ) : null}
      {/* PUSHED INTO the layout, never over it (PRD #976 decision 1): the dock
          is a flex sibling between the rail and the board, so the board keeps
          the rest of the row instead of being covered. Never on the Overview,
          which is not a project and so has no seat. */}
      {orchestratorOpen && !kanbanFace && project !== OVERVIEW && !isAgentKey(project) ? (
        <OrchestratorDock
          project={project}
          projectName={projectTitle(project, projectDisplayNames[project], cachedProjectName(project)) ?? (loaded ? t("dash.projectUnnamed") : "…")}
          projectCwd={projectCwds[project]}
          files={files}
          onClose={toggleOrchestrator}
        />
      ) : null}
      <main ref={mainRef} data-needs-only={needsOnly && needsOnlyAvailable ? "" : undefined} className="flex min-w-0 flex-1 flex-col">
        {/* The corner attention anchor — the badge pill sits where the toast
            appears, so a new toast visually docks into it (D7). */}
        <BoardPaneProvider onPane={setBoardPane}>
        <BarNeedsFilterProvider value={barNeedsFilter}>
        <BarIslandProvider island={(inRow) => {
          /* A floating panel hangs where the toast would, and already lists
             what the toast announces. */
          const toast = toastFile && !panelFloating ? (
            <AttentionToast
              file={toastFile}
              onOpen={() => {
                openFile(toastFile);
                setToastPath(null);
              }}
              onDismiss={() => setToastPath(null)}
            />
          ) : null;
          /* In a project's bar the island is the row's last item, after ⋯,
             in the flow: nothing is drawn over the row, and Tab reaches it
             where it is drawn. With the needs-you panel docked the chip
             leaves the row, since the panel beside the board already says
             what it would. The toast hangs 8 px under the 48 px row, at the
             window's right edge or the docked panel's. The text size and
             leading are the page's, which the board's own font would
             otherwise replace there. */
          if (inRow) {
            return (
              <>
                {panelDocked ? null : (
                  <div className="pointer-events-none relative flex shrink-0 items-center text-[15px] leading-normal" data-bar-island-flow="">
                    {attentionBadge(true)}
                  </div>
                )}
                {toast ? (
                  <div className="pointer-events-none fixed top-14 z-50 flex flex-col items-end text-[15px] leading-normal" style={{ right: panelDocked ? PANEL_WIDTH + 16 : 16 }}>
                    {toast}
                  </div>
                ) : null}
              </>
            );
          }
          /* With no bar slot the island is fixed to the corner. The Overview
             keeps its 40px title row above its board bar, so top-12 parks it
             in that bar's reserve, clear of the row. */
          return (
            <div
              className={`pointer-events-none fixed ${project === OVERVIEW ? "top-12 gap-2" : "top-2 gap-4"} z-50 flex flex-col items-end text-[15px] leading-normal`}
              style={{ right: panelDocked ? PANEL_WIDTH + 16 : 16 }}
            >
              {attentionBadge(false)}
              {toast}
            </div>
          );
        }}>
        {isAgentKey(project) ? (
          <AgentPage
            key={project}
            agentId={project}
            files={files}
            filesLoaded={loaded}
            now={clock}
            focusRequest={focusRequest}
            crownedProjects={crownedProjects}
            onToggleCrown={toggleCrown}
            onSelectProject={selectProject}
          />
        ) : project === OVERVIEW ? (
          <OverviewBoard
            files={files}
            projectCatalog={projectCatalog}
            projectDisplayNames={projectDisplayNames}
            pipelines={pipelines}
            archivedProjects={archivedProjects}
            /* The Overview draws the kanban board over every project (#1820).
               Its inputs are the ones this component already polls — one
               tasks payload for every project and the pipelines — so the page
               adds no request and no loop. */
            tasks={tasks}
            loaded={loaded}
            cached={cached}
            now={clock}
            needsYouCounts={needsYouByProject}
            catalogFailures={catalogFailures}
            onSelectProject={selectProject}
            workspace={workspaceState}
          />
        ) : (
          <ProjectDashboard
            files={dashboardFiles}
            tasks={tasks}
            projectCatalog={projectCatalog}
            projectName={projectDisplayNames[project]}
            projectCwd={projectCwds[project]}
            project={project}
            loaded={loaded}
            cached={cached}
            catalogFailures={catalogFailures}
            openNonce={openNonce}
            focusRequest={focusRequest?.catalog && catalogPin?.path !== focusRequest.path ? null : focusRequest}
            placeRequest={placeRequest}
            archived={archivedProjects.has(project)}
            catalogKnown={catalogProjects.has(project)}
            catalogConversationCount={catalogConversationCounts.get(project) ?? 0}
            onArchive={archiveProject}
            onUnarchive={unarchiveProject}
            orchestratorPanelOpen={orchestratorOpen}
            onToggleOrchestratorPanel={toggleOrchestrator}
            onKanbanFace={setKanbanFace}
            onUserNavigate={cancelPendingIntent}
            onOpenCatalogFile={openCatalogFile}
            onCloseFile={releaseCatalogFile}
          />
        )}
        </BarIslandProvider>
        </BarNeedsFilterProvider>
        </BoardPaneProvider>
        <StateWritesAlert storage={systemHealth.storage} />
      </main>
      {panelDocked ? panel("docked") : null}
      {/* Runtime connection pill — mounts the tab-wide bus and shows live /
          reconnecting / degraded / offline. Renders nothing while slice-one is
          disabled, so on the landing page it is inert. Docked bottom-left, clear
          of the bottom-right CornerStatus and the top-right attention anchor. */}
      <ConnectionPill />
      <DeploymentStatusPill />
      {/* #688: polls the attention record for this device and renders the
          root agent's focus handoff when there is one to answer. Renders
          nothing at all the rest of the time. */}
      <AttentionHost mobile={false} />
      {/* A short toast for each event sound that plays, beside the needs-you
          chip. Fixed at the toast layer so an opened task does not cover it. */}
      <SoundCaptions
        mobile={false}
        right={panelDocked ? PANEL_WIDTH + 16 : 16}
        hidden={panelFloating}
        suppressPath={toastFile && !panelFloating ? toastFile.path : null}
        titleOf={captionConversationTitle}
        onOpen={openCaptionTarget}
      />
      {/* A task's prototype review, opened from its card or from the orchestrator's notice. */}
      <PrototypeReviewHost tasks={tasks} seatDecisions={seatDecisions} />
      {/* #875: the ONE document preview surface. Transcript artifact links
          publish to its bus from anywhere in the feed; it renders nothing until
          one opens, and its state is pure same-document React state — no hash,
          no history entry, no snapshot. */}
      <ArtifactPreviewHost mobile={false} />
      {/* #1876: the setup guide. Opens by itself on a first run and from the
          menus' "Setup guide" and "Agent mapping" rows. */}
      <OnboardingHost projects={guideProjects} currentProject={project === OVERVIEW ? null : project} onCreateProject={createProject} />
      {/* #2166 §3.8: the interface walk, once when the first seat turns live and from the menu's "Interface walk". */}
      <OnboardingWalk project={project === OVERVIEW ? null : project} projectCwd={project === OVERVIEW ? undefined : projectCwds[project]} mobile={false} />
      {/* #2007: the Update surface, opened from the menus' "Update" row. */}
      <SelfUpdateHost />
      <LinkedSettingsHost />
      <TelemetrySettingsHost />
      <ForkKeysHost />
      <EntityFragmentHost loaded={loaded} tasks={tasks} pipelines={pipelines} />
      <CommandPalette project={project} loaded={loaded} catalog={railCatalog} names={projectDisplayNames} order={railOrder} archived={archivedProjects} tasks={tasks} files={files} needsYou={needsYou} now={clock} railHidden={railHidden} panelOpen={panelOpen} onOpenEntry={openAttentionEntry} onToggleRail={toggleRail} onTogglePanel={() => setPanelOpen((v) => !v)} />
      {/* Role memory's rules window, opened from the board's ⋯ and from a stage report's rule line. */}
      <LearnedRulesWindowHost />
      {/* A timer's toast shows on every screen. ProjectDashboard mounts its own host; the Overview has none. */}
      {project === OVERVIEW ? <TaskToastHost floating /> : null}
      {/* Staging instances (#659) announce themselves on every device; prod
          renders nothing. Top-center, clear of both corner anchors. */}
      <StagingBadge />
      {/* A Back/Forward entry or pasted deep link whose conversation never
          resolves (issues #866, P1 #c= bounce): says so and STAYS — the notice
          survives until a navigation, a successful resolution, or its dismiss
          button, because a self-dismissing notice left the unchanged hash
          sitting silently on the default view. Below the staging badge's
          anchor so the two never overlap. */}
      {staleFocusNotice ? (
        <div className="pointer-events-none fixed left-1/2 top-10 z-40 -translate-x-1/2" role="status" data-stale-focus-notice>
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-warning/45 bg-warning-soft py-1.5 pl-3.5 pr-2 text-[12px] font-semibold text-warning shadow-1 backdrop-blur">
            {t("viewer.staleFocusEntry")}
            <button
              type="button"
              onClick={() => setStaleFocusNotice(false)}
              aria-label={t("viewer.closeNotification")}
              className="rounded-full p-0.5 hover:bg-warning/15"
              data-stale-focus-dismiss
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
      {/* A pasted URL whose fragment the app does not speak (issue #884):
          the silent version of this looked like an undeployed feature. Same
          anchor as the stale notice; the two intents cannot co-occur. */}
      {unknownFragmentNotice ? (
        <div className="pointer-events-none fixed left-1/2 top-10 z-40 -translate-x-1/2" role="status" data-unknown-fragment-notice>
          <div className="rounded-full border border-warning/45 bg-warning-soft px-3.5 py-1.5 text-[12px] font-semibold text-warning shadow-1 backdrop-blur">
            {t("viewer.unknownFragment")}
          </div>
        </div>
      ) : null}
    </div>
  );

  /* The app's ONE screen wake-lock owner (issue #712). It wraps the shell rather
     than living inside it so the mobile header's «Keep screen awake» row — which
     unmounts every time the «⋯» menu closes — reads a controller that outlives
     the menu. `shell` is built above, so a status change re-renders this provider
     and its context consumers only, never the board. */
  return (
    <KeepAwakeProvider>
      <ServerReachProvider value={reach}>{shell}</ServerReachProvider>
    </KeepAwakeProvider>
  );
}

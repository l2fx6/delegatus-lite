"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { focusHandoffBus } from "@/components/attention/focusHandoffBus";
import type { MobileAttentionEntry } from "@/components/attention/attentionQueue";
import { BOARD_WAIT_MS } from "@/components/attention/navigate";
import { Search } from "@/components/icons";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { OVERVIEW } from "@/components/projectModel";
import { openExternalRelaySettings } from "@/components/externalRelay/openExternalRelaySettings";
import { openOnboarding } from "@/components/onboarding/useOnboarding";
import { startInterfaceWalk } from "@/components/onboarding/walkStop";
import { openLinkedSettings } from "@/components/links/openLinkedSettings";
import { openSelfUpdate } from "@/components/selfUpdate/openSelfUpdate";
import { openTelemetrySettings } from "@/components/telemetry/TelemetrySettings";
import { openVoiceCompanionSettings } from "@/components/voiceCompanion/VoiceCompanionSetting";
import { chooseLocale, useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";

import { openOperatorDecisions } from "@/components/decisions/decisionSurface";
import { kanbanSeatChoice, seatCollapsed, setKanbanSeatChoice } from "@/components/kanban/kanbanSeatStore";
import { focusActive, focusStep, readFocusRecord, writeFocusRecord } from "../layout/focusMode";
import { useRegistered } from "../registry";
import { openForkKeysHelp } from "../keys/ForkKeysHost";
import { oldestDecision } from "../keys/waiting";
import { useClientNavigate } from "../addresses/clientNav";
import { paletteClock } from "./waits";
import { forkBoardActions } from "./boardActions";
import { PALETTE_EVENT, type PaletteEvent } from "./events";
import { EMPTY_TASK_ROWS, filterItems, goTargets, KIND_KEY, paletteItems, searchItem, type PaletteInput, type PaletteItem, type PaletteMode, type PaletteRun, type SettingsTarget } from "./items";
import { findPalettePage, pageEntries, pageIdOf, pageMode, palettePages, type PageNotice, type PageView } from "./pages";
import { SettingsDialog } from "./SettingsDialog";
import { setSearchSeed } from "./searchSeed";

export interface CommandPaletteProps {
  project: string;
  loaded: boolean;
  catalog: readonly ProjectCatalogEntry[];
  names: Readonly<Record<string, string>>;
  order: readonly string[];
  archived: ReadonlySet<string>;
  tasks: readonly BoardTask[];
  files: readonly FileEntry[];
  needsYou: readonly MobileAttentionEntry[];
  /** Unix seconds. */
  now: number;
  railHidden: boolean;
  panelOpen: boolean;
  onOpenEntry: (entry: MobileAttentionEntry) => void;
  onToggleRail: () => void;
  onTogglePanel: () => void;
  onOpenSearch: () => void;
}

interface OpenState { mode: PaletteMode; query: string; notice?: "taskMissing" }

const ROW_HEIGHT = 36;
const INPUT_HEIGHT = 44;
const FOOTER_HEIGHT = 28;
/** At most this many rows are drawn, the message-search row included. */
const MAX_ROWS = 50;
const RECT_WAIT_MS = 1_500;
const POLL_MS = 50;

/** Whole rows only, so no row is ever cut by the list's edge. */
export function listCapacity(innerHeight: number): number {
  return Math.min(14, Math.max(5, Math.floor((innerHeight * 0.76 - INPUT_HEIGHT - FOOTER_HEIGHT) / ROW_HEIGHT)));
}

export function CommandPalette(props: CommandPaletteProps) {
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });
  const { locale } = useLocale();
  /* Activity and Team open inside this document (src/fork/addresses/clientNav.tsx). */
  const navigate = useClientNavigate();
  const localeRef = useRef(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);
  const [state, setState] = useState<OpenState | null>(null);
  const [dialog, setDialog] = useState<{ target?: SettingsTarget } | null>(null);
  const token = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /* Focus lands on the card the task opened on, once the board has revealed it. */
  const openTask = useCallback(async (id: string, project: string, query: string) => {
    const mine = ++token.current;
    const current = () => alive.current && token.current === mine;
    const key = `task::${id}`;
    const missing = () => { if (current()) setState({ mode: "all", query, notice: "taskMissing" }); };
    const shell = focusHandoffBus.shell();
    if (!shell) return missing();
    if (shell.project !== project) shell.openProject(project);
    const boardUntil = paletteClock.now() + BOARD_WAIT_MS;
    let board = focusHandoffBus.board();
    while ((!board || board.project !== project) && paletteClock.now() < boardUntil) {
      await paletteClock.sleep(POLL_MS);
      if (!current()) return;
      board = focusHandoffBus.board();
    }
    if (!board || board.project !== project) return missing();
    const rectUntil = paletteClock.now() + RECT_WAIT_MS;
    let rect = board.index.rectFor(key);
    while (!rect && paletteClock.now() < rectUntil) {
      await paletteClock.sleep(POLL_MS);
      if (!current()) return;
      board = focusHandoffBus.board();
      if (!board || board.project !== project) return missing();
      rect = board.index.rectFor(key);
    }
    if (!rect || !board.moveTo({ rect, zoom: "situate", anchorKeys: [key], intent: "show" })) return missing();
    const selector = board.index.pulseSelectorFor?.(key);
    if (!selector) return;
    const focusUntil = paletteClock.now() + RECT_WAIT_MS;
    while (current() && paletteClock.now() < focusUntil) {
      await paletteClock.sleep(POLL_MS);
      const card = document.querySelector<HTMLElement>(selector);
      if (card) { card.focus({ preventScroll: true }); return; }
    }
  }, []);

  /* A decision form opened by a key has the focus on its first answer, so the digits reach it. */
  const openDecision = useCallback(async (reviewId: string, project: string) => {
    const mine = ++token.current;
    const current = () => alive.current && token.current === mine;
    openOperatorDecisions({ project, reviewId });
    const until = paletteClock.now() + BOARD_WAIT_MS;
    while (current() && paletteClock.now() < until) {
      await paletteClock.sleep(POLL_MS);
      if (!current()) return;
      const card = Array.from(document.querySelectorAll<HTMLElement>('[data-decision-card="open"]')).find((el) => el.getAttribute("data-decision-review") === reviewId);
      if (!card) continue;
      const stop = card.querySelector<HTMLElement>('[data-prototype-question] [data-prototype-option][tabindex="0"], [data-prototype-question] [data-prototype-option]:not([tabindex]):not([disabled])')
        ?? card.querySelector<HTMLElement>("[data-decision-open-prototypes], [data-decision-thumb-open], [data-decision-collapse]");
      if (stop) { stop.focus({ preventScroll: true }); return; }
    }
  }, []);

  const execute = useCallback((run: PaletteRun, query: string) => {
    const p = latest.current;
    const shell = focusHandoffBus.shell();
    switch (run.type) {
      case "overview": shell?.openOverview(); return;
      case "project": shell?.openProject(run.project); return;
      case "agent": shell?.openConversation(run.project, run.path); return;
      case "entry": p.onOpenEntry(run.entry); return;
      case "task": void openTask(run.id, run.project, query); return;
      case "search": setSearchSeed(query.trim()); p.onOpenSearch(); return;
      case "settings": setDialog({ target: run.target }); return;
      case "openPage": setState({ mode: pageMode(run.page), query: "" }); return;
      case "page": findPalettePage(run.page)?.execute(run.payload); return;
      case "command": break;
    }
    const actions = forkBoardActions();
    switch (run.id) {
      case "newPipeline": actions?.newPipeline?.(); return;
      case "newTask": actions?.newTask?.(); return;
      case "newAgent": actions?.newAgent?.(); return;
      case "seat": actions?.toggleSeat?.(); return;
      case "rail": p.onToggleRail(); return;
      case "panel": p.onTogglePanel(); return;
      case "focus": {
        const project = p.project;
        const seatHere = project !== OVERVIEW && actions?.project === project && Boolean(actions.toggleSeat);
        const choice = seatHere ? kanbanSeatChoice(project) : undefined;
        const step = focusStep(
          readFocusRecord(),
          {
            railHidden: p.railHidden,
            panelOpen: p.panelOpen,
            seat: seatHere ? { project, choice, collapsed: seatCollapsed({ collapsed: choice === undefined ? {} : { [project]: choice } }, project, window.innerHeight) } : null,
          },
          kanbanSeatChoice,
        );
        writeFocusRecord(step.record);
        if (step.rail !== undefined && step.rail !== p.railHidden) p.onToggleRail();
        if (step.panel !== undefined && step.panel !== p.panelOpen) p.onTogglePanel();
        if (step.seat) setKanbanSeatChoice(step.seat.project, step.seat.choice);
        return;
      }
      case "oldestDecision": {
        const notice = oldestDecision(p.needsYou, p.project);
        if (notice) void openDecision(notice.reviewId, notice.project);
        return;
      }
      case "language": chooseLocale(localeRef.current === "uk" ? "en" : "uk"); return;
      case "activity": navigate("/activity"); return;
      case "team": navigate("/team"); return;
      case "update": openSelfUpdate(); return;
      case "guide": openOnboarding("guide"); return;
      case "walk": startInterfaceWalk(); return;
      case "keys": openForkKeysHelp(); return;
      case "mapping": openOnboarding("mapping"); return;
      case "dictation": openOnboarding("voice"); return;
      case "voice": openVoiceCompanionSettings(); return;
      case "linked": openLinkedSettings(); return;
      case "relay": openExternalRelaySettings(); return;
      case "ping": openTelemetrySettings(); return;
    }
  }, [openTask, openDecision, navigate]);

  useEffect(() => {
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<PaletteEvent>).detail;
      if (!detail) return;
      if (detail.action === "toggle") {
        setState((current) => (current ? null : { mode: "all", query: "" }));
      } else if (detail.action === "open") {
        setState({ mode: detail.mode ?? "all", query: detail.query ?? "" });
      } else if (detail.action === "command") {
        execute({ type: "command", id: detail.id }, "");
      } else {
        const p = latest.current;
        const shell = focusHandoffBus.shell();
        if (detail.to.kind === "overview") shell?.openOverview();
        else if (detail.to.kind === "activity") navigate("/activity");
        else {
          const target = goTargets(p)[detail.to.index];
          if (target) shell?.openProject(target);
        }
      }
    };
    window.addEventListener(PALETTE_EVENT, onEvent);
    return () => window.removeEventListener(PALETTE_EVENT, onEvent);
  }, [execute, navigate]);

  const run = useCallback((item: PaletteItem, query: string) => {
    setState(null);
    requestAnimationFrame(() => execute(item.run, query));
  }, [execute]);

  return (
    <>
      {state ? <PaletteDialog key="palette" {...props} initial={state} onClose={() => setState(null)} onRun={run} /> : null}
      {dialog ? <SettingsDialog project={props.project === OVERVIEW ? null : props.project} target={dialog.target} onClose={() => setDialog(null)} /> : null}
    </>
  );
}

function PaletteDialog(props: CommandPaletteProps & { initial: OpenState; onClose: () => void; onRun: (item: PaletteItem, query: string) => void }) {
  const { t, locale } = useLocale();
  const { initial, onClose, onRun } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [query, setQuery] = useState(initial.query);
  const [mode, setMode] = useState<PaletteMode>(initial.mode);
  const registeredPages = useRegistered(palettePages);
  /* A page a fork module registered keeps its state in its own store, which lives while the page is open. */
  const subscribeAvailability = useCallback((listener: () => void) => {
    const off = registeredPages.map((candidate) => candidate.subscribeAvailability?.(listener));
    return () => { for (const dispose of off) dispose?.(); };
  }, [registeredPages]);
  const availabilitySnapshot = useCallback(() => registeredPages.map((candidate) => candidate.available() ? "1" : "0").join(""), [registeredPages]);
  const availability = useSyncExternalStore(subscribeAvailability, availabilitySnapshot, availabilitySnapshot);
  const availablePages = useMemo(() => registeredPages.filter((_, index) => availability[index] === "1"), [registeredPages, availability]);
  const page = useMemo(() => {
    const id = pageIdOf(mode);
    return id === null ? undefined : availablePages.find((candidate) => candidate.id === id);
  }, [mode, availablePages]);
  if (pageIdOf(mode) !== null && !page) { setMode("all"); setQuery(""); }
  useEffect(() => page?.enter(), [page]);
  const subscribePage = useCallback((listener: () => void) => (page ? page.subscribe(listener) : () => {}), [page]);
  const pageSnapshot = useCallback(() => (page ? page.getSnapshot() : null), [page]);
  const pageState = useSyncExternalStore(subscribePage, pageSnapshot, pageSnapshot);
  const [capacity, setCapacity] = useState(() => listCapacity(window.innerHeight));
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const toastTops = [...document.querySelectorAll("[data-task-toasts] > *")]
        .map((toast) => toast.getBoundingClientRect()).filter((box) => box.width > 0 && box.height > 0).map((box) => box.top);
      const room = Math.min(window.innerHeight * 0.76, ...toastTops.map((top) => top - window.innerHeight * 0.12 - 8));
      const wholeRows = Math.max(1, Math.floor((room - INPUT_HEIGHT - FOOTER_HEIGHT - 2) / ROW_HEIGHT));
      setCapacity(Math.min(listCapacity(window.innerHeight), wholeRows));
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    const observer = new window.MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  useModalLayer({ containerRef, onClose });
  useEffect(() => { inputRef.current?.focus(); }, []);

  const input = useMemo<PaletteInput>(() => {
    const board = forkBoardActions();
    return {
      project: props.project, loaded: props.loaded, catalog: props.catalog, names: props.names, order: props.order, archived: props.archived,
      tasks: props.tasks, files: props.files, needsYou: props.needsYou, now: props.now, locale, railHidden: props.railHidden, panelOpen: props.panelOpen,
      focusActive: focusActive(readFocusRecord(), { railHidden: props.railHidden, panelOpen: props.panelOpen }, kanbanSeatChoice),
      board: board ? { project: board.project, newTask: Boolean(board.newTask), newPipeline: Boolean(board.newPipeline), newAgent: Boolean(board.newAgent), toggleSeat: Boolean(board.toggleSeat) } : null,
      pages: pageEntries(availablePages, t),
    };
  }, [props.project, props.loaded, props.catalog, props.names, props.order, props.archived, props.tasks, props.files, props.needsYou, props.now, locale, props.railHidden, props.panelOpen, availablePages, t]);

  const pageView = useMemo<PageView | null>(() => (page ? page.render(pageState, { t, nowMs: props.now * 1000 }) : null), [page, pageState, t, props.now]);
  const all = useMemo(
    () => (pageView ? pageView.items : paletteItems(input, t, mode === "settings" ? "settings" : "all")),
    [input, t, mode, pageView],
  );
  const filtered = useMemo(() => filterItems(all, query, !pageView), [all, query, pageView]);
  const trimmed = query.trim();
  const shown = useMemo(() => {
    if (pageView) return filtered.slice(0, MAX_ROWS);
    if (trimmed) return filtered.slice(0, MAX_ROWS - 1);
    let tasks = 0;
    return filtered.filter((item) => item.kind !== "task" || ++tasks <= EMPTY_TASK_ROWS);
  }, [filtered, trimmed, pageView]);
  /* The message-search row belongs to the lists that search the board, not to a page's own rows. */
  const rows = useMemo(() => (pageView ? shown : [...shown, searchItem(query, t)]), [shown, query, t, pageView]);
  const more = filtered.length - shown.length;

  const scope = `${mode} ${pageView?.scope ?? ""} ${query}`;
  const [activeOption, setActiveOption] = useState({ scope, index: 0 });
  const active = Math.min(activeOption.scope === scope ? activeOption.index : 0, rows.length - 1);
  const moveActive = (index: number) => setActiveOption({ scope, index: Math.max(0, index) });
  const choose = (item: PaletteItem) => {
    const run = item.run;
    if (run.type === "openPage") {
      setMode(pageMode(run.page));
      setQuery("");
    } else if (run.type === "page") {
      const result = page?.choose(run.payload) ?? "none";
      if (result === "run") onRun(item, query);
      else if (result === "open") setQuery("");
    } else {
      onRun(item, query);
    }
  };
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, capacity]);

  const notices: PageNotice[] = [];
  if (initial.notice === "taskMissing") notices.push({ key: "missing", role: "alert", text: t("fork.palette.taskMissing") });
  if (!props.loaded && mode === "all") notices.push({ key: "loading", role: "status", text: t("fork.palette.loading") });
  const pageNotices = pageView?.notices ?? [];
  notices.push(...pageNotices);
  if (trimmed && !filtered.length && !pageNotices.length) notices.push({ key: "empty", role: "status", text: t("fork.palette.empty", { query: trimmed }) });
  const height = Math.min(rows.length + notices.length, capacity) * ROW_HEIGHT;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      const item = rows[active];
      if (item) choose(item);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(Math.min(active + 1, rows.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(Math.max(active - 1, 0));
    } else if (event.key === "Home") {
      event.preventDefault();
      moveActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveActive(rows.length - 1);
    } else if (event.key === "Backspace" && !query && mode === "settings") {
      event.preventDefault();
      setMode("all");
    } else if (event.key === "Backspace" && !query && page) {
      event.preventDefault();
      if (!page.back()) setMode("all");
    }
  };

  const optionId = (index: number) => `${listId}-option-${index}`;
  return createPortal(
    <div className={`fixed inset-0 ${Z.overlay} bg-primary/28`} onMouseDown={onClose} data-fork-palette-backdrop="">
      <div
        ref={containerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("fork.palette.aria")}
        data-fork-palette=""
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          /* Only the palette closes: the floating «Waiting for you» panel listens for Escape on the window. */
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        style={{ width: "min(640px, calc(100vw - 32px))", marginTop: "12vh" }}
        className="mx-auto flex flex-col overflow-hidden rounded-[8px] border border-border bg-card text-primary shadow-2 outline-none"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3" style={{ height: INPUT_HEIGHT }}>
          <Search className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          {mode === "settings" ? (
            <span data-palette-mode="settings" className="shrink-0 rounded-full border border-border bg-canvas px-2 py-0.5 text-[10.5px] font-semibold text-secondary">{t("fork.palette.kind.setting")}</span>
          ) : null}
          {page && pageView ? (
            <>
              <span data-palette-mode={mode} className="shrink-0 rounded-full border border-border bg-canvas px-2 py-0.5 text-[10.5px] font-semibold text-secondary">{page.title(t)}</span>
              {pageView.chips.map((chip) => (
                <span key={chip} data-palette-chip="" title={chip} className="min-w-0 max-w-[40%] shrink truncate rounded-full border border-border bg-canvas px-2 py-0.5 text-[10.5px] font-semibold text-secondary">{chip}</span>
              ))}
            </>
          ) : null}
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={pageView ? pageView.placeholder : t(mode === "settings" ? "fork.palette.placeholderSettings" : "fork.palette.placeholder")}
            aria-label={t("fork.palette.aria")}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            data-palette-input=""
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted"
          />
        </div>
        <div ref={listRef} className="overflow-y-auto" style={{ height }} data-palette-list="">
          {notices.map((notice) => (
            <div key={notice.key} role={notice.role} data-palette-notice={notice.key} className="flex items-center px-3 text-[13px] text-muted" style={{ height: ROW_HEIGHT }}>
              <span className="min-w-0 truncate" title={notice.text}>{notice.text}</span>
            </div>
          ))}
          <div id={listId} role="listbox" aria-label={t("fork.palette.aria")}>
            {rows.map((item, index) => (
              <PaletteRow
                key={item.id}
                id={optionId(index)}
                index={index}
                item={item}
                active={index === active}
                current={item.current ? t("fork.palette.current") : null}
                kindWord={mode === "settings" || pageView ? null : t(KIND_KEY[item.kind])}
                onHover={() => moveActive(index)}
                onRun={() => choose(item)}
              />
            ))}
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-3 text-[11.5px] text-muted" style={{ height: FOOTER_HEIGHT }}>
          <span className="min-w-0 truncate">{pageView ? pageView.legend : t("fork.palette.legend")}</span>
          {more ? <span data-palette-more="" className="shrink-0">{t("fork.palette.more", { count: more })}</span> : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function PaletteRow({ id, index, item, active, current, kindWord, onHover, onRun }: {
  id: string; index: number; item: PaletteItem; active: boolean; current: string | null; kindWord: string | null; onHover: () => void; onRun: () => void;
}) {
  const detail = [current, item.detail].filter(Boolean).join(" · ");
  return (
    <button
      id={id}
      type="button"
      role="option"
      aria-selected={active}
      tabIndex={-1}
      data-palette-index={index}
      data-palette-id={item.id}
      data-palette-kind={item.kind}
      onMouseMove={onHover}
      onClick={onRun}
      className={`flex w-full min-w-0 items-center gap-2 px-3 text-left text-[13px] focus-visible:outline-none ${active ? "bg-accent/10" : ""}`}
      style={{ height: ROW_HEIGHT }}
    >
      {kindWord ? <span className="shrink-0 whitespace-nowrap rounded-full border border-border bg-canvas px-2 py-0.5 text-[10.5px] font-semibold text-muted">{kindWord}</span> : null}
      <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
      {detail ? <span className="min-w-0 max-w-[42%] shrink truncate text-[12px] text-secondary" title={detail}>{detail}</span> : null}
      {item.hint ? <kbd className="shrink-0 rounded border border-border bg-sunken px-1.5 font-sans text-[12px] font-medium text-secondary">{item.hint}</kbd> : null}
    </button>
  );
}

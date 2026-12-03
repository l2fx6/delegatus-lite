import { needsYouRowText } from "@/components/attention/needsYouPanel";
import { attentionEntryProject, type MobileAttentionEntry } from "@/components/attention/attentionQueue";
import { isSubagent, OVERVIEW, projectKey } from "@/components/projectModel";
import { isWorkingAgent } from "@/components/workingAgents";
import { cleanTitle } from "@/lib/title";
import { HEADER_LAYOUTS, type HeaderItem } from "@/components/headerMenu/headerMenuModel";
import { taskTitle } from "@/components/tasks/taskModel";
import { projectTitle } from "@/lib/displayNames";
import { translate, type Locale, type MessageKey, type TFunction } from "@/lib/i18n/core";
import { taskShowsOnBoard } from "@/lib/tasks/boardVisibility";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";

import { oldestDecision } from "../keys/waiting";
import { score } from "./fuzzy";
import type { PageEntry } from "./pages";

export type PaletteKind = "overview" | "project" | "task" | "agent" | "decision" | "waiting" | "action" | "setting";
/** `page:<id>` is a page a fork module registered (./pages.ts), reached by its action row. */
export type PaletteMode = "all" | "settings" | `page:${string}`;

/** Everything a row can do, as data: the host runs it, so this module stays pure. */
export type PaletteRun =
  | { type: "overview" }
  | { type: "project"; project: string }
  | { type: "task"; id: string; project: string }
  | { type: "agent"; project: string; path: string }
  | { type: "entry"; entry: MobileAttentionEntry }
  | { type: "command"; id: PaletteCommand }
  | { type: "settings"; page: "settings" | "target"; target?: SettingsTarget }
  | { type: "search" }
  /** Opens a registered page (./pages.ts); the palette stays open. */
  | { type: "openPage"; page: string }
  /** A row of a registered page: the page decides what choosing and running it do. */
  | { type: "page"; page: string; payload: unknown };

export type PaletteCommand =
  | "newPipeline" | "newTask" | "newAgent" | "rail" | "seat" | "panel" | "oldestDecision" | "focus" | "language" | "activity" | "team" | "update" | "guide" | "walk" | "keys"
  | "mapping" | "dictation" | "voice" | "linked" | "relay" | "ping";

/** The row of the settings panel a dialog opens on (and what it does there). */
export interface SettingsTarget {
  action: "focus" | "click";
  selector: string;
}

export interface PaletteItem {
  id: string;
  kind: PaletteKind;
  label: string;
  detail?: string;
  hint?: string;
  current?: boolean;
  haystacks: string[];
  run: PaletteRun;
}

export interface PaletteInput {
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
  locale: Locale;
  railHidden: boolean;
  panelOpen: boolean;
  /** Focus mode is on (src/fork/layout/focusMode.ts); absent counts as off. */
  focusActive?: boolean;
  /** The action rows of the pages that are available now (pageEntries in ./pages.ts); absent counts as none. */
  pages?: readonly PageEntry[];
  board: { project: string; newTask: boolean; newPipeline?: boolean; newAgent: boolean; toggleSeat: boolean } | null;
}

/** The kind's word in the chip, and in both languages for the filter. */
export const KIND_KEY: Record<PaletteKind, MessageKey> = {
  overview: "fork.palette.kind.overview",
  project: "fork.palette.kind.project",
  task: "fork.palette.kind.task",
  agent: "fork.palette.kind.agent",
  decision: "fork.palette.kind.decision",
  waiting: "fork.palette.kind.waiting",
  action: "fork.palette.kind.action",
  setting: "fork.palette.kind.setting",
};

/** An empty query lists this many tasks (the recent ones); the actions and settings pages are always all there. */
export const EMPTY_TASK_ROWS = 8;

export const KIND_ORDER: PaletteKind[] = ["decision", "waiting", "overview", "project", "agent", "task", "action", "setting"];

const both = (key: MessageKey, params?: Record<string, string | number>) => [translate("en", key, params), translate("uk", key, params)];

type Labeler = (key: string) => string;

function labeler(input: Pick<PaletteInput, "names" | "catalog">): Labeler {
  const catalog = new Map(input.catalog.map((entry) => [entry.project, entry]));
  return (key) => projectTitle(key, input.names[key]) ?? catalog.get(key)?.displayName ?? key;
}

function projectKeys(input: PaletteInput): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of [...input.order, ...input.catalog.map((entry) => entry.project)]) {
    if (key === OVERVIEW || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** The N-th non-archived project of the rail (G 1…9). */
export function goTargets(input: Pick<PaletteInput, "order" | "archived">): string[] {
  return input.order.filter((key) => key !== OVERVIEW && !input.archived.has(key)).slice(0, 9);
}

const SETTING_LABEL: Partial<Record<HeaderItem, MessageKey>> = {
  push: "fork.palette.settings.push",
  memory: "headerMenu.memory",
  memorySource: "fork.palette.settings.memorySource",
  key: "keys.title",
  mapping: "headerMenu.mapping",
  workers: "fork.palette.settings.workers",
  dictation: "onboarding.menu.voice",
  voice: "voiceCompanion.settings.label",
  linked: "links.title",
  relay: "headerMenu.relay",
  ping: "headerMenu.ping",
};

const SETTING_RUN: Partial<Record<HeaderItem, PaletteRun>> = {
  push: target("focus", "[data-header-menu-push]"),
  memory: target("click", "[data-rail-menu-memory]"),
  memorySource: target("focus", "[data-header-menu-memory-source]"),
  key: target("click", "[data-rail-menu-keys]"),
  workers: target("focus", "[data-header-menu-workers]"),
  mapping: { type: "command", id: "mapping" },
  dictation: { type: "command", id: "dictation" },
  voice: { type: "command", id: "voice" },
  linked: { type: "command", id: "linked" },
  relay: { type: "command", id: "relay" },
  ping: { type: "command", id: "ping" },
};

function target(action: SettingsTarget["action"], selector: string): PaletteRun {
  return { type: "settings", page: "target", target: { action, selector } };
}

function settingItems(input: PaletteInput, t: TFunction): PaletteItem[] {
  const base = (label: string, extra: string[]): { label: string; haystacks: string[] } => ({
    label,
    haystacks: [...extra, ...both("headerMenu.settings"), ...both("fork.palette.kind.setting")],
  });
  const rows: PaletteItem[] = [{
    id: "setting:page",
    kind: "setting",
    label: t("fork.palette.settings.page"),
    haystacks: [...both("fork.palette.settings.page"), ...both("headerMenu.settings")],
    run: { type: "settings", page: "settings" },
  }];
  const items = HEADER_LAYOUTS.desktop.rows.flatMap((row) => (row.kind === "page" ? row.items : []));
  for (const item of items) {
    const key = SETTING_LABEL[item];
    const run = SETTING_RUN[item];
    if (!key || !run) continue;
    if (item === "memory" && input.project === OVERVIEW) continue;
    const { label, haystacks } = base(t(key), both(key));
    rows.push({ id: `setting:${item}`, kind: "setting", label, haystacks, run });
  }
  const enter = base(t("fork.enterNewline.label"), both("fork.enterNewline.label"));
  rows.push({ id: "setting:enter", kind: "setting", label: enter.label, haystacks: enter.haystacks, run: target("focus", "[data-fork-enter-newline]") });
  return rows;
}

function action(id: string, command: PaletteCommand, label: string, labelKeys: MessageKey[], hint?: string): PaletteItem {
  return { id: `action:${id}`, kind: "action", label, hint, haystacks: labelKeys.flatMap((key) => both(key)), run: { type: "command", id: command } };
}

function actionItems(input: PaletteInput, t: TFunction): PaletteItem[] {
  const rows: PaletteItem[] = [];
  if (input.board && input.project !== OVERVIEW && input.board.project === input.project && input.board.newTask) rows.push(action("newTask", "newTask", t("dash.newTask"), ["dash.newTask"]));
  if (input.board?.newPipeline && input.board.project === input.project && input.project !== OVERVIEW) rows.push(action("newPipeline", "newPipeline", t("fork.pipeline.new"), ["fork.pipeline.new"]));
  if (input.board?.newAgent) rows.push(action("newAgent", "newAgent", t("dash.newConvo"), ["dash.newConvo"]));
  const railKey = input.railHidden ? "fork.palette.action.railShow" : "fork.palette.action.railHide";
  rows.push(action("rail", "rail", t(railKey), [railKey], "B"));
  if (input.board?.toggleSeat) rows.push(action("seat", "seat", t("fork.keys.action.seat"), ["fork.keys.action.seat"], "O"));
  const panelKey = input.panelOpen ? "fork.palette.action.panelClose" : "fork.palette.action.panelOpen";
  rows.push(action("panel", "panel", t(panelKey), [panelKey], "P"));
  const focusKey = input.focusActive ? "fork.palette.action.focusOff" : "fork.palette.action.focusOn";
  rows.push(action("focus", "focus", t(focusKey), ["fork.palette.action.focusOn", "fork.palette.action.focusOff"], "\\"));
  if (oldestDecision(input.needsYou, input.project)) rows.push(action("oldestDecision", "oldestDecision", t("fork.palette.action.oldestDecision"), ["fork.palette.action.oldestDecision"], "A"));
  const target = input.locale === "en" ? "uk" : "en";
  rows.push({
    id: "action:language",
    kind: "action",
    label: t("fork.palette.action.language", { lang: target === "uk" ? "Українська" : "English" }),
    haystacks: [...both("rail.menuLanguage"), "English", "Українська", "language", "мова"],
    run: { type: "command", id: "language" },
  });
  rows.push(action("activity", "activity", t("activity.menu"), ["activity.menu"]));
  rows.push(action("team", "team", t("team.menu"), ["team.menu"]));
  rows.push(action("update", "update", t("selfUpdate.menu"), ["selfUpdate.menu"]));
  rows.push(action("guide", "guide", t("onboarding.menu.guide"), ["onboarding.menu.guide"]));
  rows.push(action("walk", "walk", t("onboarding.menu.walk"), ["onboarding.menu.walk"]));
  rows.push(action("keys", "keys", t("fork.keys.title"), ["fork.keys.title"], "?"));
  for (const page of input.pages ?? []) {
    rows.push({ id: `action:page:${page.id}`, kind: "action", label: page.label, haystacks: page.haystacks, run: { type: "openPage", page: page.id } });
  }
  return rows;
}

function waitingItems(input: PaletteInput, t: TFunction, name: Labeler): PaletteItem[] {
  return input.needsYou.map((entry) => {
    const text = needsYouRowText(t, entry);
    const asksConversation = entry.kind === "conversation" && entry.item.reason.kind === "decision";
    const decision = entry.kind === "prototype" || entry.kind === "update" || entry.kind === "pipeline" || asksConversation;
    const project = name(attentionEntryProject(entry));
    const kind: PaletteKind = decision ? "decision" : "waiting";
    return {
      id: `entry:${entry.id}`,
      kind,
      label: text.title,
      // «needs a decision» only repeats the chip, and the update's label repeats its title
      detail: [asksConversation || entry.kind === "update" ? "" : text.label, project].filter(Boolean).join(" · "),
      haystacks: [text.title, text.label, project],
      run: { type: "entry", entry },
    };
  });
}

function projectItems(input: PaletteInput, t: TFunction, label: Labeler): PaletteItem[] {
  const rows: PaletteItem[] = [{
    id: "overview",
    kind: "overview",
    label: t("fork.palette.kind.overview"),
    current: input.project === OVERVIEW,
    haystacks: both("fork.palette.kind.overview"),
    run: { type: "overview" },
  }];
  for (const key of projectKeys(input)) {
    const name = label(key);
    rows.push({
      id: `project:${key}`,
      kind: "project",
      label: name,
      detail: input.archived.has(key) ? t("fork.palette.archived") : undefined,
      current: key === input.project,
      haystacks: [name, key],
      run: { type: "project", project: key },
    });
  }
  return rows;
}

function agentItems(input: PaletteInput, t: TFunction, label: Labeler): PaletteItem[] {
  const rows: Array<{ item: PaletteItem; mtime: number }> = [];
  for (const file of input.files) {
    if (isSubagent(file) || file.engine === "shell" || file.spawnOrigin === "engine") continue;
    const working = isWorkingAgent(file, input.now);
    if (!working && file.activity !== "live" && file.activity !== "recent") continue;
    const project = projectKey(file);
    const title = cleanTitle(file.title ?? "", 90) || t("search.untitled");
    const name = label(project);
    rows.push({
      mtime: file.mtime,
      item: {
        id: `agent:${file.path}`,
        kind: "agent",
        label: title,
        detail: `${name} · ${working ? t("fork.palette.agent.working") : t("fork.palette.agent.recent")}`,
        haystacks: [title, name],
        run: { type: "agent", project, path: file.path },
      },
    });
  }
  return rows.sort((a, b) => b.mtime - a.mtime).map((row) => row.item);
}

function taskItems(input: PaletteInput, t: TFunction, label: Labeler): PaletteItem[] {
  const shown = input.tasks.filter((task) => taskShowsOnBoard(task, false, { now: input.now * 1000 }));
  const rank = (task: BoardTask) => (task.project === input.project ? 0 : 1);
  const sorted = [...shown].sort((a, b) => rank(a) - rank(b) || (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0));
  return sorted.map((task) => {
    const title = taskTitle(task.text) || t("kanban.untitled");
    const name = label(task.project);
    return {
      id: `task:${task.id}`,
      kind: "task",
      label: title,
      detail: `${name} · ${t(`kanban.status.${task.status}` as MessageKey)}`,
      haystacks: [title, name],
      run: { type: "task", id: task.id, project: task.project },
    };
  });
}

/** The rows of the palette, in the order an empty query shows them: tasks last, because they are the unbounded kind. */
export function paletteItems(input: PaletteInput, t: TFunction, mode: "all" | "settings" = "all"): PaletteItem[] {
  if (mode === "settings") return settingItems(input, t);
  const label = labeler(input);
  return [
    ...waitingItems(input, t, label),
    ...projectItems(input, t, label),
    ...agentItems(input, t, label),
    ...actionItems(input, t),
    ...settingItems(input, t),
    ...taskItems(input, t, label),
  ];
}

/** The last row of the list: it hands the query to the message search. */
export function searchItem(query: string, t: TFunction): PaletteItem {
  const trimmed = query.trim();
  return {
    id: "search",
    kind: "action",
    label: trimmed ? t("fork.palette.search.query", { query: trimmed }) : t("fork.palette.search.empty"),
    haystacks: [],
    run: { type: "search" },
  };
}

/** The rows for a query: every kind's word counts, so «task» or «задача» lists tasks; a page's rows turn that off, as its chips do not show the word. */
export function filterItems(items: readonly PaletteItem[], query: string, kindWords = true): PaletteItem[] {
  if (!query.trim()) return [...items];
  const ranked: Array<{ item: PaletteItem; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const value = score(query, kindWords ? [...item.haystacks, ...both(KIND_KEY[item.kind])] : item.haystacks);
    if (value !== null) ranked.push({ item, score: value, index });
  });
  ranked.sort((a, b) => b.score - a.score || KIND_ORDER.indexOf(a.item.kind) - KIND_ORDER.indexOf(b.item.kind) || a.index - b.index);
  return ranked.map((row) => row.item);
}

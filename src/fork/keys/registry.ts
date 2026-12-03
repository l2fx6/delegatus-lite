import type { MessageKey } from "@/lib/i18n";
import { modSymbol } from "./match";

export type KeyScope = "global" | "board" | "card" | "agentWindow" | "composer" | "conversation" | "forms" | "search" | "prototype";

export const KEY_SCOPES: KeyScope[] = ["global", "board", "card", "agentWindow", "composer", "conversation", "forms", "search", "prototype"];

export interface KeyChord {
  /** A letter, "/", "?", "[", "]", "Enter", "Escape", an arrow, "1…9" or any other label shown as is. */
  key: string;
  shift?: boolean;
  alt?: boolean;
  mod?: boolean;
  /** The Control key itself: on a Mac it is shown as ⌃, apart from the ⌘ of `mod`. */
  ctrl?: boolean;
}

export interface KeyEntry {
  /** Stable, so a later native app can reuse it. */
  id: string;
  keys: KeyChord[];
  scope: KeyScope;
  label: MessageKey;
  /** Listed only while it holds (for example the composer rows follow the Enter setting). */
  when?: () => boolean;
  owner: "fork" | "upstream";
  /** The keys are pressed one after another (G, then O), not together. */
  sequence?: true;
  /** Upstream `file:line`, never displayed. */
  source?: string;
  /** Fork entries only: the host dispatches these and nothing else. */
  run?: (e: KeyboardEvent) => void;
}

const SYMBOL: Record<string, string> = {
  Enter: "↩", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
};

export function chordText(c: KeyChord, mod: string = modSymbol()): string {
  const key = SYMBOL[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key);
  const ctrl = c.ctrl ? (mod === "⌘" ? "⌃" : "Ctrl") : "";
  return `${c.mod ? mod : ""}${ctrl}${c.alt ? "⌥" : ""}${c.shift ? "⇧" : ""}${key}`;
}

const k = (key: string, extra: Omit<KeyChord, "key"> = {}): KeyChord => ({ key, ...extra });

export const FORK_KEYS: KeyEntry[] = [
  { id: "help.toggle", keys: [k("?")], scope: "global", label: "fork.keys.action.help", owner: "fork" },
  { id: "palette.open", keys: [k("K"), k("K", { mod: true }), k("K", { ctrl: true })], scope: "global", label: "fork.keys.action.palette", owner: "fork" },
  { id: "waiting.panel", keys: [k("P")], scope: "global", label: "fork.keys.action.waitingPanel", owner: "fork" },
  { id: "focus.toggle", keys: [k("\\")], scope: "global", label: "fork.keys.action.focus", owner: "fork" },
  { id: "decision.oldest", keys: [k("A")], scope: "global", label: "fork.keys.action.oldestDecision", owner: "fork" },
  { id: "go.overview", keys: [k("G"), k("O")], sequence: true, scope: "global", label: "fork.keys.action.goOverview", owner: "fork" },
  { id: "go.project", keys: [k("G"), k("1–9")], sequence: true, scope: "global", label: "fork.keys.action.goProject", owner: "fork" },
  { id: "go.activity", keys: [k("G"), k("A")], sequence: true, scope: "global", label: "fork.keys.action.goActivity", owner: "fork" },
  { id: "go.settings", keys: [k("G"), k("S")], sequence: true, scope: "global", label: "fork.keys.action.goSettings", owner: "fork" },
  { id: "forms.option", keys: [k("1–9"), k("1–9", { alt: true })], scope: "forms", label: "fork.keys.action.formDigit", owner: "fork" },
];

const up = (id: string, scope: KeyScope, label: MessageKey, keys: KeyChord[], source: string, when?: () => boolean): KeyEntry => ({
  id, scope, label, keys, source, owner: "upstream", when,
});

export function upstreamKeys(enterNewline: boolean): KeyEntry[] {
  return [
    up("attention.next", "global", "fork.keys.action.attentionNext", [k("N"), k("N", { shift: true })], "src/components/Viewer.tsx:1524"),
    up("needs.filter", "global", "fork.keys.action.needsFilter", [k("F")], "src/components/Viewer.tsx:1530"),
    up("rail.toggle", "global", "fork.keys.action.rail", [k("B")], "src/components/Viewer.tsx:1534"),
    up("search.messages", "global", "fork.keys.action.searchMessages", [k("/")], "src/components/Viewer.tsx:1540"),
    up("board.find", "board", "fork.keys.action.boardFind", [k("/")], "src/components/kanban/KanbanBoard.tsx:2049"),
    up("board.seat", "board", "fork.keys.action.seat", [k("O")], "src/components/kanban/KanbanBoard.tsx:2058"),
    up("board.undo", "board", "fork.keys.action.undo", [k("U"), k("Z", { mod: true })], "src/components/kanban/KanbanBoard.tsx:2027"),
    up("board.redo", "board", "fork.keys.action.redo", [k("Z", { mod: true, shift: true })], "src/components/kanban/KanbanBoard.tsx:2027"),
    up("card.column", "card", "fork.keys.action.cardColumn", [k("["), k("]")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.rename", "card", "fork.keys.action.cardRename", [k("Enter")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.description", "card", "fork.keys.action.cardDescription", [k("E")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.hide", "card", "fork.keys.action.cardHide", [k("H")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.colour", "card", "fork.keys.action.cardColour", [k("C")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.icon", "card", "fork.keys.action.cardIcon", [k("I")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.status", "card", "fork.keys.action.cardStatus", [k("S")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.menu", "card", "fork.keys.action.cardMenu", [k("M")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("card.move", "card", "fork.keys.action.cardMove", [k("ArrowLeft"), k("ArrowUp"), k("ArrowRight"), k("ArrowDown")], "src/components/kanban/KanbanBoard.tsx:1942"),
    up("agent.step", "agentWindow", "fork.keys.action.agentStep", [k("J", { alt: true }), k("K", { alt: true })], "src/components/kanban/AgentWindow.tsx:25"),
    up("agent.close", "agentWindow", "fork.keys.action.close", [k("Escape")], "src/components/kanban/KanbanBoard.tsx:763"),
    up("composer.send", "composer", "fork.keys.action.send", enterNewline ? [k("Enter", { mod: true })] : [k("Enter"), k("Enter", { mod: true })], "src/components/ComposerBar.tsx:854"),
    up("composer.newline", "composer", "fork.keys.action.newline", enterNewline ? [k("Enter")] : [k("Enter", { shift: true })], "src/components/ComposerBar.tsx:854"),
    up("composer.alternate", "composer", "fork.keys.action.alternate", [k("Enter", { alt: true })], "src/components/ComposerBar.tsx:847"),
    up("composer.parallel", "composer", "fork.keys.action.parallel", [k("Enter", { mod: true, shift: true })], "src/components/ComposerBar.tsx:840"),
    up("composer.history", "composer", "fork.keys.action.history", [k("ArrowUp"), k("ArrowDown")], "src/components/ComposerBar.tsx:814"),
    up("conversation.ownSteps", "conversation", "fork.keys.action.ownSteps", [k("ArrowUp", { alt: true }), k("ArrowDown", { alt: true })], "src/components/conversation/OwnMessageSteps.tsx:116"),
    up("forms.send", "forms", "fork.keys.action.formSend", [k("Enter", { mod: true })], "src/components/decisions/DecisionCard.tsx:253"),
    up("forms.choose", "forms", "fork.keys.action.formChoose", [k("ArrowLeft"), k("ArrowRight"), k("ArrowUp"), k("ArrowDown")], "src/components/prototypeReview/DecisionQuestions.tsx:61"),
    up("prototype.variant", "prototype", "fork.keys.action.variant", [k("1–9")], "src/components/prototypeReview/PrototypeReview.tsx:249"),
    up("search.move", "search", "fork.keys.action.searchMove", [k("ArrowUp"), k("ArrowDown"), k("Home"), k("End")], "src/components/search/GlobalSearch.tsx:133"),
    up("search.open", "search", "fork.keys.action.searchOpen", [k("Enter"), k("Escape")], "src/components/search/GlobalSearch.tsx:133"),
  ];
}

/** Everything the help overlay lists: the fork's keys first, then the upstream ones. */
export function listedKeys(enterNewline: boolean): KeyEntry[] {
  return [...FORK_KEYS, ...upstreamKeys(enterNewline)].filter((entry) => !entry.when || entry.when());
}

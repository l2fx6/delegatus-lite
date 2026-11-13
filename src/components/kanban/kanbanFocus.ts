import type { FocusFrameIndex } from "@/lib/attention/resolve";
import type { FocusRect } from "@/lib/attention/types";
import { conversationIdentity } from "@/lib/accounts/identity";
import type { FileEntry } from "@/lib/types";

import { KANBAN_STATUSES, type KanbanCard, type KanbanModel } from "./kanbanModel";

/**
 * The kanban board's half of a focus handoff (#688, #1695 K3 C6).
 *
 * The board has no camera, so a request's anchor resolves to the CARD that
 * holds it, and arrival is read off the page: a card on screen for `show`, and
 * for `open` the conversation's reader, expanded, on screen and settled. The
 * frame rects are the cards' places in the board's own order — enough for the
 * resolution to say `exact` or `approximate`; nothing measures them as pixels.
 */

/** A reader or card must show at least this much of itself to count as seen. */
/** A value quoted for an attribute selector, where the page has no `CSS.escape`. */
export function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

export const ARRIVAL_MIN_VISIBLE_PX = 48;

export interface ConversationOwner {
  cardId: string;
  file: FileEntry;
}

/** Conversation identity → the card that shows it. */
export function conversationOwners(cards: readonly KanbanCard[]): Map<string, ConversationOwner> {
  const owners = new Map<string, ConversationOwner>();
  for (const card of cards) {
    for (const member of card.members) {
      const key = conversationIdentity(member.file);
      if (!owners.has(key)) owners.set(key, { cardId: card.id, file: member.file });
    }
  }
  return owners;
}

export function allCards(model: KanbanModel): KanbanCard[] {
  return [...KANBAN_STATUSES.flatMap((status) => model.columns[status].cards), ...model.unlinked];
}

/** Anchor key → the card that holds it, for every anchor a card can stand for. */
export function cardAnchors(cards: readonly KanbanCard[], owners: ReadonlyMap<string, ConversationOwner>): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const owner of owners.values()) {
    if (!anchors.has(owner.file.path)) anchors.set(owner.file.path, owner.cardId);
  }
  for (const card of cards) {
    if (card.task) anchors.set(`task::${card.task.id}`, card.id);
  }
  return anchors;
}

/** Where a conversation no card holds lands: its own reader, in the window. */
const LOOSE_READER_RECT: FocusRect = { x: -1000, y: 0, w: 600, h: 180 };

/** `loose`: the paths of the board's conversations no card holds, which a handoff opens as a reader of their own. */
export function kanbanFocusIndex(model: KanbanModel, anchors: ReadonlyMap<string, string>, project: string, loose: ReadonlySet<string> = new Set()): FocusFrameIndex {
  const place = new Map<string, FocusRect>();
  KANBAN_STATUSES.forEach((status, column) => {
    model.columns[status].cards.forEach((card, row) => place.set(card.id, { x: column * 1000, y: row * 200, w: 600, h: 180 }));
  });
  model.unlinked.forEach((card, row) => {
    if (!place.has(card.id)) place.set(card.id, { x: 0, y: (model.columns.inbox.cards.length + row) * 200, w: 600, h: 180 });
  });
  const rectOf = (key: string) => {
    const cardId = anchors.get(key);
    if (cardId) return place.get(cardId) ?? null;
    return loose.has(key) ? LOOSE_READER_RECT : null;
  };
  return {
    project,
    boardRevision: null,
    rectFor: rectOf,
    concreteAnchorKey: (key) => (rectOf(key) ? key : null),
    /* What this board DREW for the anchor, which is what the arrival marks.
       A task band and its conversations all land on the same card, so the
       card is the answer for every anchor a card holds. A conversation no card
       holds lands somewhere else entirely — its own reader, opened in the
       window — and that pane answers for its own path (#1836 item 4): without
       this the operator was taken to a reader with nothing lit at all. */
    pulseSelectorFor: (key) => {
      const cardId = anchors.get(key);
      if (cardId) return `.card[data-id="${cssEscape(cardId)}"]`;
      return loose.has(key) ? `[data-kanban-reader][data-reader-path="${cssEscape(key)}"]` : null;
    },
  };
}

/** The board page's window: the one scroller of the columns. Null where the element is outside a page (a bare column in a test). */
export function pageRect(from: Element): DOMRect | null {
  return from.closest(".kb-page")?.getBoundingClientRect() ?? null;
}

/** The bottom edge of a column's head. The head sticks to the page's top while a long column scrolls, and a card above that edge is under it. */
export function headBottom(column: Element): number {
  return column.querySelector(":scope > .col-head")?.getBoundingClientRect().bottom ?? Number.NEGATIVE_INFINITY;
}

function visibleBox(element: Element, clips: readonly Element[], below = Number.NEGATIVE_INFINITY): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  let top = Math.max(rect.top, below, 0);
  let bottom = Math.min(rect.bottom, window.innerHeight);
  let left = Math.max(rect.left, 0);
  let right = Math.min(rect.right, window.innerWidth);
  for (const clip of clips) {
    const box = clip.getBoundingClientRect();
    top = Math.max(top, box.top);
    bottom = Math.min(bottom, box.bottom);
    left = Math.max(left, box.left);
    right = Math.min(right, box.right);
  }
  return { width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function onScreen(element: Element, root: Element): boolean {
  /* The agent window's reader has the window for its box. */
  const clips: Element[] = element.closest("[data-agent-window]") ? [] : [root];
  let below = Number.NEGATIVE_INFINITY;
  if (clips.length) {
    const body = element.closest(".col-body");
    if (!body) return false;
    const column = body.closest(".column");
    if (column && window.getComputedStyle(column).display === "none") return false;
    clips.push(body);
    if (column) below = headBottom(column);
    const page = root.querySelector(".kb-page");
    if (page) clips.push(page);
  }
  const box = visibleBox(element, clips, below);
  return box.width > 0 && box.height >= ARRIVAL_MIN_VISIBLE_PX;
}

/** The card is in a displayed column and shows at least 48 px of itself. */
export function cardOnScreen(root: HTMLElement, cardId: string, escape: (value: string) => string): boolean {
  const card = root.querySelector(`.card[data-id="${escape(cardId)}"]`);
  return card ? onScreen(card, root) : false;
}

/** The conversation's reader is in the agent window (never the park) and
    shows at least 48 px of itself, whatever its feed holds yet. */
export function readerShown(root: HTMLElement, slot: HTMLElement | null): boolean {
  if (!slot?.isConnected || !root.contains(slot) || slot.hasAttribute("data-incoming") || !slot.closest("[data-agent-window]")) return false;
  const reader = slot.querySelector<HTMLElement>("[data-kanban-reader]");
  return reader ? onScreen(reader, root) : false;
}

/**
 * The structural reader arrival: the conversation's reader is shown in the
 * agent window and its feed has settled — rows, or the empty state an empty
 * transcript settles on. No amount of text is required.
 */
export function readerArrived(root: HTMLElement, slot: HTMLElement | null): boolean {
  if (!readerShown(root, slot)) return false;
  const feed = slot!.querySelector<HTMLElement>("[data-kanban-reader] [data-feed-state]");
  return feed?.dataset.feedState === "items" || feed?.dataset.feedState === "empty";
}

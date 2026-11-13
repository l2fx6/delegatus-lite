"use client";

import { useCallback, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type RefObject } from "react";

import { TooltipBubble } from "@/components/TooltipBubble";

import { dropRepeated } from "./waitHint";

/** How long the pointer rests on a card before its hint opens. */
export const WAIT_HINT_DELAY_MS = 300;
const MIN_WIDTH = 240;

/*
 * The yellow card's one-line hint (docs/design/board-columns.md §4.3): the
 * shared portalled bubble, above or below the card and inside the window. It
 * opens after the pointer rests on the card and on the card's own keyboard
 * focus, and closes on leave, blur and any press (a press may start a drag).
 */
export function useWaitHint(text: string | null, id: string, ref: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false);
  /* What the bubble says: the hint minus what the card itself shows, read when it opens. */
  const [shown, setShown] = useState<string | null>(null);
  const show = useCallback(() => {
    const card = ref.current?.cloneNode(true) as HTMLElement | undefined;
    card?.querySelectorAll(".sr-only").forEach(node => node.remove());
    setShown(text && card ? dropRepeated(text, card.textContent ?? "") : text);
    setOpen(true);
  }, [text, ref]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => {
    if (!text) clear();
  }, [text, clear]);
  useEffect(() => clear, [clear]);
  const handlers = text ? {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse" || timer.current) return;
      timer.current = setTimeout(() => { timer.current = null; show(); }, WAIT_HINT_DELAY_MS);
    },
    onPointerLeave: () => { clear(); setOpen(false); },
    onPointerDownCapture: () => { clear(); setOpen(false); },
    onFocus: (event: FocusEvent<HTMLElement>) => { if (event.target === event.currentTarget) show(); },
    onBlur: (event: FocusEvent<HTMLElement>) => { if (event.target === event.currentTarget) setOpen(false); },
  } : {};
  const place = useCallback((bubble: HTMLElement) => {
    const card = ref.current;
    if (!card) return null;
    const anchor = card.getBoundingClientRect();
    const column = (card.closest(".column") ?? card).getBoundingClientRect();
    /* The bubble stays in its card's column, in the part of it the window shows; a column pushed mostly off-screen lends the bubble a readable width. */
    const min = Math.min(MIN_WIDTH, window.innerWidth - 16);
    const room = { left: Math.max(8, column.left), right: Math.min(window.innerWidth - 8, column.right) };
    if (room.right - room.left < min) { room.right = Math.min(window.innerWidth - 8, Math.max(room.right, room.left + min)); room.left = room.right - min; }
    const maxWidth = Math.min(room.right - room.left, column.width);
    bubble.style.maxWidth = `${maxWidth}px`;
    const size = bubble.getBoundingClientRect();
    const ink: DOMRect[] = [];
    const chrome = new Set<DOMRect>();
    const board = card.closest(".kb") ?? card;
    const clips = new Map<Element, { top: number; bottom: number }>();
    const walker = document.createTreeWalker(board, window.NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim() || node.parentElement?.closest(".sr-only")) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      const body = node.parentElement?.closest(".col-body") ?? null;
      let clip = body ? clips.get(body) : undefined;
      if (body && !clip) {
        /* A column has no scroll of its own: what shows of it is the board page's window, under the head that sticks to the page's top. Read once for each body. */
        const bodyBox = body.getBoundingClientRect();
        const page = body.closest(".kb-page")?.getBoundingClientRect();
        const head = body.closest(".column")?.querySelector(":scope > .col-head")?.getBoundingClientRect();
        clips.set(body, clip = { top: Math.max(bodyBox.top, head?.bottom ?? -Infinity, page?.top ?? -Infinity), bottom: Math.min(bodyBox.bottom, page?.bottom ?? Infinity) });
      }
      for (const box of range.getClientRects()) if (box.width > 1 && box.height > 1 && box.bottom > 0 && box.top < window.innerHeight
        && (!clip || box.top >= clip.top && box.bottom <= clip.bottom)) { ink.push(box); if (!clip) chrome.add(box); }
    }
    const xs = [anchor.left, anchor.right - size.width].map(x => Math.max(room.left, Math.min(x, room.right - size.width)));
    /* The bubble touches its card: a place beside the card's own edge or inside its blank part, never a free spot elsewhere on the board. */
    const touches = (y: number) => y + size.height >= anchor.top - 2 && y <= anchor.bottom + 2;
    const ys = [anchor.top - size.height, anchor.bottom, anchor.bottom - size.height, ...ink.map(box => box.bottom + 1), ...ink.map(box => box.top - size.height - 1)]
      .filter(y => y >= 8 && y + size.height <= window.innerHeight - 8 && touches(y))
      .sort((a, b) => Math.min(Math.abs(a - anchor.bottom), Math.abs(a + size.height - anchor.top)) - Math.min(Math.abs(b - anchor.bottom), Math.abs(b + size.height - anchor.top)));
    /* Text outside the columns' bodies (a column's heading, a toast) counts four times: a bubble that must cross something crosses a neighbour's line before a heading. */
    const covered = (left: number, top: number) => ink.reduce((sum, box) => {
      const w = Math.min(box.right, left + size.width) - Math.max(box.left, left);
      const h = Math.min(box.bottom, top + size.height) - Math.max(box.top, top);
      return w > 0 && h > 0 ? sum + w * h * (chrome.has(box) ? 4 : 1) : sum;
    }, 0);
    for (const top of ys) for (const left of xs) {
      if (covered(left, top) === 0) return { left, top, maxWidth };
    }
    /* Cards stand too close for a free gap: the bubble still touches its card, outside it, and crosses the least of a neighbour's text. */
    let best: { left: number; top: number; maxWidth: number } | null = null;
    let least = Infinity;
    for (const top of [anchor.bottom, anchor.top - size.height]) {
      if (top < 8 || top + size.height > window.innerHeight - 8) continue;
      for (const left of xs) { const area = covered(left, top); if (area < least) { least = area; best = { left, top, maxWidth }; } }
    }
    return best;
  }, [ref]);
  const describedBy = text ? id : undefined;
  const description = text ? <span id={id} className="sr-only" data-wait-hint-text="">{text}</span> : null;
  const bubble = text && open ? (
    <TooltipBubble anchorRef={ref} side="top" align="left" className="board-wait-hint" place={place}>
      <span data-wait-hint="">{shown ?? text}</span>
    </TooltipBubble>
  ) : null;
  return { handlers, describedBy, description, bubble };
}

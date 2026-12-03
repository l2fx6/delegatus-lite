import type { FocusHandoffBus } from "@/components/attention/focusHandoffBus";
import { BOARD_WAIT_MS } from "@/components/attention/navigate";

import { entityBoardKey, type EntityRef } from "./entityFragment";

/* Bringing the card an address names onto the screen: open its project without
   writing history (the address itself is the entry), wait for that project's
   board to publish, frame the card through the same seam a focus handoff and
   the command palette use, then give it the keyboard focus. */

const RECT_WAIT_MS = 1_500;
const POLL_MS = 50;

export interface RevealClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: RevealClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

export type RevealResult = "revealed" | "missing" | "cancelled";

export interface RevealDeps {
  bus: Pick<FocusHandoffBus, "board" | "shell">;
  clock?: RevealClock;
  /** False once a newer address or an unmount has taken over. */
  current: () => boolean;
  focusCard?: (selector: string) => boolean;
}

function focusBySelector(selector: string): boolean {
  const card = document.querySelector<HTMLElement>(selector);
  if (!card) return false;
  card.focus({ preventScroll: true });
  return true;
}

export async function revealEntity(ref: EntityRef, project: string, deps: RevealDeps): Promise<RevealResult> {
  const clock = deps.clock ?? realClock;
  const focusCard = deps.focusCard ?? focusBySelector;
  const key = entityBoardKey(ref);
  const shell = deps.bus.shell();
  if (!shell) return "missing";
  /* The quiet project half: a plain project selection would record a project
     entry over the address the operator just followed. */
  if (shell.project !== project) shell.openConversation(project, null);
  const boardUntil = clock.now() + BOARD_WAIT_MS;
  let board = deps.bus.board();
  while ((!board || board.project !== project) && clock.now() < boardUntil) {
    await clock.sleep(POLL_MS);
    if (!deps.current()) return "cancelled";
    board = deps.bus.board();
  }
  if (!board || board.project !== project) return "missing";
  const rectUntil = clock.now() + RECT_WAIT_MS;
  let rect = board.index.rectFor(key);
  while (!rect && clock.now() < rectUntil) {
    await clock.sleep(POLL_MS);
    if (!deps.current()) return "cancelled";
    board = deps.bus.board();
    if (!board || board.project !== project) return "missing";
    rect = board.index.rectFor(key);
  }
  if (!rect || !board.moveTo({ rect, zoom: "situate", anchorKeys: [key], intent: "show" })) return "missing";
  const selector = board.index.pulseSelectorFor?.(key);
  if (!selector) return "revealed";
  const focusUntil = clock.now() + RECT_WAIT_MS;
  while (deps.current() && clock.now() < focusUntil) {
    await clock.sleep(POLL_MS);
    if (focusCard(selector)) break;
  }
  return "revealed";
}

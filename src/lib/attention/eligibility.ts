import { forkMobileLayout, forkMobileLayoutQuery, type PrimaryPointer } from "@/fork/layout/shell";
import type { StoredViewSession, ViewFreshness, ViewMode } from "@/lib/view/types";

/**
 * The ONE statement of which presence sessions an attention handoff may move.
 *
 * Selection (the MCP server picking the view a directed request executes on)
 * and the host gate (the browser deciding whether AttentionHost holds a device
 * id at all) used to answer this question independently, and the gap between
 * them was a silent failure: a DESKTOP browser narrowed under the phone
 * breakpoint renders the mobile layout — which withholds the device id, so it
 * can never navigate — while its presence heartbeat still says `desktop`, so
 * selection happily directed the handoff at a view that would never move.
 * Both sides now read this module, so they cannot drift apart again.
 *
 * Pure and browser-safe on purpose: `useIsMobile` imports the breakpoint into
 * a media query, and the server-side selector passes freshness in rather than
 * having this module read a clock or the filesystem.
 */

/** The smallest viewport that still renders the desktop shell — and so mounts
    the attention host with a device id. The phone layout renders whenever
    EITHER axis is under it (docs/design/mobile-v2/README.md §5: the desktop
    needs both width and height, so an 844 × 390 landscape phone gets the
    shell, and a wide window squashed under 600 px tall does too). */
export const ATTENTION_MIN_BOARD_WIDTH = 640;
export const ATTENTION_MIN_BOARD_HEIGHT = 600;

/** Whether a viewport of this size renders the phone layout. `useIsMobile`
    watches the media-query form of this same test, so a fine pointer's lower
    floor applies here too. A heartbeat without a pointer is read as "none":
    the upstream 640 × 600 limits. */
export function mobileLayoutViewport(viewport: { width: number; height: number; pointer?: PrimaryPointer }): boolean {
  return forkMobileLayout({ width: viewport.width, height: viewport.height, pointer: viewport.pointer ?? "none" }, ATTENTION_MIN_BOARD_WIDTH, ATTENTION_MIN_BOARD_HEIGHT);
}

/** The media query the shell's mobile switch watches — derived from the same
    two numbers the selection predicate enforces, so the two are one fact. The
    comma is a media-query-list OR: the phone layout when either axis is short. */
export const MOBILE_LAYOUT_QUERY = forkMobileLayoutQuery(ATTENTION_MIN_BOARD_WIDTH, ATTENTION_MIN_BOARD_HEIGHT);

/**
 * Modes a desktop can actually BE moved in.
 *
 * A focus handoff needs a board controller, and only the scheme board and the
 * phone's focus view ever register one. A desktop sitting in the history list
 * has no camera and no anchors to select: the handoff finds no controller,
 * reports `lost`, and nothing on screen moves. `overview` stays eligible
 * because a handoff from the overview OPENS the target's project, which mounts
 * the board, and the handoff already waits for that board to publish.
 */
export const FOLLOWABLE_MODES: ReadonlySet<ViewMode> = new Set<ViewMode>([
  "overview",
  "scheme",
  "mobile-focus",
]);

/** The presence facts the predicate reads. A narrow shape rather than the full
    session, so tests and the client gate can satisfy it without fabricating a
    heartbeat. */
export type AttentionPresenceFacts = Pick<StoredViewSession, "visibility" | "mode"> & {
  device: { kind: StoredViewSession["device"]["kind"] };
  viewport: { width: number; height: number };
  pointer?: PrimaryPointer;
  freshness: ViewFreshness;
};

/**
 * Whether this presence session can execute an attention handoff right now.
 *
 * - VISIBLE AND ACTIVE. A backgrounded tab neither renders an offer nor
 *   follows one, and a stale one may be a laptop that was shut hours ago.
 * - NOT A PHONE. Mobile is chat-only by design: it withholds its device id, so
 *   it can neither report the offer nor move its board.
 * - WIDE AND TALL ENOUGH TO HOST. A desktop window narrowed or squashed under
 *   the phone breakpoint renders the mobile layout, whose host is disabled —
 *   its heartbeat still says `desktop`, so the viewport is the only fact that
 *   tells it apart.
 * - IN A MODE A BOARD CAN BE MOUNTED IN.
 */
export function attentionCapablePresence(facts: AttentionPresenceFacts): boolean {
  if (facts.device.kind === "mobile") return false;
  if (!FOLLOWABLE_MODES.has(facts.mode)) return false;
  if (facts.visibility !== "visible" || facts.freshness !== "active") return false;
  return !mobileLayoutViewport({ ...facts.viewport, pointer: facts.pointer });
}

/**
 * Whether this presence session is a phone the operator is looking at: visible,
 * active, and drawing the phone layout (a phone, or any window under the
 * breakpoint). Such a view is never moved; a request that has no desktop to
 * move reaches it as a quiet notice instead (docs/design/needs-attention.md §6).
 * The mode does not matter: the notice lives in the bar, on every screen.
 */
export function noticeCapablePresence(facts: Omit<AttentionPresenceFacts, "mode">): boolean {
  if (facts.visibility !== "visible" || facts.freshness !== "active") return false;
  return facts.device.kind === "mobile" || mobileLayoutViewport({ ...facts.viewport, pointer: facts.pointer });
}

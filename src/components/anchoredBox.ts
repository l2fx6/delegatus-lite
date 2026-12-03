"use client";

import { useCallback, useEffect, useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

/* Placement for popovers anchored to a trigger and portalled to fixed
   coordinates (the seat tick and worker limit chips). */

const MARGIN = 8;
const MENU_WIDTH = 300;

/**
 * Pure placement math for an anchored popover (kept out of the effect so it is
 * unit-testable). The popover hangs off the trigger's right edge and prefers to
 * open BELOW it — a context menu drops from where the pointer is — flipping
 * above only when it cannot fit below and above has more room. A caller may
 * prefer above when that space is clear for the content behind its anchor.
 * Both axes are clamped into the viewport, so the menu is whole on screen even
 * when the message it belongs to sits at the very bottom or the very right.
 */
export function anchoredPlacement(
  anchor: { top: number; bottom: number; right: number },
  content: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = MARGIN,
  preferAbove = false,
): { left: number; top: number } {
  const left = Math.max(margin, Math.min(anchor.right - content.width, viewport.width - content.width - margin));
  const roomBelow = viewport.height - anchor.bottom - margin;
  const roomAbove = anchor.top - margin;
  const flip = preferAbove
    ? content.height <= roomAbove || content.height > roomBelow && roomAbove > roomBelow
    : content.height > roomBelow && roomAbove > roomBelow;
  /* One clamp for both branches: the flipped side used to carry only the lower
     bound, so an anchor scrolled far below the fold placed the menu below the
     fold with it. */
  const wanted = flip ? anchor.top - margin - content.height : anchor.bottom + margin;
  return { left, top: Math.max(margin, Math.min(wanted, viewport.height - margin - content.height)) };
}

/**
 * Whether the trigger is still on screen at all. A popover anchored to a
 * scrolled-away trigger has nothing to point at, and `anchoredPlacement`
 * clamps rather than following it off the edge — so the caller that must
 * disappear with its message (the alert) asks this instead of being pinned to
 * the viewport edge for the rest of the session (#1030). Touching an edge still
 * counts as on screen, so a degenerate zero rect never hides anything.
 */
function anchorOnScreen(rect: { top: number; bottom: number; left: number; right: number }, viewport: { width: number; height: number }): boolean {
  return rect.bottom >= 0 && rect.top <= viewport.height && rect.right >= 0 && rect.left <= viewport.width;
}

/**
 * Keeps an anchored popover placed against the viewport: measures it after
 * every render (its height changes with what it has to say, and measuring once
 * at mount is how a popover ends up half off the screen) and again on scroll
 * and resize. Returns the style for its `fixed` root — off-screen and
 * transparent until the first measurement, transparent rather than
 * `visibility: hidden` because a hidden element cannot take the focus the
 * keyboard path moves into it on the very same commit.
 *
 * Also reports whether the trigger is still on screen, which is measured even
 * while the caller renders nothing — a caller that hides itself when the
 * trigger scrolls away has to be able to come back when it scrolls in again.
 */
export function useAnchoredBox(
  anchorRef: RefObject<HTMLElement | null>,
  rootRef: RefObject<HTMLElement | null>,
  fallbackWidth = MENU_WIDTH,
  preferAbove = false,
): { style: CSSProperties; onScreen: boolean } {
  const [box, setBox] = useState<{ left: number; top: number } | null>(null);
  const [onScreen, setOnScreen] = useState(true);

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    setOnScreen(anchorOnScreen(rect, viewport));
    /* Nothing rendered to place — the visibility above is what brings it back. */
    const root = rootRef.current;
    if (!root) return;
    const next = anchoredPlacement(
      { top: rect.top, bottom: rect.bottom, right: rect.right },
      { width: root.offsetWidth || fallbackWidth, height: root.offsetHeight },
      viewport,
      MARGIN,
      preferAbove,
    );
    /* Replaced only when it actually moved, so a re-measure that agrees with
       the current placement does not schedule another render. */
    setBox((previous) => (previous && previous.left === next.left && previous.top === next.top ? previous : next));
  }, [anchorRef, rootRef, fallbackWidth, preferAbove]);

  useLayoutEffect(measure);

  useEffect(() => {
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  return { style: box ? { left: box.left, top: box.top } : { left: -9999, top: 0, opacity: 0 }, onScreen };
}

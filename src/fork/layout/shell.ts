/* The smallest window a fine pointer (a mouse or trackpad, so a physical keyboard) keeps the desktop shell in.
   560 is the rail (248 px) plus the least the board header needs (295 px), rounded up: at 480 the header
   pushes the page 63 px sideways. */
export const FORK_FINE_MIN_WIDTH = 560;
export const FORK_FINE_MIN_HEIGHT = 420;

export type PrimaryPointer = "fine" | "coarse" | "none";
export const PRIMARY_POINTERS: readonly PrimaryPointer[] = ["fine", "coarse", "none"];

/* The primary pointer as the shell's own media query sees it; undefined when the browser answers none of the three. */
export function readPrimaryPointer(matches: (query: string) => boolean): PrimaryPointer | undefined {
  return PRIMARY_POINTERS.find((pointer) => matches(`(pointer: ${pointer})`));
}

/* The phone layout's media query. Only the primary pointer is asked, not any-pointer, and no
   `not (…)` is used, so older Safari reads it. A coarse or absent pointer keeps upstream's limits. */
export function forkMobileLayoutQuery(minWidth: number, minHeight: number): string {
  const w = minWidth - 1;
  const h = minHeight - 1;
  return [
    `(max-width: ${FORK_FINE_MIN_WIDTH - 1}px)`,
    `(max-height: ${FORK_FINE_MIN_HEIGHT - 1}px)`,
    `(pointer: coarse) and (max-width: ${w}px)`,
    `(pointer: coarse) and (max-height: ${h}px)`,
    `(pointer: none) and (max-width: ${w}px)`,
    `(pointer: none) and (max-height: ${h}px)`,
  ].join(", ");
}

export function forkMobileLayout(v: { width: number; height: number; pointer: PrimaryPointer }, minWidth: number, minHeight: number): boolean {
  if (v.width < FORK_FINE_MIN_WIDTH || v.height < FORK_FINE_MIN_HEIGHT) return true;
  if (v.pointer === "fine") return false;
  return v.width < minWidth || v.height < minHeight;
}

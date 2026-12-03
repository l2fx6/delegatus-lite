/* Focus mode: one key hides the rail and the Waiting for you panel and collapses the seat, and
   the second brings back what the first changed and nothing else. The pure part is here; the
   palette command (src/fork/palette/CommandPalette.tsx) applies a step to the real toggles.
   Device-local, like src/fork/prefs/enterNewline.ts, so a reload keeps the mode. */
export const FOCUS_MODE_KEY = "llvForkFocusMode";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** What is on screen now; `seat` is null where there is no seat (the overview). */
export interface FocusSnapshot {
  railHidden: boolean;
  panelOpen: boolean;
  seat: { project: string; collapsed: boolean; choice: boolean | undefined } | null;
}

/** What focus mode found when it was entered. `choice: null` is "the project followed the window height". */
export interface FocusRecord {
  v: 1;
  railHidden: boolean;
  panelOpen: boolean;
  seat: { project: string; collapsed: boolean; choice: boolean | null } | null;
}

export interface FocusStep {
  record: FocusRecord | null;
  /** The rail's target: hidden or not. Absent: leave it. */
  rail?: boolean;
  /** The panel's target: open or not. Absent: leave it. */
  panel?: boolean;
  /** The project's own collapse choice to store; undefined clears it. Absent: leave the seat. */
  seat?: { project: string; choice: boolean | undefined };
}

type SeatChoiceOf = (project: string) => boolean | undefined;

/* Active while something the mode changed still holds the mode's value. */
function stillChanged(record: FocusRecord, now: Pick<FocusSnapshot, "railHidden" | "panelOpen">, seatChoiceOf: SeatChoiceOf) {
  return {
    rail: !record.railHidden && now.railHidden,
    panel: record.panelOpen && !now.panelOpen,
    seat: record.seat !== null && !record.seat.collapsed && seatChoiceOf(record.seat.project) === true,
  };
}

export function focusActive(record: FocusRecord | null, now: Pick<FocusSnapshot, "railHidden" | "panelOpen">, seatChoiceOf: SeatChoiceOf): boolean {
  if (!record) return false;
  const held = stillChanged(record, now, seatChoiceOf);
  return held.rail || held.panel || held.seat;
}

export function focusStep(record: FocusRecord | null, now: FocusSnapshot, seatChoiceOf: SeatChoiceOf): FocusStep {
  if (record && focusActive(record, now, seatChoiceOf)) {
    const held = stillChanged(record, now, seatChoiceOf);
    return {
      record: null,
      rail: held.rail ? false : undefined,
      panel: held.panel ? true : undefined,
      seat: held.seat && record.seat ? { project: record.seat.project, choice: record.seat.choice ?? undefined } : undefined,
    };
  }
  const hideRail = !now.railHidden;
  const closePanel = now.panelOpen;
  const collapseSeat = now.seat !== null && !now.seat.collapsed;
  const changed = hideRail || closePanel || collapseSeat;
  return {
    record: changed
      ? {
          v: 1,
          railHidden: now.railHidden,
          panelOpen: now.panelOpen,
          seat: now.seat ? { project: now.seat.project, collapsed: now.seat.collapsed, choice: now.seat.choice ?? null } : null,
        }
      : null,
    rail: hideRail ? true : undefined,
    panel: closePanel ? false : undefined,
    seat: collapseSeat && now.seat ? { project: now.seat.project, choice: true } : undefined,
  };
}

export function parseFocusRecord(raw: string | null): FocusRecord | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const r = value as Record<string, unknown>;
    if (r.v !== 1 || typeof r.railHidden !== "boolean" || typeof r.panelOpen !== "boolean") return null;
    if (r.seat === null) return { v: 1, railHidden: r.railHidden, panelOpen: r.panelOpen, seat: null };
    const s = r.seat as Record<string, unknown> | undefined;
    if (!s || typeof s !== "object" || typeof s.project !== "string" || typeof s.collapsed !== "boolean") return null;
    if (s.choice !== null && typeof s.choice !== "boolean") return null;
    return { v: 1, railHidden: r.railHidden, panelOpen: r.panelOpen, seat: { project: s.project, collapsed: s.collapsed, choice: s.choice } };
  } catch {
    return null;
  }
}

let storageOverride: Store | null | undefined;
let memory: FocusRecord | null = null;
/* Set once a write fails: from then on the page's own copy is the truth. */
let degraded = false;

/** Tests only: `null` simulates unavailable storage, `undefined` restores the browser's own. */
export function configureFocusStorage(storage: Store | null | undefined): void {
  storageOverride = storage;
  memory = null;
  degraded = false;
}

function storage(): Store | null {
  if (storageOverride !== undefined) return storageOverride;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readFocusRecord(): FocusRecord | null {
  const store = storage();
  if (!store || degraded) return memory;
  try {
    return parseFocusRecord(store.getItem(FOCUS_MODE_KEY));
  } catch {
    return memory;
  }
}

export function writeFocusRecord(record: FocusRecord | null): void {
  memory = record;
  const store = storage();
  if (!store) return;
  try {
    if (record) store.setItem(FOCUS_MODE_KEY, JSON.stringify(record));
    else store.removeItem(FOCUS_MODE_KEY);
  } catch {
    degraded = true;
  }
}

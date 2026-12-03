import type { PaletteCommand, PaletteMode } from "./items";

/* The window event the key host and the menus use to reach the palette. */
export const PALETTE_EVENT = "delegatus:fork-palette";

export type PaletteEvent =
  | { action: "toggle" }
  | { action: "open"; mode?: PaletteMode; query?: string }
  | { action: "command"; id: Extract<PaletteCommand, "panel" | "oldestDecision" | "focus"> }
  | { action: "go"; to: { kind: "overview" } | { kind: "project"; index: number } | { kind: "activity" } };

export function sendPaletteEvent(detail: PaletteEvent): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<PaletteEvent>(PALETTE_EVENT, { detail }));
}

export const togglePalette = () => sendPaletteEvent({ action: "toggle" });

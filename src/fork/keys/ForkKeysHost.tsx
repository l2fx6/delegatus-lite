"use client";

import { Keyboard } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocale } from "@/lib/i18n";
import { formDigitKey } from "./formDigits";
import { singleKeyBlocked } from "./guard";
import { KeysHelp } from "./KeysHelp";
import { sendPaletteEvent, togglePalette } from "../palette/events";
import { isKey, isModKey } from "./match";
import { FORK_KEYS, type KeyEntry } from "./registry";
import { useToastClearance } from "../layout/toastClearance";

const HELP_EVENT = "delegatus:fork-keys-help";
export const openForkKeysHelp = () => window.dispatchEvent(new Event(HELP_EVENT));
export const FORK_HELP_ROW_COUNT = 1;

/* G, then one of these, within this long. */
const SEQUENCE_MS = 1_500;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);

function digitOf(event: KeyboardEvent): number | null {
  const fromKey = /^[1-9]$/.test(event.key) ? Number(event.key) : null;
  if (fromKey) return fromKey;
  const fromCode = /^Digit([1-9])$/.exec(event.code);
  return fromCode ? Number(fromCode[1]) : null;
}

/* The fork's key registry, dispatched from one window listener. Each entry's
   condition lives here; the overlay is the entry "help.toggle". */
export function ForkKeysHost() {
  const [help, setHelp] = useState(false);
  useToastClearance();

  useEffect(() => {
    const runs = new Map<string, (e: KeyboardEvent) => void>([
      ["help.toggle", (e) => { e.preventDefault(); setHelp(true); }],
      ["palette.open", (e) => { e.preventDefault(); togglePalette(); }],
      ["waiting.panel", (e) => { if (e.repeat) return; e.preventDefault(); sendPaletteEvent({ action: "command", id: "panel" }); }],
      ["focus.toggle", (e) => { if (e.repeat) return; e.preventDefault(); sendPaletteEvent({ action: "command", id: "focus" }); }],
      ["decision.oldest", (e) => { if (e.repeat) return; e.preventDefault(); sendPaletteEvent({ action: "command", id: "oldestDecision" }); }],
    ]);
    const entries: KeyEntry[] = FORK_KEYS.map((entry) => ({ ...entry, run: runs.get(entry.id) }));
    let armedUntil = 0;
    const onDown = (event: KeyboardEvent) => {
      /* Cmd+K / Ctrl+K reaches the palette from a field too; the open search owns the chord while it is up. */
      if (isModKey(event, "k")) {
        if (event.repeat || event.defaultPrevented || document.querySelector("[data-global-search]")) return;
        event.preventDefault();
        togglePalette();
        return;
      }
      /* Before the single-key guard: a decision form lives in a dialog, which that guard keeps silent. */
      if (formDigitKey(event)) return;
      if (singleKeyBlocked(event)) return;
      if (!event.repeat && isKey(event, "g")) {
        armedUntil = Date.now() + SEQUENCE_MS;
        return;
      }
      for (const entry of entries) {
        if (!entry.run || (entry.when && !entry.when())) continue;
        if (entry.keys.some((chord) => !chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && isKey(event, chord.key.toLowerCase() as Parameters<typeof isKey>[1]))) {
          entry.run(event);
          return;
        }
      }
    };
    const onSecond = (event: KeyboardEvent) => {
      if (!armedUntil) return;
      if (MODIFIER_KEYS.has(event.key)) return;
      const live = Date.now() < armedUntil;
      armedUntil = 0;
      if (!live || event.repeat || singleKeyBlocked(event)) return;
      const digit = digitOf(event);
      let go: Parameters<typeof sendPaletteEvent>[0] | null = null;
      if (isKey(event, "o")) go = { action: "go", to: { kind: "overview" } };
      else if (isKey(event, "a")) go = { action: "go", to: { kind: "activity" } };
      else if (isKey(event, "s")) go = { action: "open", mode: "settings" };
      else if (digit) go = { action: "go", to: { kind: "project", index: digit - 1 } };
      if (!go) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      sendPaletteEvent(go);
    };
    const show = () => setHelp(true);
    window.addEventListener("keydown", onDown);
    window.addEventListener("keydown", onSecond, true);
    window.addEventListener(HELP_EVENT, show);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keydown", onSecond, true);
      window.removeEventListener(HELP_EVENT, show);
    };
  }, []);

  return help ? <KeysHelp onClose={() => setHelp(false)} /> : null;
}

export function ForkKeysHelpRow({ className, onOpen }: { className: string; onOpen: () => void }) {
  const { t } = useLocale();
  return (
    <button type="button" data-rail-menu-fork-keys="" className={className} onClick={onOpen}>
      <Keyboard className="h-4 w-4 shrink-0 text-secondary" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{t("fork.keys.menu")}</span>
      <kbd className="shrink-0 text-[11px] font-normal text-muted">?</kbd>
    </button>
  );
}

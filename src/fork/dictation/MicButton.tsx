"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import { Hint } from "@/components/Hint";
import { Loader2, Mic, Sparkle, Square, X } from "@/components/icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { UseComposerReturn } from "@/hooks/useComposer";
import { useLocale } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n/core";

import { useLocalDictation, type DictationError } from "./useLocalDictation";

const ERROR_KEY: Record<DictationError, MessageKey> = {
  denied: "fork.dictation.error.denied",
  noMic: "fork.dictation.error.noMic",
  binary: "fork.dictation.error.binary",
  model: "fork.dictation.error.model",
  failed: "fork.dictation.error.failed",
};

/** Spoken text goes where the caret is, set off from its neighbours by a
    space, and the caret lands after it so the next phrase follows on. */
export function insertDictated(draft: string, spoken: string, start: number, end: number): { text: string; caret: number } {
  const before = draft.slice(0, Math.max(0, Math.min(start, draft.length)));
  const after = draft.slice(Math.max(0, Math.min(end, draft.length)));
  const lead = before && !/\s$/u.test(before) ? " " : "";
  const tail = after && !/^\s/u.test(after) ? " " : "";
  const text = before + lead + spoken + tail + after;
  return { text, caret: before.length + lead.length + spoken.length };
}

/** Where the spoken text goes: the operator's caret or selection once they
    have put one in the field, else the end of the draft. A field nobody has
    clicked or typed into reports its caret at 0, which is not a place anyone
    chose. */
export function dictationRange(draft: string, chosen: { start: number; end: number } | null): { start: number; end: number } {
  if (!chosen) return { start: draft.length, end: draft.length };
  const clamp = (at: number) => Math.max(0, Math.min(at, draft.length));
  return { start: clamp(Math.min(chosen.start, chosen.end)), end: clamp(Math.max(chosen.start, chosen.end)) };
}

/* The Haiku pass is the operator's choice per browser, on until turned off.
   Other tabs follow through the storage event. */
const POLISH_KEY = "delegatus.fork.dictation.polish";
let memoryPolish: boolean | undefined;
const polishListeners = new Set<() => void>();

function subscribePolish(listener: () => void): () => void {
  polishListeners.add(listener);
  const storage = (event: StorageEvent) => {
    if (event.key !== POLISH_KEY && event.key !== null) return;
    memoryPolish = undefined;
    listener();
  };
  window.addEventListener("storage", storage);
  return () => {
    polishListeners.delete(listener);
    window.removeEventListener("storage", storage);
  };
}

function readPolish(): boolean {
  if (memoryPolish !== undefined) return memoryPolish;
  try {
    memoryPolish = window.localStorage.getItem(POLISH_KEY) !== "0";
    return memoryPolish;
  } catch {
    return memoryPolish ?? true;
  }
}

function writePolish(on: boolean): void {
  memoryPolish = on;
  try {
    window.localStorage.setItem(POLISH_KEY, on ? "1" : "0");
  } catch { /* storage blocked: the setting lasts until reload */ }
  for (const listener of polishListeners) listener();
}

function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The composer's microphone (fork): local whisper.cpp, no keys. Mounted by
    ComposerBar beside Send; see docs/fork/dictation.md. */
export function ForkMicButton({ composer, disabled, buttonClassName }: {
  composer: UseComposerReturn;
  disabled: boolean;
  /** ComposerBar's own hit size (44 px on the phone, compact on desktop). */
  buttonClassName: string;
}) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const { setText, textRef, inputRef, setStatus } = composer;

  const polish = useSyncExternalStore(subscribePolish, readPolish, () => true);
  const polishNote = useCallback((on: boolean) => t(on ? "fork.dictation.polish.on" : "fork.dictation.polish.off"), [t]);
  const polishStatus = useCallback((on: boolean) => t(on ? "fork.dictation.polish.statusOn" : "fork.dictation.polish.statusOff"), [t]);

  /* Whether the operator has put the caret in the field themselves: a press
     on it or a key in it. Focus alone does not count, since the composer
     focuses its field without the caret going anywhere. */
  const chosenField = useRef<HTMLTextAreaElement | null>(null);
  const fieldNode = composer.autosize.field;
  useEffect(() => {
    if (!fieldNode) return;
    const mark = () => { chosenField.current = fieldNode; };
    /* Follow the actual field, including a composer moved into another
       document. A replacement field starts without a chosen caret. */
    fieldNode.addEventListener("pointerdown", mark, true);
    fieldNode.addEventListener("keydown", mark, true);
    return () => {
      fieldNode.removeEventListener("pointerdown", mark, true);
      fieldNode.removeEventListener("keydown", mark, true);
    };
  }, [fieldNode]);

  const onText = useCallback((spoken: string, { unpolished }: { unpolished: boolean }) => {
    const field = inputRef.current;
    const draft = textRef.current;
    const chosen = field && chosenField.current === field ? { start: field.selectionStart, end: field.selectionEnd } : null;
    const range = dictationRange(draft, chosen);
    const { text, caret } = insertDictated(draft, spoken, range.start, range.end);
    setText(text);
    if (field) {
      field.focus();
      /* The next phrase follows this one. */
      chosenField.current = field;
      requestAnimationFrame(() => field.setSelectionRange(caret, caret));
    }
    if (unpolished) setStatus({ kind: "info", text: t("fork.dictation.unpolished") });
  }, [inputRef, setStatus, setText, t, textRef]);

  const dictation = useLocalDictation({ onText, polish });
  const { phase, error, start, stop, cancel } = dictation;

  useEffect(() => {
    if (error) setStatus({ kind: "err", text: t(ERROR_KEY[error]) });
  }, [error, setStatus, t]);

  /* Microphone permission and device setup can take time. The disabled
     button's accessible label alone is not visible feedback. Clear only
     this status when initialization ends, preserving any newer message. */
  useEffect(() => {
    if (phase !== "starting") return;
    const connectingStatus = { kind: "info" as const, text: t("mic.connecting") };
    setStatus(connectingStatus);
    return () => setStatus(current => current === connectingStatus ? null : current);
  }, [phase, setStatus, t]);

  /* A phone has no hover to read the tidy toggle's hint from, so while it
     records the status line says what the toggle does and where it stands. */
  useEffect(() => {
    if (phone && phase === "recording") setStatus({ kind: "info", text: polishStatus(polish) });
  }, [phone, phase, polish, polishStatus, setStatus]);

  const drop = useCallback(() => {
    setStatus(null);
    cancel();
  }, [cancel, setStatus]);

  /* Esc while recording drops the take, wherever the focus is. */
  useEffect(() => {
    if (phase !== "recording") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        drop();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [phase, drop]);

  /* The colour is a class of its own: `text-muted` sorts after `text-accent`
     in the stylesheet, so a button carrying both draws muted. */
  const ghostShape = `composer-ghost inline-flex shrink-0 items-center justify-center rounded-control hover:bg-sunken hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${buttonClassName}`;
  const ghost = `${ghostShape} text-muted disabled:opacity-40`;
  const height = phone ? "h-11" : "h-8";

  if (phase === "recording") {
    return (
      <span data-fork-dictation="recording" className="inline-flex shrink-0 items-center gap-0.5">
        <Hint label={t("mic.cancel")}>
          <button type="button" aria-label={t("mic.cancel")} onClick={drop} className={ghost}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </Hint>
        <Hint label={polishNote(polish)} wrap>
          <button
            type="button"
            aria-label={t("fork.dictation.polish.toggle")}
            aria-pressed={polish}
            data-fork-dictation-polish={polish ? "on" : "off"}
            /* Touch can retain both :hover and :active after a tap. The state
               owns the glyph and wash on a phone, even while those match. */
            style={phone ? { color: polish ? "var(--color-accent)" : "var(--color-muted)", backgroundColor: "transparent" } : undefined}
            onClick={() => {
              writePolish(!polish);
              setStatus({ kind: "info", text: polishStatus(!polish) });
            }}
            className={`${ghostShape} ${polish ? "text-accent" : "text-muted"}`}
          >
            <Sparkle className="h-4 w-4" fill={polish ? "currentColor" : "none"} aria-hidden />
          </button>
        </Hint>
        <Hint label={t("mic.stopRecognize")}>
          {/* The fill's text is the canvas colour: white on the dark theme's
              light red reads under 3:1, the canvas reads 6.5:1 there and 5:1
              on the light theme's red. */}
          <button
            type="button"
            aria-label={t("mic.stopRecognize")}
            data-fork-dictation-stop
            onClick={() => {
              setStatus(null);
              void stop();
            }}
            className={`press-scale inline-flex ${height} shrink-0 items-center gap-1.5 rounded-control border border-danger bg-danger px-2 text-caption font-semibold tabular-nums text-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/50`}
          >
            {/* The loudness dot grows inside a box of its own, so it never
                reaches the fill's edge or the digits. */}
            <span aria-hidden className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
              <span
                data-fork-dictation-level
                className="h-2 w-2 rounded-full bg-current transition-transform duration-75"
                style={{ transform: `scale(${1 + Math.min(1, dictation.level) * 0.75})` }}
              />
            </span>
            {clock(dictation.elapsedMs)}
            <Square className="h-3 w-3" fill="currentColor" aria-hidden />
          </button>
        </Hint>
      </span>
    );
  }

  if (phase === "transcribing") {
    /* Said in words beside an accent spinner: the phrase is not in the field yet. */
    const label = t("mic.recognizing");
    return (
      <span
        role="status"
        data-fork-dictation="transcribing"
        aria-busy="true"
        aria-label={label}
        className={`inline-flex ${height} shrink-0 items-center gap-1.5 px-2 text-caption font-semibold text-accent`}
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        <span>{label}</span>
      </span>
    );
  }

  const starting = phase === "starting";
  const label = starting ? t("mic.connecting") : t(polish ? "fork.dictation.hintPolish" : "fork.dictation.hint");
  return (
    <Hint label={label} wrap>
      <button
        type="button"
        data-fork-dictation={phase}
        /* The dark theme's muted ghost rule leaves a connecting microphone its accent. */
        data-mic-phase={starting ? "starting" : undefined}
        aria-label={starting ? label : t("mic.dictate")}
        aria-busy={starting || undefined}
        disabled={disabled || starting}
        onClick={() => {
          setStatus(null);
          void start();
        }}
        className={starting ? `${ghostShape} text-accent` : ghost}
      >
        {starting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
      </button>
    </Hint>
  );
}

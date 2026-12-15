"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

import { Hint } from "@/components/Hint";
import { Loader2, Mic, Sparkle, Square, X } from "@/components/icons";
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

/* The Haiku pass is the operator's choice per browser, on until turned off.
   Other tabs follow through the storage event. */
const POLISH_KEY = "delegatus.fork.dictation.polish";
const polishListeners = new Set<() => void>();

function subscribePolish(listener: () => void): () => void {
  polishListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    polishListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readPolish(): boolean {
  try {
    return window.localStorage.getItem(POLISH_KEY) !== "0";
  } catch {
    return true;
  }
}

function writePolish(on: boolean): void {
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
  const { setText, textRef, inputRef, setStatus } = composer;

  const polish = useSyncExternalStore(subscribePolish, readPolish, () => true);

  const onText = useCallback((spoken: string, { unpolished }: { unpolished: boolean }) => {
    const field = inputRef.current;
    const draft = textRef.current;
    const start = field?.selectionStart ?? draft.length;
    const end = field?.selectionEnd ?? draft.length;
    const { text, caret } = insertDictated(draft, spoken, start, end);
    setText(text);
    if (field) {
      field.focus();
      requestAnimationFrame(() => field.setSelectionRange(caret, caret));
    }
    if (unpolished) setStatus({ kind: "info", text: t("fork.dictation.unpolished") });
  }, [inputRef, setStatus, setText, t, textRef]);

  const dictation = useLocalDictation({ onText, polish });
  const { phase, error, start, stop, cancel } = dictation;

  useEffect(() => {
    if (error) setStatus({ kind: "err", text: t(ERROR_KEY[error]) });
  }, [error, setStatus, t]);

  /* Esc while recording drops the take, wherever the focus is. */
  useEffect(() => {
    if (phase !== "recording") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [phase, cancel]);

  /* The colour is a class of its own: `text-muted` sorts after `text-accent`
     in the stylesheet, so a button carrying both draws muted. */
  const ghostShape = `composer-ghost inline-flex shrink-0 items-center justify-center rounded-control hover:bg-sunken hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40 ${buttonClassName}`;
  const ghost = `${ghostShape} text-muted`;

  if (phase === "recording") {
    return (
      <span data-fork-dictation="recording" className="inline-flex shrink-0 items-center gap-0.5">
        <Hint label={t("mic.cancel")}>
          <button type="button" aria-label={t("mic.cancel")} onClick={cancel} className={ghost}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </Hint>
        <Hint label={t(polish ? "fork.dictation.polish.on" : "fork.dictation.polish.off")}>
          <button
            type="button"
            aria-label={t("fork.dictation.polish.toggle")}
            aria-pressed={polish}
            data-fork-dictation-polish={polish ? "on" : "off"}
            onClick={() => writePolish(!polish)}
            className={`${ghostShape} ${polish ? "text-accent" : "text-muted"}`}
          >
            <Sparkle className="h-4 w-4" fill={polish ? "currentColor" : "none"} aria-hidden />
          </button>
        </Hint>
        <Hint label={t("mic.stopRecognize")}>
          <button
            type="button"
            aria-label={t("mic.stopRecognize")}
            onClick={() => void stop()}
            className="press-scale inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border border-danger bg-danger px-2 text-caption font-semibold tabular-nums text-white hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/50"
          >
            <span
              aria-hidden
              className="h-2 w-2 rounded-full bg-white transition-transform duration-75"
              style={{ transform: `scale(${1 + dictation.level * 0.9})` }}
            />
            {clock(dictation.elapsedMs)}
            <Square className="h-3 w-3" fill="currentColor" aria-hidden />
          </button>
        </Hint>
      </span>
    );
  }

  const working = phase === "starting" || phase === "transcribing";
  const label = phase === "transcribing" ? t("mic.recognizing") : phase === "starting" ? t("mic.connecting") : t(polish ? "fork.dictation.hintPolish" : "fork.dictation.hint");
  return (
    <Hint label={label}>
      <button
        type="button"
        data-fork-dictation={phase}
        aria-label={working ? label : t("mic.dictate")}
        aria-busy={working || undefined}
        disabled={disabled || working}
        onClick={() => {
          setStatus(null);
          void start();
        }}
        className={ghost}
      >
        {working ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
      </button>
    </Hint>
  );
}

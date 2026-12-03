"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useImageAttachments } from "@/components/imageAttachments";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cardComposerCeiling, keyboardInset, mobileComposerCeiling, visibleViewportHeight, wholeLineCeiling } from "@/lib/composerScroll";
import type { RuntimeImageCapability } from "@/lib/runtime/structuredContent";

/* Live VISIBLE viewport height, tracked the same way as `useIsMobile`
   (external store, no setState-in-effect) so the phone grow ceiling
   re-measures on rotation and the server render stays stable. The on-screen
   keyboard is the reason both event sources matter (#983): browsers honoring
   the app's interactive-widget=resizes-content shrink the layout viewport and
   fire window `resize`, but iOS Safari ignores that meta — there the keyboard
   shrinks only `window.visualViewport`, whose own `resize` is the one signal
   that the visible area halved. */
function subscribeViewport(onChange: () => void) {
  window.addEventListener("resize", onChange);
  const visual = window.visualViewport;
  visual?.addEventListener("resize", onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    visual?.removeEventListener("resize", onChange);
  };
}
const noViewportSubscription = () => () => {};
function useViewportHeight(active: boolean): number {
  return useSyncExternalStore(active ? subscribeViewport : noViewportSubscription, () => visibleViewportHeight(window.innerHeight, window.visualViewport), () => 800);
}
/* The LAYOUT viewport height, tracked beside the visible one. The composer
   box's own maximum height is written in `dvh`, which the on-screen keyboard
   does not shrink (#983), so the ceiling needs both numbers: the visible one
   says what fits above the keyboard, this one says how tall the composer's own
   scroll box is allowed to be (#1483). */
function useLayoutViewportHeight(active: boolean): number {
  return useSyncExternalStore(active ? subscribeViewport : noViewportSubscription, () => window.innerHeight, () => 800);
}

/**
 * The on-screen keyboard's overlap with the layout viewport (#983): how much of
 * a full-height (100dvh) surface the keyboard covers when the browser refuses
 * to shrink the layout viewport (iOS Safari). The mobile focus root pads this
 * away so the composer's controls stay above the keyboard and the browser
 * never scrolls the window to reach the focused field. Zero whenever the two
 * viewports agree — keyboard closed, resizes-content honored, no
 * visualViewport, desktop — so every other layout is byte-identical.
 */
export function useKeyboardInset(): number {
  return useSyncExternalStore(subscribeViewport, () => keyboardInset(window.innerHeight, window.visualViewport), () => 0);
}

export interface ComposerStatus {
  /** `info` is a neutral/pending tone (e.g. a message held for a migration). */
  kind: "ok" | "err" | "info";
  text: string;
}

export interface UseComposerOptions {
  /** Suspend view-local viewport listeners while delivery remains mounted. */
  viewActive?: boolean;
  /** The draft's initial text, read once on mount (e.g. a persisted draft or a
      seeded prompt). Passed as a lazy initializer so it runs a single time. */
  initialText: () => string;
  /** Persist the draft after every edit; called with "" when the draft empties
      so each caller can drop its own storage key. */
  persistText: (value: string) => void;
  /** Delivers the current draft with the caller's own send semantics; the
      form/Enter path reads it back off the returned object. */
  submit: (overrideText?: string) => void | Promise<void>;
  /** An extra reason the fields are locked beyond a send in flight (e.g.
      a draft pane waiting on the agent it just spawned). Folds into
      `fieldsDisabled` and `canSend` exactly like the in-flight flags. */
  disabled?: boolean;
  imageCapability?: RuntimeImageCapability | null;
  /** Whether this composer can deliver a non-image attachment (issue #1224):
      the pane composer writes it to the conversation's inbox and names its path
      in the message, so it takes any file. A composer without that road refuses
      one by name instead of dropping it. */
  acceptFiles?: boolean;
  /** Whether an in-flight delivery locks the text field. Queue-first composers
      (issue #561) pass `false`: a submitted message is already in the durable
      queue, so the input must stay typable while it is delivered — there is no
      long-lived "sending" state holding the draft hostage. */
  holdInputWhileBusy?: boolean;
  /** How many surfaces the accessory region above the field holds right now —
      a docked call, the native queue, sends awaiting an answer, receipts of the
      ones that failed (#1629). They share this composer's ONE bounded box with
      the field, so the field's ceiling stops short of the room they need to
      stay reachable, and hands it back the moment they are gone. */
  accessorySurfaces?: number;
  /** The conversation box this composer is laid out in, in px, from
      `useComposerBox`. Zero is "not measured": the ceiling is the fixed cap
      then, which is also what an unbounded box gets, because the form's own
      percentage budget does not resolve there either. */
  boxHeight?: number;
  /** What the form may take so the transcript keeps its floor, measured from
      the box's own rows (`useComposerBox`); null where the box holds no
      transcript, whose budget is then a share of `boxHeight`. */
  boxBudget?: number | null;
  /** Rows drawn inside the composer's box besides the field and the
      accessory region — the phone's undelivered chip and own-message
      navigator (2026-10-11) — whose height comes off the field's ceiling. */
  innerRows?: number;
}

/**
 * The composer state machine shared by the pane composer and the spawn draft:
 * the ref-backed draft with persistence, image attachments, the auto-growing
 * textarea measurement, and the busy/status/canSend derivations. Each caller keeps its
 * own delivery (`submit`) and its own surrounding chrome; everything below the
 * text lives in `ComposerBar`.
 */
export function useComposer({ initialText, persistText, submit, disabled = false, imageCapability = null, acceptFiles = false, holdInputWhileBusy = true, viewActive = true, accessorySurfaces = 0, boxHeight = 0, boxBudget = null, innerRows = 0 }: UseComposerOptions) {
  /* A remount mid-typing (column reshuffles, draft handovers) restores the
     draft from storage; the ref always holds the latest text.

     The draft is NOT React state of whoever called this hook. A keystroke
     re-rendered the owner of that state, which for the pane composer is the
     6,000-line `TmuxComposerCore` subtree, once per character. The text lives in
     the ref and tells its readers through `subscribeText`: the textarea
     (`ComposerBar`) subscribes to the text itself, and the owner subscribes only
     to the one derived fact it renders from, whether there is anything to send. */
  const [initialDraft] = useState(initialText);
  const textRef = useRef(initialDraft);
  const draft = textRef;
  const draftRevision = useRef(0);
  const textListeners = useRef(new Set<() => void>());
  const subscribeText = useCallback((onChange: () => void) => {
    textListeners.current.add(onChange);
    return () => { textListeners.current.delete(onChange); };
  }, []);
  const getText = useCallback(() => draft.current, [draft]);
  const publishText = useCallback((next: string) => {
    draftRevision.current += 1;
    draft.current = next;
    for (const listener of [...textListeners.current]) listener();
  }, [draft]);
  const setText = (value: string | ((prev: string) => string)) => {
    const next = typeof value === "function" ? value(draft.current) : value;
    publishText(next);
    persistText(next);
  };
  /* The draft as a render input for the owner: only whether there is any text,
     because that is all the owner's render reads of it. */
  const readHasText = () => draft.current.trim() !== "";
  const hasText = useSyncExternalStore(subscribeText, readHasText, readHasText);

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<ComposerStatus | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  /* IME-safe input across live board/feed refreshes (issue #272). While an IME
     composition is in flight — every word on a mobile keyboard: CJK, Cyrillic,
     autocorrect, emoji — the browser suppresses React's controlled-input change
     event, so the `text` state falls behind the half-composed DOM value. A
     background board/feed refresh then re-renders this controlled textarea, and
     React re-asserts the stale `text` over the field: the composition is wiped
     and the caret jumps to the end mid-word.

     The mirror must read the field in the browser's own order. `compositionupdate`
     fires BEFORE the engine applies that step's composed value to the field, so
     reading `el.value` there captures the previous value and still lags a step
     behind (the exact clobber). The native `input` event — which every engine
     fires on each composition step, unlike the unreliable synthetic
     composition events — fires AFTER the value is applied, so reading `el.value`
     there mirrors the true half-composed DOM value into the draft. A refresh
     then re-renders identical text and never disturbs the caret. Outside a
     composition React's own onChange already owns the value, so the input
     listener is gated on an in-flight composition to avoid double-persisting
     each keystroke; `compositionend` does the authoritative final sync some
     engines omit a trailing change for and clears the gate. The listeners
     outlive any single render, so they read the latest `setText` through a ref
     kept current in an effect.

     Attached through a callback ref rather than a mount-time effect: a
     remounted textarea (while this hook stays put) gets its IME mirror again,
     which a one-shot effect would miss. */
  const setTextRef = useRef(setText);
  useLayoutEffect(() => { setTextRef.current = setText; });
  const detachInput = useRef<(() => void) | null>(null);
  /* The field as a render input, so a remounted one is sized on arrival: the
     autosize below otherwise re-measures only when the text changes, and a
     fresh empty field kept its one default row under a two-line placeholder
     (the phone's composer right after a rotation). */
  const [field, setField] = useState<HTMLTextAreaElement | null>(null);
  const attachInput = useCallback((el: HTMLTextAreaElement | null) => {
    detachInput.current?.();
    detachInput.current = null;
    inputRef.current = el;
    setField(el);
    if (!el) return;
    let composing = false;
    const onCompositionStart = () => { composing = true; };
    const onInput = () => { if (composing) setTextRef.current(el.value); };
    const onCompositionEnd = () => { composing = false; setTextRef.current(el.value); };
    el.addEventListener("compositionstart", onCompositionStart);
    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", onCompositionEnd);
    detachInput.current = () => {
      el.removeEventListener("compositionstart", onCompositionStart);
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", onCompositionEnd);
    };
  }, []);

  /* Grow ceiling: the desktop keeps its fixed ~6-row cap; the phone budgets
     against the live VISIBLE viewport height so the field can open into a tall
     multi-line input and re-measures on rotation/resize (issue #177 item 3).
     With the on-screen keyboard up the visible viewport is roughly half the
     screen — budgeting against the full layout height there grew the field
     past what fits above the keyboard and pushed the picker/send controls out
     of view (#983); on a short rotated viewport even the 160px cap overflows,
     so the ceiling yields the chrome's share first and shrinks below it.
     The LAYOUT height goes in beside it because the composer box's own cap is
     written in `dvh`, which the keyboard leaves alone: with the keyboard DOWN
     the visible viewport says the field has room it does not have, and the
     field grew until the tools row holding Stop fell out of its own box
     (#1483). The card composer now budgets the same way against the box it is
     in — the conversation is a card of whatever height the board gave it, not
     the screen — and both take the accessory region's reserve off the top, so
     a grown draft cannot squeeze a surface the operator still has to reach
     (#1629). One rule, two boxes. And on both the box itself takes no more
     than the transcript's floor leaves it (2026-10-11). */
  const isMobile = useIsMobile(viewActive);
  const viewportH = useViewportHeight(viewActive);
  const layoutH = useLayoutViewportHeight(viewActive);
  const ceiling = isMobile
    ? mobileComposerCeiling(viewportH, layoutH, accessorySurfaces, boxBudget, innerRows)
    : cardComposerCeiling(boxHeight, accessorySurfaces, boxBudget === null ? null : boxBudget - innerRows);
  /* On the phone the field stops at a whole line, so the top line of a long
     draft is never cut by the field's edge. */
  const maxPx = useMemo(() => {
    if (!isMobile || !field) return ceiling;
    const style = field.ownerDocument.defaultView?.getComputedStyle(field);
    if (!style) return ceiling;
    const chrome = style.boxSizing === "border-box"
      ? parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      : 0;
    return wholeLineCeiling(ceiling, parseFloat(style.lineHeight), chrome);
  }, [isMobile, field, ceiling]);

  const attachments = useImageAttachments({
    onError: (message) => setStatus({ kind: "err", text: message }),
    onAdded: () => setStatus(null),
    imageCapability,
    acceptFiles,
  });

  /* Grow-to-max plus pin-to-newest runs in `ComposerBar`, beside the text it
     measures (`autosize`): while typing it pins only when the caret is at the end. */
  const autosize = useMemo(
    () => ({ active: viewActive, field, maxPx, pinned: false }),
    [viewActive, field, maxPx],
  );

  const fieldsDisabled = (holdInputWhileBusy && busy) || disabled;
  /* An attachment still decoding, or one that failed to read, blocks Send with a
     visible reason (issue #419): a send now would silently drop that image, so
     the composer waits for every slot to settle (or be removed/retried). */
  const attachmentsBlocked = attachments.hasReading || attachments.hasError;
  const canSend =
    !fieldsDisabled && !attachmentsBlocked
    && (hasText || attachments.images.length > 0 || attachments.files.length > 0);

  return {
    /* Whether the draft holds anything but whitespace — the only fact about the
       text the owner renders from. The text itself is `textRef.current`. */
    hasText,
    textRef,
    draftRevision,
    subscribeText,
    getText,
    setText,
    /* Restores an already-persisted draft from outside (a link-arrow drop)
       without re-persisting it through setText. */
    setTextState: publishText,
    autosize,
    inputRef,
    /* The textarea's ref: keeps `inputRef` current AND (re)wires the IME mirror,
       so the field keeps working after a move between documents. */
    attachInput,
    status,
    setStatus,
    busy,
    setBusy,
    attachments,
    submit,
    fieldsDisabled,
    canSend,
    attachmentsBlocked,
  };
}

export type UseComposerReturn = ReturnType<typeof useComposer>;

"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { createPortal } from "react-dom";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { useLocale } from "@/lib/i18n";
import { EnterNewlineRow } from "../prefs/EnterNewlineRow";
import { useEnterInsertsNewline } from "../prefs/enterNewline";
import { isKey } from "./match";
import { chordText, KEY_SCOPES, listedKeys } from "./registry";

const KBD = "rounded border border-border font-sans bg-sunken px-1.5 text-[12px] font-medium text-secondary";

export function KeysHelp({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  const enterNewline = useEnterInsertsNewline();
  const body = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useModalLayer({ containerRef: ref, onClose });
  const measure = useCallback(() => {
    const el = body.current;
    if (el) setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 1);
  }, []);
  useEffect(measure);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);
  if (typeof document === "undefined") return null;
  const entries = listedKeys(enterNewline);
  return createPortal(
    <div className={`fixed inset-0 ${Z.overlay} flex items-center justify-center bg-black/40 p-4`} onClick={onClose}>
      <section
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-fork-keys-help=""
        className="flex max-h-[calc(100dvh-48px)] w-[calc(100vw-48px)] max-w-[1360px] flex-col rounded-xl border border-border bg-canvas text-primary shadow-xl focus:outline-none"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (isKey(event.nativeEvent, "?")) {
            event.preventDefault();
            onClose();
          }
        }}
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold">{t("fork.keys.title")}</h2>
            <p className="mt-1 text-[13px] leading-relaxed text-secondary">{t("fork.keys.lead")}</p>
          </div>
          <button type="button" className="min-h-11 shrink-0 px-2 text-sm font-semibold" onClick={onClose}>{t("fork.keys.close")}</button>
        </header>
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={body} onScroll={measure} className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [column-gap:2rem] [column-width:380px]" data-fork-keys-body="">
          {KEY_SCOPES.map((scope) => {
            const rows = entries.filter((entry) => entry.scope === scope);
            if (!rows.length) return null;
            return (
              <section key={scope} data-fork-keys-scope={scope} aria-label={t(`fork.keys.scope.${scope}`)} className="mb-5 min-w-0 break-inside-avoid">
                <h3 className="mb-1 text-[12px] font-bold uppercase tracking-wide text-muted">{t(`fork.keys.scope.${scope}`)}</h3>
                <ul>
                  {rows.map((entry) => (
                    <li key={entry.id} data-fork-key-id={entry.id} className="flex min-h-7 items-baseline justify-between gap-3 py-0.5 text-[13px]">
                      <span className="min-w-0 flex-1">{t(entry.label)}</span>
                      <span className="flex shrink-0 flex-wrap justify-end gap-1">
                        {entry.sequence ? (
                          <>
                            <kbd className={KBD}>{chordText(entry.keys[0])}</kbd>
                            <span className="text-[12px] text-muted">{t("fork.keys.then")}</span>
                            <kbd className={KBD}>{chordText(entry.keys[1])}</kbd>
                          </>
                        ) : [...new Set(entry.keys.map((chord) => chordText(chord)))].map((text) => (
                          <kbd key={text} className={KBD}>{text}</kbd>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
                {scope === "composer" ? <div className="mt-2"><EnterNewlineRow variant="inline" /></div> : null}
              </section>
            );
          })}
        </div>
        {more ? (
          <div aria-hidden data-fork-keys-more="" className="pointer-events-none absolute inset-x-0 bottom-0 flex h-14 items-end justify-center rounded-b-xl bg-gradient-to-t from-canvas from-35% to-transparent pb-1">
            <ChevronDown className="h-4 w-4 text-muted" />
          </div>
        ) : null}
        </div>
      </section>
    </div>,
    document.body,
  );
}

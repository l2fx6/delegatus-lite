"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { HeaderMenuPanel } from "@/components/headerMenu/HeaderMenu";
import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { useLocale } from "@/lib/i18n";

import type { SettingsTarget } from "./items";

const FOCUSABLE = "button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])";
const TARGET_WAIT_MS = 1_500;

/* The rail's ⋯ menu panel in a dialog of its own, for a screen whose rail is
   put away: the same panel, opened on its Settings page, so every settings row
   and the rows behind its Back stay reachable. */
export function SettingsDialog({ project, target, onClose }: { project: string | null; target?: SettingsTarget; onClose: () => void }) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement | null>(null);
  useModalLayer({ containerRef: ref, onClose });

  useEffect(() => {
    const root = ref.current;
    root?.querySelector<HTMLElement>("[data-rail-menu-settings]")?.click();
    if (!target) return;
    const until = Date.now() + TARGET_WAIT_MS;
    let frame = 0;
    const seek = () => {
      const el = ref.current?.querySelector<HTMLElement>(target.selector);
      if (el) {
        if (target.action === "click") el.click();
        else (el.matches(FOCUSABLE) ? el : el.querySelector<HTMLElement>(FOCUSABLE))?.focus({ preventScroll: false });
        return;
      }
      if (Date.now() < until) frame = requestAnimationFrame(seek);
    };
    frame = requestAnimationFrame(seek);
    return () => cancelAnimationFrame(frame);
    // Mount-only: the target is the one this dialog was opened for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div className={`fixed inset-0 ${Z.modal}`} onMouseDown={onClose} data-fork-settings-backdrop="">
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("headerMenu.settings")}
        data-fork-settings-dialog=""
        onMouseDown={(event) => event.stopPropagation()}
        className="absolute left-2 top-9 max-h-[calc(100dvh-48px)] w-[232px] overflow-y-auto rounded-[10px] border border-border bg-card p-1 shadow-2 outline-none"
      >
        <HeaderMenuPanel project={project} onClose={onClose} />
      </div>
    </div>,
    document.body,
  );
}

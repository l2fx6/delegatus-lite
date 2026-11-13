"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { walk } from "@/components/projectActions/ProjectRowMenu";
import { FOCUS } from "@/components/railParts";

export interface AgentMenuItem {
  id: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  /** A switch rather than an action: read as a checkbox item, with its state. */
  checked?: boolean;
  act: () => void;
}

/** Where the menu stands: beside the rail, level with a row, or under a button. */
export type AgentMenuAnchor = { kind: "rail"; element: () => HTMLElement | null } | { kind: "below"; element: () => HTMLElement | null };

/**
 * The agent actions as a menu (the row's ⋯, a right-click, the page's ⋯). A
 * portal at fixed coordinates clamped into the window, so it overlaps no text
 * of its own row and never leaves the viewport. The arrows walk the items;
 * Escape and an outside press close it and hand the focus back.
 */
export function AgentMenu({ label, items, anchor, onClose }: {
  label: string;
  items: readonly AgentMenuItem[];
  anchor: AgentMenuAnchor;
  onClose: (refocus: boolean) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<{ left: number; top: number } | null>(null);
  const close = useRef(onClose);
  const anchorRef = useRef(anchor);
  useEffect(() => { close.current = onClose; anchorRef.current = anchor; });

  useLayoutEffect(() => {
    const menu = panel.current;
    const element = anchorRef.current.element();
    if (!menu || !element) return;
    const margin = 8;
    const box = element.getBoundingClientRect();
    const rail = anchorRef.current.kind === "rail" ? element.closest("[data-project-rail]")?.getBoundingClientRect() : null;
    let left = anchorRef.current.kind === "rail" ? (rail?.right ?? box.right) + 4 : box.right - menu.offsetWidth;
    let top = anchorRef.current.kind === "rail" ? box.top : box.bottom + 4;
    left = Math.max(margin, Math.min(left, window.innerWidth - margin - menu.offsetWidth));
    if (top + menu.offsetHeight > window.innerHeight - margin) {
      /* Under a button with no room below it, the menu stands above it, so it never covers the button it came from. */
      const above = box.top - 4 - menu.offsetHeight;
      top = anchorRef.current.kind === "below" && above >= margin ? above : Math.max(margin, window.innerHeight - margin - menu.offsetHeight);
    }
    setSpot((previous) => (previous && previous.left === left && previous.top === top ? previous : { left, top }));
  }, []);

  const opened = spot !== null;
  useEffect(() => {
    if (opened) panel.current?.querySelector<HTMLElement>("[data-row-menu-stop]")?.focus();
  }, [opened]);
  useEffect(() => {
    const down = (event: PointerEvent) => {
      const node = event.target as Node;
      if (panel.current?.contains(node)) return;
      /* The trigger toggles the menu itself. */
      if ((node as Element).closest?.("[data-agent-menu-trigger]")) return;
      close.current(false);
    };
    const away = () => close.current(false);
    window.addEventListener("pointerdown", down);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, []);

  const onKey = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
    if (event.key === "Tab") { event.preventDefault(); onClose(true); return; }
    walk(event, panel.current);
  };
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={panel}
      role="menu"
      aria-label={label}
      data-agent-menu=""
      onKeyDown={onKey}
      style={{ left: spot?.left ?? 0, top: spot?.top ?? 0, visibility: spot ? "visible" : "hidden" }}
      className={`fixed ${Z.popover} w-[220px] max-w-[calc(100vw-16px)] rounded-[10px] border border-border bg-card p-1 shadow-2`}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={item.checked}
          data-row-menu-stop=""
          data-agent-menu-item={item.id}
          onClick={item.act}
          className={`flex min-h-[32px] w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[12.5px] font-semibold hover:bg-sunken ${item.danger ? "text-danger" : "text-primary"} ${FOCUS}`}
        >
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center" aria-hidden>{item.icon}</span>
          <span className="min-w-0 flex-1 break-words">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

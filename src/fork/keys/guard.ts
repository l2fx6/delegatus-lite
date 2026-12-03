export const FIELD =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='combobox'], [role='searchbox'], [role='spinbutton'], [role='slider']";
const MENU = "[role='menu']";
/* The bar's filter menu lists the global key F as its own row, so for F alone it is no menu. */
const MENU_EXCEPT_FILTER = "[role='menu']:not([data-bar-filter-menu])";
/* Popovers that hold buttons but carry no role of their own: the rail's ⋯ menu, the access QR and the token member filter. */
const PLAIN_POPOVER = "[data-rail-menu-panel], [data-qr-popover], [data-token-member-menu]";
const holdsKeys = (menu: string) => `[role='dialog'], [role='alertdialog'], ${menu}, [role='listbox'], dialog, ${PLAIN_POPOVER}`;
export const HOLDS_KEYS = holdsKeys(MENU);
/* Like useColumnDwell.ts: something open anywhere, portalled menus included. */
const openOverlay = (menu: string) => `dialog[open], [aria-modal="true"], ${menu}, [role="listbox"], [data-runtime-popover], ${PLAIN_POPOVER}`;
export const OPEN_OVERLAY = openOverlay(MENU);

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password"]);

function closest(target: EventTarget | null, selector: string): boolean {
  const el = target as Element | null;
  return typeof el?.closest === "function" && el.closest(selector) !== null;
}

/**
 * Must a single-key shortcut stay silent for this event? A focused BUTTON does
 * not block it: Space and Enter belong to the button, the letters do not.
 * `filterMenuKey` is true only for the key the bar's filter menu lists itself (F).
 */
export function singleKeyBlocked(e: KeyboardEvent, filterMenuKey = false): boolean {
  if (e.defaultPrevented) return true;
  if (e.isComposing || e.keyCode === 229) return true;
  if (e.altKey || e.ctrlKey || e.metaKey) return true;
  const target = e.target;
  if (closest(target, FIELD)) return true;
  if ((target as HTMLElement | null)?.isContentEditable) return true;
  if (closest(target, filterMenuKey ? holdsKeys(MENU_EXCEPT_FILTER) : HOLDS_KEYS)) return true;
  return typeof document !== "undefined" && document.querySelector(filterMenuKey ? openOverlay(MENU_EXCEPT_FILTER) : OPEN_OVERLAY) !== null;
}

/**
 * The guard for keys that work inside a decision form, which sits in a dialog: like
 * `singleKeyBlocked`, but a dialog or menu that holds the target does not silence it, and Alt
 * is left to the caller. Something else open on top (the palette, the key overlay) does.
 */
export function formKeyBlocked(e: KeyboardEvent): boolean {
  if (e.defaultPrevented) return true;
  if (e.isComposing || e.keyCode === 229) return true;
  if (e.ctrlKey || e.metaKey) return true;
  const target = e.target as HTMLElement | null;
  if (closest(target, FIELD)) return true;
  if (target?.isContentEditable) return true;
  if (typeof document === "undefined") return false;
  return [...document.querySelectorAll(OPEN_OVERLAY)].some((overlay) => !(target && overlay.contains(target)));
}

/** Is this a text field with something typed in it (where the platform's own caret keys apply)? */
export function holdsText(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return ((el as HTMLTextAreaElement).value ?? "").length > 0;
  if (tag === "INPUT") {
    const input = el as HTMLInputElement;
    return TEXT_INPUT_TYPES.has(input.type ?? "") && (input.value ?? "").length > 0;
  }
  if ((el as HTMLElement).isContentEditable) return (el.textContent ?? "").length > 0;
  return false;
}

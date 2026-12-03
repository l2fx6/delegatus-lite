import { formKeyBlocked } from "./guard";

const ROUND = "[data-decision-card], [data-prototype-review]";
const VARIANTS = "[data-decision-thumbs], [data-prototype-variants], [data-prototype-chips]";

function digitOf(event: KeyboardEvent): number | null {
  if (event.altKey) {
    /* Option+digit types a symbol on a Mac, so only the physical key tells which digit it is. */
    const fromCode = /^Digit([1-9])$/.exec(event.code);
    return fromCode ? Number(fromCode[1]) : null;
  }
  if (/^[1-9]$/.test(event.key)) return Number(event.key);
  const fromCode = /^Digit([1-9])$/.exec(event.code);
  return fromCode ? Number(fromCode[1]) : null;
}

/**
 * 1–9 choose the nth answer of the question the focus is in; Option+1–9 do the same even when
 * the round has prototype variants (there plain digits stay with the variants). True when the
 * key was taken.
 */
export function formDigitKey(event: KeyboardEvent): boolean {
  if (event.repeat || event.shiftKey || formKeyBlocked(event)) return false;
  const digit = digitOf(event);
  const target = event.target as Element | null;
  if (!digit || typeof target?.closest !== "function") return false;
  const question = target.closest<HTMLElement>("[data-prototype-question]");
  if (!question) return false;
  const round = target.closest(ROUND);
  if (!event.altKey && round?.querySelector(VARIANTS)) return false;
  const option = question.querySelectorAll<HTMLButtonElement>("[data-prototype-option]")[digit - 1];
  if (!option || option.disabled) return false;
  event.preventDefault();
  option.click();
  option.focus();
  return true;
}

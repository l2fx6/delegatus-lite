export type KeyName =
  | "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m"
  | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z"
  | "/" | "?" | "[" | "]" | "\\";

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">;

const PUNCT: Record<"/" | "?" | "[" | "]" | "\\", { code: string; shift: boolean }> = {
  "/": { code: "Slash", shift: false },
  "?": { code: "Slash", shift: true },
  "[": { code: "BracketLeft", shift: false },
  "]": { code: "BracketRight", shift: false },
  "\\": { code: "Backslash", shift: false },
};

const LATIN_LETTER = /^[a-z]$/i;
const SINGLE_LETTER = /^\p{L}$/u;

/** A bare key: no Alt/Ctrl/Meta. A letter name falls back to the physical `code` only when `key` is a non-Latin letter (so Dvorak's `.` on KeyE is not E); a punctuation name falls back whenever `key` is not a Latin letter (Ukrainian `.` on Slash). */
export function isKey(e: KeyLike, name: KeyName): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  if (LATIN_LETTER.test(name)) {
    if (e.key.toLowerCase() === name) return true;
    if (!SINGLE_LETTER.test(e.key) || LATIN_LETTER.test(e.key)) return false;
    return e.code === `Key${name.toUpperCase()}`;
  }
  if (e.key === name) return true;
  if (LATIN_LETTER.test(e.key)) return false;
  const spec = PUNCT[name as keyof typeof PUNCT];
  return e.code === spec.code && e.shiftKey === spec.shift;
}

/** Cmd+Enter or Ctrl+Enter, the send chord of every composer and form. */
export function isModEnter(e: KeyLike & Pick<KeyboardEvent, "isComposing">): boolean {
  return e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && !e.isComposing;
}

/** Cmd+K or Ctrl+K (any other letter likewise): the chord that works from inside a field. A non-Latin layout falls back to the physical key. */
export function isModKey(e: KeyLike & Pick<KeyboardEvent, "isComposing">, name: KeyName): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing) return false;
  if (e.key.toLowerCase() === name) return true;
  if (!SINGLE_LETTER.test(e.key) || LATIN_LETTER.test(e.key)) return false;
  return e.code === `Key${name.toUpperCase()}`;
}

export function modSymbol(): "⌘" | "Ctrl" {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
}

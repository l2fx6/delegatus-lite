/* Fuzzy matching for the command palette: forgiving about case, accents and the
   Ukrainian й/ї, strict enough that a prefix beats a word start beats a run
   beats scattered letters. */

const COMBINING = /\p{M}/gu;

export function normalize(text: string): string {
  return text.normalize("NFKD").replace(COMBINING, "").toLowerCase();
}

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

function scoreToken(token: string, hay: string): number | null {
  if (hay === token) return 1000;
  if (hay.startsWith(token)) return 800 - Math.min(hay.length - token.length, 100) * 0.1;
  const at = hay.indexOf(token);
  if (at >= 0) {
    const wordStart = at === 0 || WORD_SPLIT.test(hay[at - 1]!);
    return (wordStart ? 600 : 400) - Math.min(at, 100) * 0.1;
  }
  let from = 0;
  let first = -1;
  let last = -1;
  for (const ch of token) {
    const next = hay.indexOf(ch, from);
    if (next < 0) return null;
    if (first < 0) first = next;
    last = next;
    from = next + 1;
  }
  const spread = last - first + 1 - token.length;
  return Math.max(1, 200 - spread * 5);
}

/**
 * How well `query` matches the best of `haystacks`, or null when it does not.
 * Every whitespace-separated word of the query must match somewhere; the score
 * is the sum of each word's best score. An empty query matches everything at 0.
 */
export function score(query: string, haystacks: readonly string[]): number | null {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const hays = haystacks.map(normalize);
  let total = 0;
  for (const token of tokens) {
    let best: number | null = null;
    for (const hay of hays) {
      const value = scoreToken(token, hay);
      if (value !== null && (best === null || value > best)) best = value;
    }
    if (best === null) return null;
    total += best;
  }
  return total;
}

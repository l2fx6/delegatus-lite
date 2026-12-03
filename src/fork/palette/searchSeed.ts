/* The query the palette hands to the message search. One-shot: the next
   GlobalSearch to mount takes it, and a seed nobody took within a few seconds
   is stale and must not fill a search the operator opens later by hand. */
const SEED_MS = 3_000;
let seed: { query: string; at: number } | null = null;

export function setSearchSeed(query: string): void {
  seed = { query, at: Date.now() };
}

export function takeSearchSeed(): string {
  const taken = seed;
  seed = null;
  return taken && Date.now() - taken.at <= SEED_MS ? taken.query : "";
}

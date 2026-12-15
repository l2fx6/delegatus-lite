/*
 * Splitting a day's hours across its tickets (docs/design/time-tracking.md §5):
 * weight by commits, give each ticket a floor when the budget allows, round to
 * the step and keep the exact total by correcting the heaviest ticket.
 */

export function roundToStep(hours: number, step: number): number {
  return Math.round(hours / step) * step;
}

export function allocateHours(weights: ReadonlyMap<string, number>, budget: number, step = 0.25, floor = 0.25): Map<string, number> {
  const keys = [...weights.keys()].filter(key => (weights.get(key) ?? 0) > 0);
  const out = new Map<string, number>();
  if (!keys.length || budget <= 0) return out;
  const useFloor = floor * keys.length <= budget ? floor : 0;
  const rest = budget - useFloor * keys.length;
  const total = keys.reduce((sum, key) => sum + weights.get(key)!, 0);
  const exact = new Map(keys.map(key => [key, useFloor + rest * (weights.get(key)! / total)]));
  for (const key of keys) out.set(key, roundToStep(exact.get(key)!, step));
  const diff = roundToStep(budget - [...out.values()].reduce((sum, value) => sum + value, 0), step);
  if (Math.abs(diff) >= step) {
    const heaviest = keys.reduce((best, key) => exact.get(key)! > exact.get(best)! ? key : best, keys[0]);
    out.set(heaviest, roundToStep(out.get(heaviest)! + diff, step));
  }
  for (const [key, value] of out) if (value <= 0) out.delete(key);
  return out;
}

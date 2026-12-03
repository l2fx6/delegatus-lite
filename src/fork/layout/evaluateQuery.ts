import type { PrimaryPointer } from "./shell";

/* A browser's reading of the shell query: a comma is OR, `and` joins conditions, max-* is inclusive. */
export function evaluateShellQuery(query: string, v: { width: number; height: number; pointer: PrimaryPointer }): boolean {
  return query.split(",").some((part) => part.split(" and ").every((condition) => {
    const pointer = /^\(pointer:\s*(fine|coarse|none)\)$/.exec(condition.trim());
    if (pointer) return v.pointer === pointer[1];
    const max = /^\(max-(width|height):\s*(\d+)px\)$/.exec(condition.trim());
    if (!max) throw new Error(`unreadable condition ${condition}`);
    return v[max[1] as "width" | "height"] <= Number(max[2]);
  }));
}

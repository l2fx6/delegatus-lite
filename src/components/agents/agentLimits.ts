/* The agent definition's limits, from the store's own constants (a pure module:
   no node imports, so the browser bundle can read it). */
export { AGENT_COLOURS, AGENT_DESCRIPTION_MAX, AGENT_INSTRUCTIONS_MAX, AGENT_NAME_MAX } from "@/lib/agents/definition";

/** Length in code points, as the server counts a name. */
export function codePointLength(value: string): number {
  return [...value].length;
}

/** The value cut to `max` code points, so a typed or pasted name never exceeds the limit. */
export function limitCodePoints(value: string, max: number): string {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join("");
}

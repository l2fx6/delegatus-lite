/*
 * The address of an agent's page (docs/design/agents-entity.md §9.1): `#a=<agent key>`.
 * `#a=` already belongs to the artifact preview (issue #884), whose payload is
 * always a local path; an agent key is `agent-` and 32 hex digits, a shape no
 * path has, so the two are told apart by shape. `#p=agent-…` opens the same page.
 *
 * Pure and client-safe: no node imports (the store's own key module reads the
 * disk and cannot reach the browser bundle).
 */

export const AGENT_KEY = /^agent-[0-9a-f]{32}$/;

export function isAgentKey(key: string | null | undefined): key is string {
  return typeof key === "string" && AGENT_KEY.test(key);
}

export function formatAgentFragment(id: string): string {
  return "#a=" + id;
}

/** The agent key a fragment names, or null for every other fragment. */
export function parseAgentFragment(hash: string): string | null {
  const match = hash.match(/^#a=(agent-[0-9a-f]{32})$/);
  return match ? match[1]! : null;
}

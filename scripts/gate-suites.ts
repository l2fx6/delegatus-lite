import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The fixed test lists the merge gate works from, read from the checked tree's
 * `scripts/gate-suites.json` (they used to live in the GitHub workflows, which
 * the fork no longer has):
 * - runtimeTests: run when the runtime host, `bin/` or the Dockerfile changes;
 * - platformTests: on Linux, run when a change reaches anything they execute;
 * - codexVersions: native Codex versions the runtime gate checks the engine against;
 * - manualSuites: named lists the gate never selects on its own (only a change
 *   to the test file itself runs it); `bun scripts/manual-suite.ts <name>` runs
 *   them. A test file in no list is selected as usual, so a new test is never
 *   left out by default.
 */
export interface GateSuites { runtimeTests: string[]; platformTests: string[]; codexVersions: string[]; manualSuites: Record<string, string[]> }

export const GATE_SUITES_FILE = "scripts/gate-suites.json";

export function gateSuites(root: string): GateSuites {
  const value = JSON.parse(readFileSync(path.join(root, GATE_SUITES_FILE), "utf8")) as Partial<GateSuites>;
  const list = (name: "runtimeTests" | "platformTests" | "codexVersions") => {
    const entries = value[name];
    if (!Array.isArray(entries) || !entries.every(entry => typeof entry === "string" && entry.length > 0)) throw new Error(`${GATE_SUITES_FILE}: ${name} must be a list of strings`);
    return entries as string[];
  };
  const strings = (entries: unknown): entries is string[] => Array.isArray(entries) && entries.every(entry => typeof entry === "string" && entry.length > 0);
  const manualSuites = value.manualSuites ?? {};
  if (typeof manualSuites !== "object" || Array.isArray(manualSuites) || !Object.values(manualSuites).every(strings)) throw new Error(`${GATE_SUITES_FILE}: manualSuites must map names to lists of strings`);
  return { runtimeTests: list("runtimeTests"), platformTests: list("platformTests"), codexVersions: list("codexVersions"), manualSuites };
}

/** Every test file some manual suite holds. */
export function manualTests(suites: GateSuites): Set<string> {
  return new Set(Object.values(suites.manualSuites).flat());
}

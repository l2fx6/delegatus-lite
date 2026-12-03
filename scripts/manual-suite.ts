/**
 * Runs test files the merge gate leaves to manual suites (scripts/gate-suites.json).
 *
 *   bun scripts/manual-suite.ts --list
 *   bun scripts/manual-suite.ts <suite...> [--base <rev>]
 *
 * `engine-gate` names the engine files the gate itself runs (every
 * `src/lib/pipelines/engine.*.test.ts` no manual suite holds), for a baseline
 * on a quiet machine. Files run like the gate's touched tests, with the same
 * isolation and comparison: a red file is sampled again on the base (default:
 * the merge base with origin/main) and only new failures fail the run. The
 * budgets are wider than the gate's: ten minutes a file, five a file overall.
 * The run takes the gate's CPU slot first (scripts/gate-slot.sh).
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { gateSuites, manualTests, type GateSuites } from "./gate-suites";
import { touchedTests } from "./local-gate-tests";
import { createGateSandbox, isolatedEnvironment } from "./local-gate";
import { releaseGateSandbox } from "./gateSandboxRecords";

const FILE_MS = 10 * 60_000;
const PER_FILE_RUN_MS = 5 * 60_000;

/** The engine files the gate runs for a change to `engine.ts`. */
export function engineGateFiles(suites: GateSuites, engineTests: readonly string[]): string[] {
  const manual = manualTests(suites);
  return engineTests.filter(file => !manual.has(file)).sort();
}

export function suiteFiles(suites: GateSuites, names: readonly string[], engineTests: readonly string[]): string[] {
  const files = new Set<string>();
  for (const name of names) {
    const listed = name === "engine-gate" ? engineGateFiles(suites, engineTests) : suites.manualSuites[name];
    if (!listed) throw new Error(`unknown suite ${name}; known: engine-gate, ${Object.keys(suites.manualSuites).join(", ")}`);
    for (const file of listed) files.add(file);
  }
  return [...files];
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

async function main(argv: string[]): Promise<number> {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const suites = gateSuites(root);
  const pipelines = path.join(root, "src/lib/pipelines");
  const engineTests = readdirSync(pipelines).filter(name => /^engine\..+\.test\.ts$/.test(name)).map(name => `src/lib/pipelines/${name}`);
  if (argv[0] === "--list") {
    console.log(`engine-gate: ${engineGateFiles(suites, engineTests).length} files (run by the gate for engine.ts changes)`);
    for (const [name, files] of Object.entries(suites.manualSuites)) console.log(`${name}: ${files.length} files`);
    return 0;
  }
  const admitted = argv[0] === "--admitted";
  if (admitted) argv = argv.slice(1);
  const names: string[] = [];
  let base: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--base") base = argv[++index];
    else names.push(argv[index]!);
  }
  if (!names.length) throw new Error("usage: manual-suite.ts --list | <suite...> [--base <rev>]");
  const files = suiteFiles(suites, names, engineTests);
  const missing = files.filter(file => !existsSync(path.join(root, file)));
  if (missing.length) throw new Error(`listed test files are gone: ${missing.join(", ")}; update ${"scripts/gate-suites.json"}`);
  if (!admitted) {
    const slot = spawnSync("bash", [path.join(import.meta.dir, "gate-slot.sh"), process.execPath, import.meta.path, "--admitted", ...argv], { stdio: "inherit" });
    return slot.status ?? 1;
  }
  const sandbox = createGateSandbox();
  try {
    const result = await touchedTests(root, base ?? git(root, ["merge-base", "HEAD", "origin/main"]), files.map(file => `./${file}`), {
      env: isolatedEnvironment(sandbox, process.env),
      budgets: { fileMs: FILE_MS, runMs: Math.max(15 * 60_000, files.length * PER_FILE_RUN_MS) },
    });
    return result.introduced.length ? 1 : 0;
  } finally {
    releaseGateSandbox(sandbox);
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) {
    console.error(`manual-suite: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}

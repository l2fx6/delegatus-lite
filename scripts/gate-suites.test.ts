import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { gateSuites, manualTests } from "./gate-suites";
import { engineGateFiles, suiteFiles } from "./manual-suite";

const root = path.resolve(import.meta.dir, "..");
const suites = gateSuites(root);
const engineTests = readdirSync(path.join(root, "src/lib/pipelines")).filter(name => /^engine\..+\.test\.ts$/.test(name)).map(name => `src/lib/pipelines/${name}`);

test("every listed test file exists, so a rename cannot silently drop it from every run", () => {
  const listed = [...suites.runtimeTests, ...suites.platformTests, ...manualTests(suites)];
  expect(listed.filter(file => !existsSync(path.join(root, file)))).toEqual([]);
});

test("a test file sits in at most one manual suite", () => {
  const all = Object.values(suites.manualSuites).flat();
  expect(all.length).toBe(new Set(all).size);
});

test("engine files split between the gate and the manual suites with none lost", () => {
  const gate = engineGateFiles(suites, engineTests);
  const manual = engineTests.filter(file => manualTests(suites).has(file));
  expect(gate.length + manual.length).toBe(engineTests.length);
  // The core review loop and publication stay in the gate.
  for (const name of ["creation", "settlement", "publication", "activation"]) expect(gate).toContain(`src/lib/pipelines/engine.${name}.test.ts`);
  expect(suiteFiles(suites, ["engine-gate", "engine-slow", "engine-rest"], engineTests).sort()).toEqual([...engineTests].sort());
});

test("an unknown suite name is refused with the known names", () => {
  expect(() => suiteFiles(suites, ["nope"], engineTests)).toThrow(/unknown suite nope; known: engine-gate, engine-slow/);
});

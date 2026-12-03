import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";

import { executedPaths, platformScope } from "./ci-platform-scope";
import { gateSuites } from "./gate-suites";

const repositoryRoot = path.join(import.meta.dir, "..");
const sandboxes: string[] = [];

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-platform-scope-"));
  sandboxes.push(root);
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), contents);
  }
  return root;
}

const ENTRIES = ["src/feature.test.ts"];

/** A job that runs one test, which reaches a module through each edge kind. */
function fixture(): string {
  return tree({
    "src/feature.test.ts": [
      'import { feature } from "./feature";',
      'import path from "node:path";',
      'const child = path.join(import.meta.dir, "child.ts");',
      'const contender = path.join(import.meta.dir, "fixtures", "contender.ts");',
      'const upward = path.resolve(import.meta.dir, "..", "scripts", "upward.ts");',
      'const bare = path.join(root, "beside.ts");',
    ].join("\n"),
    "src/feature.ts": [
      'import { helper } from "@/lib/helper";',
      'import type { Shape } from "./shapes";',
      'export type { Other } from "./otherShapes";',
      'type Ports = import("./ports").Ports;',
      'const lazy = () => import("./lazy");',
      'const pairedTest = "elsewhere.test.ts";',
      'import { gone } from "./gone";',
      "export const feature = helper;",
    ].join("\n"),
    "src/lib/helper.ts": 'import { deep } from "../deep";\nexport const helper = deep;\n',
    "src/deep.ts": "export const deep = 1;\n",
    "src/shapes.ts": "export type Shape = 1;\n",
    "src/otherShapes.ts": "export type Other = 1;\n",
    "src/ports.ts": "export type Ports = 1;\n",
    "src/lazy.ts": "export const lazy = 1;\n",
    "src/child.ts": "console.log(1);\n",
    "src/fixtures/contender.ts": 'import { deep } from "../deep";\nconsole.log(deep);\n',
    "src/contender.ts": "console.log(1);\n",
    "scripts/upward.ts": "console.log(1);\n",
    "src/beside.ts": "console.log(1);\n",
    "src/unrelated.ts": "export const unrelated = 1;\n",
    "src/elsewhere.test.ts": "export {};\n",
  });
}

function decide(root: string, changed: string[] | null, prefixes: string[] = []) {
  return platformScope({ root, entries: ENTRIES, prefixes, changed });
}

test("a change to anything the job imports, transitively, or spawns by path runs it", () => {
  const root = fixture();
  for (const file of ["src/feature.test.ts", "src/feature.ts", "src/lib/helper.ts", "src/deep.ts", "src/lazy.ts", "src/child.ts", "src/beside.ts"]) {
    expect({ file, run: decide(root, [file]).run }).toEqual({ file, run: true });
  }
});

test("a child spawned through a path chain anchored at the file's directory runs it, in a subdirectory or above", () => {
  const root = fixture();
  for (const file of ["src/fixtures/contender.ts", "scripts/upward.ts"]) {
    expect({ file, run: decide(root, [file]).run }).toEqual({ file, run: true });
  }
  // The chain's last segment is not also read as a bare name beside the test.
  expect(decide(root, ["src/contender.ts"]).run).toBe(false);
  // A fixture the pull request deleted still matches its chain.
  fs.rmSync(path.join(root, "src", "fixtures", "contender.ts"));
  expect(decide(root, ["src/fixtures/contender.ts"]).run).toBe(true);
});

test("a change the job never executes skips it, type-only imports and prose included", () => {
  const root = fixture();
  for (const file of ["src/unrelated.ts", "src/shapes.ts", "src/otherShapes.ts", "src/ports.ts", "src/elsewhere.test.ts", "docs/notes.md"]) {
    expect({ file, run: decide(root, [file]).run }).toEqual({ file, run: false });
  }
  expect(decide(root, ["src/unrelated.ts", "docs/notes.md"]).reason).toContain("none of 2 changed files");
});

test("deleting a module the job still imports runs it", () => {
  // src/gone.ts does not exist: the pull request deleted it.
  expect(decide(fixture(), ["src/gone.ts"]).run).toBe(true);
});

test("the test list, the lockfile, the manifests and the named directories always run it", () => {
  const root = fixture();
  for (const file of ["scripts/gate-suites.json", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "tsconfig.production.json", "scripts/ci-platform-scope.ts"]) {
    expect({ file, run: decide(root, [file]).run }).toEqual({ file, run: true });
  }
  expect(decide(root, ["src/lib/proc/new.ts"]).run).toBe(false);
  expect(decide(root, ["src/lib/proc/new.ts"], ["src/lib/proc/"])).toEqual({ run: true, reason: "src/lib/proc/new.ts is under src/lib/proc/" });
});

test("a diff it cannot read, or an empty one, runs the job", () => {
  const root = fixture();
  expect(decide(root, null).run).toBe(true);
  expect(decide(root, []).run).toBe(true);
});

test("the real platform tests reach the modules they run and not the board", () => {
  const { platformTests } = gateSuites(repositoryRoot);
  const platform = executedPaths(repositoryRoot, platformTests);
  /* The fence contenders runtimeHostFence.test.ts spawns from its fixtures
     directory, which a bare-name rule resolving beside the test never reached. */
  for (const file of [
    "src/lib/proc/windows.ts",
    "src/runtime-host/runtimeHostFence.ts",
    "bin/server-runtime.test.ts",
    "src/runtime-host/fixtures/runtimeHostFenceContender.ts",
    "src/runtime-host/fixtures/runtimeHostFenceLegacyNullIdentity.ts",
    "bin/helper-lease.mjs",
    "bin/windows-process-identity.mjs",
  ]) {
    expect({ file, reached: platform.has(file) }).toEqual({ file, reached: true });
  }
  expect(platform.has("src/components/kanban/KanbanBoard.tsx")).toBe(false);
  expect(platformScope({ root: repositoryRoot, entries: platformTests, prefixes: [], changed: ["src/components/kanban/KanbanBoard.tsx"] }).run).toBe(false);
  expect(platformScope({ root: repositoryRoot, entries: platformTests, prefixes: ["src/lib/proc/"], changed: ["src/runtime-host/fixtures/runtimeHostFenceContender.ts"] }).run).toBe(true);
});

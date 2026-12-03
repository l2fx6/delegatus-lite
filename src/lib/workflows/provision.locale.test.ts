import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { realExec } from "./provision";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A `git` on PATH that prints the locale it was started with. */
function localeProbe(): { dir: string; env: Partial<NodeJS.ProcessEnv> } {
  const dir = mkdtempSync(path.join(tmpdir(), "exec-locale-")); roots.push(dir);
  for (const name of ["git", "gh"]) {
    writeFileSync(path.join(dir, name), '#!/bin/sh\nprintf "%s" "${LC_ALL-unset}"\n');
    chmodSync(path.join(dir, name), 0o755);
  }
  return { dir, env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, LANG: "uk_UA.UTF-8", LC_ALL: undefined } };
}

test("Git runs untranslated whatever the operator's locale, so its messages stay parseable", async () => {
  const { dir, env } = localeProbe();
  expect((await realExec("git", [], dir, env)).stdout).toBe("C");
  expect((await realExec(path.join(dir, "git"), [], dir, env)).stdout).toBe("C");
});

test("a caller's own locale wins, and other commands keep the inherited one", async () => {
  const { dir, env } = localeProbe();
  expect((await realExec("git", [], dir, { ...env, LC_ALL: "en_US.UTF-8" })).stdout).toBe("en_US.UTF-8");
  expect((await realExec("gh", [], dir, env)).stdout).toBe("unset");
});

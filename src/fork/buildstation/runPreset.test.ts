import { describe, expect, test } from "bun:test";

import { translate } from "@/lib/i18n/core";
import { runPresetBuild, type RunPresetDeps } from "./runPreset";
import type { BSBuild } from "./types";

const run = { projectId: "p1", presetId: "s1", presetName: "Nightly" };
const started: BSBuild = { id: "b1", projectId: "p1", buildNumber: 42, status: "queued", platform: "android", branch: "main", createdAt: "2026-06-01T00:00:00Z" };

function harness(trigger: RunPresetDeps["trigger"]) {
  const log: string[] = [];
  const toasts: Array<[string, string]> = [];
  const deps: RunPresetDeps = {
    trigger: (projectId, presetId) => { log.push(`trigger ${projectId}/${presetId}`); return trigger(projectId, presetId); },
    toast: (kind, text) => { toasts.push([kind, text]); },
    refresh: () => { log.push("refresh"); },
    text: (key, params) => translate("en", key, params),
  };
  return { deps, log, toasts };
}

describe("runPresetBuild", () => {
  test("starts the preset, says which build it became, and asks the indicator to look again", async () => {
    const { deps, log, toasts } = harness(async () => started);
    await runPresetBuild(run, deps);
    expect(log).toEqual(["trigger p1/s1", "refresh"]);
    expect(toasts).toEqual([["ok", "Build #42 started: Nightly"]]);
  });

  test("a refusal is a toast, not an exception, and the indicator is left alone", async () => {
    const { deps, log, toasts } = harness(async () => { throw new Error("HTTP 403"); });
    await runPresetBuild(run, deps);
    expect(log).toEqual(["trigger p1/s1"]);
    expect(toasts).toEqual([["err", "Could not start Nightly: HTTP 403"]]);
  });

  test("a rejection that is not an Error still reads", async () => {
    const { deps, toasts } = harness(() => Promise.reject("offline"));
    await runPresetBuild(run, deps);
    expect(toasts).toEqual([["err", "Could not start Nightly: offline"]]);
  });
});

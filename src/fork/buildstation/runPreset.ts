import { pushTaskToast } from "@/components/tasks/taskToast";
import { getLocale, translate } from "@/lib/i18n";

import { refreshActiveBuilds } from "./activeBuilds";
import { triggerPreset } from "./client";
import type { BSBuild } from "./types";

export interface PresetRun {
  projectId: string;
  presetId: string;
  presetName: string;
}

export interface RunPresetDeps {
  trigger: (projectId: string, presetId: string) => Promise<BSBuild>;
  toast: (kind: "ok" | "err", text: string) => unknown;
  refresh: () => void;
  text: (key: "fork.buildstation.buildTriggeredDetail" | "fork.buildstation.triggerFailed", params: Record<string, string | number>) => string;
}

const defaults: RunPresetDeps = {
  trigger: (projectId, presetId) => triggerPreset(projectId, presetId),
  toast: pushTaskToast,
  refresh: refreshActiveBuilds,
  text: (key, params) => translate(getLocale(), key, params),
};

/** Starts a build from a preset and says in a toast how it went. Never throws: a failure is the toast. */
export async function runPresetBuild(run: PresetRun, deps: RunPresetDeps = defaults): Promise<void> {
  let build: BSBuild;
  try {
    build = await deps.trigger(run.projectId, run.presetId);
  } catch (error) {
    deps.toast("err", deps.text("fork.buildstation.triggerFailed", { preset: run.presetName, error: error instanceof Error ? error.message : String(error) }));
    return;
  }
  deps.toast("ok", deps.text("fork.buildstation.buildTriggeredDetail", { number: build.buildNumber, preset: run.presetName }));
  deps.refresh();
}

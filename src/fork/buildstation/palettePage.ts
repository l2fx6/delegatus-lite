import type { MessageKey } from "@/lib/i18n/core";

import type { ChooseResult, PalettePage, PageView } from "../palette/pages";
import { listBuilds, listPresets, listProjects, loadApiKey, onApiKeyChange } from "./client";
import { BUILDSTATION_PAGE, buildStationItems, buildStationNotices, type BuildStationPayload, type BuildStationView, type Loadable } from "./paletteItems";
import { runPresetBuild } from "./runPreset";
import type { BSBuild, BSPreset, BSProject } from "./types";

export const RECENT_BUILDS = 20;

/** What the page knows: the projects, and once one is open, its builds and presets. */
export interface BuildStationPageState {
  project: { id: string; name: string } | null;
  projects: Loadable<BSProject[]>;
  builds: Loadable<BSBuild[]>;
  presets: Loadable<BSPreset[]>;
}

const LOADING = { status: "loading" } as const;

const failure = (error: unknown): Loadable<never> => ({ status: "error", message: error instanceof Error ? error.message : String(error) });

const initial = (): BuildStationPageState => ({ project: null, projects: LOADING, builds: LOADING, presets: LOADING });

/**
 * The store lives from `enter` to the function it returns. `round` counts the
 * requests the page has moved past: an answer that arrives for an older round
 * is dropped, so a slow list never shows under another project.
 */
let state = initial();
let round = 0;
const listeners = new Set<() => void>();

function set(next: BuildStationPageState): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

function loadProjects(): void {
  const mine = ++round;
  listProjects().then(
    (data) => { if (mine === round) set({ ...state, projects: { status: "ready", data } }); },
    (error: unknown) => { if (mine === round) set({ ...state, projects: failure(error) }); },
  );
}

function openProject(project: { id: string; name: string }): void {
  const mine = ++round;
  set({ ...state, project, builds: LOADING, presets: LOADING });
  listBuilds(project.id, RECENT_BUILDS).then(
    (data) => { if (mine === round) set({ ...state, builds: { status: "ready", data } }); },
    (error: unknown) => { if (mine === round) set({ ...state, builds: failure(error) }); },
  );
  listPresets(project.id).then(
    (data) => { if (mine === round) set({ ...state, presets: { status: "ready", data } }); },
    (error: unknown) => { if (mine === round) set({ ...state, presets: failure(error) }); },
  );
}

function viewOf(s: BuildStationPageState): BuildStationView {
  if (!s.project) return { level: "projects", projects: s.projects };
  return { level: "project", project: s.project, builds: s.builds, presets: s.presets };
}

export const buildStationPage: PalettePage<BuildStationPageState> = {
  id: BUILDSTATION_PAGE,
  title: (t) => t("fork.buildstation.title"),
  keywords: ["fork.buildstation.builds"] satisfies MessageKey[],
  available: () => Boolean(loadApiKey()),
  subscribeAvailability: onApiKeyChange,
  enter() {
    let key = loadApiKey();
    const reload = () => {
      ++round;
      set(initial());
      if (key) loadProjects();
    };
    const off = onApiKeyChange(() => {
      const next = loadApiKey();
      if (next === key) return;
      key = next;
      reload();
    });
    reload();
    return () => { off(); ++round; set(initial()); };
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => state,
  render(s, { t, nowMs }): PageView {
    const view = viewOf(s);
    return {
      items: buildStationItems(view, t, nowMs),
      notices: buildStationNotices(view, t),
      chips: s.project ? [s.project.name] : [],
      placeholder: t(s.project ? "fork.buildstation.placeholderProject" : "fork.buildstation.placeholderProjects"),
      legend: t("fork.buildstation.legend"),
      scope: s.project?.id ?? "",
    };
  },
  back() {
    if (!state.project) return false;
    set({ ...state, project: null });
    ++round;
    if (state.projects.status !== "ready") {
      set({ ...state, projects: LOADING });
      loadProjects();
    }
    return true;
  },
  choose(payload): ChooseResult {
    const action = payload as BuildStationPayload;
    if (action.kind === "project") {
      openProject({ id: action.id, name: action.name });
      return "open";
    }
    return action.kind === "trigger" ? "run" : "none";
  },
  execute(payload) {
    const action = payload as BuildStationPayload;
    if (action.kind === "trigger") void runPresetBuild(action);
  },
};

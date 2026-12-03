"use client";

import { useEffect, useState } from "react";

import { listBuilds, listPresets, listProjects } from "./client";
import type { BuildStationView, Loadable } from "./paletteItems";
import type { BSBuild, BSPreset, BSProject } from "./types";

export const RECENT_BUILDS = 20;

const LOADING: Loadable<never> = { status: "loading" };

const failure = (error: unknown): Loadable<never> => ({ status: "error", message: error instanceof Error ? error.message : String(error) });

/** Runs `load` while `enabled`; the answer is kept with the key it was asked for, so a stale one never shows for another. */
function useLoaded<T>(enabled: boolean, key: string | null, load: () => Promise<T>): Loadable<T> {
  const [answer, setAnswer] = useState<{ key: string | null; value: Loadable<T> } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    load().then(
      (data) => { if (live) setAnswer({ key, value: { status: "ready", data } }); },
      (error: unknown) => { if (live) setAnswer({ key, value: failure(error) }); },
    );
    return () => { live = false; };
    // `load` closes over `key` only; the caller passes a fresh closure each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);
  return answer && answer.key === key ? answer.value : LOADING;
}

/**
 * What the BuildStation page of the palette shows: the projects while none is
 * open, otherwise that project's builds and presets. Each list is fetched when
 * the page opens and again for each project chosen.
 */
export function useBuildStationData(enabled: boolean, project: { id: string; name: string } | null): BuildStationView {
  const projects = useLoaded<BSProject[]>(enabled, "projects", () => listProjects());
  const id = project?.id ?? null;
  const builds = useLoaded<BSBuild[]>(enabled && id !== null, id, () => listBuilds(id as string, RECENT_BUILDS));
  const presets = useLoaded<BSPreset[]>(enabled && id !== null, id, () => listPresets(id as string));
  if (!project) return { level: "projects", projects };
  return { level: "project", project, builds, presets };
}

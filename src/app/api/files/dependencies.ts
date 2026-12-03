import { loadArchivedPipelinesForOwnership, loadPipelinesForProjection } from "@/lib/pipelines/store";
import { filterPipelinesForFileScan } from "@/lib/pipelines/visibility";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { tmuxEndpointHealth } from "@/lib/tmux";

export interface FilesResponseDependencies {
  loadPipelinesForProjection: typeof loadPipelinesForProjection;
  /** Terminal ownership stays authoritative when a lane is archived and
      absent from the board's visible pipeline projection. */
  loadArchivedPipelinesForOwnership: typeof loadArchivedPipelinesForOwnership;
  filterPipelinesForFileScan: typeof filterPipelinesForFileScan;
  /** The shared, frozen task list: the route reconciles and overlays it by
      copying the tasks it changes, so it never needs a copy of every row. */
  loadTasks: () => readonly BoardTask[];
  tmuxEndpointHealth: typeof tmuxEndpointHealth;
}

const productionDependencies: FilesResponseDependencies = {
  loadPipelinesForProjection,
  loadArchivedPipelinesForOwnership,
  filterPipelinesForFileScan,
  loadTasks: loadTasksForList,
  tmuxEndpointHealth,
};

let testDependencies: Partial<FilesResponseDependencies> | null = null;

export function filesResponseDependencies(): FilesResponseDependencies {
  return testDependencies === null
    ? productionDependencies
    : { ...productionDependencies, ...testDependencies };
}

export function setFilesResponseDependenciesForTests(
  dependencies: Partial<FilesResponseDependencies> | null,
): void {
  testDependencies = dependencies;
}

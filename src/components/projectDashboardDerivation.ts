import { structurallyEqual } from "./kanban/reuseKanbanModel";
import { launchHistoryFor } from "./launchHistoryModel";
import { buildBranchGroups, schemeAgeHorizonSeconds, withinPlacementHorizon } from "./projectModel";
import type { FileEntry } from "@/lib/types";

/** Recompute every input, retaining only the last equal answer. Time, file
 * payloads and ownership still pass through the full derivation. An unchanged
 * membership therefore stops invalidating downstream projections. The cache
 * belongs to one mounted project and retires its previous answer. */
function stableResult<Args extends unknown[], Result>(derive: (...args: Args) => Result): (...args: Args) => Result {
  let previous: { value: Result } | undefined;
  return function projectStableResult(...args) {
    const next = derive(...args);
    if (previous && structurallyEqual(previous.value, next)) return previous.value;
    previous = { value: next };
    return next;
  };
}

function createBranchGroups() {
  const derive = stableResult(buildBranchGroups);
  let previous: { files: FileEntry[]; project: string; inputs: unknown[]; value: ReturnType<typeof buildBranchGroups> } | undefined;
  return function projectBranchGroups(files: FileEntry[], project: string, options: Parameters<typeof buildBranchGroups>[2] = {}) {
    const { now = 0, ...placement } = options;
    const horizon = options.ageHorizonSeconds ?? schemeAgeHorizonSeconds();
    // collectPlacement reads these two age predicates and the hydration-zero
    // branch. Check them each tick; crossing either boundary rebuilds groups.
    const inputs = [placement, now === 0, ...files.flatMap(file => [
      withinPlacementHorizon(file, now, horizon),
      file.activity === "recent" || (now > 0 && now - file.mtime <= horizon),
    ])];
    if (previous?.files === files && previous.project === project && structurallyEqual(previous.inputs, inputs)) return previous.value;
    const value = derive(files, project, options);
    previous = { files, project, inputs, value };
    return value;
  };
}

export function createProjectDashboardDerivation() {
  return {
    /** The board's file set minus the launch receipts the history claims. */
    sceneFiles: stableResult((files: FileEntry[], launches: ReadonlySet<string>) =>
      launches.size ? files.filter(file => !launches.has(file.path)) : files),
    launchHistory: stableResult(launchHistoryFor),
    groups: createBranchGroups(),
  };
}

"use client";

import { useMemo, useRef } from "react";

import { useLocale } from "@/lib/i18n";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { BranchGroup } from "@/components/projectModel";
import { createTaskWorkflowProjector } from "@/components/tasks/taskWorkflowModel";
import { structurallyEqual } from "./reuseKanbanModel";
import { buildBoardBands, type TaskBand } from "./boardBands";

/**
 * The task bands a kanban draws, and the task projection they were built from
 * (#1695 K1). The placed conversations (the branch groups' columns and the
 * manual placements) are grouped into bands by `buildBoardBands`, which
 * decides identity, mirrors and lineage grouping.
 */

const EMPTY_MAP: ReadonlyMap<string, string> = new Map();

export interface BandsInput {
  project: string;
  /** Present on the cross-project Overview (#1820): its projection fences no
      single project. */
  overview?: object | null;
  groups: BranchGroup[];
  manual: FileEntry[];
  files: FileEntry[];
  /** Every stored task of the project, with any edit the board draws ahead of the poll. */
  allTasks: readonly BoardTask[];
  drafts: string[];
  draftBands?: ReadonlyMap<string, string>;
}

export function useBands(input: BandsInput) {
  const { t } = useLocale();
  const { groups, manual, files, allTasks, drafts, draftBands = EMPTY_MAP, project } = input;
  const nodes = useMemo(() => [...groups.flatMap((group) => group.columns.map((column) => column.file)), ...manual], [groups, manual]);
  /* The projection's `project` only fences its UNLINKED buckets to one
     project; omitting it is already the cross-project answer. */
  const projectionProject = input.overview ? undefined : project;
  const projectTaskWorkflows = useMemo(() => createTaskWorkflowProjector(), []);
  const projection = useMemo(
    () => projectTaskWorkflows(allTasks, [], [], files, projectionProject),
    [projectTaskWorkflows, allTasks, files, projectionProject],
  );
  /* Equal bands keep their identity between projections, so the model's
     per-band cache can reuse the card it built. */
  const previous = useRef<TaskBand[]>([]);
  const bands = useMemo(() => {
    // eslint-disable-next-line react-hooks/refs -- Identity cache: the ref only decides which equal object is kept.
    const before = new Map(previous.current.map((band) => [band.id, band]));
    const next = buildBoardBands({ nodes, tasks: allTasks, projection, drafts, draftBands, untitled: t("bands.untitled") }).map((band) => {
      const kept = before.get(band.id);
      return kept && structurallyEqual(kept, band) ? kept : band;
    });
    // eslint-disable-next-line react-hooks/refs -- Retain band identity between projections without a state update.
    previous.current = next;
    return next;
  }, [nodes, allTasks, projection, drafts, draftBands, t]);
  return { bands, projection };
}

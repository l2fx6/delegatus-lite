import { conversationIdentity } from "@/lib/accounts/identity";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { taskTitle } from "@/components/tasks/taskModel";
import type { TaskWorkflowProjection } from "@/components/tasks/taskWorkflowModel";
import { cleanTitle } from "@/components/utils";

/**
 * The kanban's band projection: which conversations a card holds.
 *
 * Every placed conversation ends up in exactly one band as a member. Recorded
 * tasks claim their assigned conversations first, in creation order, so a
 * conversation linked to several tasks is a member of the earliest one and a
 * mirror in the others. A conversation no task claims joins the band of its
 * nearest claimed ancestor; the remaining lineage roots each derive a band of
 * their own. Drafts opened from a band's «+ Agent» sit after its members; any
 * other draft is a band of its own, a task in the making.
 */

export type BandOrigin = "task" | "conversation" | "draft";

export interface BandMember {
  /** A conversation's path, or `draft::<id>` for a draft. */
  key: string;
  kind: "node" | "draft";
  file: FileEntry | null;
}

/** A conversation whose canonical card is another band's: this band shows a
    labelled reference to it instead of a second owner. */
export interface BandMirror {
  key: string;
  ofKey: string;
  file: FileEntry;
  primaryBandId: string;
  primaryTitle: string;
}

export interface TaskBand {
  id: string;
  origin: BandOrigin;
  task: BoardTask | null;
  title: string;
  members: BandMember[];
  mirrors: BandMirror[];
  createdAt: string;
}

export interface BoardBandSources {
  /** The conversations the board places, in any order. */
  nodes: readonly FileEntry[];
  tasks: readonly BoardTask[];
  projection: TaskWorkflowProjection;
  /** Open agent drafts, by id. */
  drafts: readonly string[];
  /** Draft id → band id for drafts opened from a band's local «+ Agent». */
  draftBands?: ReadonlyMap<string, string>;
  /** Localized «Untitled task» for bands without a task record. */
  untitled: string;
}

export const DRAFT_KEY_PREFIX = "draft::";

/** Whether a band resolved anything the board draws for it. */
export function bandHoldsMembers(band: Pick<TaskBand, "members" | "mirrors">): boolean {
  return band.members.length > 0 || band.mirrors.length > 0;
}

export function buildBoardBands(sources: BoardBandSources): TaskBand[] {
  const { tasks, projection, drafts, draftBands, untitled } = sources;
  const nodeByPath = new Map<string, FileEntry>();
  for (const file of sources.nodes) if (!nodeByPath.has(file.path)) nodeByPath.set(file.path, file);
  const claimed = new Set<string>();
  const primary = new Map<string, { bandId: string; title: string }>();
  const bandOfPath = new Map<string, TaskBand>();
  const claimedDrafts = new Set<string>();
  const bands: TaskBand[] = [];

  const makeBand = (partial: Omit<TaskBand, "members" | "mirrors">): TaskBand => {
    const band: TaskBand = { ...partial, members: [], mirrors: [] };
    bands.push(band);
    return band;
  };
  const admit = (band: TaskBand, path: string) => {
    const file = nodeByPath.get(path);
    if (!file) return;
    const identity = conversationIdentity(file);
    const owner = primary.get(identity);
    if (owner && owner.bandId !== band.id) {
      const key = `mirror::${band.id}::${identity}`;
      if (!band.mirrors.some((mirror) => mirror.key === key)) {
        band.mirrors.push({ key, ofKey: path, file, primaryBandId: owner.bandId, primaryTitle: owner.title });
      }
      return;
    }
    if (claimed.has(path)) return;
    claimed.add(path);
    primary.set(identity, { bandId: band.id, title: band.title });
    band.members.push({ key: path, kind: "node", file });
    bandOfPath.set(path, band);
  };
  const admitDraft = (band: TaskBand, id: string) => {
    if (claimedDrafts.has(id)) return;
    claimedDrafts.add(id);
    band.members.push({ key: DRAFT_KEY_PREFIX + id, kind: "draft", file: null });
  };
  const admitDrafts = (band: TaskBand) => {
    if (!draftBands?.size) return;
    for (const id of drafts) if (draftBands.get(id) === band.id) admitDraft(band, id);
  };

  /* 1. Recorded tasks, in creation order, so a shared conversation's
        canonical card is stable across polls. */
  const workflowByTask = new Map(projection.tasks.map((workflow) => [workflow.task.id, workflow]));
  const orderedTasks = [...tasks].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const task of orderedTasks) {
    const band = makeBand({ id: `task:${task.id}`, origin: "task", task, title: taskTitle(task.text) || untitled, createdAt: task.createdAt });
    for (const reference of workflowByTask.get(task.id)?.references ?? []) {
      if (reference.kind === "assignment" && reference.file) admit(band, reference.file.path);
    }
    admitDrafts(band);
  }

  /* 2. A conversation no task claims joins its nearest claimed ancestor's
        band; a remaining lineage root derives a band of its own. */
  const rootOf = (path: string): string => {
    let current = path;
    const seen = new Set<string>([current]);
    while (!claimed.has(current)) {
      const parent = nodeByPath.get(current)?.parent;
      if (!parent || !nodeByPath.has(parent) || seen.has(parent)) return current;
      seen.add(parent);
      current = parent;
    }
    return current;
  };
  const orderedNodes = [...nodeByPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of orderedNodes) {
    if (claimed.has(file.path)) continue;
    const root = rootOf(file.path);
    let owner = bandOfPath.get(root);
    if (!owner) {
      const rootFile = nodeByPath.get(root)!;
      const identity = conversationIdentity(rootFile);
      owner = makeBand({ id: `lineage:${identity}`, origin: "conversation", task: null, title: cleanTitle(rootFile.title, 80) || untitled, createdAt: "" });
      admit(owner, root);
      admitDrafts(owner);
    }
    admit(owner, file.path);
  }

  /* 3. Drafts no band holds: a global «+ Agent» is a new task in the making. */
  for (const id of drafts) {
    if (claimedDrafts.has(id)) continue;
    admitDraft(makeBand({ id: `draft:${id}`, origin: "draft", task: null, title: untitled, createdAt: "" }), id);
  }
  return bands;
}

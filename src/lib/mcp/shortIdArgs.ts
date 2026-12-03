import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { waitForStateLock } from "@/lib/state/lockWait";
import type { McpToolArgs, McpToolCallContext } from "./server";
import { resolveShortId } from "@/lib/shortIds";

export async function normalizeShortIdArgs(args: McpToolArgs, context: Pick<McpToolCallContext, "signal" | "deadlineAt"> = {}): Promise<McpToolArgs> {
  const fields = (["project", "expectedProject"] as const).flatMap(field => {
    const value = args[field];
    return typeof value === "string" && /^(repo|dir)-[a-f0-9]{7,31}$/i.test(value) ? [{ field, value }] : [];
  });
  if (!fields.length) return args;
  const { namedProjectDirectory, ProjectNameRefusal } = await import("@/lib/projects/nameResolution");
  const directory = await withViewerOperation("mcp.project-prefix", () => waitForStateLock("mcp.project-prefix", () => namedProjectDirectory(), {
    signal: context.signal,
    ...(context.deadlineAt === undefined ? {} : { waitMs: Math.max(0, context.deadlineAt - Date.now()) }),
  }));
  const candidates = [...directory.identities.keys()].filter(key => /^(repo|dir)-[a-f0-9]{32}$/i.test(key));
  let result = args;
  for (const { field, value } of fields) {
    const resolution = resolveShortId(candidates, value);
    if (resolution.kind !== "match") throw new ProjectNameRefusal(resolution.kind === "ambiguous"
      ? "ambiguous project key; pass more characters" : "unknown project key; read the projects again", {
      code: resolution.kind === "ambiguous" ? "ambiguous_project" : "unknown_project", field, retryable: false,
      ...(resolution.kind === "ambiguous" ? { candidates: resolution.candidates } : {}),
    });
    result = { ...result, [field]: field === "expectedProject" ? resolution.value : directory.canonical(resolution.value) };
  }
  return result;
}

/** An unknown task key: names the key and the field, never a task. */
export class TaskKeyRefusal extends Error {
  constructor(readonly details: { code: "unknown_task_key"; field: string; key: string; retryable: false }) {
    super(`unknown task key ${details.key}; read the tasks again`);
  }
}

type TaskKeyRow = { id: string; key?: string; createdAt: string; project: string };

/**
 * Task keys wherever a task id is accepted (docs/design/task-keys.md §5):
 * the top-level `taskId`, each of `taskIds`, `finishesTask` when it is a list,
 * and list_tasks `ids` (array or comma-separated). A key-shaped value that is
 * a real task id stays as it is; a key becomes its task's id; a value that is
 * neither refuses. Tasks are read only when some value is key-shaped. Each tool
 * then applies to the id exactly the checks it applies to any id.
 */
export async function normalizeTaskKeyArgs(tool: string, args: McpToolArgs,
  readTasks?: () => readonly TaskKeyRow[] | Promise<readonly TaskKeyRow[]>): Promise<McpToolArgs> {
  const { parseTaskKey, taskIdForKey } = await import("@/lib/tasks/taskKey");
  const lists: { field: string; values: unknown[]; joined: boolean }[] = [];
  if (Array.isArray(args.taskIds)) lists.push({ field: "taskIds", values: args.taskIds, joined: false });
  if (Array.isArray(args.finishesTask)) lists.push({ field: "finishesTask", values: args.finishesTask, joined: false });
  if (tool === "list_tasks" && Array.isArray(args.ids)) lists.push({ field: "ids", values: args.ids, joined: false });
  if (tool === "list_tasks" && typeof args.ids === "string") lists.push({ field: "ids", values: args.ids.split(","), joined: true });
  const keyShaped = (value: unknown) => parseTaskKey(value) !== null;
  if (!keyShaped(args.taskId) && !lists.some(list => list.values.some(keyShaped))) return args;
  const tasks = await (readTasks ?? (async () => (await import("@/lib/tasks/store")).loadTasksForList()))();
  const ids = new Set(tasks.map(task => task.id));
  const resolve = (field: string, value: unknown): unknown => {
    if (!keyShaped(value)) return value;
    const raw = (value as string).trim();
    if (ids.has(value as string) || ids.has(raw)) return value;
    const id = taskIdForKey(tasks, raw);
    if (!id) throw new TaskKeyRefusal({ code: "unknown_task_key", field, key: parseTaskKey(value)!, retryable: false });
    return id;
  };
  let result: McpToolArgs = args;
  if (keyShaped(args.taskId)) result = { ...result, taskId: resolve("taskId", args.taskId) };
  for (const list of lists) {
    const values = list.values.map(value => resolve(list.field, value));
    result = { ...result, [list.field]: list.joined ? values.join(",") : values };
  }
  return result;
}

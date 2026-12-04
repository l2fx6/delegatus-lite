/**
 * delegatus-lite: pipelines are removed. This module keeps the read surface
 * the rest of the app still calls, and every read answers "no pipelines".
 * Callers that only iterate pipelines keep working; dead branches behind
 * them are removed over time.
 */
import type { Pipeline } from "./types";
import type { BoardTask } from "@/lib/tasks/types";
import type { RegistryRecordIssue } from "@/lib/state/registryRecords";

export const PIPELINES_SCHEMA_VERSION = 5;

export type PipelineStartupOwnership = { id: string; attempts: Array<{ conversationId: string | null; state: string }> };

const NONE: readonly Pipeline[] = Object.freeze([]);

export function loadPipelines(): Pipeline[] { return []; }
export function loadPipelinesForList(): readonly Pipeline[] { return NONE; }
export async function loadPipelinesForListAsync(): Promise<readonly Pipeline[]> { return NONE; }
export function loadPipelinesForProjection(): Pipeline[] { return []; }
export function loadPipelinesForRetirement(): Pipeline[] { return []; }
export function loadArchivedPipelinesForList(): readonly Pipeline[] { return NONE; }
export async function loadArchivedPipelinesForListAsync(): Promise<readonly Pipeline[]> { return NONE; }
export function loadArchivedPipelinesForOwnership(_ids: readonly string[]): Pipeline[] { return []; }
export async function loadPipelineOwnershipForStartupAsync(_ids?: readonly string[], _conversationIds?: ReadonlySet<string>): Promise<PipelineStartupOwnership[]> { return []; }

export function findPipelineRecord(_pipelineId: string): Pipeline | null { return null; }
export function pipelineDeliveryLookup(_query: { requestKey: string } | { repository: string; branch: string; active?: boolean }): Pipeline | null { return null; }
export function isStoredPipeline(_value: unknown): _value is Pipeline { return false; }
export function pipelineRequiresNewerReader(_id: string): boolean { return false; }
export function pipelineRevision(pipeline: Pipeline): string { return `${pipeline.id}:${pipeline.createdAt}`; }

export function pipelineRegistryHealth(): RegistryRecordIssue[] { return []; }
export async function pipelineRegistryHealthAsync(): Promise<RegistryRecordIssue[]> { return []; }

/** No pipeline database exists; callers fall back to the (empty) in-memory list. */
export function pipelineSelectionSource(): { filename: string; read: (id: string) => Pipeline | undefined } | null {
  return null;
}

export function pipelineRecordReader(_pipelineId: string) {
  return { version: (): string | null => null, read: (): Pipeline | undefined => undefined };
}

export function pipelineTaskLinkError(
  _pipeline: Pick<Pipeline, "project">,
  _taskIds: readonly string[],
  _tasks: readonly BoardTask[],
  _options: { allowMissing?: boolean } = {},
): string | null {
  return "pipelines are not available in delegatus-lite";
}

/** No pipeline collection exists, so a mutation sees an empty list and persisting is a no-op. */
export async function withPipelineMutation<T>(
  mutate: (pipelines: Pipeline[], persist: {
    (): Promise<void>;
    (records: readonly Pipeline[]): Promise<void>;
  }) => Promise<T> | T,
  _observeHold?: (heldMs: number) => void,
): Promise<T> {
  const persist = (async () => {}) as { (): Promise<void>; (records: readonly Pipeline[]): Promise<void> };
  return mutate([], persist);
}

/** Startup has no pipeline evidence to admit. */
export async function withPipelineStartupAdmission<T>(
  admit: (available: boolean, refusal?: unknown) => Promise<T>,
  _phase = "startup evidence",
  _observeHold?: (heldMs: number) => void,
  _compact = false,
  _options: { signal?: AbortSignal; waitMs?: number } = {},
): Promise<T> {
  return admit(true);
}

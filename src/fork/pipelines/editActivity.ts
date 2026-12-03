"use client";

import { useEffect, useSyncExternalStore } from "react";

const edits = new Map<symbol, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function announce() { for (const listener of listeners) listener(); }

/** A write owns its barrier until it settles, even if its editor closes. */
export function beginPipelineEdit(pipelineId: string): () => void {
  const key = Symbol();
  edits.set(key, pipelineId);
  announce();
  return () => { if (edits.delete(key)) announce(); };
}

/** Configuration edits join prompt drafts in the Start barrier. Each mounted
 * editor owns its registration, so closing it cannot clear another editor. */
export function useEditActivity(pipelineId: string, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return beginPipelineEdit(pipelineId);
  }, [pipelineId, active]);
}

export function usePipelineEditActivity(pipelineId: string): boolean {
  return useSyncExternalStore(subscribe, () => [...edits.values()].includes(pipelineId), () => false);
}

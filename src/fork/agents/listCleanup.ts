import type { OpenReader } from "@/components/kanban/readerMemory";
import type { FileEntry } from "@/lib/types";

/**
 * Fork F18: agent list cleanup.
 *
 * Two features:
 * 1. "Close finished" — closes readers whose conversations are inactive and
 *    whose owning task is done.
 * 2. Auto-expiry — filters out readers that have been inactive for 24+ hours
 *    when their owning task is done.
 */

const EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface CleanupContext {
  /** Look up a FileEntry by its reader key. */
  fileOf: (key: string) => FileEntry | undefined;
  /** Whether the reader's owning task is in status "done". */
  taskDone: (key: string) => boolean;
}

/** True when the conversation is no longer actively running. */
function isInactive(file: FileEntry): boolean {
  return file.proc !== "running" && file.activity !== "live" && file.activity !== "recent";
}

/**
 * Return the keys of readers eligible for "Close finished": inactive
 * conversations whose owning task is done.
 */
export function finishedReaderKeys(readers: readonly OpenReader[], ctx: CleanupContext): string[] {
  return readers
    .filter(({ key }) => {
      const file = ctx.fileOf(key);
      if (!file) return true; // gone from catalog — closeable
      return isInactive(file) && ctx.taskDone(key);
    })
    .map(({ key }) => key);
}

/**
 * Filter out expired readers: those inactive for 24+ hours with a done task.
 * Returns a new array only when something was removed.
 */
export function withoutExpired(readers: readonly OpenReader[], ctx: CleanupContext, now: number): OpenReader[] {
  const next = readers.filter(({ key }) => {
    const file = ctx.fileOf(key);
    if (!file) return true; // keep unknown — don't silently drop
    if (!ctx.taskDone(key)) return true; // task not done — keep
    if (!isInactive(file)) return true; // still working — keep
    const age = now - file.mtime * 1000;
    return age < EXPIRY_MS;
  });
  return next.length === readers.length ? (readers as OpenReader[]) : next;
}

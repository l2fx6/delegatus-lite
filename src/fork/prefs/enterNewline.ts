"use client";

import { useSyncExternalStore } from "react";

/* Device-local, like src/lib/audio/prefs.ts: nothing goes to the server. On, Enter inserts a
   new line in a composer and only Cmd/Ctrl+Enter sends. Off (the default), Enter sends. */
export const ENTER_NEWLINE_KEY = "llvForkEnterNewline";

let storageOverride: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null | undefined;
let cache: boolean | null = null;
const listeners = new Set<() => void>();

/** Tests only: `null` simulates unavailable storage, `undefined` restores the browser's own. */
export function configureEnterNewlineStorage(storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null | undefined): void {
  storageOverride = storage;
  cache = null;
  emit();
}

function storage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (storageOverride !== undefined) return storageOverride;
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function read(): boolean {
  try {
    return storage()?.getItem(ENTER_NEWLINE_KEY) === "1";
  } catch {
    return false;
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function enterInsertsNewline(): boolean {
  cache ??= read();
  return cache;
}

export function setEnterInsertsNewline(on: boolean): void {
  cache = on;
  try {
    if (on) storage()?.setItem(ENTER_NEWLINE_KEY, "1");
    else storage()?.removeItem(ENTER_NEWLINE_KEY);
  } catch {
    /* private mode / disabled storage: the choice lasts until reload */
  }
  emit();
}

function subscribe(listener: () => void): () => void {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== ENTER_NEWLINE_KEY) return;
  cache = null;
  emit();
}

export function useEnterInsertsNewline(): boolean {
  return useSyncExternalStore(subscribe, enterInsertsNewline, () => false);
}

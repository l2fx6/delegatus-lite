import { useSyncExternalStore } from "react";

/**
 * A list that fork modules add themselves to. The core place that shows the
 * list knows no module by name, so a module that is not there leaves nothing
 * behind: no import, no empty slot, no branch to remove.
 */
export interface Registry<T> {
  /** Adds the item, replacing one the same key names; returns the remover. */
  add(item: T): () => void;
  list(): readonly T[];
  subscribe(listener: () => void): () => void;
}

export function createRegistry<T>(same: (a: T, b: T) => boolean = (a, b) => a === b): Registry<T> {
  let items: readonly T[] = [];
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of [...listeners]) listener(); };
  return {
    add(item) {
      items = [...items.filter((other) => !same(other, item)), item];
      emit();
      return () => {
        if (!items.includes(item)) return;
        items = items.filter((other) => other !== item);
        emit();
      };
    },
    list: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The registry's items now, and again whenever one is added or removed. */
export function useRegistered<T>(registry: Registry<T>): readonly T[] {
  return useSyncExternalStore(registry.subscribe, registry.list, registry.list);
}

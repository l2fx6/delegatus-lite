import { MeasuredCache } from "../cacheTelemetry";

/**
 * Module-level caches must survive Next.js dev hot-reload, so they hang off
 * `globalThis`. Every scanner module gets its named Map through this helper.
 *
 * Invalidation conventions (same as the Python prototype):
 *  - size-keyed: value stored as [size, payload]; recompute when size differs;
 *  - mtime-keyed: for small JSON sidecar files;
 *  - append-only: needle scans remember how many bytes of each file were
 *    already searched and only scan the appended suffix.
 */
const store = globalThis as unknown as {
  __llvCaches?: Record<string, Map<string, unknown>>;
};

/** Disposable transcript metadata, never catalog membership. FIFO keeps
 * mutation O(1); an evicted identity is derived again from the bounded head. */
class BoundedMetadataCache<V> extends MeasuredCache<string, V> {
  override set(key: string, value: V): this {
    super.set(key, value);
    if (this.size > 2048) this.delete(this.keys().next().value!);
    return this;
  }
}
const boundedMetadata = new Set([
  "meta-transcript-v7", "project-overlay-v2", "title-v5",
  "claude-cwd-v3", "session-started-at-v1", "codex-native-session-meta-v1",
]);

/** The first owner may supply an incremental estimator for its named cache. */
export function globalCache<V>(name: string, measure?: (value: V, key: string) => number): Map<string, V> {
  store.__llvCaches ??= {};
  if (boundedMetadata.has(name)) {
    const old = store.__llvCaches[name];
    if (!(old instanceof BoundedMetadataCache)) {
      const bounded = new BoundedMetadataCache(name, "scanner/caches", measure);
      if (old) { for (const [key, value] of old) bounded.set(key, value as V); old.clear(); }
      store.__llvCaches[name] = bounded;
    }
  } else store.__llvCaches[name] ??= new MeasuredCache(name, "scanner/caches", measure);
  return store.__llvCaches[name] as Map<string, V>;
}

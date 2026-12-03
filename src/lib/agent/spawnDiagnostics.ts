import type { AgentRegistry } from "@/lib/agent/registry";

/*
 * Spawn diagnostics. The stricter, scrubbed mode existed for external relay
 * owner turns, which lite does not have, so every diagnostic goes straight to
 * the console. The request-scoping helpers keep their shape for callers.
 */

/** A request id selects stricter diagnostics only; it grants no authority. */
export function withSpawnDiagnostics<T>(_clientAttemptId: unknown, work: () => T): T {
  return work();
}

export function bindSpawnDiagnostics<T>(work: () => T): () => T {
  return work;
}

export function spawnDiagnosticError(...args: unknown[]): void {
  console.error(...args);
}

/** Recovery has no originating request context. */
export function spawnDiagnosticErrorFor(_clientAttemptId: unknown, ...args: unknown[]): void {
  spawnDiagnosticError(...args);
}

/** A background controller has no request scope. */
export function spawnDiagnosticErrorForRegistry(
  _registry: (Pick<AgentRegistry, "readOnlySnapshot"> & Partial<Pick<AgentRegistry, "diagnosticSpawnAttempt">>) | null,
  ...args: unknown[]
): void {
  spawnDiagnosticError(...args);
}

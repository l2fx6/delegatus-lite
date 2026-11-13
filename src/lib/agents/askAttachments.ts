import type { AskAttachmentRecord, AskLevel } from "./asks";

/**
 * The seam where an Ask run gets the agent's knowledge snapshot and memory
 * scope before it launches (docs/design/agents-entity.md §4.2, §6.2, §6.5).
 *
 * Neither exists yet: the knowledge shelf is lane 1c and agent memory lane
 * 1f. Until each lane installs its hook, nothing is attached and the ask's
 * record says so (`state: "absent"`) rather than claiming a snapshot or a
 * scope it does not have. When a hook is installed, the ask calls it with the
 * run's own folder before the engine starts, and records what it returned:
 *
 * - `knowledgeSnapshot`: copy the shelf's current versions into
 *   `runDirectory` (outside any project checkout) and answer the versions it
 *   copied, so the run's answer can be traced to them (§3.4, §4.3).
 * - `memoryScope`: answer the learned-rules scope the run reads and writes,
 *   `project:<agent id>` (§6.5).
 *
 * A hook that throws fails the ask with a named reason; the run never starts
 * without what its agent was meant to know.
 */

export interface AskRunContext {
  agentId: string;
  runId: string;
  /** The run's own folder under the agent home, already created. */
  runDirectory: string;
  level: AskLevel;
  definitionRevision: number;
}

export interface AskRunAttachments {
  knowledgeSnapshot?(context: AskRunContext): Promise<Record<string, unknown>> | Record<string, unknown>;
  memoryScope?(context: AskRunContext): Promise<Record<string, unknown>> | Record<string, unknown>;
}

const host = globalThis as typeof globalThis & { __llvAskRunAttachments?: AskRunAttachments };

/** Install the hooks a lane provides; answers the function that removes them again. */
export function installAskRunAttachments(hooks: AskRunAttachments): () => void {
  const previous = host.__llvAskRunAttachments;
  host.__llvAskRunAttachments = { ...previous, ...hooks };
  return () => { host.__llvAskRunAttachments = previous; };
}

export function installedAskRunAttachments(): AskRunAttachments {
  return host.__llvAskRunAttachments ?? {};
}

export class AskAttachmentError extends Error {
  constructor(readonly code: "agent_knowledge_unavailable" | "agent_memory_unavailable", cause: unknown) {
    super(code === "agent_knowledge_unavailable" ? "the agent's knowledge snapshot could not be prepared" : "the agent's memory scope could not be prepared", { cause });
    this.name = "AskAttachmentError";
  }
}

/** Run the installed hooks for one ask; what each attached, or "absent". */
export async function attachAskRun(context: AskRunContext, hooks: AskRunAttachments = installedAskRunAttachments()): Promise<{ knowledge: AskAttachmentRecord; memory: AskAttachmentRecord }> {
  const run = async (hook: AskRunAttachments[keyof AskRunAttachments], code: AskAttachmentError["code"]): Promise<AskAttachmentRecord> => {
    if (!hook) return { state: "absent", value: null };
    try { return { state: "attached", value: structuredClone(await hook(context)) }; }
    catch (error) { throw new AskAttachmentError(code, error); }
  };
  return {
    knowledge: await run(hooks.knowledgeSnapshot, "agent_knowledge_unavailable"),
    memory: await run(hooks.memoryScope, "agent_memory_unavailable"),
  };
}

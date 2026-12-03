import type { McpToolName } from "./server";

/**
 * Which tool schemas `tools/list` shows a stage agent. This is context
 * optimisation, never permission: the B+ policy in `./toolAllowlist` still
 * makes every tool callable in every session, and a `tools/call` for a tool
 * that is not listed here runs exactly as it would for the orchestrator. The
 * listing only omits schemas the role does not use, so they stop costing
 * context on every stage session.
 *
 * Roles absent from {@link ROLE_TOOLS} (the orchestrator, the deployer, the
 * board maintainer, the curator, the issue reporter, a conversation with no
 * recorded role, a role this table has never heard of) see the full catalog:
 * their own work is spread over tools this table must not guess at, and
 * "unknown" must stay backwards compatible.
 */

/** Every stage reads its task, looks for earlier answers and leaves lessons. */
const COMMON: readonly McpToolName[] = [
  "stage_report",
  "get_task",
  "leave_lesson",
  "search_memory",
  "search_transcripts",
  "conversation_messages",
];

const BUILDER: readonly McpToolName[] = [
  ...COMMON,
  "update_task",
  "recorded_check",
  "get_pipeline",
  "list_tasks",
  "get_conversation",
  "publish_prototype_review",
  "read_prototype_review",
];

const ROLE_TOOLS: Readonly<Record<string, readonly McpToolName[]>> = {
  builder: BUILDER,
  cleaner: BUILDER,
  architect: [...COMMON, "update_task", "get_pipeline", "list_tasks", "get_conversation"],
  reviewer: COMMON,
  verifier: COMMON,
  "visual-critic": [...COMMON, "get_pipeline", "read_prototype_review"],
  "prod-auditor": [...COMMON, "get_pipeline", "board_snapshot", "deployment_status", "agent_activity", "lifecycle_events"],
  merger: [...COMMON, "get_pipeline", "pipeline_checks"],
};

/** The tools to list for a conversation's recorded role, or `undefined` for
    the full catalog. */
export function mcpToolsVisibleToRole(role: string | null | undefined): readonly McpToolName[] | undefined {
  if (typeof role !== "string" || !Object.hasOwn(ROLE_TOOLS, role)) return undefined;
  return ROLE_TOOLS[role];
}

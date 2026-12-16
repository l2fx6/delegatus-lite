import { captureProcessIdentity, processIdentityProvenDead, type ProcessIdentity } from "@/lib/processIdentity";
import { trackMcpClaim, installMcpLifecycle, logMcpLifecycle, drainMcpClaims } from "../../../bin/mcp-lifecycle.mjs";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { assertStateStartupMutation, mayRunStateStartupMutation } from "@/lib/stateOwnership";
import { blockingWaitRole } from "@/lib/blockingWaits";
import { shortIdsInAnswer, shortenHashesInText } from "@/lib/shortIds";
import { normalizeShortIdArgs, normalizeTaskKeyArgs } from "./shortIdArgs";
import { withMcpPageCursors, bindMcpPageCursorResult, mcpPageCursorCaller, MCP_PAGE_CURSOR_TOOLS, MCP_PAGE_CURSOR_DESCRIPTION } from "./pageCursors";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { runWithNativeCallProof } from "@/lib/attention/nativeCallProof";
import { nativeAdmissionMessage, type NativeCallerRefusal } from "@/lib/attention/nativeCaller";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase } from "bun:sqlite";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { prototypePublishSchema } from "@/lib/prototypeReview/input";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "./inputLimits";

import { FOCUS_TARGET_SHAPES } from "@/lib/attention/targets";
import { statePath } from "@/lib/configDir";
import { openCurrentDatabase } from "@/lib/state/currentDatabase";
import { stateDatabaseBusy, stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { DeadlineExceededError, deadlineSignal } from "@/lib/deadline";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";
import { operatorLocale } from "@/lib/operator/settings";
import { MEMORY_KINDS } from "@/lib/memory/kinds";
import { procBackend } from "@/lib/proc";
import { parseMessageOrigin, type MessageOrigin } from "@/lib/runtime/messageOrigin";
import { lessonTextLength, RULE_MAX_CHARS, RULE_MIN_CHARS, WHY_MAX_CHARS, PROBLEM_MAX_CHARS, PROBLEM_EVIDENCE_MAX_CHARS } from "@/lib/memory/roleTypes";
import { ROLE_IDS, type RoleId } from "@/lib/roles/types";
import { SELECTED_TAIL_MAX_LINES } from "@/lib/selection/limits";
import { renderTaskColorRule } from "@/lib/tasks/colorRule";
import { renderTaskPriorityRule } from "@/lib/tasks/priority";
import { TASK_STEPS_LIMIT } from "@/lib/tasks/steps";
import { TASK_SUMMARY_HEADLINE_LIMIT, TASK_SUMMARY_TEXT_LIMIT, TASK_SUMMARY_LEFT_LIMIT, TASK_COLORS, TASK_HOLD_KINDS, TASK_PRIORITIES } from "@/lib/tasks/types";
import {
  MAX_SCOPE_PATHS, MAX_SNAPSHOT_CHARS_PER_CONVERSATION, MAX_SNAPSHOT_LAST_MESSAGES, MAX_SNAPSHOT_STRING_LENGTH,
  MIN_SNAPSHOT_STRING_LENGTH, VIEW_RESOLUTIONS, VIEW_SCOPE_KINDS,
} from "@/lib/view/types";

import { runWithMcpCallerResolution, runAsMcpHttpCaller, type McpHttpCaller } from "./callerContext";
import type { McpToolPolicy } from "./toolAllowlist";
import { MCP_TOOL_CATALOG_CAPABILITY } from "./toolCatalog";

export const MCP_SERVER_NAME = "viewer";

export const MCP_TOOL_NAMES = [
  "grant_agent_browser_access",
  "spawn_agent",
  "send_message",
  "message_receipt",
  "create_task",
  "update_task",
  "leave_lesson",
  "curate_rules",
  "list_conversations",
  "search_memory",
  "backfill_worktree_projects",
  "get_conversation",
  "conversation_deliverability",
  "conversation_messages",
  "deploy_exact_sha",
  "board_snapshot",
  "conversation_action",
  "operator_snapshot",
  "list_tasks",
  "get_task",
  "deployment_status",
  "resources",
  "conversation_migration",
  "agent_fleet",
  "agent_activity",
  "lifecycle_events",
  "request_attention",
  "publish_prototype_review",
  "read_prototype_review",
  "dismiss_attention",
  "bridge_report",
  "bridge_directive",
  "get_orchestrator",
  "create_orchestrator",
  "send_message_to_orchestrator",
  "ask_orchestrator_in_parallel",
  "rotate_orchestrator",
  "seat_tick_settings",
  "account_project_binding",
  "role_presets",
  "auto_updates",
  "account_limits",
  "list_agents",
  "get_agent",
  "ask_agent",
  "feed_agent",
] as const;

export type McpToolName = typeof MCP_TOOL_NAMES[number];
type ReceiptRetention = "bounded" | "durable";

export const MUTATING_MCP_TOOL_NAMES = new Set<McpToolName>([
  "grant_agent_browser_access",
  "backfill_worktree_projects",
  "spawn_agent",
  "send_message",
  "create_task",
  "update_task",
  /* Appends the calling attempt's lessons to role memory. A replayed
     clientRequestId must answer with the rules the first call left rather than
     leave them a second time. */
  "leave_lesson",
  "curate_rules",
  "deploy_exact_sha",
  "conversation_action",
  "conversation_migration",
  /* Digest polls advance a durable relay cursor, so their receipts must
     survive the MCP process: a replayed clientRequestId has to return the same
     relay rather than skip past events the caller never saw. */
  "lifecycle_events",
  /* Reads liveness, but appends the stalls and exits it finds to the same
     durable journal — for exactly the reason `lifecycle_events` is here, so it
     is classified the same way rather than looking read-only by name. */
  "agent_activity",
  "request_attention",
  "publish_prototype_review",
  /* Clears a needs-you flag the operator is shown, durably and attributed. A
     replayed clientRequestId must answer with the first result rather than
     clear again something that asked anew since. */
  "dismiss_attention",
  /* Appends to the durable bridge log, so a replayed clientRequestId must return
     the original receipt rather than append the report a second time. */
  "bridge_report",
  /* Delivers an instruction to the manager. Its own derived id is what makes a
     retry idempotent, and the receipt must outlive the MCP process for that. */
  "bridge_directive",
  /* Designation, delivery and rotation are durable side effects: a replayed
     clientRequestId must return the original receipt, never designate, spawn
     or deliver a second time. get_orchestrator is a read and stays bounded. */
  "create_orchestrator",
  "send_message_to_orchestrator",
  /* Starts the seat's parallel self (docs/design/ghost-seat.md §5): a fork, a
     host and a delivery. A replayed clientRequestId resumes the same record. */
  "ask_orchestrator_in_parallel",
  "rotate_orchestrator",
  /* Writes a project's durable tick settings when it carries a change (#1275).
     A pure read of the same tool changes nothing, but the receipt has to
     outlive this process either way: a replayed clientRequestId must answer
     with what the first call recorded. */
  "seat_tick_settings",
  /* Writes the durable account↔project bindings when it carries a change
     (#1279), and the record it answers with outlives this process either way:
     a replayed clientRequestId must answer with what the first call recorded. */
  "account_project_binding",
  /* Writes the durable role mapping and appends its audit line when it carries
     `overrides` (#2019); a read of the same tool changes nothing, but the
     receipt has to outlive this process either way: a replayed clientRequestId
     must answer with what the first call recorded rather than write again. */
  "role_presets",
  /* Switches automatic updates when it carries `enabled`, recorded with its
     writer in the Update dialog's history; a read changes nothing, but a
     replayed clientRequestId must answer with what the first call recorded
     rather than switch and record a second time. */
  "auto_updates",
  /* Starts an agent's Ask run, or queues it. The Viewer keys the ask by its
     caller and clientRequestId, so a replay answers the same run. */
  "ask_agent",
  /* Adds a source or a version to an agent's knowledge shelf. The Viewer's
     store keys an addition by its caller and clientRequestId, so a replay
     answers the version the first call added and never adds a second. */
  "feed_agent",
]);

/** Reads whose private request data is never receipted. None remain since the relay tools were removed. */
export const RECEIPT_FREE_READ_TOOLS = new Set<McpToolName>([]);

/** Explicit allowlist: read-like tools with durable effects still need keys. */
export const OPTIONAL_READ_KEY_TOOLS = new Set<McpToolName>([
  "read_prototype_review",
  "message_receipt", "list_conversations", "get_conversation",
  "conversation_deliverability", "conversation_messages", "board_snapshot",
  "list_tasks", "get_task",
  "deployment_status", "resources", "get_orchestrator", "account_limits", "agent_fleet",
  "list_agents", "get_agent",
]);

export const isMutatingMcpTool = (tool: McpToolName): boolean => MUTATING_MCP_TOOL_NAMES.has(tool);


/**
 * Calls whose binding is idempotent over its own durable state, so a claim the
 * previous process never settled is RECONCILED by re-running the binding
 * rather than answered `call_interrupted` forever (#873 review, finding 3).
 *
 * `request_attention` qualifies because the operation's identity is written on
 * the attention record itself before anything can navigate: the re-run adopts
 * that record — one record, one navigation — waits out the same handoff, and
 * finally settles the durable receipt, so the retry that used to be a
 * permanent dead end becomes the deterministic answer to what actually
 * happened. The digest check above still refuses a same-id call with
 * different arguments.
 *
 * Archive and unarchive qualify at the action level: board hidden placement is
 * content-idempotent, so a retry after the board write converges without
 * another revision. Other conversation actions still require live runtime
 * ownership and remain outside interrupted recovery.
 */
const INTERRUPTED_RECOVERABLE_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  // Deployment admission persists the key before starting work. A lost control
  // reply can therefore be reconciled through that same admission key.
  "deploy_exact_sha",
  "request_attention",
  /* The Viewer keys a publication by its caller and clientRequestId and checks
     the payload's digest under its publication lock, so a re-dispatch either
     publishes the round the stopped process never wrote or answers with the
     one it did, whose copies no longer need the source files. A changed
     payload under the same key is refused by the digest check above. */
  "publish_prototype_review",
  /* The Viewer's ask store keys an ask by its caller and clientRequestId and
     checks the request's digest in the same transaction, so a re-dispatch
     admits the ask once or answers the run the first dispatch made. */
  "ask_agent",
  /* The knowledge store remembers an addition by its caller and
     clientRequestId in the same transaction that writes it, so a re-dispatch
     adds once or answers the version the first dispatch added. */
  "feed_agent",
]);

function interruptedCallIsRecoverable(toolName: McpToolName, args: McpToolArgs): boolean {
  if (INTERRUPTED_RECOVERABLE_TOOLS.has(toolName)) return true;
  if (toolName !== "conversation_action") return false;
  return args.action === "archive" || args.action === "unarchive";
}

export type McpToolArgs = Record<string, unknown> & { clientRequestId?: unknown };
export type McpToolPayload = Record<string, unknown>;
export interface McpToolCallContext {
  /** Trusted read projection; never accepted from serialized tool arguments. */
  redactText?: (text: string) => string;
  signal?: AbortSignal;
  deadlineAt?: number;
  /** An earlier attempt of this logical deploy may have reached admission. */
  priorAttemptUncertain?: boolean;
  /** Numeric transport subphases, supplied by the service, never tool arguments. */
  recordTiming?: (phase: "http", milliseconds: number) => void;
  /** #1490: the durable binding this call's dispatch must use. Present only on
      a recoverable mutation's single dispatch; the binding reads its downstream
      idempotency key from here rather than deriving one of its own. */
  binding?: McpRequestBinding;
  /** Revalidate this invocation's native generation at the transport boundary. */
  assertCaller?: () => void;
  /** Trusted authorization of full result identities, before display compaction. */
  assertResult?: (result: McpToolResult) => void;
  /** Persist a newly created orchestrator recipient before its first send. */
  bindCreatedTarget?: (identity: string) => Promise<void>;
  /** #1490: written by the transport the moment the request may be on the
      wire. A failure raised while this still says `false` happened before any
      dispatch, which is the only way an error without an id proves that the
      server did nothing. */
  dispatch?: McpDispatchTracker;
  /** #1629: the native work identity this request arrived with, read off the
      protocol envelope rather than the arguments. See {@link McpNativeWork}. */
  nativeWork?: McpNativeWork | null;
}

/**
 * What native Codex says about the work that made this call (#1629).
 *
 * Installed 0.154.0 puts its backing turn identity on the JSON-RPC request
 * itself — `params._meta["x-codex-turn-metadata"]` — and repeats the thread on
 * `params._meta.threadId`. The evidence and its limits are recorded in
 * `docs/design/native-voice-work-identity.md`: eighteen real calls across three
 * isolated fixture runs, with a forged-argument case proving that the same names
 * placed in `arguments` never reach this object.
 *
 * THIS IS TRANSPORT PROVENANCE. It cannot widen what a caller
 * may do; it only lets a reader tell one of that caller's turns from another,
 * which is what the voice ledger needs and what conversation identity alone
 * could never supply. A caller that presents none is not refused — it simply
 * cannot have an implicit voice card resolved for it.
 */
export interface McpNativeWork {
  threadId: string;
  turnId: string;
  /** `turn_trigger`: `"realtime"` for a turn native started from a call. */
  turnTrigger: string | null;
  /** The tool-call occurrence within that turn. */
  callId: string | null;
  /** The provider output item this call came from. */
  itemId: string | null;
}

function metaString(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

function metaObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Read the native work identity off one request's `_meta`, or answer null.
 *
 * Strict on purpose. A turn metadata object whose `thread_id` disagrees with the
 * envelope's own `threadId` describes something this reader has no model for, so
 * it yields nothing rather than picking one — an inconsistent claim is weaker
 * evidence than no claim, not stronger.
 */
export function nativeWorkFromRequestMeta(meta: unknown): McpNativeWork | null {
  const envelope = metaObject(meta);
  if (!envelope) return null;
  const turn = metaObject(envelope["x-codex-turn-metadata"]);
  const turnId = metaString(turn, "turn_id");
  const threadId = metaString(envelope, "threadId") ?? metaString(turn, "thread_id");
  if (!turnId || !threadId) return null;
  const turnThreadId = metaString(turn, "thread_id");
  if (turnThreadId && turnThreadId !== threadId) return null;
  return {
    threadId,
    turnId,
    turnTrigger: metaString(turn, "turn_trigger"),
    callId: metaString(envelope, "callId"),
    itemId: metaString(envelope, "itemId"),
  };
}

export interface McpDispatchTracker {
  attempted: boolean;
}
export type McpToolBinding = ((args: McpToolArgs, context?: McpToolCallContext) => Promise<McpToolPayload>) & {
  /** Caller-dependent checks before receipt reads, claims or in-process joins. Must not mutate state. */
  authorizeReceipt?: (args: McpToolArgs) => void | Promise<void>;
  /** Fresh admission checks, after authority and existing-receipt lookup,
      before any claim. Mutable names must not conceal a recorded result. */
  prepareAdmission?: (args: McpToolArgs) => void | Promise<void>;
  /** Who the receipt belongs to, as the Viewer decides it for this call (the
      caller and the target it is allowed to reach). Asked before every receipt
      read, claim or in-process join, and part of the receipt's key, so one
      caller's clientRequestId never answers another's. A refusal burns nothing.
      Must not mutate state. */
  receiptScope?: (args: McpToolArgs, context?: McpToolCallContext) => Promise<string | null>;
  /** Resolve guarded references to their retained full identity before hashing a receipt. */
  canonicalizeReceiptArgs?: (args: McpToolArgs) => McpToolArgs;
};
export type McpToolBindings = Record<McpToolName, McpToolBinding>;

export interface McpBoundedNumericArg {
  path: readonly string[];
  min: number;
  max: number;
  fallback: number;
  role?: RoleId;
}

/**
 * Agent-facing numeric bounds whose nearest-valid interpretation is harmless.
 *
 * Deliberately absent: operator_snapshot.caller.pid (process identity),
 * conversation_migration.expectedRevision (concurrency identity), and
 * bridge_directive.utterance/ref (durable delivery identity). Those values keep
 * exact validation at the protocol boundary.
 */
export const MCP_BOUNDED_NUMERIC_ARGS: Partial<Record<McpToolName, readonly McpBoundedNumericArg[]>> = {
  spawn_agent: [
    { path: ["roleParams", "parallelN"], min: 1, max: 8, fallback: 1, role: "reviewer" },
  ],
  list_conversations: [
    { path: ["limit"], min: 1, max: 100, fallback: 50 },
  ],
  search_memory: [
    { path: ["limit"], min: 1, max: 20, fallback: 10 },
  ],
  get_conversation: [
    { path: ["maxRecords"], min: 1, max: 500, fallback: 100 },
    { path: ["maxChars"], min: 1, max: 16_000, fallback: 4_000 },
    { path: ["tailLines"], min: 1, max: SELECTED_TAIL_MAX_LINES, fallback: 1 },
  ],
  conversation_messages: [
    { path: ["limit"], min: 1, max: 200, fallback: 20 },
    { path: ["maxChars"], min: 1, max: 16_000, fallback: 4_000 },
  ],
  board_snapshot: [
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  operator_snapshot: [
    { path: ["text", "lastMessages"], min: 1, max: MAX_SNAPSHOT_LAST_MESSAGES, fallback: 6 },
    { path: ["text", "maxCharsPerConversation"], min: 1, max: MAX_SNAPSHOT_CHARS_PER_CONVERSATION, fallback: 3_000 },
  ],
  list_tasks: [
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  deployment_status: [
    { path: ["limit"], min: 1, max: 100, fallback: 25 },
  ],
  agent_fleet: [{ path: ["limit"], min: 1, max: 200, fallback: 50 }],
  agent_activity: [
    { path: ["stallAfterMs"], min: 1_000, max: 6 * 60 * 60_000, fallback: DEFAULT_STALL_AFTER_MS },
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  lifecycle_events: [
    { path: ["afterSeq"], min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 },
    { path: ["limit"], min: 1, max: 200, fallback: 50 },
    { path: ["maxItems"], min: 1, max: 25, fallback: 10 },
  ],
};

function compareDecimalIntegerToBound(value: string, bound: number): number {
  const unsigned = value.replace(/^[+-]/, "").replace(/^0+/, "") || "0";
  const negative = value.startsWith("-") && unsigned !== "0";
  const boundNegative = bound < 0;
  if (negative !== boundNegative) return negative ? -1 : 1;
  const boundUnsigned = String(Math.abs(bound));
  const magnitude = unsigned.length === boundUnsigned.length
    ? unsigned === boundUnsigned ? 0 : unsigned < boundUnsigned ? -1 : 1
    : unsigned.length < boundUnsigned.length ? -1 : 1;
  return negative ? -magnitude : magnitude;
}

function boundedNumericValue(value: unknown, spec: McpBoundedNumericArg): number {
  if (typeof value === "number" && Number.isInteger(value)) {
    return Math.max(spec.min, Math.min(spec.max, value));
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    const integer = value.trim();
    if (compareDecimalIntegerToBound(integer, spec.min) < 0) return spec.min;
    if (compareDecimalIntegerToBound(integer, spec.max) > 0) return spec.max;
    return Number(integer);
  }
  if (typeof value === "string"
    && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    const numeric = Number(value.trim());
    if (numeric === Number.POSITIVE_INFINITY) return spec.max;
    if (numeric === Number.NEGATIVE_INFINITY) return spec.min;
    if (Number.isInteger(numeric)) return Math.max(spec.min, Math.min(spec.max, numeric));
  }
  return Math.max(spec.min, Math.min(spec.max, spec.fallback));
}

function valueAtPath(args: McpToolArgs, pathParts: readonly string[]): unknown {
  let value: unknown = args;
  for (const part of pathParts) {
    if (!isRecord(value)) return undefined;
    value = value[part];
  }
  return value;
}

function setValueAtPath(args: McpToolArgs, pathParts: readonly string[], value: number): void {
  let target: Record<string, unknown> = args;
  for (const part of pathParts.slice(0, -1)) {
    const nested = isRecord(target[part]) ? { ...target[part] } : {};
    target[part] = nested;
    target = nested;
  }
  target[pathParts.at(-1)!] = value;
}

export function normalizeBoundedMcpNumerics(
  toolName: McpToolName,
  args: McpToolArgs,
): { args: McpToolArgs; clamped?: Record<string, number> } {
  const specs = MCP_BOUNDED_NUMERIC_ARGS[toolName];
  if (!specs?.length) return { args };
  const normalized = { ...args };
  const clamped: Record<string, number> = {};
  for (const spec of specs) {
    if (spec.role !== undefined && args.role !== spec.role) continue;
    const input = valueAtPath(args, spec.path);
    if (input === undefined) continue;
    const applied = boundedNumericValue(input, spec);
    setValueAtPath(normalized, spec.path, applied);
    if (typeof input !== "number" || !Object.is(input, applied)) {
      clamped[spec.path.join(".")] = applied;
    }
  }
  return Object.keys(clamped).length ? { args: normalized, clamped } : { args: normalized };
}

export type McpToolSuccess = McpToolPayload & {
  ok: true;
  toolName: McpToolName;
  clientRequestId: string | null;
  replayed: boolean;
};

export type McpToolFailure = {
  ok: false;
  toolName: string;
  clientRequestId: string | null;
  replayed: boolean;
  error: string;
  code: string;
  retryable: boolean;
  /** The continuation was unavailable; restart the page query without cursor. */
  cursorReset?: true;
  /** Structured evidence a binding attached to its refusal, so an agent gets the
      same payload an HTTP caller does instead of only the prose message. */
  details?: McpToolPayload;
};

/** Thrown by a binding that refuses with machine-readable evidence. */
export class McpToolRefusal extends Error {
  constructor(message: string, readonly details: McpToolPayload) {
    super(message);
    this.name = "McpToolRefusal";
  }
}

/**
 * A refusal that happened BEFORE the operation was admitted (#1766).
 *
 * The binding has proven that nothing was created, reserved or dispatched — a
 * store lock that was never taken is the case this exists for. Such a refusal
 * does not consume the `clientRequestId`: its claim is released instead of
 * settled, so repeating the SAME logical call under the SAME key runs the
 * operation again rather than replaying the refusal for ever. A refusal that
 * IS meant to be remembered stays an ordinary `McpToolRefusal`, answers
 * `retryable: false`, and keeps its receipt.
 */
export class McpUnadmittedRefusal extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload = {}) {
    super(message, {
      outcome: "not-executed",
      evidence: "not-admitted",
      nextAction: "retry-same-key",
      ...details,
    });
    this.name = "McpUnadmittedRefusal";
  }
}

/** Publication owns an idempotent Viewer operation that may outlive this wait.
    Keep its receipt open so the original key can recover the round. */
export class McpPrototypePublicationPendingError extends Error {}

/** The deploy request may already be admitted. Keep its original key open. */
export class McpDeploymentPendingError extends Error {}

export type McpToolResult = McpToolSuccess | McpToolFailure;

/**
 * Where one recoverable mutation's dispatch stands (#1490).
 *
 * `claimed` — the receipt row exists and NOTHING has been sent: the process
 * that owns it has not yet marked the dispatch. `dispatching` — the owner wrote
 * this marker before its one and only POST, so the server may hold the request
 * from this moment on and nothing can prove otherwise. `not-executed` — the
 * attempt was permanently closed while still `claimed`, so it can never be
 * dispatched: the one state that proves zero effect. `settled` — a result was
 * written. Rows written before this field existed carry null and are treated
 * as legacy: their fate is whatever downstream evidence says, never assumed.
 */
export type McpDispatchStage = "claimed" | "dispatching" | "not-executed" | "settled";

/** The server-resolved identity of who made a recoverable call. Never read
    from the arguments: the authority resolver decides it. */
export interface McpRequestCaller {
  kind: "root" | "worker" | "unidentified";
  conversationId: string | null;
  project: string | null;
  /** Server-derived predecessor seats that the current caller may recover. */
  predecessors?: string[];
  /** Refusal diagnostics only; unidentified callers never persist a binding. */
  admission?: NativeCallerRefusal;
  /** This call's approved generation; older receipts retain conversation ownership. */
  nativeProof?: string;
}

export interface McpRequestTarget {
  /** Canonical project of the target (the recipient's for a send, the
      launch directory's for a spawn), or null when it has none. */
  project: string | null;
  /** Canonical target identity: the alias-resolved conversation id or
      transcript path for a send, the resolved working directory for a spawn. */
  identity: string | null;
}

/** What a recoverable tool's binding contributes to the durable claim. */
export interface McpRequestBindingInput {
  caller: McpRequestCaller;
  target: McpRequestTarget;
  /** The EXACT idempotency key handed downstream (clientAttemptId for a
      spawn, clientMessageId for a send). Persisted so recovery reads the same
      key the dispatch used, never a recomputed one. */
  downstreamKey: string;
  /** Relay admission's server-derived text and author, captured before dispatch
      so recovery verifies the actual durable payload after rotation/restart. */
  sendPayload?: { text: string; origin: MessageOrigin };
  /** Sender outbox CAS fence carried only by a safe same-key retry. */
  seatMessageFence?: string;
}

/** The identity persisted with a recoverable mutation's claim, before its
    dispatch, so recovery under the original clientRequestId can be authorised
    and can find the downstream record without any caller-supplied fact. */
export interface McpRequestBinding extends McpRequestBindingInput {
  version: 1;
  toolName: McpToolName;
  clientRequestId: string;
  /** The process that holds the claim, so a `claimed` row whose owner is gone
      can be closed as never dispatched instead of waiting forever. */
  owner: ProcessIdentity;
  /** Local bindings use only process custody; this grants no caller authority. */
  localDispatch?: true;
  claimGeneration?: string;
  /** Original arguments beneath a seat retry's nonce-bound storage digest. */
  seatMessageDigest?: string;
  claimedAt: string;
}

export interface McpReceiptRecord {
  digest: string;
  result: McpToolResult | null;
  /** Stronger terminal recovery, kept separately from the ordinary replay. */
  recoveryResult?: McpToolResult | null;
  binding: McpRequestBinding | null;
  stage: McpDispatchStage | null;
}

type Receipt = {
  digest: string;
  result?: McpToolResult;
  recoveryResult?: McpToolResult;
  binding?: McpRequestBinding;
  stage?: McpDispatchStage;
};

export type ReceiptClaim =
  | { kind: "fresh" }
  | { kind: "pending"; unfinishedAgeMs?: number; record?: McpReceiptRecord }
  | { kind: "replay"; result: McpToolResult; record?: McpReceiptRecord }
  | { kind: "conflict"; record?: McpReceiptRecord };

export interface McpReceiptStore {
  /** beforeClaim runs synchronously under the store lock, before any row is created. */
  claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim | Promise<ReceiptClaim>;
  complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): void | Promise<void>;
  /** Drop an unsettled claim so its `clientRequestId` can be used again
      (#1766). Only a claim this call still holds — same digest, no result
      recorded — is released; settled claims remain durable. Fenced seat
      retries are replaced atomically by claim. Optional so a minimal store keeps working: without it an unadmitted
      refusal is settled as before rather than silently stranding a claim. */
  release?(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean | Promise<boolean>;
}

/**
 * The store surface original-key recovery needs (#1490). Every transition is
 * conditional on the row's current stage, so two processes racing over one
 * key can never both dispatch, and a late answer can never overwrite an
 * earlier terminal one.
 */
export interface McpRecoveryReceiptStore extends McpReceiptStore {
  /** Read one row without claiming it. */
  lookup(key: string): McpReceiptRecord | null | Promise<McpReceiptRecord | null>;
  /** `claimed` → `dispatching`. False means the attempt was closed by someone
      else first, and the caller must not dispatch. */
  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean | Promise<boolean>;
  /** Fill an absent orchestrator recipient once, under the original claim owner. */
  bindCreatedTarget?(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean | Promise<boolean>;
  /** `claimed` → `not-executed`, writing the terminal result. False means the
      row is no longer merely claimed (it was dispatched, or already closed). */
  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean | Promise<boolean>;
  /** Writes the result only if none is recorded yet, and returns whatever the
      row holds afterwards — the first terminal answer always wins. Recovery
      may save stronger terminal evidence alongside an ordinary acceptance. */
  settle(key: string, digest: string, result: McpToolResult, stage?: "settled" | "not-executed", recovery?: boolean, expectedBinding?: McpRequestBinding): McpToolResult | Promise<McpToolResult>;
}

export function supportsMcpRecovery(store: McpReceiptStore): store is McpRecoveryReceiptStore {
  const candidate = store as Partial<McpRecoveryReceiptStore>;
  return typeof candidate.lookup === "function"
    && typeof candidate.markDispatching === "function"
    && typeof candidate.fenceUndispatched === "function"
    && typeof candidate.settle === "function";
}

/** Only an atomic downstream negative fence licenses a same-key seat retry. */
function retryableSeatFence(result: McpToolResult | null | undefined): boolean {
  return result?.ok === false && result.toolName === "send_message_to_orchestrator"
    && result.details?.evidence === "seat-message-admission-fence"
    && result.details?.nextAction === "retry-same-key";
}

/** A new attempt replaces a fenced receipt under the same writer lock. Its
 * identity remains durable across a crash before the next dispatch marker. */
function reclaimFencedSeatClaim(receipt: Receipt | McpReceiptRecord | undefined, binding: McpRequestBinding | undefined, digest: string): boolean {
  const held = receipt?.binding;
  return !!receipt && !!held && !!binding && receipt.stage === "not-executed"
    && retryableSeatFence(receipt.recoveryResult ?? receipt.result)
    && held.toolName === "send_message_to_orchestrator" && binding.toolName === held.toolName
    && binding.clientRequestId === held.clientRequestId && sameCaller(held.caller, binding.caller, held.toolName)
    && !!held.target.identity?.startsWith("machine:") && JSON.stringify(binding.target) === JSON.stringify(held.target)
    && binding.downstreamKey === held.downstreamKey && binding.seatMessageDigest === digest
    && !!binding.seatMessageFence && binding.seatMessageFence !== held.seatMessageFence;
}

function dispatchedReceipt(receipt: Receipt): boolean {
  return receipt.stage === "dispatching";
}

/** Reclaim only affirmative zero-dispatch evidence, under the claim lock.
    A legacy row, a living/unverifiable owner or a dispatch marker is uncertain. */
function reclaimLocalClaim(receipt: Pick<McpReceiptRecord, "binding" | "stage" | "result"> | Receipt, binding?: McpRequestBinding): boolean {
  return binding?.localDispatch === true && receipt.binding?.localDispatch === true
    && receipt.stage === "claimed" && !receipt.result
    && processIdentityProvenDead(receipt.binding.owner);
}

/** All older writers already compare this field before changing a receipt.
 * Rotating it fences their late answers too; current readers compare args. */
function receiptStoreDigest(digest: string, binding?: McpRequestBinding): string {
  if (binding?.seatMessageDigest === undefined) return digest;
  if (binding.toolName !== "send_message_to_orchestrator" || !binding.seatMessageFence || !/^[a-f0-9-]{36}$/.test(binding.seatMessageFence)
    || !/^[a-f0-9]{64}$/.test(binding.seatMessageDigest)) throw new Error("invalid seat retry digest binding");
  return crypto.createHash("sha256").update(`seat-retry\0${digest}\0${binding.seatMessageFence}`).digest("hex");
}

function logicalReceiptDigest(receipt: Pick<Receipt, "digest" | "binding">): string {
  const digest = receipt.binding?.seatMessageDigest;
  if (digest === undefined) return receipt.digest;
  if (receiptStoreDigest(digest, receipt.binding) !== receipt.digest) throw new Error("invalid seat retry receipt digest");
  return digest;
}

function claimReceiptDigest(digest: string, binding?: McpRequestBinding): string {
  if (binding?.seatMessageDigest !== undefined && binding.seatMessageDigest !== digest) throw new Error("seat retry arguments contradict the binding");
  return receiptStoreDigest(digest, binding);
}

function recordOf(receipt: Receipt): McpReceiptRecord {
  return {
    digest: logicalReceiptDigest(receipt),
    result: receipt.result ?? null,
    ...(receipt.recoveryResult ? { recoveryResult: receipt.recoveryResult } : {}),
    binding: receipt.binding ?? null,
    stage: receipt.stage ?? (receipt.result ? "settled" : null),
  };
}

function terminalReceiptResult(result: McpToolResult | null | undefined): result is McpToolResult {
  return Boolean(result && (result.ok
    ? result.outcome === "settled" || result.settled === true
      || (result.toolName === "spawn_agent" && result.state === "settled")
    : result.details?.outcome === "settled" || result.details?.outcome === "not-executed" || result.details?.outcome === "history-expired"));
}

function receiptSettlement(
  receipt: Receipt,
  result: McpToolResult,
  stage: "settled" | "not-executed",
  recovery: boolean,
): { receipt: Receipt; result: McpToolResult } {
  if (recovery && !terminalReceiptResult(result)) throw new Error("MCP recovery requires terminal evidence");
  if (receipt.recoveryResult) return { receipt, result: receipt.recoveryResult };
  if (receipt.result) {
    if (recovery && !terminalReceiptResult(receipt.result) && receipt.stage !== "not-executed") {
      return { receipt: { ...receipt, recoveryResult: result, stage }, result };
    }
    return { receipt, result: receipt.result };
  }
  return { receipt: { ...receipt, result, stage }, result };
}

export class MemoryMcpReceiptStore implements McpRecoveryReceiptStore {
  private readonly receipts = new Map<string, Receipt>();

  claim(key: string, digest: string, _retention?: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim {
    beforeClaim?.();
    const receipt = this.receipts.get(key);
    if (!receipt || logicalReceiptDigest(receipt) === digest && (reclaimLocalClaim(receipt, binding) || reclaimFencedSeatClaim(receipt, binding, digest))) {
      this.receipts.set(key, { digest: claimReceiptDigest(digest, binding), ...(binding ? { binding, stage: "claimed" } : {}) });
      return { kind: "fresh" };
    }
    const record = recordOf(receipt);
    if (record.digest !== digest) return { kind: "conflict", record };
    return receipt.result ? { kind: "replay", result: receipt.result, record } : { kind: "pending", record };
  }

  complete(key: string, digest: string, result: McpToolResult): void {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
    this.receipts.set(key, { ...receipt, digest, result, stage: "settled" });
  }

  release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, unadmittedBinding) || receipt.result || receipt.recoveryResult
      || (unadmittedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding))
      || (dispatchedReceipt(receipt)
      && (!unadmittedBinding || JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding)))) return false;
    this.receipts.delete(key);
    return true;
  }

  lookup(key: string): McpReceiptRecord | null {
    const receipt = this.receipts.get(key);
    return receipt ? recordOf(receipt) : null;
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result) return false;
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) return false;
    this.receipts.set(key, { ...receipt, stage: "dispatching" });
    return true;
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean {
    const receipt = this.receipts.get(key);
    const next = receipt?.digest === digest ? withCreatedTarget(receipt, binding, identity) : null;
    if (!next) return false;
    this.receipts.set(key, next);
    return true;
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result) return false;
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) return false;
    this.receipts.set(key, { ...receipt, result, stage: "not-executed" });
    return true;
  }

  settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): McpToolResult {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
    const settled = receiptSettlement(receipt, result, stage, recovery);
    this.receipts.set(key, settled.receipt);
    return settled.result;
  }

}

/** Only the original dispatch owner may fill the absent recipient. A later
    seat rotation cannot replace a recipient already held by the receipt. */
function withCreatedTarget(receipt: Receipt | undefined, binding: McpRequestBinding, identity: string): Receipt | null {
  const held = receipt?.binding;
  if (!receipt || receipt.stage !== "dispatching" || receipt.result || receipt.recoveryResult
    || !held || held.toolName !== "send_message_to_orchestrator"
    || !/^conversation_[A-Za-z0-9_-]{1,128}$/.test(identity)
    || JSON.stringify(held) !== JSON.stringify(binding)) return null;
  return { ...receipt, binding: { ...held, target: { ...held.target, identity } } };
}

type ReceiptFile = {
  version: 2;
  readReceipts: Record<string, Receipt>;
  mutationReceipts: Record<string, Receipt>;
};

const FILE_RECEIPT_CAP = 500;
const SQLITE_READ_RECEIPT_BYTE_CAP = 8 * 1024 * 1024;
const SQLITE_BOUNDED_PENDING_TTL_MS = 60_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
type ReceiptLockOwner = { pid: number; startIdentity: string | null; token: string };
type ReceiptLockIdentity = { dev: number; ino: number };
type ReceiptLockObservation = {
  identity: ReceiptLockIdentity;
  mtimeMs: number;
  owner: ReceiptLockOwner | null;
  token: string | null;
};
type ReceiptRecoveryOwner = ReceiptLockOwner & {
  version: 1;
  epoch: number;
  targetDev: number;
  targetIno: number;
  targetToken: string | null;
};
type ReceiptRecoveryClaim = {
  owner: ReceiptRecoveryOwner;
  ownerPath: string;
};
type ReceiptRecoveryOwnerEntry = {
  owner: ReceiptRecoveryOwner;
  ownerPath: string;
};
type ReceiptRecoveryOwnerScan =
  | { kind: "owners"; entries: ReceiptRecoveryOwnerEntry[] }
  | { kind: "retry" };
type ReceiptRecoveryAttempt = "removed" | "blocked" | "retry";
type ReceiptRecoveryNamespaceState = "clear" | "blocked" | "retry";
type PendingRecoveryOwner = {
  pid: number;
  startIdentityTag: string | null;
};

// Append-only epochs provide one retirement owner without replacing a live
// claim. A successor publishes the next epoch only after the current owner dies.
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

/** A receipt's key: the tool, the owner its binding's `receiptScope` named
    (hashed, so the key carries no identity), and the caller's request id. */
function receiptKey(toolName: McpToolName, requestId: string, scope: string | null): string {
  return scope === null
    ? `${toolName}:${requestId}`
    : `${toolName}@${crypto.createHash("sha256").update(scope).digest("hex").slice(0, 32)}:${requestId}`;
}

function receiptKeyParts(key: string): { toolName: McpToolName; requestId: string } | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const toolName = key.slice(0, separator).replace(/@[0-9a-f]{32}$/, "");
  const requestId = key.slice(separator + 1);
  if (!(MCP_TOOL_NAMES as readonly string[]).includes(toolName) || !requestId.trim()) return null;
  return { toolName: toolName as McpToolName, requestId };
}

function validReceiptResult(value: unknown, toolName: McpToolName, requestId: string): value is McpToolResult {
  if (!isRecord(value)
    || value.toolName !== toolName
    || value.clientRequestId !== requestId
    || typeof value.replayed !== "boolean") return false;
  if (value.ok === true) return true;
  return value.ok === false
    && typeof value.error === "string"
    && typeof value.code === "string"
    && typeof value.retryable === "boolean";
}

const RECEIPT_MEMBER_KEYS = ["binding", "digest", "recoveryResult", "result", "stage"] as const;
const DISPATCH_STAGES: ReadonlySet<string> = new Set<McpDispatchStage>(["claimed", "dispatching", "not-executed", "settled"]);

function isDispatchStage(value: unknown): value is McpDispatchStage {
  return typeof value === "string" && DISPATCH_STAGES.has(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function validRequestBinding(value: unknown, toolName?: McpToolName, requestId?: string): value is McpRequestBinding {
  if (!isRecord(value) || value.version !== 1) return false;
  if (typeof value.toolName !== "string" || !(MCP_TOOL_NAMES as readonly string[]).includes(value.toolName)) return false;
  if (toolName !== undefined && value.toolName !== toolName) return false;
  if (typeof value.clientRequestId !== "string" || (requestId !== undefined && value.clientRequestId !== requestId)) return false;
  if (typeof value.downstreamKey !== "string" || !value.downstreamKey) return false;
  if (value.sendPayload !== undefined && (!isRecord(value.sendPayload)
    || typeof value.sendPayload.text !== "string" || !parseMessageOrigin(value.sendPayload.origin))) return false;
  if (typeof value.claimedAt !== "string") return false;
  const { caller, target, owner } = value;
  if (!isRecord(caller) || !["root", "worker", "unidentified"].includes(String(caller.kind))
    || !nullableString(caller.conversationId) || !nullableString(caller.project)
    || (caller.nativeProof !== undefined && (typeof caller.nativeProof !== "string" || !caller.nativeProof || caller.nativeProof.length > 128))
    || (caller.predecessors !== undefined
      && (!Array.isArray(caller.predecessors)
        || caller.predecessors.length > 32
        || caller.predecessors.some((predecessor) => typeof predecessor !== "string" || !/^conversation_[A-Za-z0-9_-]{1,128}$/.test(predecessor))))) return false;
  if (!isRecord(target) || !nullableString(target.project) || !nullableString(target.identity)) return false;
  if (!isRecord(owner) || typeof owner.pid !== "number" || !nullableString(owner.startIdentity)
    || (owner.bootEpoch !== undefined && !nullableString(owner.bootEpoch))) return false;
  if (value.localDispatch !== undefined && value.localDispatch !== true) return false;
  if (value.seatMessageFence !== undefined && (typeof value.seatMessageFence !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.seatMessageFence)
    || value.toolName !== "send_message_to_orchestrator" || !target.identity?.startsWith("machine:"))) return false;
  if (value.seatMessageDigest !== undefined && (typeof value.seatMessageDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.seatMessageDigest)
    || !value.seatMessageFence || value.toolName !== "send_message_to_orchestrator")) return false;
  if (value.claimGeneration !== undefined && (typeof value.claimGeneration !== "string" || !value.claimGeneration)) return false;
  return true;
}

function validateReceiptRecord(
  value: unknown,
  retention?: ReceiptRetention,
): Record<string, Receipt> {
  if (!isRecord(value)) throw new Error("invalid MCP receipt file: receipt collection must be an object");
  const receipts: Record<string, Receipt> = {};
  for (const [key, candidate] of Object.entries(value)) {
    const parts = receiptKeyParts(key);
    if (!parts) throw new Error(`invalid MCP receipt file: invalid receipt key ${JSON.stringify(key)}`);
    if (!isRecord(candidate)
      || !hasExactKeys(candidate, RECEIPT_MEMBER_KEYS.filter((member) => member in candidate))
      || typeof candidate.digest !== "string"
      || !/^[0-9a-f]{64}$/i.test(candidate.digest)
      || ("result" in candidate && !validReceiptResult(candidate.result, parts.toolName, parts.requestId))
      || ("recoveryResult" in candidate && (!validReceiptResult(candidate.recoveryResult, parts.toolName, parts.requestId) || !terminalReceiptResult(candidate.recoveryResult)))
      || ("binding" in candidate && !validRequestBinding(candidate.binding, parts.toolName, parts.requestId))
      || ("stage" in candidate && !isDispatchStage(candidate.stage))) {
      throw new Error(`invalid MCP receipt file: invalid receipt ${JSON.stringify(key)}`);
    }
    const actualRetention: ReceiptRetention = MUTATING_MCP_TOOL_NAMES.has(parts.toolName) ? "durable" : "bounded";
    if (retention && actualRetention !== retention) {
      throw new Error(`invalid MCP receipt file: receipt ${JSON.stringify(key)} is in the wrong collection`);
    }
    receipts[key] = candidate as Receipt;
  }
  return receipts;
}

function readLockMetadata(lockPath: string): { owner: ReceiptLockOwner | null; token: string | null } {
  try {
    const value = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<ReceiptLockOwner>;
    const token = typeof value.token === "string" && value.token ? value.token : null;
    if (!Number.isInteger(value.pid) || (value.pid ?? 0) <= 0
      || !(value.startIdentity === null || typeof value.startIdentity === "string")
      || token === null) return { owner: null, token };
    return { owner: value as ReceiptLockOwner, token };
  } catch {
    return { owner: null, token: null };
  }
}

function sameLock(lockPath: string, identity: ReceiptLockIdentity): boolean {
  try {
    const current = fs.statSync(lockPath);
    return current.dev === identity.dev && current.ino === identity.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function observeLock(lockPath: string): ReceiptLockObservation | null {
  try {
    const before = fs.statSync(lockPath);
    const metadata = readLockMetadata(lockPath);
    const after = fs.statSync(lockPath);
    if (before.dev !== after.dev || before.ino !== after.ino) return null;
    return {
      identity: { dev: after.dev, ino: after.ino },
      mtimeMs: after.mtimeMs,
      ...metadata,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function processOwnerAlive(owner: ReceiptLockOwner): boolean {
  if (!procBackend.pidAlive(owner.pid)) return false;
  if (owner.startIdentity === null) return true;
  const currentIdentity = procBackend.processIdentity(owner.pid);
  return currentIdentity === null || currentIdentity === owner.startIdentity;
}

function staleLock(observation: ReceiptLockObservation): boolean {
  if (observation.owner) return !processOwnerAlive(observation.owner);
  return Date.now() - observation.mtimeMs > LOCK_STALE_MS;
}

function recoveryOwnerPrefix(recoveryPath: string): string {
  return `${recoveryPath}.recovery-owner-`;
}

function waitForRetry(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The clock a receipt-lock wait measures its deadline on, and the pause
    between its attempts. Production keeps the wall clock and a real timer; the
    lock harness swaps in a stepped clock so a whole 5 s wait is walked through
    exactly, on a count of pauses rather than a runner's speed (#1761). Lock
    staleness is always read against the real clock, because it is measured
    against a file's mtime. */
export interface ReceiptLockClock {
  now(): number;
  pause(milliseconds: number): Promise<void>;
}

const wallReceiptLockClock: ReceiptLockClock = { now: () => Date.now(), pause: waitForRetry };
let receiptLockClock: ReceiptLockClock = wallReceiptLockClock;

export function setReceiptLockClockForTests(clock: ReceiptLockClock | null): void {
  receiptLockClock = clock ?? wallReceiptLockClock;
}

function recoveryIdentityTag(identity: string | null): string {
  return identity === null
    ? "unknown"
    : crypto.createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

function recoveryTargetTag(token: string | null): string {
  return token === null
    ? "unknown"
    : crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function readRecoveryOwner(ownerPath: string): ReceiptRecoveryOwner {
  const value = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as unknown;
  if (!isRecord(value)
    || value.version !== 1
    || !Number.isSafeInteger(value.epoch)
    || (value.epoch as number) < 0
    || !Number.isSafeInteger(value.pid)
    || (value.pid as number) <= 0
    || !(value.startIdentity === null || typeof value.startIdentity === "string")
    || typeof value.token !== "string"
    || !value.token
    || !Number.isSafeInteger(value.targetDev)
    || !Number.isSafeInteger(value.targetIno)
    || !(value.targetToken === null || typeof value.targetToken === "string")) {
    throw new Error("invalid MCP receipt recovery owner");
  }
  return value as ReceiptRecoveryOwner;
}

function recoveryOwnerTargets(owner: ReceiptRecoveryOwner, observation: ReceiptLockObservation): boolean {
  return owner.targetDev === observation.identity.dev
    && owner.targetIno === observation.identity.ino
    && owner.targetToken === observation.token;
}

function recoveryOwners(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): ReceiptRecoveryOwnerScan {
  if (receiptLockClock.now() >= deadline) return { kind: "retry" };
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      fs.mkdirSync(directory, { recursive: true });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "ENOENT") throw mkdirError;
    }
    return { kind: "retry" };
  }
  const entries: ReceiptRecoveryOwnerEntry[] = [];
  for (const entry of names) {
    if (!entry.startsWith(prefix)) continue;
    const epochText = entry.slice(prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(epochText)) continue;
    const ownerPath = path.join(directory, entry);
    let owner: ReceiptRecoveryOwner;
    try {
      owner = readRecoveryOwner(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "retry" };
      throw error;
    }
    if (owner.epoch !== Number(epochText)) throw new Error("invalid MCP receipt recovery owner epoch");
    /* The namespace is named by the lock's inode, and an inode number is
       handed out again once its last link is gone. An entry for another token
       at the same inode belongs to another generation of the lock. Its
       retirement guards other files, so it neither owns nor blocks this one;
       the two share only the epoch names (`claimRecoveryOwnership`). */
    if (!recoveryOwnerTargets(owner, observation)) continue;
    entries.push({ owner, ownerPath });
  }
  entries.sort((left, right) => left.owner.epoch - right.owner.epoch);
  return { kind: "owners", entries };
}

/** The owners of this lock generation's retirement, or null when they cannot
    be read before the deadline. */
async function recoveryOwnersUntil(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryOwnerEntry[] | null> {
  while (receiptLockClock.now() < deadline) {
    const scan = recoveryOwners(recoveryPath, observation, deadline);
    if (scan.kind === "owners") return scan.entries;
    await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
  }
  return null;
}

function publishRecoveryOwner(
  recoveryPath: string,
  owner: ReceiptRecoveryOwner,
): string | null {
  const ownerPath = `${recoveryOwnerPrefix(recoveryPath)}${owner.epoch}`;
  const temporary = `${ownerPath}.pending-v1-${owner.pid}-${recoveryIdentityTag(owner.startIdentity)}-${recoveryTargetTag(owner.targetToken)}-${owner.token}`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(owner));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    try {
      fs.linkSync(temporary, ownerPath);
      return ownerPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    }
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function claimRecoveryOwnership(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryClaim | "blocked" | "retry"> {
  const token = crypto.randomUUID();
  while (true) {
    const owners = await recoveryOwnersUntil(recoveryPath, observation, deadline);
    if (!owners) return "retry";
    const current = owners.at(-1)?.owner;
    if (current && processOwnerAlive(current)) return "blocked";
    const owner: ReceiptRecoveryOwner = {
      version: 1,
      epoch: (current?.epoch ?? -1) + 1,
      pid: process.pid,
      startIdentity: procBackend.processIdentity(process.pid),
      token,
      targetDev: observation.identity.dev,
      targetIno: observation.identity.ino,
      targetToken: observation.token,
    };
    const ownerPath = publishRecoveryOwner(recoveryPath, owner);
    if (ownerPath) return { owner, ownerPath };
    /* Another claimant published this epoch first. This generation's winner
       shows in the next scan. Another generation's holds only the name, and
       this claimant has published nothing while it waits, so no two
       generations ever wait on each other: a live one unlinks the name within
       its own retirement, a dead one only when residue cleanup retires it
       under its own target. */
    let holder: ReceiptRecoveryOwner;
    try {
      holder = readRecoveryOwner(`${recoveryOwnerPrefix(recoveryPath)}${owner.epoch}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (recoveryOwnerTargets(holder, observation)) continue;
    if (!processOwnerAlive(holder)) return "retry";
    await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
  }
}

async function recoveryClaimCurrent(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  claim: ReceiptRecoveryClaim,
  deadline: number,
): Promise<boolean> {
  const owners = await recoveryOwnersUntil(recoveryPath, observation, deadline);
  if (!owners) return false;
  const current = owners.at(-1);
  return current?.owner.token === claim.owner.token && current.ownerPath === claim.ownerPath;
}

function pendingRecoveryOwner(entry: string, prefix: string): PendingRecoveryOwner | null {
  if (!entry.startsWith(prefix)) return null;
  const suffix = entry.slice(prefix.length);
  const current = /^(?:0|[1-9][0-9]*)\.pending-v1-([1-9][0-9]*)-(unknown|[0-9a-f]{32})-(?:unknown|[0-9a-f]{32})-[0-9a-f-]{36}$/i.exec(suffix);
  if (current) {
    const pid = Number(current[1]);
    if (!Number.isSafeInteger(pid)) return null;
    return {
      pid,
      startIdentityTag: current[2] === "unknown" ? null : current[2]!.toLowerCase(),
    };
  }
  const legacy = /^(?:0|[1-9][0-9]*)\.pending-([1-9][0-9]*)-[0-9a-f-]{36}$/i.exec(suffix);
  if (!legacy) return null;
  const pid = Number(legacy[1]);
  return Number.isSafeInteger(pid) ? { pid, startIdentityTag: null } : null;
}

function pendingRecoveryOwnerAlive(owner: PendingRecoveryOwner): boolean {
  if (!procBackend.pidAlive(owner.pid)) return false;
  if (owner.startIdentityTag === null) return true;
  const currentIdentity = procBackend.processIdentity(owner.pid);
  return currentIdentity === null || recoveryIdentityTag(currentIdentity) === owner.startIdentityTag;
}

function removeDeadRecoveryOwnerAliases(
  recoveryPath: string,
): void {
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const owner = pendingRecoveryOwner(entry, prefix);
    if (!owner || pendingRecoveryOwnerAlive(owner)) continue;
    const ownerPath = path.join(directory, entry);
    try {
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function recoveryPathsForLock(lockPath: string): string[] {
  const directory = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.`;
  const marker = ".recovering";
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const paths = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const markerIndex = entry.indexOf(marker, prefix.length);
    if (markerIndex < 0) continue;
    const suffix = entry.slice(markerIndex + marker.length);
    if (suffix && !suffix.startsWith(".recovery-owner-")) continue;
    paths.add(path.join(directory, entry.slice(0, markerIndex + marker.length)));
  }
  return [...paths];
}

/** Every lock generation that left something in this namespace: the one the
    recovery link names and each one an owner entry targets. The generation
    with the newest epoch comes first. Its successor epoch is a name nobody
    holds, so residue retired in this order never meets an epoch name that
    another dead generation still has. */
function abandonedRecoveryObservations(recoveryPath: string): ReceiptLockObservation[] {
  const generations: Array<{ observation: ReceiptLockObservation; epoch: number }> = [];
  const linked = observeLock(recoveryPath);
  if (linked) generations.push({ observation: linked, epoch: -1 });
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const epochText = entry.slice(prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(epochText)) continue;
    let owner: ReceiptRecoveryOwner;
    try {
      owner = readRecoveryOwner(path.join(directory, entry));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (owner.epoch !== Number(epochText)) throw new Error("invalid MCP receipt recovery owner epoch");
    const generation = generations.find(({ observation }) => recoveryOwnerTargets(owner, observation));
    if (generation) {
      generation.epoch = Math.max(generation.epoch, owner.epoch);
    } else {
      generations.push({
        observation: {
          identity: { dev: owner.targetDev, ino: owner.targetIno },
          mtimeMs: 0,
          owner: null,
          token: owner.targetToken,
        },
        epoch: owner.epoch,
      });
    }
  }
  return generations
    .sort((left, right) => right.epoch - left.epoch)
    .map(({ observation }) => observation);
}

function lockReferencesObservation(lockPath: string, observation: ReceiptLockObservation): boolean {
  return sameLock(lockPath, observation.identity)
    && readLockMetadata(lockPath).token === observation.token;
}

async function cleanupAbandonedRecoveryArtifacts(
  lockPath: string,
  deadline: number,
): Promise<ReceiptRecoveryNamespaceState> {
  for (const recoveryPath of recoveryPathsForLock(lockPath)) {
    removeDeadRecoveryOwnerAliases(recoveryPath);
    const observations = abandonedRecoveryObservations(recoveryPath);
    if (observations.length === 0) {
      if (recoveryPathsForLock(lockPath).includes(recoveryPath)) return "retry";
      continue;
    }
    for (const observation of observations) {
      if (lockReferencesObservation(lockPath, observation)) continue;
      const claim = await claimRecoveryOwnership(recoveryPath, observation, deadline);
      if (claim === "blocked" || claim === "retry") return claim;
      let cleaned = false;
      try {
        if (!await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
          || lockReferencesObservation(lockPath, observation)) return "retry";
        if (sameLock(recoveryPath, observation.identity)
          && readLockMetadata(recoveryPath).token === observation.token) {
          try {
            fs.unlinkSync(recoveryPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      } finally {
        cleaned = await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline);
      }
      if (!cleaned) return "retry";
    }
  }
  return "clear";
}

/** A claimant that gives up takes its own entry with it. Left behind, a live
    process's entry blocks every other claimant of this generation until that
    process exits. */
function withdrawRecoveryClaim(claim: ReceiptRecoveryClaim): void {
  try {
    if (readRecoveryOwner(claim.ownerPath).token === claim.owner.token) fs.unlinkSync(claim.ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function releaseRecoveryOwnership(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  claim: ReceiptRecoveryClaim,
  deadline: number,
): Promise<boolean> {
  const owners = await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
    ? await recoveryOwnersUntil(recoveryPath, observation, deadline)
    : null;
  if (!owners) {
    withdrawRecoveryClaim(claim);
    return false;
  }
  for (const { ownerPath } of owners.reverse()) {
    try {
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  removeDeadRecoveryOwnerAliases(recoveryPath);
  return true;
}

async function removeObservedLock(
  lockPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryAttempt> {
  const recoveryPath = `${lockPath}.${observation.identity.dev}-${observation.identity.ino}.recovering`;
  const claim = await claimRecoveryOwnership(recoveryPath, observation, deadline);
  if (claim === "blocked" || claim === "retry") return claim;
  try {
    fs.linkSync(lockPath, recoveryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline)
        ? "blocked"
        : "retry";
    }
    if (code !== "EEXIST") {
      await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline);
      throw error;
    }
  }
  let outcome: ReceiptRecoveryAttempt = "blocked";
  try {
    const recoveryMetadata = readLockMetadata(recoveryPath);
    if (await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
      && sameLock(recoveryPath, observation.identity)
      && recoveryMetadata.token === observation.token
      && sameLock(lockPath, observation.identity)
      && readLockMetadata(lockPath).token === observation.token) {
      try {
        fs.unlinkSync(lockPath);
        outcome = "removed";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    if (sameLock(recoveryPath, observation.identity)
      && readLockMetadata(recoveryPath).token === observation.token) {
      try {
        fs.unlinkSync(recoveryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline)) {
      outcome = "retry";
    }
  }
  return outcome;
}

async function waitForLockRetry(deadline: number): Promise<void> {
  if (receiptLockClock.now() >= deadline) throw new Error("MCP receipt store is busy");
  await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
}

async function withFileLock<T>(filePath: string, operation: () => T): Promise<T> {
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = receiptLockClock.now() + LOCK_WAIT_MS;
  const owner: ReceiptLockOwner = {
    pid: process.pid,
    startIdentity: procBackend.processIdentity(process.pid),
    token: crypto.randomUUID(),
  };
  while (true) {
    const namespaceState = await cleanupAbandonedRecoveryArtifacts(lockPath, deadline);
    if (namespaceState !== "clear") {
      await waitForLockRetry(deadline);
      continue;
    }
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      let observation: ReceiptLockObservation | null = null;
      try {
        fs.writeFileSync(fd, JSON.stringify(owner));
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd);
        observation = {
          identity: { dev: stat.dev, ino: stat.ino },
          mtimeMs: stat.mtimeMs,
          owner,
          token: owner.token,
        };
        return operation();
      } finally {
        fs.closeSync(fd);
        if (observation) {
          const retirementDeadline = receiptLockClock.now() + LOCK_WAIT_MS;
          let retired = await removeObservedLock(lockPath, observation, retirementDeadline);
          /* A retirement that could not claim found another generation's dead
             owner on its epoch name. Residue cleanup retires that owner; no
             outer loop comes back here to do it. */
          while (retired === "retry" && receiptLockClock.now() < retirementDeadline) {
            if (await cleanupAbandonedRecoveryArtifacts(lockPath, retirementDeadline) !== "clear") {
              await receiptLockClock.pause(Math.min(10, Math.max(1, retirementDeadline - receiptLockClock.now())));
            }
            retired = await removeObservedLock(lockPath, observation, retirementDeadline);
          }
          if (retired === "retry"
            || (retired !== "removed"
              && sameLock(lockPath, observation.identity)
              && readLockMetadata(lockPath).token === observation.token)) {
            throw new Error("MCP receipt lock retirement timed out");
          }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
      } else if (code !== "EEXIST") {
        throw error;
      }
      const observation = observeLock(lockPath);
      if (observation && staleLock(observation)
        && await removeObservedLock(lockPath, observation, deadline) === "removed") continue;
      await waitForLockRetry(deadline);
    }
  }
}

function readReceiptFile(filePath: string): ReceiptFile {
  let serialized: string;
  try {
    serialized = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 2, readReceipts: {}, mutationReceipts: {} };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch (error) {
    throw new Error("invalid MCP receipt file: invalid JSON", { cause: error });
  }
  if (!isRecord(parsed) || !Number.isInteger(parsed.version)) {
    throw new Error("invalid MCP receipt file: root must contain an integer version");
  }
  if (parsed.version === 2) {
    if (!hasExactKeys(parsed, ["mutationReceipts", "readReceipts", "version"])) {
      throw new Error("invalid MCP receipt file: invalid v2 members");
    }
    const readReceipts = validateReceiptRecord(parsed.readReceipts, "bounded");
    const mutationReceipts = validateReceiptRecord(parsed.mutationReceipts, "durable");
    if (Object.keys(readReceipts).some((key) => key in mutationReceipts)) {
      throw new Error("invalid MCP receipt file: duplicate receipt key");
    }
    return { version: 2, readReceipts, mutationReceipts };
  }
  if (parsed.version === 1) {
    if (!hasExactKeys(parsed, ["receipts", "version"])) {
      throw new Error("invalid MCP receipt file: invalid v1 members");
    }
    const receipts = validateReceiptRecord(parsed.receipts);
    const readReceipts: Record<string, Receipt> = {};
    const mutationReceipts: Record<string, Receipt> = {};
    for (const [key, receipt] of Object.entries(receipts)) {
      const parts = receiptKeyParts(key)!;
      const target = MUTATING_MCP_TOOL_NAMES.has(parts.toolName) ? mutationReceipts : readReceipts;
      target[key] = receipt;
    }
    return { version: 2, readReceipts, mutationReceipts };
  }
  throw new Error(`unsupported MCP receipt file version: ${String(parsed.version)}`);
}

function writeReceiptFile(filePath: string, state: ReceiptFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

export class FileMcpReceiptStore implements McpRecoveryReceiptStore {
  constructor(private readonly filePath: string) {}

  async claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): Promise<ReceiptClaim> {
    return withFileLock(this.filePath, () => {
      beforeClaim?.();
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (receipt && !(logicalReceiptDigest(receipt) === digest && (reclaimLocalClaim(receipt, binding) || reclaimFencedSeatClaim(receipt, binding, digest)))) {
        const record = recordOf(receipt);
        if (record.digest !== digest) return { kind: "conflict", record };
        return receipt.result ? { kind: "replay", result: receipt.result, record } : { kind: "pending", record };
      }
      const target = retention === "durable" ? state.mutationReceipts : state.readReceipts;
      target[key] = { digest: claimReceiptDigest(digest, binding), ...(binding ? { binding, stage: "claimed" as const } : {}) };
      const keys = Object.keys(state.readReceipts);
      for (const expired of keys.slice(0, Math.max(0, keys.length - FILE_RECEIPT_CAP))) delete state.readReceipts[expired];
      writeReceiptFile(this.filePath, state);
      return { kind: "fresh" };
    });
  }

  async complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): Promise<void> {
    await withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
      const settled: Receipt = { ...receipt, digest, result, stage: "settled" };
      if (retention === "durable") {
        delete state.readReceipts[key];
        state.mutationReceipts[key] = settled;
      } else if (state.mutationReceipts[key]) {
        state.mutationReceipts[key] = settled;
      } else {
        state.readReceipts[key] = settled;
      }
      writeReceiptFile(this.filePath, state);
    });
  }

  async release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): Promise<boolean> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, unadmittedBinding) || receipt.result || receipt.recoveryResult
        || (unadmittedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding))
        || (dispatchedReceipt(receipt)
        && (!unadmittedBinding || JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding)))) return false;
      delete state.mutationReceipts[key];
      delete state.readReceipts[key];
      writeReceiptFile(this.filePath, state);
      return true;
    });
  }

  async lookup(key: string): Promise<McpReceiptRecord | null> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      return receipt ? recordOf(receipt) : null;
    });
  }

  private async transition(
    key: string,
    digest: string,
    apply: (receipt: Receipt | undefined) => Receipt | null,
  ): Promise<boolean> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (receipt && receipt.digest !== digest) return false;
      const next = apply(receipt);
      if (!next) return false;
      delete state.readReceipts[key];
      state.mutationReceipts[key] = next;
      writeReceiptFile(this.filePath, state);
      return true;
    });
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): Promise<boolean> {
    return this.transition(key, receiptStoreDigest(digest, expectedBinding), (receipt) =>
      receipt && receipt.stage === "claimed" && !receipt.result
        && (!expectedBinding || JSON.stringify(receipt.binding) === JSON.stringify(expectedBinding)) ? { ...receipt, stage: "dispatching" } : null);
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): Promise<boolean> {
    return this.transition(key, digest, (receipt) => withCreatedTarget(receipt, binding, identity));
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): Promise<boolean> {
    return this.transition(key, receiptStoreDigest(digest, expectedBinding), (receipt) =>
      receipt && receipt.stage === "claimed" && !receipt.result
        && (!expectedBinding || JSON.stringify(receipt.binding) === JSON.stringify(expectedBinding)) ? { ...receipt, result, stage: "not-executed" } : null);
  }

  async settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): Promise<McpToolResult> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
      if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
      const settled = receiptSettlement(receipt, result, stage, recovery);
      if (settled.receipt !== receipt) {
        delete state.readReceipts[key];
        state.mutationReceipts[key] = settled.receipt;
        writeReceiptFile(this.filePath, state);
      }
      return settled.result;
    });
  }

}

type StoredSqliteReceipt = {
  digest: string;
  result_json: string | null;
  recovery_result_json: string | null;
  claimed_at: number;
  binding_json: string | null;
  stage: string | null;
};

export interface SqliteMcpReceiptStoreOptions {
  /** Async callers use zero-timeout attempts and yield between retries. */
  busyTimeoutMs?: number;
  legacyFilePath?: string;
  readReceiptCountCap?: number;
  readReceiptByteCap?: number;
  boundedPendingTtlMs?: number;
  now?: () => number;
}

const receiptIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS mcp_receipts_retention_sequence
        ON mcp_receipts(retention, sequence)`,
]);

export class McpReceiptsNotReadyError extends Error {
  constructor() {
    super("MCP receipts are not ready. Start or restart the Viewer to prepare the receipts database, then retry the call.");
    this.name = "McpReceiptsNotReadyError";
  }
}

/** Readiness is checked before journal pragmas or any schema write, including
 * after an activation fallback replaces the file beneath an MCP connection. */
function assertReceiptsPrepared(db: BunDatabase): void {
  const objects = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipts)").all().map(row => row.name));
  const meta = new Set(db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipt_meta)").all().map(row => row.name));
  if (!objects.has("mcp_receipts") || !objects.has("mcp_receipt_meta") || !receiptIndexes.ready(objects)
    || !["sequence", "receipt_key", "digest", "retention", "result_json", "storage_bytes", "claimed_at", "binding_json", "stage", "recovery_result_json"].every(name => columns.has(name))
    || !["key", "value"].every(name => meta.has(name))) throw new McpReceiptsNotReadyError();
}

/**
 * Keyed durable receipts for the production MCP server.
 *
 * One row carries one idempotency claim. Reads therefore touch one indexed row;
 * durable mutations survive restarts without sharing a retention budget with
 * large read responses. The legacy JSON import is validated by the same parser
 * as the legacy adapter and committed atomically with its import marker.
 */
export class SqliteMcpReceiptStore implements McpRecoveryReceiptStore {
  private readonly db: BunDatabase;
  private readonly readReceiptCountCap: number;
  private readonly readReceiptByteCap: number;
  private readonly boundedPendingTtlMs: number;
  private readonly now: () => number;

  constructor(readonly filename: string, options: SqliteMcpReceiptStoreOptions = {}) {
    const prepare = mayRunStateStartupMutation(path.dirname(filename));
    if (prepare) fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("SQLite MCP receipts require the Bun runtime");
    /* Bound to the file at its name: a receipt store the activation fallback
       replaced is reopened (with its schema), never written through the moved
       handle. The journal mode cannot change inside a transaction, so these
       pragmas run before the schema transaction. */
    this.db = openCurrentDatabase(filename, () => {
      // A consumer never creates a file, even when the Viewer has not started
      // or a durability swap left the name absent. SQLite readwrite omits CREATE.
      if (!prepare && !fs.existsSync(filename)) throw new McpReceiptsNotReadyError();
      let db: BunDatabase;
      try {
        db = observeSqlite(new sqlite.Database(filename, prepare
          ? { create: true, strict: true } : { create: false, readwrite: true, strict: true }), "mcp-receipts");
      } catch (error) {
        // The name may disappear between the existence check and SQLite open.
        if (!prepare && (error as { code?: string }).code === "SQLITE_CANTOPEN") throw new McpReceiptsNotReadyError();
        throw error;
      }
      try {
        db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}`);
        if (!prepare) {
          assertReceiptsPrepared(db);
          // These settings affect this connection only. WAL and vacuum mode
          // belong to the Viewer's preparation, never an MCP startup attempt.
          db.exec("PRAGMA synchronous = FULL");
          return db;
        }
        const walEnabled = () => db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
        if (!walEnabled()) {
          try { db.exec("PRAGMA journal_mode = WAL"); }
          catch (error) {
            // A concurrent opener can finish the mode switch while this
            // connection's read-to-write upgrade is refused immediately.
            if (!stateDatabaseBusy(error) || !walEnabled()) throw error;
          }
        }
        db.exec("PRAGMA synchronous = FULL");
        db.exec("PRAGMA journal_size_limit = 67108864");
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    }, { reopened: () => { if (prepare) this.initializeSchema(); } });
    this.readReceiptCountCap = Math.max(1, Math.floor(options.readReceiptCountCap ?? FILE_RECEIPT_CAP));
    this.readReceiptByteCap = Math.max(1, Math.floor(options.readReceiptByteCap ?? SQLITE_READ_RECEIPT_BYTE_CAP));
    this.boundedPendingTtlMs = Math.max(1, Math.floor(options.boundedPendingTtlMs ?? SQLITE_BOUNDED_PENDING_TTL_MS));
    this.now = options.now ?? Date.now;
    try {
      if (prepare) {
        this.initializeSchema();
        this.importLegacyFile(options.legacyFilePath);
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.pruneBoundedReceipts(this.now());
          this.db.exec("COMMIT");
        } catch (error) {
          try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
          throw error;
        }
        this.secureFiles();
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      beforeClaim?.();
      const now = this.now();
      this.pruneBoundedReceipts(now);
      const receipt = this.selectRow(key);
      if (receipt && binding && this.recordOfRow(key, receipt).digest === digest
        && (reclaimLocalClaim(this.recordOfRow(key, receipt), binding) || reclaimFencedSeatClaim(this.recordOfRow(key, receipt), binding, digest))) {
        const bindingJson = JSON.stringify(binding);
        this.db.query("UPDATE mcp_receipts SET digest = ?, binding_json = ?, claimed_at = ?, storage_bytes = ?, result_json = NULL, recovery_result_json = NULL, stage = 'claimed' WHERE receipt_key = ?")
          .run(claimReceiptDigest(digest, binding), bindingJson, now, this.storageBytes(key, digest, null, bindingJson), key);
        this.db.exec("COMMIT");
        return { kind: "fresh" };
      }
      if (receipt) {
        this.db.exec("COMMIT");
        const record = this.recordOfRow(key, receipt);
        if (record.digest !== digest) return { kind: "conflict", record };
        if (receipt.result_json === null) {
          return { kind: "pending", unfinishedAgeMs: Math.max(0, now - receipt.claimed_at), record };
        }
        return { kind: "replay", result: record.result!, record };
      }
      const bindingJson = binding ? JSON.stringify(binding) : null;
      const storageBytes = this.storageBytes(key, digest, null, bindingJson);
      this.db.query<unknown, [string, string, ReceiptRetention, number, number, string | null, string | null]>(`
        INSERT INTO mcp_receipts(receipt_key, digest, retention, result_json, storage_bytes, claimed_at, binding_json, stage)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(key, claimReceiptDigest(digest, binding), retention, storageBytes, now, bindingJson, binding ? "claimed" : null);
      this.pruneBoundedReceipts(now);
      this.db.exec("COMMIT");
      return { kind: "fresh" };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): void {
    const resultJson = JSON.stringify(result);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db.query<Pick<StoredSqliteReceipt, "digest" | "binding_json"> & { retention: ReceiptRetention }, [string]>(`
        SELECT digest, retention, binding_json
        FROM mcp_receipts
        WHERE receipt_key = ?
      `).get(key);
      if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
      const effectiveRetention = receipt.retention === "durable" ? "durable" : retention;
      const storageBytes = this.storageBytes(key, digest, resultJson, receipt.binding_json);
      this.db.query<unknown, [ReceiptRetention, string, number, string]>(`
        UPDATE mcp_receipts
        SET retention = ?, result_json = ?, storage_bytes = ?, stage = 'settled'
        WHERE receipt_key = ?
      `).run(effectiveRetention, resultJson, storageBytes, key);
      this.pruneBoundedReceipts(this.now());
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db.query<Pick<StoredSqliteReceipt, "digest" | "result_json" | "recovery_result_json" | "stage" | "binding_json">, [string]>(`
        SELECT digest, result_json, recovery_result_json, stage, binding_json
        FROM mcp_receipts
        WHERE receipt_key = ?
      `).get(key);
      const releasable = Boolean(receipt) && receipt!.digest === receiptStoreDigest(digest, unadmittedBinding)
        && receipt!.result_json === null && receipt!.recovery_result_json === null
        && (!unadmittedBinding || receipt!.binding_json === JSON.stringify(unadmittedBinding))
        && (receipt!.stage !== "dispatching" || (!!unadmittedBinding && receipt!.binding_json === JSON.stringify(unadmittedBinding)));
      if (releasable) this.db.query<unknown, [string]>("DELETE FROM mcp_receipts WHERE receipt_key = ?").run(key);
      this.db.exec("COMMIT");
      return releasable;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  lookup(key: string): McpReceiptRecord | null {
    const receipt = this.selectRow(key);
    return receipt ? this.recordOfRow(key, receipt) : null;
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean {
    const bindingJson = expectedBinding ? JSON.stringify(expectedBinding) : null;
    return this.db.query<unknown, [string, string, string | null, string | null]>(`
      UPDATE mcp_receipts SET stage = 'dispatching'
      WHERE receipt_key = ? AND digest = ? AND stage = 'claimed' AND result_json IS NULL
        AND (? IS NULL OR binding_json = ?)
    `).run(key, receiptStoreDigest(digest, expectedBinding), bindingJson, bindingJson).changes === 1;
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.selectRow(key);
      const record = row ? this.recordOfRow(key, row) : null;
      const next = record?.digest === digest ? withCreatedTarget({
        digest, binding: record.binding ?? undefined, stage: record.stage ?? undefined,
        result: record.result ?? undefined, recoveryResult: record.recoveryResult ?? undefined,
      }, binding, identity) : null;
      if (next) {
        const bindingJson = JSON.stringify(next.binding);
        this.db.query(`UPDATE mcp_receipts SET binding_json = ?, storage_bytes = ? WHERE receipt_key = ?`)
          .run(bindingJson, this.storageBytes(key, digest, null, bindingJson), key);
      }
      this.db.exec("COMMIT");
      return next !== null;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean {
    const resultJson = JSON.stringify(result);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.selectRow(key);
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result_json !== null
        || (expectedBinding && receipt.binding_json !== JSON.stringify(expectedBinding))) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db.query<unknown, [string, number, string]>(`
        UPDATE mcp_receipts
        SET result_json = ?, storage_bytes = ?, stage = 'not-executed', retention = 'durable'
        WHERE receipt_key = ?
      `).run(resultJson, this.storageBytes(key, digest, resultJson, receipt.binding_json), key);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): McpToolResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.selectRow(key);
      if (!row || row.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
      const record = this.recordOfRow(key, row);
      if (expectedBinding && JSON.stringify(record.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
      const receipt: Receipt = {
        digest, ...(record.result ? { result: record.result } : {}),
        ...(record.recoveryResult ? { recoveryResult: record.recoveryResult } : {}),
        ...(record.stage ? { stage: record.stage } : {}),
      };
      const settled = receiptSettlement(receipt, result, stage, recovery);
      if (settled.receipt !== receipt) {
        const resultJson = settled.receipt.result ? JSON.stringify(settled.receipt.result) : null;
        const recoveryJson = settled.receipt.recoveryResult ? JSON.stringify(settled.receipt.recoveryResult) : null;
        this.db.query<unknown, [string | null, string | null, number, string | null, string]>(`
          UPDATE mcp_receipts
          SET result_json = ?, recovery_result_json = ?, storage_bytes = ?, stage = ?, retention = 'durable'
          WHERE receipt_key = ?
        `).run(resultJson, recoveryJson,
          this.storageBytes(key, digest, resultJson, row.binding_json, recoveryJson), settled.receipt.stage ?? null, key);
      }
      this.db.exec("COMMIT");
      return settled.result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private selectRow(key: string): StoredSqliteReceipt | null {
    return this.db.query<StoredSqliteReceipt, [string]>(`
      SELECT digest, result_json, recovery_result_json, claimed_at, binding_json, stage
      FROM mcp_receipts
      WHERE receipt_key = ?
    `).get(key);
  }

  private recordOfRow(key: string, receipt: StoredSqliteReceipt): McpReceiptRecord {
    const parts = receiptKeyParts(key);
    let binding: McpRequestBinding | null = null;
    if (receipt.binding_json !== null) {
      let parsed: unknown;
      try {
        parsed = parseSqliteJson(receipt.binding_json, this.db);
      } catch (error) {
        throw new Error("invalid MCP receipt database binding JSON", { cause: error });
      }
      if (!validRequestBinding(parsed, parts?.toolName, parts?.requestId)) throw new Error("invalid MCP receipt database binding");
      binding = parsed;
    }
    const recoveryResult = receipt.recovery_result_json === null ? null : this.parseResult(key, receipt.recovery_result_json);
    if (recoveryResult && !terminalReceiptResult(recoveryResult)) throw new Error("invalid MCP terminal recovery result");
    return {
      digest: logicalReceiptDigest({ digest: receipt.digest, binding: binding ?? undefined }),
      ...(recoveryResult ? { recoveryResult } : {}),
      result: receipt.result_json === null ? null : this.parseResult(key, receipt.result_json),
      binding,
      stage: isDispatchStage(receipt.stage) ? receipt.stage : receipt.result_json === null ? null : "settled",
    };
  }

  close(): void {
    this.db.close();
  }

  /**
   * Creates the tables and adds every column a database from an earlier
   * schema lacks, in ONE write transaction under the startup owner's fence.
   * Other processes only validate the schema the Viewer prepared. The write
   * lock serializes inspection and migration by permitted startup owners.
   */
  private initializeSchema(): void {
    assertStateStartupMutation(path.dirname(this.filename), "MCP receipts schema preparation");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_receipt_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_receipts (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          receipt_key TEXT NOT NULL UNIQUE,
          digest TEXT NOT NULL,
          retention TEXT NOT NULL CHECK(retention IN ('bounded', 'durable')),
          result_json TEXT,
          storage_bytes INTEGER NOT NULL,
          claimed_at INTEGER NOT NULL
        );
      `);
      receiptIndexes.install(this.db, path.dirname(this.filename));
      /* #1490: the bound identity and dispatch stage of a recoverable mutation.
         Added in place so an existing database keeps every row it holds; rows
         from before carry NULL in both and are read as legacy. */
      const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipts)").all().map((column) => column.name));
      if (!columns.has("binding_json")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN binding_json TEXT");
      if (!columns.has("stage")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN stage TEXT");
      if (!columns.has("recovery_result_json")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN recovery_result_json TEXT");
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private importLegacyFile(legacyFilePath: string | undefined): void {
    if (!legacyFilePath || this.meta("legacy_import_v2") === "complete") return;
    let state: ReceiptFile;
    try {
      state = readReceiptFile(legacyFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!fs.existsSync(legacyFilePath)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.query<unknown, [string, string, ReceiptRetention, string | null, number, number, string | null, string | null, string | null]>(`
        INSERT OR IGNORE INTO mcp_receipts(
          receipt_key, digest, retention, result_json, storage_bytes, claimed_at, binding_json, stage, recovery_result_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let claimedAt = this.now() - Object.keys(state.readReceipts).length - Object.keys(state.mutationReceipts).length;
      const importCollection = (receipts: Record<string, Receipt>, retention: ReceiptRetention) => {
        for (const [key, receipt] of Object.entries(receipts)) {
          const resultJson = receipt.result === undefined ? null : JSON.stringify(receipt.result);
          const bindingJson = receipt.binding === undefined ? null : JSON.stringify(receipt.binding);
          const recoveryJson = receipt.recoveryResult === undefined ? null : JSON.stringify(receipt.recoveryResult);
          insert.run(
            key, receipt.digest, retention, resultJson,
            this.storageBytes(key, receipt.digest, resultJson, bindingJson, recoveryJson), claimedAt, bindingJson, receipt.stage ?? null, recoveryJson,
          );
          claimedAt += 1;
        }
      };
      importCollection(state.mutationReceipts, "durable");
      importCollection(state.readReceipts, "bounded");
      this.pruneBoundedReceipts(this.now());
      this.db.query<unknown, [string, string]>(`
        INSERT INTO mcp_receipt_meta(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run("legacy_import_v2", "complete");
      this.db.exec("COMMIT");
      /* The legacy payload can be much larger than the retained read budget.
         Compact once after its one-time import so deleted response pages never
         become the new long-lived database baseline. */
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private pruneBoundedReceipts(now: number): void {
    /* Bounded reads have a lease longer than the SDK's 30-second call budget.
       A crash cannot strand their claims forever; after the lease, a restart or
       any later receipt transaction removes them before completed replay rows
       are considered for count/byte retention. Durable mutation claims never
       enter this expiry path. */
    this.db.query<unknown, [number]>(`
      DELETE FROM mcp_receipts
      WHERE retention = 'bounded'
        AND result_json IS NULL
        AND claimed_at <= ?
    `).run(now - this.boundedPendingTtlMs);
    this.db.query<unknown, [number]>(`
      DELETE FROM mcp_receipts
      WHERE sequence IN (
        SELECT sequence
        FROM mcp_receipts
        WHERE retention = 'bounded' AND result_json IS NOT NULL
        ORDER BY sequence ASC
        LIMIT MAX(0, (
          SELECT COUNT(*) - ? FROM mcp_receipts WHERE retention = 'bounded'
        ))
      )
    `).run(this.readReceiptCountCap);
    const aggregate = this.db.query<{ storage_bytes: number }, []>(`
      SELECT COALESCE(SUM(storage_bytes), 0) AS storage_bytes
      FROM mcp_receipts
      WHERE retention = 'bounded'
    `).get()?.storage_bytes ?? 0;
    let excessBytes = aggregate - this.readReceiptByteCap;
    if (excessBytes <= 0) return;
    const completed = this.db.query<{ sequence: number; storage_bytes: number }, []>(`
      SELECT sequence, storage_bytes
      FROM mcp_receipts
      WHERE retention = 'bounded' AND result_json IS NOT NULL
      ORDER BY sequence ASC
    `).all();
    const expired: number[] = [];
    for (const receipt of completed) {
      if (excessBytes <= 0) break;
      expired.push(receipt.sequence);
      excessBytes -= receipt.storage_bytes;
    }
    const remove = this.db.query<unknown, [number]>("DELETE FROM mcp_receipts WHERE sequence = ?");
    for (const sequence of expired) remove.run(sequence);
  }

  private parseResult(key: string, serialized: string): McpToolResult {
    let parsed: unknown;
    try {
      parsed = parseSqliteJson(serialized, this.db);
    } catch (error) {
      throw new Error("invalid MCP receipt database result JSON", { cause: error });
    }
    const parts = receiptKeyParts(key);
    if (!parts || !validReceiptResult(parsed, parts.toolName, parts.requestId)) {
      throw new Error("invalid MCP receipt database result");
    }
    return parsed;
  }

  private storageBytes(key: string, digest: string, resultJson: string | null, bindingJson: string | null = null, recoveryJson: string | null = null): number {
    return Buffer.byteLength(key)
      + Buffer.byteLength(digest)
      + (resultJson === null ? 0 : Buffer.byteLength(resultJson))
      + (bindingJson === null ? 0 : Buffer.byteLength(bindingJson))
      + (recoveryJson === null ? 0 : Buffer.byteLength(recoveryJson));
  }

  private meta(key: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM mcp_receipt_meta WHERE key = ?").get(key)?.value ?? null;
  }

  private secureFiles(): void {
    for (const target of [this.filename, `${this.filename}-wal`, `${this.filename}-shm`]) {
      try {
        fs.chmodSync(target, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

/** Retry only receipt transactions, never the tool binding they protect. Each
 * failed attempt has rolled back before yielding, including schema startup. */
export async function openAsyncMcpReceiptStore(
  filename: string,
  options: Omit<SqliteMcpReceiptStoreOptions, "busyTimeoutMs"> = {},
): Promise<McpRecoveryReceiptStore & { close(): void }> {
  const attempt = <T>(phase: string, operation: () => T): Promise<T> =>
    withViewerOperation("mcp.receipts", () => waitForStateLock(`mcp.receipts.${phase}`,
      () => stateLockAttempt(`mcp.receipts.${phase}`, operation, "mcp-receipts"),
      { waitMs: 5000, subject: "mcp-receipts" }));
  const store = await attempt("initialize", () => new SqliteMcpReceiptStore(filename, { ...options, busyTimeoutMs: 0 }));
  return {
    claim: (...args) => attempt("claim", () => store.claim(...args)),
    complete: (...args) => attempt("complete", () => store.complete(...args)),
    release: (...args) => attempt("release", () => store.release(...args)),
    lookup: (...args) => attempt("lookup", () => store.lookup(...args)),
    markDispatching: (...args) => attempt("dispatch", () => store.markDispatching(...args)),
    bindCreatedTarget: (...args) => attempt("bind", () => store.bindCreatedTarget(...args)),
    fenceUndispatched: (...args) => attempt("fence", () => store.fenceUndispatched(...args)),
    settle: (...args) => attempt("settle", () => store.settle(...args)),
    close: () => store.close(),
  };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stable(child)]));
}

export function requestDigest(toolName: McpToolName, args: McpToolArgs): string {
  return crypto.createHash("sha256").update(JSON.stringify(stable({ toolName, args }))).digest("hex");
}

function clientRequestId(args: McpToolArgs): string | null {
  return typeof args.clientRequestId === "string" && args.clientRequestId.trim() ? args.clientRequestId.trim() : null;
}

function failure(
  toolName: string,
  requestId: string | null,
  code: string,
  error: string,
  retryable: boolean,
  replayed = false,
  details?: McpToolPayload,
): McpToolFailure {
  return { ok: false, toolName, clientRequestId: requestId, replayed, error, code, retryable, ...(details ? { details } : {}) };
}

export interface McpToolService {
  callTool(toolName: string, args: McpToolArgs, context?: McpToolCallContext): Promise<McpToolResult>;
}

type McpTimingOutcome = "success" | "failure" | "replay" | "conflict" | "pending" | "deadline" | "cancelled";
type McpTimingPhase = "caller" | "http" | "claim" | "binding" | "completion" | "serialization" | "serviceTotal" | "replay";

interface McpToolTimingSample {
  toolName: McpToolName;
  outcome: McpTimingOutcome;
  phases: Partial<Record<McpTimingPhase, number>>;
  resultSizeBytes?: number;
  deadlineBudgetMs?: number;
  unfinishedAgeMs?: number;
}

export interface McpAggregateMeasure {
  samples: number;
  total: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface McpToolTimingSummary {
  toolName: McpToolName;
  calls: number;
  outcomes: Record<McpTimingOutcome, number>;
  phases: Record<McpTimingPhase, McpAggregateMeasure>;
  resultSizeBytes: McpAggregateMeasure;
  deadline: {
    callsWithDeadline: number;
    exceeded: number;
    budgetMs: McpAggregateMeasure;
  };
  cancellation: { cancelled: number };
  unfinishedAgeMs: McpAggregateMeasure;
}

const TIMING_SAMPLE_CAP = 2_048;

class AggregateMeasure {
  private readonly recent: number[] = [];
  private count = 0;
  private total = 0;
  private maximum = 0;

  add(value: number | undefined): void {
    if (value === undefined || !Number.isFinite(value) || value < 0) return;
    this.count += 1;
    this.total += value;
    this.maximum = Math.max(this.maximum, value);
    if (this.recent.length < TIMING_SAMPLE_CAP) this.recent.push(value);
    else this.recent[(this.count - 1) % TIMING_SAMPLE_CAP] = value;
  }

  snapshot(): McpAggregateMeasure {
    const values = this.recent.toSorted((left, right) => left - right);
    const percentile = (quantile: number) => values.length
      ? values[Math.max(0, Math.ceil(values.length * quantile) - 1)]!
      : 0;
    return {
      samples: this.count,
      total: this.total,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: this.maximum,
    };
  }
}

type MutableToolTiming = {
  calls: number;
  outcomes: Record<McpTimingOutcome, number>;
  phases: Record<McpTimingPhase, AggregateMeasure>;
  resultSizeBytes: AggregateMeasure;
  deadlineBudgetMs: AggregateMeasure;
  unfinishedAgeMs: AggregateMeasure;
};

const MCP_TIMING_OUTCOMES: McpTimingOutcome[] = [
  "success", "failure", "replay", "conflict", "pending", "deadline", "cancelled",
];
const MCP_TIMING_PHASES: McpTimingPhase[] = [
  "caller", "http", "claim", "binding", "completion", "serialization", "serviceTotal", "replay",
];

function mutableToolTiming(): MutableToolTiming {
  return {
    calls: 0,
    outcomes: Object.fromEntries(MCP_TIMING_OUTCOMES.map((outcome) => [outcome, 0])) as Record<McpTimingOutcome, number>,
    phases: Object.fromEntries(MCP_TIMING_PHASES.map((phase) => [phase, new AggregateMeasure()])) as Record<McpTimingPhase, AggregateMeasure>,
    resultSizeBytes: new AggregateMeasure(),
    deadlineBudgetMs: new AggregateMeasure(),
    unfinishedAgeMs: new AggregateMeasure(),
  };
}

/** Numeric-only per-tool aggregates. No request or response values enter this module. */
export class McpToolTimingAggregate {
  private readonly tools = new Map<McpToolName, MutableToolTiming>(
    MCP_TOOL_NAMES.map((toolName) => [toolName, mutableToolTiming()]),
  );

  observe(sample: McpToolTimingSample): void {
    const timing = this.tools.get(sample.toolName)!;
    timing.calls += 1;
    timing.outcomes[sample.outcome] += 1;
    for (const phase of MCP_TIMING_PHASES) timing.phases[phase].add(sample.phases[phase]);
    timing.resultSizeBytes.add(sample.resultSizeBytes);
    timing.deadlineBudgetMs.add(sample.deadlineBudgetMs);
    timing.unfinishedAgeMs.add(sample.unfinishedAgeMs);
  }

  snapshot(): McpToolTimingSummary[] {
    return MCP_TOOL_NAMES.map((toolName) => {
      const timing = this.tools.get(toolName)!;
      return {
        toolName,
        calls: timing.calls,
        outcomes: { ...timing.outcomes },
        phases: Object.fromEntries(MCP_TIMING_PHASES.map((phase) => [phase, timing.phases[phase].snapshot()])) as Record<McpTimingPhase, McpAggregateMeasure>,
        resultSizeBytes: timing.resultSizeBytes.snapshot(),
        deadline: {
          callsWithDeadline: timing.deadlineBudgetMs.snapshot().samples,
          exceeded: timing.outcomes.deadline,
          budgetMs: timing.deadlineBudgetMs.snapshot(),
        },
        cancellation: { cancelled: timing.outcomes.cancelled },
        unfinishedAgeMs: timing.unfinishedAgeMs.snapshot(),
      };
    });
  }
}

const productionMcpToolTimings = new McpToolTimingAggregate();

export function mcpToolTimingSnapshot(): McpToolTimingSummary[] {
  return productionMcpToolTimings.snapshot();
}

export interface McpToolServiceOptions {
  timings?: McpToolTimingAggregate;
  /** #1490: the tools whose claim is bound to the caller before dispatch and
      recoverable under the original clientRequestId afterwards. Requires a
      store that {@link supportsMcpRecovery}. */
  recovery?: Partial<Record<McpToolName, McpRecoverableTool>>;
}

/** The closed outcome vocabulary of original-key recovery (#1490). */
export type McpRecoveryOutcome = "accepted" | "in-flight" | "settled" | "not-executed" | "history-expired" | "unknown";

/** What a caller may do next, stated on the answer rather than implied by
    `retryable`. `original-key-lookup` is the ONLY permitted action on an
    unknown or open outcome: never a new key, never an automatic resend. */
export type McpRecoveryNextAction = "original-key-lookup" | "follow-disposition" | "new-request-permitted" | "correct-request" | "manual-check";

export interface McpRecoveryEvidence {
  /** A downstream admission CAS fenced this exact attempt before any effect. */
  seatMessageFenced?: true;
  outcome: McpRecoveryOutcome;
  /** Provenance of this answer: which durable record or journal supplied it,
      or `none` when nothing was found. */
  evidence: string;
  reason: string | null;
  /** Every actual identifier the evidence carries (operationId, launchId,
      conversationId, transcriptPath, deliveryId). Empty when nothing was found. */
  ids: Record<string, string>;
  /** Terminal facts for a settled outcome: the actual state, resend guidance,
      duplicate risk, or the recorded error. */
  facts?: McpToolPayload;
  /** For a legacy record (claimed before bindings existed): whether existing
      durable evidence establishes that the CURRENT caller owns it. Anything
      but `established` discloses nothing. */
  ownership?: "established" | "unknown";
}

export interface McpRecoverableTool {
  /** Resolve the server-derived caller and target for fresh admission. Runs
      before receipt access unless bindForRecovery authenticates that access first. */
  bind(args: McpToolArgs): McpRequestBindingInput | Promise<McpRequestBindingInput>;
  /** Fresh-request admission after an absent receipt lookup, before any claim.
      Existing receipts retain their recorded caller and digest checks. */
  authorizeClaim?(args: McpToolArgs, binding: McpRequestBindingInput): void | Promise<void>;
  /** Authenticate recovery without resolving a mutable target name. Existing
      receipts supply their own target; absent receipts still run bind before admission. */
  bindForRecovery?(args: McpToolArgs): McpRequestBindingInput | Promise<McpRequestBindingInput>;
  /** Synchronous native session fence before claim, dispatch or disclosure. */
  currentCaller?(): McpRequestCaller;
  /** Read downstream evidence, optionally fencing an unadmitted attempt.
      Must never dispatch, enqueue, retry, withdraw or spawn. */
  recover(binding: McpRequestBinding, options: { legacy: boolean; context?: McpToolCallContext; args?: McpToolArgs; fenceAdmission?: boolean }): Promise<McpRecoveryEvidence>;
}

/**
 * Thrown by a binding whose one dispatch may have reached the server without
 * an answer coming back: a timeout after the request was written, a reset, an
 * unreadable body, a proxy status that says nothing about the upstream. The
 * service reports it as `unknown` and never redispatches.
 */
export class McpDispatchUncertainError extends Error {
  constructor(message: string, readonly details: McpToolPayload = {}) {
    super(message);
    this.name = "McpDispatchUncertainError";
  }
}

/**
 * Thrown by the transport when it can PROVE the request never left this
 * process: the kernel refused the connection, so no byte was written and the
 * server did nothing. The one transport failure that closes an attempt as
 * not-executed.
 */
export class McpDispatchNotExecutedError extends Error {
  /** What the server said when it refused before doing anything, kept on
      the settled answer. */
  readonly details: McpToolPayload;

  constructor(message: string, details: McpToolPayload = {}) {
    super(message);
    this.name = "McpDispatchNotExecutedError";
    this.details = details;
  }
}

/**
 * The server's own answer to the one dispatch: a JSON verdict with a status.
 * Carries every id the verdict named. Distinct from a refusal a binding raises
 * on its own, so the service knows this one came back from the server.
 */
export class McpDispatchVerdictError extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload & { status: number }) {
    super(message, details);
    this.name = "McpDispatchVerdictError";
  }
}

/** A final dispatch was affirmatively refused after an earlier effect was
    confirmed. The binding preserves that effect separately; the composite
    request closes with a refusal and cannot authorize another creation. */
export class McpDispatchSettledRefusalError extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload) {
    super(message, {
      ...details,
      outcome: "settled",
      evidence: "dispatch-refused",
      nextAction: "follow-disposition",
    });
    this.name = "McpDispatchSettledRefusalError";
  }
}

function sameCaller(recorded: McpRequestCaller, current: McpRequestCaller, toolName: McpToolName): boolean {
  return recorded.kind === current.kind
    && recorded.project === current.project
    && (recorded.conversationId === current.conversationId
      || (toolName !== "send_message_to_orchestrator" && recorded.conversationId !== null
        && (current.predecessors ?? []).includes(recorded.conversationId)));
}

function identifiedCaller(caller: McpRequestCaller): boolean {
  return caller.kind === "root" || (caller.kind === "worker" && caller.conversationId !== null);
}

/** The string-valued ids a refusal carried, kept on an uncertain answer. */
function stringIds(details: McpToolPayload): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const name of ["operationId", "launchId", "conversationId", "deliveryId", "transcriptPath"]) {
    const value = details[name];
    if (typeof value === "string" && value) ids[name] = value;
  }
  return ids;
}

function nextActionFor(outcome: McpRecoveryOutcome): McpRecoveryNextAction {
  if (outcome === "history-expired") return "manual-check";
  if (outcome === "settled") return "follow-disposition";
  if (outcome === "not-executed") return "new-request-permitted";
  return "original-key-lookup";
}

const RECOVERY_NOT_PERMITTED = "this clientRequestId cannot be recovered by this caller";
const CALLER_UNIDENTIFIED = "the caller's identity could not be established, so this mutation is refused before anything is claimed or dispatched";

/* Recovery that closes an attempt as not-executed proves only that nothing
   ran; the reason the Viewer gave for refusing the dispatch is what the caller
   has to act on (an engine signed out, a credential store that cannot be read).
   Keep that answer in front of the closing reason instead of dropping it. */
function withDispatchCause(evidence: McpRecoveryEvidence, dispatchError: string): McpRecoveryEvidence {
  if (evidence.outcome !== "not-executed" || !dispatchError.trim()) return evidence;
  return {
    ...evidence,
    reason: evidence.reason ? `${dispatchError}; ${evidence.reason}` : dispatchError,
    facts: { ...(evidence.facts ?? {}), dispatchError },
  };
}

function recoveryAnswer(
  toolName: McpToolName,
  requestId: string,
  evidence: McpRecoveryEvidence,
  replayed: boolean,
  original?: McpToolResult | null,
): McpToolResult {
  const shared: McpToolPayload = {
    recovered: true,
    outcome: evidence.outcome,
    evidence: evidence.evidence,
    reason: evidence.reason,
    nextAction: nextActionFor(evidence.outcome),
    ...evidence.ids,
    ...(evidence.facts ?? {}),
    ...(original ? { original } : {}),
  };
  if (evidence.outcome === "unknown") {
    return failure(
      toolName,
      requestId,
      "outcome_unknown",
      evidence.reason ?? "the outcome of this request is unknown; look it up again under the same clientRequestId",
      false,
      replayed,
      shared,
    );
  }
  if (evidence.outcome === "history-expired") {
    return failure(toolName, requestId, "history_expired", evidence.reason ?? "Check delivery manually before sending again.", false, replayed, shared);
  }
  if (evidence.outcome === "not-executed") {
    return failure(
      toolName,
      requestId,
      "not_executed",
      evidence.reason ?? "this request was never dispatched and the attempt is permanently closed",
      true,
      replayed,
      shared,
    );
  }
  return { ...shared, ok: true, toolName, clientRequestId: requestId, replayed };
}

/** Generic board replies cannot expose task-private review history. */
function withoutPrototypeTaskFields<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  const visit = (item: unknown): unknown => {
    if (!item || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return item;
    if (Array.isArray(item)) {
      const copy: unknown[] = []; seen.set(item, copy);
      for (const child of item) copy.push(visit(child));
      return copy;
    }
    const record = item as Record<string, unknown>;
    const task = typeof record.id === "string" && typeof record.project === "string" && typeof record.status === "string";
    const copy: Record<string, unknown> = {}; seen.set(item, copy);
    for (const [key, child] of Object.entries(record)) {
      if (task && ["prototypeReviews", "prototypeReviewReplica", "prototypeReview"].includes(key)) continue;
      Object.defineProperty(copy, key, { value: visit(child), enumerable: true, writable: true, configurable: true });
    }
    return copy;
  };
  return visit(value) as T;
}

export function createMcpToolService(
  bindings: McpToolBindings,
  receipts: McpReceiptStore,
  /** #691 §6: the per-identity fence. Absent means "no fence", which is what every
      existing caller of this factory means and gets. */
  policy?: McpToolPolicy,
  options: McpToolServiceOptions = {},
): McpToolService {
  const inFlight = new Map<string, { digest: string; result: Promise<McpToolResult> }>();
  // A failed local dispatch marker proves this invocation never called the
  // binding. Retain that proof if its owner-bound claim release is temporarily
  // unavailable, so a same-process retry can finish cleanup before claiming.
  const pendingLocalReleases = new Map<string, { digest: string; binding: McpRequestBinding; store: McpRecoveryReceiptStore }>();
  const service: McpToolService = {
    callTool: async function callTool(toolName: string, args: McpToolArgs, context: McpToolCallContext = {}): Promise<McpToolResult> {
      if (!(MCP_TOOL_NAMES as readonly string[]).includes(toolName)) {
        return failure(toolName, clientRequestId(args), "unknown_tool", `Unknown viewer tool: ${toolName}`, false);
      }
      if (args && typeof args === "object" && "nativeCallerProof" in args) {
        const { nativeCallerProof, ...logicalArgs } = args;
        if (nativeCallerProof !== undefined && (typeof nativeCallerProof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nativeCallerProof))) {
          return failure(toolName, clientRequestId(args), "invalid_request", "nativeCallerProof must be a hook-generated proof; do not invent or copy it", false);
        }
        return runWithNativeCallProof(typeof nativeCallerProof === "string" ? nativeCallerProof : undefined, toolName, logicalArgs,
          () => callTool(toolName, logicalArgs, context));
      }
      const typedTool = toolName as McpToolName;
      const pageCaller = mcpPageCursorCaller();
      const normalized = normalizeBoundedMcpNumerics(typedTool, args);
      let effectiveArgs = normalized.args;
      if (typedTool === "search_memory" && typeof effectiveArgs.clientRequestId === "string"
        && effectiveArgs.clientRequestId.trim().length > 256) {
        return failure(typedTool, null, "invalid_request", "clientRequestId must be at most 256 characters for search_memory", false);
      }
      const callStartedAt = performance.now();
      const phaseDurations: Partial<Record<McpTimingPhase, number>> = {};
      context = { ...context, recordTiming: (phase, milliseconds) => {
        phaseDurations[phase] = (phaseDurations[phase] ?? 0) + milliseconds;
      } };
      const permit = () => {
        const startedAt = performance.now();
        try { return policy?.permit(typedTool, effectiveArgs); }
        finally { phaseDurations.caller = (phaseDurations.caller ?? 0) + performance.now() - startedAt; }
      };
      const measure = async <T>(phase: McpTimingPhase, run: () => T | Promise<T>): Promise<T> => {
        const startedAt = performance.now();
        try { return await run(); }
        finally { phaseDurations[phase] = (phaseDurations[phase] ?? 0) + performance.now() - startedAt; }
      };
      try {
      const deadlineBudgetMs = context.deadlineAt === undefined
        ? undefined
        : Math.max(0, context.deadlineAt - Date.now());
      const finish = (result: McpToolResult, outcome: McpTimingOutcome, unfinishedAgeMs?: number): McpToolResult => {
        if (!result.replayed) result = bindMcpPageCursorResult(typedTool, result, pageCaller);
        result = withoutPrototypeTaskFields(result);
        context.assertResult?.(result);
        // Receipt identities and acknowledgement digests are protocol values.
        // The consumer must receive the exact bytes the custody ledger stores.
        if (effectiveArgs.full !== true) result = shortIdsInAnswer(result);
        const serializationStartedAt = performance.now();
        let resultSizeBytes: number | undefined;
        try {
          resultSizeBytes = Buffer.byteLength(JSON.stringify(result));
        } catch { /* timing must never change a tool outcome */ }
        phaseDurations.serialization = performance.now() - serializationStartedAt;
        phaseDurations.serviceTotal = serializationStartedAt - callStartedAt;
        options.timings?.observe({
          toolName: typedTool,
          outcome,
          phases: phaseDurations,
          resultSizeBytes,
          deadlineBudgetMs,
          unfinishedAgeMs,
        });
        return result;
      };
      // Activity resolves project scope after recovering verified host identities;
      // the generic directory can still be missing a newly launched project.
      try {
        if (typedTool !== "agent_activity") effectiveArgs = await measure("caller", () => normalizeShortIdArgs(effectiveArgs, context));
        /* Task keys (docs/design/task-keys.md §5) resolve to ids before any tool reads them. */
        effectiveArgs = await measure("caller", () => normalizeTaskKeyArgs(typedTool, effectiveArgs));
      }
      catch (error) {
        const rawDetails = error !== null && typeof error === "object" && "details" in error ? error.details : undefined;
        const details = isRecord(rawDetails) ? rawDetails : {};
        return finish(failure(typedTool, clientRequestId(args), String(details.code ?? "tool_failed"),
          error instanceof Error ? error.message : String(error), details.code === undefined, false, details),
          context.signal?.aborted ? "cancelled" : "failure");
      }
      const retention: ReceiptRetention = MUTATING_MCP_TOOL_NAMES.has(typedTool) ? "durable" : "bounded";
      const requestId = clientRequestId(effectiveArgs);
      // Omitted keys on pure reads mean a fresh observation, without a receipt.
      // Private reads bypass receipts with explicit keys too; other keyed reads replay below.
      if (RECEIPT_FREE_READ_TOOLS.has(typedTool) || (typedTool === "backfill_worktree_projects" && effectiveArgs.dryRun !== false)
        || (effectiveArgs.clientRequestId === undefined && OPTIONAL_READ_KEY_TOOLS.has(typedTool))) {
        const verdict = permit();
        if (verdict && !verdict.allowed) return finish(failure(typedTool, null, verdict.code, verdict.error, verdict.retryable === true), "failure");
        try {
          await measure("caller", async () => bindings[typedTool].authorizeReceipt?.(effectiveArgs));
          if (context.signal?.aborted) throw context.signal.reason;
          const payload = await measure("binding", () => bindings[typedTool](effectiveArgs, context));
          if (context.signal?.aborted) throw context.signal.reason;
          return finish({ ...payload, ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true, toolName: typedTool, clientRequestId: null, replayed: false }, "success");
        } catch (error) {
          const reason = context.signal?.aborted ? context.signal.reason : error;
          const outcome = reason instanceof DeadlineExceededError ? "deadline" : context.signal?.aborted ? "cancelled" : "failure";
          return finish(failure(typedTool, null,
            error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
            reason instanceof Error ? reason.message : String(reason), true, false,
            error instanceof McpToolRefusal ? error.details : undefined), outcome);
        }
      }
      if (!requestId) return finish(failure(toolName, null, "invalid_request", "clientRequestId is required", false), "failure");
      const recoverable = options.recovery?.[typedTool] ?? null;
      const recoveryStore = recoverable && supportsMcpRecovery(receipts) ? receipts : null;
      if (recoverable && !recoveryStore) throw new Error(`MCP receipt store cannot recover ${typedTool}`);

      /* Refused before the receipt is claimed, on purpose. A refusal is a
         property of who is calling, not of the operation, so it must not burn the
         clientRequestId — the same call becomes legitimate the moment the operator
         grants the tool, and a spent receipt would answer it with a stale no. */
      const verdict = permit();
      if (verdict && !verdict.allowed) {
        return finish(failure(typedTool, requestId, verdict.code, verdict.error, verdict.retryable === true), "failure");
      }
      try {
        const authorize = bindings[typedTool].authorizeReceipt;
        if (authorize) await authorize(effectiveArgs);
      } catch (error) {
        return finish(failure(typedTool, requestId,
          error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
          error instanceof Error ? error.message : String(error),
          error instanceof McpToolRefusal && error.details.retryable === true, false,
          error instanceof McpToolRefusal ? error.details : undefined), "failure");
      }
      let scope: string | null;
      try {
        scope = await measure("caller", async () => await bindings[typedTool].receiptScope?.(effectiveArgs, context) ?? null);
      } catch (error) {
        // Nothing is claimed yet, so the same key may be tried again as it is.
        if (error instanceof McpToolRefusal && error.details.code === "short_id_ambiguous") {
          return finish(failure(typedTool, requestId, "short_id_ambiguous", error.message, false, false, error.details), "failure");
        }
        return finish(failure(typedTool, requestId, "tool_failed", error instanceof Error ? error.message : String(error), true), "failure");
      }

      /* #1490: `recoveryOnly` decides only whether an absent claim may start
         work, so it is excluded from the digest — the same logical call with
         and without it is one call. */
      const recoveryOnly = recoverable !== null && effectiveArgs.recoveryOnly === true;
      const digestArgs: McpToolArgs = recoverable
        ? Object.fromEntries(Object.entries(effectiveArgs).filter(([name]) => name !== "recoveryOnly"))
        : effectiveArgs;
      const canonicalArgs = bindings[typedTool].canonicalizeReceiptArgs?.(digestArgs) ?? digestArgs;
      const digest = requestDigest(typedTool, canonicalArgs);
      const key = receiptKey(typedTool, requestId, scope);
      const finishReceipt = trackMcpClaim(key, digest);
      try {
      /* A recoverable mutation never joins an in-process duplicate: who is
         calling is decided first, and every later call under the key — in
         this process or another — is answered from the durable record. */
      const active = recoverable ? undefined : inFlight.get(key);
      if (active) {
        if (active.digest !== digest) {
          return finish(failure(toolName, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true), "conflict");
        }
        const replayStartedAt = performance.now();
        const replayed = { ...await active.result, replayed: true };
        phaseDurations.replay = performance.now() - replayStartedAt;
        return finish(replayed, "replay");
      }
      let outcome: McpTimingOutcome = "failure";
      let revalidateNative: () => McpToolResult | null = () => null;
      let unfinishedAgeMs: number | undefined;
      const recoverableCall = async (tool: McpRecoverableTool, store: McpRecoveryReceiptStore): Promise<McpToolResult> => {
        /* Authority first, before the store is read: who is calling decides
           what may be disclosed, so it cannot be learned from the answer. A
           refusal here burns nothing — no claim exists yet. */
        let bound: McpRequestBindingInput;
        const callerStartedAt = performance.now();
        try {
          bound = await (tool.bindForRecovery ?? tool.bind)(digestArgs);
        } catch (error) {
          outcome = "failure";
          return failure(
            typedTool,
            requestId,
            error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
            error instanceof Error ? error.message : String(error),
            error instanceof McpUnadmittedRefusal && error.details.retryable === true,
            false,
            error instanceof McpToolRefusal ? error.details : undefined,
          );
        } finally {
          phaseDurations.caller = (phaseDurations.caller ?? 0) + performance.now() - callerStartedAt;
        }
        let binding: McpRequestBinding = {
          version: 1,
          toolName: typedTool,
          clientRequestId: requestId,
          ...bound,
          owner: { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
          claimedAt: new Date().toISOString(),
        };
        /* No identity, no claim: a mutation nobody could ever recover is not
           dispatched, and the refusal is the same whether or not the key
           exists, so it discloses nothing. */
        if (!identifiedCaller(binding.caller)) {
          outcome = "failure";
          return failure(typedTool, requestId, "caller_unidentified", `${CALLER_UNIDENTIFIED}. ${nativeAdmissionMessage(binding.caller.admission)}`, binding.caller.admission?.retryable ?? false, false);
        }
        const invocationProof = binding.caller.nativeProof;
        const sessionRefusal = (): McpToolResult | null => {
          if (!invocationProof) return null;
          let current: McpRequestCaller | undefined;
          try { current = tool.currentCaller?.(); } catch { /* Unavailable evidence grants no identity. */ }
          if (current && identifiedCaller(current) && current.conversationId === binding.caller.conversationId
            && current.nativeProof === invocationProof) return null;
          return failure(typedTool, requestId, "caller_unidentified", nativeAdmissionMessage(current?.admission ?? { reason: "session-changed", retryable: false }), false, false);
        };
        const assertSession = () => {
          const refusal = sessionRefusal();
          if (refusal && !refusal.ok) throw new McpToolRefusal(refusal.error, { code: "caller_unidentified", retryable: false });
        };
        revalidateNative = sessionRefusal;
        const initialSessionRefusal = sessionRefusal();
        if (initialSessionRefusal) return initialSessionRefusal;
        const notPermitted = () => {
          outcome = "failure";
          return failure(typedTool, requestId, "recovery_not_permitted", RECOVERY_NOT_PERMITTED, false, true);
        };
        /* A receipt row that cannot be read is exactly "unknown": nothing is
           claimed, dispatched or disclosed on its behalf, and the same key
           answers again once the store can be read. Never a thrown error —
           that would leave the caller with no outcome at all. */
        const unreadableReceipt = (cause: unknown, replayed: boolean): McpToolResult => {
          outcome = "failure";
          const message = cause instanceof Error ? cause.message : String(cause);
          return recoveryAnswer(typedTool, requestId, {
            outcome: "unknown",
            evidence: "mcp-receipt-unreadable",
            reason: `the receipt record for this clientRequestId could not be read (${message}); nothing was claimed, dispatched or disclosed, and its fate stays unknown until the record can be read again under the same key`,
            ids: {},
          }, replayed);
        };
        /* Downstream evidence that has failed to be read is unknown too, with
           the cause on the answer, and never a thrown error. */
        const readEvidence = (bound: McpRequestBinding, legacy: boolean, fenceAdmission = true): Promise<McpRecoveryEvidence> =>
          tool.recover(bound, { legacy, context, args: digestArgs, ...(fenceAdmission ? {} : { fenceAdmission: false }) }).catch((cause: unknown): McpRecoveryEvidence => ({
            outcome: "unknown",
            evidence: "none",
            reason: cause instanceof Error ? cause.message : String(cause),
            ids: {},
          }));
        const terminalResult = terminalReceiptResult;
        const readableStoredResult = async (): Promise<McpToolResult | null> => {
          const current = await store.lookup(key);
          if (!current?.result || current.digest !== digest || !current.binding
            || !sameCaller(current.binding.caller, binding.caller, typedTool)) return null;
          return current.recoveryResult ?? current.result;
        };
        /* Terminal downstream evidence becomes the row's answer, written
           conditionally: the first terminal answer wins, so a dispatch error
           that arrives after the work was proven delivered — or a late
           original response — can never replace it. Open outcomes are never
           written: the row stays open for the original response. An ordinary
           acceptance keeps its replay while terminal recovery is saved beside it. */
        const answerFromEvidence = async (
          evidence: McpRecoveryEvidence,
          replayed: boolean,
          original?: McpToolResult | null,
          evidenceBinding: McpRequestBinding = binding,
        ): Promise<McpToolResult> => {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          // Read again after the evidence lookup: another process may have
          // settled the operation while this read was pending or unavailable.
          let current: McpReceiptRecord | null;
          try {
            current = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, replayed);
          }
          if (current?.binding && !sameCaller(current.binding.caller, binding.caller, typedTool)) return notPermitted();
          if (current && current.digest !== digest) return notPermitted();
          // Contradictory ownership never licenses disclosure of cached IDs.
          if (evidence.ownership === "unknown") return recoveryAnswer(typedTool, requestId, evidence, replayed);
          const previous = current?.recoveryResult ?? current?.result ?? original;
          if (terminalResult(previous)) return {
            ...previous,
            ...(recoveryOnly && previous.ok ? {
              recovered: true, outcome: "settled", evidence: "mcp-receipt", nextAction: "follow-disposition",
              ...(!previous.recovered ? {
                original: previous,
                state: typedTool === "spawn_agent"
                  ? (previous.state === "settled" ? "completed" : previous.state)
                  : "delivered",
                ...(["send_message", "send_message_to_orchestrator"].includes(typedTool) ? { resend: "not-needed", duplicateRisk: false } : {}),
              } : {}),
            } : {}),
            replayed: true,
          };
          const answer = recoveryAnswer(typedTool, requestId, evidence, replayed, previous);
          if (evidence.seatMessageFenced && (!current?.binding
            || JSON.stringify(current.binding) !== JSON.stringify(evidenceBinding))) {
            return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt",
              reason: "The fenced attempt's receipt changed; look up the original key again.", ids: {} }, replayed);
          }
          if (evidence.outcome !== "settled" && evidence.outcome !== "not-executed" && evidence.outcome !== "history-expired") return answer;
          let stored: McpToolResult;
          try {
            stored = await store.settle(
              key,
              digest,
              answer,
              evidence.outcome === "not-executed" ? "not-executed" : "settled",
              true,
              evidenceBinding.target.identity?.startsWith("machine:") ? evidenceBinding : undefined,
            );
          } catch {
            // A failed write can race a successful terminal recovery.
            try {
              const current = await readableStoredResult();
              if (terminalResult(current)) return { ...current, replayed: true };
            } catch { /* The independently read evidence remains available. */ }
            if (evidence.seatMessageFenced) return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt", reason: "The fenced attempt could not be saved; look up the original key again.", ids: {},
            }, replayed);
            return answer;
          }
          return stored === answer ? answer : { ...stored, replayed: true };
        };
        const recoverRecord = async (record: McpReceiptRecord): Promise<McpToolResult> => {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          const recorded = record.binding;
          if (!recorded) {
            /* A legacy row: claimed before bindings existed, so ownership has
               to come from the downstream record itself or not at all. The
               row stays intact either way; what it holds is disclosed only to
               a caller the durable evidence names as its owner. */
            const evidence = await tool.recover(binding, { legacy: true, context, args: digestArgs });
            if (evidence.ownership !== "established") {
              outcome = "failure";
              return recoveryAnswer(typedTool, requestId, {
                outcome: "unknown",
                evidence: "legacy-receipt-unbound",
                reason: "this clientRequestId was claimed before caller bindings existed and no durable evidence establishes its owner; its fate is unknown",
                ids: {},
              }, true);
            }
            if (record.digest !== digest) {
              outcome = "conflict";
              return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
            }
            if (record.result && !recoveryOnly && (typedTool !== "spawn_agent" || terminalResult(record.result))) {
              outcome = "replay";
              return { ...record.result, replayed: true };
            }
            outcome = evidence.outcome === "unknown" ? "failure" : "replay";
            return recoveryAnswer(typedTool, requestId, evidence, true, record.result);
          }
          if (!sameCaller(recorded.caller, binding.caller, typedTool)) return notPermitted();
          if (record.digest !== digest) {
            outcome = "conflict";
            return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
          }
          // Older relay bindings omitted gateway authorship. Their cached
          // results may name another author's send and cannot license replay.
          if (typedTool === "send_message_to_orchestrator" && !recorded.sendPayload) return notPermitted();
          if (record.recoveryResult && (record.stage === "not-executed"
            || (!record.recoveryResult.ok && record.recoveryResult.details?.outcome === "history-expired"))) {
            outcome = "replay";
            return { ...record.recoveryResult, replayed: true };
          }
          // A remote acceptance may outlive its pruned delivery history.
          // Revalidate it so ordinary same-key replays also close on expiry.
          const remoteAcceptance = typedTool === "send_message_to_orchestrator"
            && recorded.target.identity?.startsWith("machine:") && record.result?.ok && !terminalResult(record.result);
          const pendingSpawn = typedTool === "spawn_agent" && record.result?.ok
            && !terminalResult(record.recoveryResult ?? record.result);
          if (record.result && (!recoveryOnly || record.stage === "not-executed") && !remoteAcceptance && !pendingSpawn) {
            outcome = "replay";
            return { ...(typedTool === "spawn_agent" ? record.recoveryResult ?? record.result : record.result), replayed: true };
          }
          if (typedTool === "send_message_to_orchestrator" && record.stage === "claimed" && recorded.target.identity?.startsWith("machine:")) {
            // The sender's fence also closes a stalled pre-dispatch owner.
            return answerFromEvidence(await readEvidence(recorded, false), true, record.result, recorded);
          }
          if (record.stage === "claimed") {
            /* Claimed and never marked dispatching. While its owner lives the
               dispatch may be a moment away; once the owner is gone the row
               can be closed for good, and only THEN does absence prove zero
               effect. Closing it is the permanent pre-dispatch fence: the
               owner's own markDispatching fails against it. */
            const alive = processOwnerAlive({ ...recorded.owner, token: "" });
            if (!alive) {
              const closed = recoveryAnswer(typedTool, requestId, {
                outcome: "not-executed",
                evidence: "mcp-receipt",
                reason: "the MCP process that claimed this request ended before it dispatched anything; the attempt is permanently closed",
                ids: {},
              }, false);
              let fenced: boolean;
              try {
                fenced = await store.fenceUndispatched(key, digest, closed);
              } catch (cause) {
                return unreadableReceipt(cause, true);
              }
              if (fenced) {
                outcome = "failure";
                return { ...closed, replayed: true };
              }
              let current: McpReceiptRecord | null;
              try {
                current = await store.lookup(key);
              } catch (cause) {
                return unreadableReceipt(cause, true);
              }
              if (current) return recoverRecord(current);
            }
            outcome = "failure";
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "mcp-receipt",
              reason: "the claim is held by a live MCP process that has not reported its dispatch; look it up again under the same clientRequestId",
              ids: {},
            }, true);
          }
          const admitted = recorded.target.identity?.startsWith("machine:") && record.result?.ok === true && typeof record.result.operationId === "string";
          const evidence = await readEvidence(recorded, false, !admitted);
          outcome = evidence.outcome === "unknown" ? "failure" : "replay";
          return answerFromEvidence(evidence, true, record.result, recorded);
        };
        const retryCandidate = (record: McpReceiptRecord): boolean => !recoveryOnly && record.digest === digest
          && !!record.binding && sameCaller(record.binding.caller, binding.caller, typedTool)
          && record.binding.toolName === "send_message_to_orchestrator" && !!record.binding.target.identity?.startsWith("machine:")
          && !!record.binding.target.project && record.stage === "not-executed" && retryableSeatFence(record.recoveryResult ?? record.result);
        const claimStartedAt = performance.now();
        if (tool.bindForRecovery) {
          let record: McpReceiptRecord | null;
          try {
            record = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, false);
          }
          if (record && !retryCandidate(record)) return recoverRecord(record);
          // An absent lookup is no admission verdict: the original may still
          // arrive. Resolve current names only when this call can admit work.
          if (!recoveryOnly) {
            try {
              const retry = record?.binding;
              const fresh = await tool.bind(retry ? { ...digestArgs, machine: retry.target.identity!.slice(8), project: retry.target.project } : digestArgs);
              if (!identifiedCaller(fresh.caller) || !sameCaller(binding.caller, fresh.caller, typedTool)) return notPermitted();
              if (invocationProof && fresh.caller.nativeProof !== invocationProof) return failure(typedTool, requestId, "caller_unidentified", nativeAdmissionMessage({ reason: "session-changed", retryable: false }), false, false);
              binding = { ...binding, ...fresh, ...(retry ? { downstreamKey: retry.downstreamKey } : {}),
                ...(fresh.seatMessageFence ? { seatMessageDigest: digest } : {}) };
            } catch (error) {
              return failure(typedTool, requestId,
                error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
                error instanceof Error ? error.message : String(error),
                error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
                error instanceof McpToolRefusal ? error.details : undefined);
            }
          }
        }
        if (recoveryOnly || tool.authorizeClaim) {
          let record: McpReceiptRecord | null;
          try {
            record = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, false);
          }
          phaseDurations.claim = performance.now() - claimStartedAt;
          if (record && !retryCandidate(record)) return recoverRecord(record);
          try {
            await tool.authorizeClaim?.(digestArgs, binding);
          } catch (error) {
            outcome = "failure";
            return failure(typedTool, requestId,
              error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
              error instanceof Error ? error.message : String(error),
              error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
              error instanceof McpToolRefusal ? error.details : undefined);
          }
          /* Nothing has claimed this key HERE — an observation, never a
             verdict: the original may be a moment from claiming it, in this
             process or another, and a lookup that wrote anything under the
             key would be the claim it promised never to make, cancelling that
             original. Nothing is written, and nothing downstream is read
             either: without a claim there is no durable binding that
             establishes whose work a downstream record under this key would
             be, so an answer built from it could hand one caller another's
             ids. The answer stays unknown while execution remains possible. */
          if (recoveryOnly) {
            outcome = "failure";
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "none",
              reason: "no claim exists for this clientRequestId yet; nothing was claimed, dispatched or read on its behalf, and the original call may still be on its way, so look it up again under the same key",
              ids: {},
            }, false);
          }
        }
        const beforeClaim = sessionRefusal(); if (beforeClaim) return beforeClaim;
        let claim: ReceiptClaim;
        try {
          claim = await store.claim(key, digest, retention, binding, invocationProof ? assertSession : undefined);
        } catch (cause) {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          return unreadableReceipt(cause, false);
        }
        phaseDurations.claim = performance.now() - claimStartedAt;
        if (claim.kind !== "fresh") {
          let record = claim.record ?? null;
          if (!record) {
            try {
              record = await store.lookup(key);
            } catch (cause) {
              return unreadableReceipt(cause, true);
            }
          }
          if (record) return recoverRecord(record);
          outcome = "failure";
          return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt", reason: "the receipt store could not be read consistently", ids: {} }, true);
        }
        const beforeDispatch = sessionRefusal();
        if (beforeDispatch) {
          try {
            if (binding.target.identity?.startsWith("machine:")) await store.fenceUndispatched(key, digest, beforeDispatch, binding);
            else await store.fenceUndispatched(key, digest, beforeDispatch);
          } catch { /* No dispatch; the live session is still refused. */ }
          return beforeDispatch;
        }
        /* The fence before the one dispatch. Failing here means another
           process closed the attempt between the claim and now. */
        let dispatching: boolean;
        try {
          dispatching = binding.target.identity?.startsWith("machine:")
            ? await store.markDispatching(key, digest, binding)
            : await store.markDispatching(key, digest);
        } catch (cause) {
          /* The claim is this process's and stays `claimed`: nothing was
             dispatched, and once this process is gone the row closes as
             not-executed. */
          return unreadableReceipt(cause, false);
        }
        if (!dispatching) {
          let current: McpReceiptRecord | null;
          try {
            current = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, true);
          }
          if (current) return recoverRecord(current);
          outcome = "failure";
          return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt", reason: "the claim disappeared before dispatch", ids: {} }, true);
        }
        const bindingStartedAt = performance.now();
        let settled: McpToolResult;
        const dispatch: McpDispatchTracker = { attempted: false };
        try {
          const payload = await bindings[typedTool](effectiveArgs, { ...context, binding, dispatch,
            assertCaller: assertSession,
            bindCreatedTarget: async (identity) => {
              if (!store.bindCreatedTarget || !await store.bindCreatedTarget(key, digest, binding, identity)) {
                throw new McpDispatchUncertainError("the created orchestrator recipient could not be durably bound; no message was dispatched");
              }
              binding.target = { ...binding.target, identity };
            },
          });
          settled = {
            ...payload,
            ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true,
            toolName: typedTool,
            clientRequestId: requestId,
            replayed: false,
          };
          outcome = "success";
        } catch (error) {
          phaseDurations.binding = performance.now() - bindingStartedAt;
          if (error instanceof McpUnadmittedRefusal && receipts.release) {
            await receipts.release(key, digest, binding);
            outcome = "failure";
            return failure(typedTool, requestId, "tool_failed", error.message, true, false, error.details);
          }
          if (error instanceof McpDispatchUncertainError) {
            /* The request may be on the server. Nothing is written: the row
               stays `dispatching`, which is exactly "unknown" — and every later
               call under this key reads the downstream evidence rather than
               replaying a guess. The evidence is read once now so an answer
               the server already recorded is not withheld. */
            outcome = context.signal?.aborted ? "cancelled" : "failure";
            const evidence = await readEvidence(binding, false);
            const uncertain: McpRecoveryEvidence = evidence.outcome === "unknown"
              ? { ...evidence, reason: `${error.message}; ${evidence.reason ?? "no durable evidence of the request was found yet"}` }
              : withDispatchCause(evidence, error.message);
            return answerFromEvidence(uncertain, false);
          }
          /* Admission identifies work whose outcome still needs evidence.
             Only affirmative pre-dispatch proof closes an attempt. HTTP
             status, error text, and admitted IDs cannot establish termination. */
          outcome = error instanceof DeadlineExceededError ? "deadline" : "failure";
          const refusal = error instanceof McpToolRefusal || error instanceof McpDispatchNotExecutedError ? error.details : {};
          const admitted = typeof refusal.operationId === "string" || typeof refusal.launchId === "string";
          const terminalRefusal = error instanceof McpDispatchSettledRefusalError;
          const proven = terminalRefusal || (!admitted && (
            error instanceof McpDispatchNotExecutedError
            || !dispatch.attempted
          ));
          if (!proven) {
            outcome = context.signal?.aborted ? "cancelled" : "failure";
            const message = error instanceof Error ? error.message : String(error);
            const evidence = await readEvidence(binding, false);
            const uncertain: McpRecoveryEvidence = evidence.outcome === "unknown"
              ? { ...evidence, reason: `${message}; ${evidence.reason ?? "no durable evidence of the request was found yet"}`, ids: evidence.ownership === "unknown" ? {} : { ...stringIds(refusal), ...evidence.ids } }
              : withDispatchCause(evidence, message);
            return answerFromEvidence(uncertain, false);
          }
          // Only an explicit retry policy on a typed, proven pre-dispatch
          // refusal can classify it. Unknown failures retain their retry path.
          const namedRefusal = error instanceof McpToolRefusal
            && typeof refusal.code === "string" && typeof refusal.retryable === "boolean";
          const deterministic = namedRefusal && refusal.retryable === false;
          const details: McpToolPayload = {
            ...refusal,
            outcome: terminalRefusal ? "settled" : "not-executed",
            evidence: "dispatch-refused",
            nextAction: terminalRefusal ? "follow-disposition" : deterministic ? "correct-request" : "new-request-permitted",
          };
          settled = failure(
            typedTool,
            requestId,
            (terminalRefusal || namedRefusal) && typeof refusal.code === "string" ? refusal.code : "tool_failed",
            error instanceof Error ? error.message : String(error),
            !terminalRefusal && !deterministic,
            false,
            details,
          );
        }
        phaseDurations.binding = performance.now() - bindingStartedAt;
        const completionStartedAt = performance.now();
        let stored: McpToolResult;
        try {
          stored = await store.settle(
            key,
            digest,
            settled,
            settled.ok || settled.details?.outcome === "settled" ? "settled" : "not-executed",
            false,
            binding.target.identity?.startsWith("machine:") ? binding : undefined,
          );
        } catch {
          /* The answer is real whether or not the row took it: the row stays
             `dispatching`, and every later call under the key reads the
             downstream evidence, which is what this answer was made from. */
          phaseDurations.completion = performance.now() - completionStartedAt;
          try {
            const current = await readableStoredResult();
            if (terminalResult(current)) return { ...current, replayed: true };
          } catch { /* The original response remains independently available. */ }
          return settled;
        }
        phaseDurations.completion = performance.now() - completionStartedAt;
        if (stored !== settled) outcome = "replay";
        return stored === settled ? settled : { ...stored, replayed: true };
      };
      const result = (async (): Promise<McpToolResult> => {
        if (recoverable && recoveryStore) return recoverableCall(recoverable, recoveryStore);
        const prepare = bindings[typedTool].prepareAdmission;
        if (prepare) {
          let existing: McpReceiptRecord | null = null;
          if (supportsMcpRecovery(receipts)) {
            try {
              existing = await measure("replay", () => receipts.lookup(key));
            } catch {
              return recoveryAnswer(typedTool, requestId, {
                outcome: "unknown", evidence: "mcp-receipt", reason: "the receipt store could not be read", ids: {},
              }, false);
            }
          }
          if (!existing || existing.digest === digest && existing.stage === "claimed"
            && existing.binding?.localDispatch === true && processIdentityProvenDead(existing.binding.owner)) {
            try {
              await measure("caller", () => prepare(effectiveArgs));
            } catch (error) {
              return failure(typedTool, requestId,
                error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
                error instanceof Error ? error.message : String(error),
                error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
                error instanceof McpToolRefusal ? error.details : undefined);
            }
          }
        }
        const localStore = retention === "durable" && supportsMcpRecovery(receipts) && !interruptedCallIsRecoverable(typedTool, effectiveArgs) ? receipts : null;
        const localBinding: McpRequestBinding | undefined = localStore ? {
          version: 1, toolName: typedTool, clientRequestId: requestId, localDispatch: true,
          claimGeneration: crypto.randomUUID(),
          caller: { kind: "unidentified", conversationId: null, project: null },
          target: { project: null, identity: null }, downstreamKey: key,
          owner: captureProcessIdentity(process.pid), claimedAt: new Date().toISOString(),
        } : undefined;
        const pendingRelease = localStore ? pendingLocalReleases.get(key) : undefined;
        if (pendingRelease && pendingRelease.digest === digest && pendingRelease.store === localStore) {
          try {
            if (await localStore.release?.(key, digest, pendingRelease.binding)) {
              pendingLocalReleases.delete(key);
            } else {
              const current = await localStore.lookup(key);
              if (!current) pendingLocalReleases.delete(key);
              else if (current.digest !== pendingRelease.digest) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
              } else if (current.result) {
                pendingLocalReleases.delete(key);
                return { ...current.result, replayed: true };
              } else if (current.digest === digest && current.binding
                && JSON.stringify(current.binding) === JSON.stringify(pendingRelease.binding)
                && (current.stage === "claimed" || current.stage === "dispatching")) {
                return recoveryAnswer(typedTool, requestId, {
                  outcome: "unknown", evidence: "mcp-receipt",
                  reason: "The original invocation proved it never dispatched, but its receipt claim could not yet be released. Retry the same clientRequestId when storage is available.",
                  ids: {},
                }, false);
              } else {
                pendingLocalReleases.delete(key);
              }
            }
          } catch {
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt",
              reason: "The original invocation proved it never dispatched, but receipt cleanup is temporarily unavailable. Retry the same clientRequestId when storage is available.",
              ids: {},
            }, false);
          }
        }
        const claim = await measure("claim", () => receipts.claim(key, digest, retention, localBinding));
        if (claim.kind === "conflict") {
          outcome = "conflict";
          return failure(toolName, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
        }
        const interruptedAnswer = () => {
          const read = typedTool === "update_task" ? "get_task" : typedTool === "create_task" ? "list_tasks" : "original-key-lookup";
          return failure(toolName, requestId, "outcome_unknown",
            `The previous call has no committed operation receipt; execution is uncertain. Read ${read} to resolve its outcome and retain the original clientRequestId.`,
            false, true, { outcome: "unknown", nextAction: read, evidence: "mcp-receipt" });
        };
        if (claim.kind === "pending" && !interruptedCallIsRecoverable(typedTool, effectiveArgs)) {
          outcome = "pending";
          unfinishedAgeMs = claim.unfinishedAgeMs;
          return interruptedAnswer();
        }
        // Historical interruption answers establish no execution outcome, even
        // when an older adapter persisted the answer itself.
        if (claim.kind === "replay" && !claim.result.ok && claim.result.code === "call_interrupted") {
          outcome = "pending";
          return interruptedAnswer();
        }
        // Earlier clients settled transport timeouts as retryable failures.
        // The Viewer publication lock and payload digest make recovery safe.
        const retryPrototypePublication = typedTool === "publish_prototype_review"
          && claim.kind === "replay" && !claim.result.ok && claim.result.retryable;
        const retryDeployment = typedTool === "deploy_exact_sha" && claim.kind === "replay"
          && !claim.result.ok && (
            claim.result.code === "tool_failed" && claim.result.retryable
              && claim.result.error.startsWith("Viewer control")
            || claim.result.code === "outcome_unknown" && claim.result.details?.outcome === "unknown"
          );
        if (claim.kind === "replay" && !retryPrototypePublication && !retryDeployment) {
          const replayStartedAt = performance.now();
          const replayed = { ...claim.result, replayed: true };
          phaseDurations.replay = performance.now() - replayStartedAt;
          outcome = "replay";
          return replayed;
        }
        if (localStore) {
          let dispatchMarked: boolean;
          try {
            dispatchMarked = await localStore.markDispatching(key, digest);
          } catch {
            /* The binding is below this await, so even a lost acknowledgement
               after the marker commit proves this invocation sent nothing.
               Release only its owner-bound claim; an unreadable or retained
               row remains uncertain and cannot invite a retry. */
            let released = false;
            try { released = await localStore.release?.(key, digest, localBinding) ?? false; }
            catch { /* Confirm below before offering a retry. */ }
            if (!released && localBinding) pendingLocalReleases.set(key, { digest, binding: localBinding, store: localStore });
            if (released) {
              return failure(typedTool, requestId, "not_executed",
                "The local dispatch marker could not be recorded; no binding ran. Retry with the same clientRequestId.",
                true, false, { outcome: "not-executed", evidence: "dispatch-refused", nextAction: "retry-same-key" });
            }
            try {
              const current = await localStore.lookup(key);
              if (!current) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "not_executed",
                  "The dispatch marker was not committed and no binding ran. Retry with the same clientRequestId.",
                  true, false, { outcome: "not-executed", evidence: "dispatch-refused", nextAction: "retry-same-key" });
              }
              if (current.digest !== digest) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
              }
              if (current.result) {
                pendingLocalReleases.delete(key);
                return { ...current.result, replayed: true };
              }
            } catch { /* Unavailable evidence stays unknown. */ }
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt",
              reason: "The local dispatch marker failed and the claim could not be released or confirmed. Read the original request receipt before retrying.",
              ids: {},
            }, false);
          }
          if (!dispatchMarked) {
            const current = await localStore.lookup(key);
            if (current && current.digest !== digest) {
              pendingLocalReleases.delete(key);
              return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
            }
            if (current?.result) {
              pendingLocalReleases.delete(key);
              return { ...current.result, replayed: true };
            }
            if (!current) pendingLocalReleases.delete(key);
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt", reason: "the claim changed before local dispatch", ids: {},
            }, true);
          }
        }
        let settled: McpToolResult;
        let unadmitted = false;
        const bindingStartedAt = performance.now();
        try {
          const payload = await bindings[typedTool](effectiveArgs, typedTool === "deploy_exact_sha" && (retryDeployment || claim.kind === "pending")
            ? { ...context, priorAttemptUncertain: true }
            : context);
          settled = {
            ...payload,
            ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true,
            toolName: typedTool,
            clientRequestId: requestId,
            replayed: false,
          };
          outcome = "success";
        } catch (error) {
          const reason = context.signal?.aborted ? context.signal.reason : error;
          outcome = reason instanceof DeadlineExceededError
            ? "deadline"
            : context.signal?.aborted
              ? "cancelled"
              : "failure";
          if (typedTool === "publish_prototype_review" && error instanceof McpPrototypePublicationPendingError) {
            return failure(typedTool, requestId, "publication_in_progress",
              `${error.message}; publication may still be running. Retry with the same clientRequestId to obtain its reviewId`,
              true, false, { outcome: "unknown", nextAction: "retry-same-key" });
          }
          if (typedTool === "deploy_exact_sha" && error instanceof McpDeploymentPendingError) {
            /* Leave the claim pending: a same-key replay must run the
               admission lookup again after its store recovers. */
            return failure(typedTool, requestId, "outcome_unknown",
              `${error.message}; deployment admission may have completed. Read deployment_status and replay only the original clientRequestId to resolve the admitted deployment.`,
              false, false, { outcome: "unknown", nextAction: "deployment_status" });
          }
          const taskCode = (typedTool === "create_task" || typedTool === "update_task")
            && error instanceof McpToolRefusal && typeof error.details.code === "string"
            && (error.details.code.startsWith("TASK_") || error.details.code.startsWith("maintainer_")) ? error.details.code : null;
          /* bridge_report's refusals (a report with nothing left after the
             privacy scrub) name their code and their own retryable: the same
             call fails the same way, so it is not retryable as sent. */
          const botRefusal = typedTool === "bridge_report" && error instanceof McpToolRefusal
            && typeof error.details.code === "string" && typeof error.details.retryable === "boolean"
            ? { code: error.details.code, retryable: error.details.retryable } : null;
          /* Named cross-project and orchestrator refusals preserve the
             server's cause and whether the same call can succeed later. */
          const namedRefusal = error instanceof McpToolRefusal && typeof error.details.code === "string" && typeof error.details.retryable === "boolean"
            && (error instanceof McpUnadmittedRefusal || error.details.code === "cross_project_refused"
              || ["create_orchestrator", "rotate_orchestrator", "ask_orchestrator_in_parallel", "deploy_exact_sha"].includes(typedTool)
              || error.details.code === "CONVERSATION_NOT_FOUND" && error.details.retryable === false)
            ? { code: error.details.code, retryable: error.details.retryable } : null;
          const retiredRefusal = error instanceof McpToolRefusal
            && (error.details.code === "FLOW_RETIRED" || error.details.code === "STAGE_KIND_RETIRED")
            ? { code: error.details.code, retryable: false } : null;
          unadmitted = error instanceof McpUnadmittedRefusal;
          // Tools without a downstream recovery reader still preserve an
          // uncertain dispatch as unknown. Cache that answer under the original
          // key so replay cannot repeat a possibly executed control.
          settled = error instanceof McpDispatchUncertainError
            ? recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "dispatch-uncertain",
              reason: `${error.message}; execution remains possible, so look up this call under the same clientRequestId; do not repeat it with a new key`,
              ids: stringIds(error.details),
            }, false)
            : failure(
            typedTool,
            requestId,
            taskCode ?? retiredRefusal?.code ?? botRefusal?.code ?? namedRefusal?.code ?? "tool_failed",
            error instanceof Error ? error.message : String(error),
            retiredRefusal ? false : botRefusal ? botRefusal.retryable : namedRefusal ? namedRefusal.retryable : taskCode === null,
            false,
            error instanceof McpToolRefusal ? error.details : undefined,
          );
        } finally {
          phaseDurations.binding = performance.now() - bindingStartedAt;
        }
        /* #863: a caller that has already given up gets no receipt row. The
           completion write serializes the whole result and persists it, which on
           a large read is exactly the cost the deadline existed to stop — and it
           would burn the clientRequestId on an answer nobody received, so the
           obvious retry would replay a stale timeout forever. The claim is left
           unsettled instead, which is what "the previous call did not finish"
           already means: a retry reports an uncertain outcome until the
           bounded lease sweeps the row so the id comes back.

           Bounded reads only. `pruneBoundedReceipts` deletes an unsettled claim
           exclusively for `retention = 'bounded'` — durable mutation claims never
           enter that expiry path by design — so skipping the write for a
           mutating tool would strand a permanent `result_json IS NULL` row and
           make its clientRequestId remain uncertain forever. A mutation
           that was abandoned still settles, as it did before.

           Every outcome that produced a real answer still writes, so idempotent
           replay of a completed call is untouched. */
        if (retention === "bounded" && (outcome === "deadline" || outcome === "cancelled")) return settled;
        /* #1766: a refusal the binding proved happened before admission is not
           this request's answer for ever. Nothing was created, reserved or
           dispatched, so the claim is dropped rather than settled and the same
           clientRequestId runs the operation again — which is what `retryable`
           promised. A store that cannot release falls back to settling, the
           behaviour every refusal had before. A release that finds the row
           already settled (another process answered under this key) changes
           nothing and this answer still stands for the caller. */
        if (unadmitted && receipts.release) {
          const releaseStartedAt = performance.now();
          await receipts.release(key, digest, localBinding);
          phaseDurations.completion = performance.now() - releaseStartedAt;
          return settled;
        }
        settled = bindMcpPageCursorResult(typedTool, settled, pageCaller);
        await measure("completion", () => receipts.complete(key, digest, settled, retention));
        return settled;
      })();
      inFlight.set(key, { digest, result });
      try {
        const answered = await result;
        return finish(revalidateNative() ?? answered, outcome, unfinishedAgeMs);
      } finally {
        if (inFlight.get(key)?.result === result) inFlight.delete(key);
      }
      } finally { finishReceipt(); }
      } finally {
        const totalMs = performance.now() - callStartedAt;
        if (totalMs >= 2_000) {
          // Process identity and fixed vocabulary only: no request keys,
          // arguments, account identities or error text.
          // http is a subphase of binding; these wall times are not additive.
          phaseDurations.serviceTotal = totalMs;
          console.error(`[mcp slow] pid=${process.pid} role=${blockingWaitRole()} tool=${typedTool} ${MCP_TIMING_PHASES
            .map(phase => `${phase}Ms=${Math.round(phaseDurations[phase] ?? 0)}`).join(" ")}`);
        }
      }
    },
  };
  return withMcpPageCursors({ callTool: async (tool, args, context) => {
    const finish = (MCP_TOOL_NAMES as readonly string[]).includes(tool)
      ? trackMcpClaim(`${tool}:${clientRequestId(args) ?? "unkeyed"}`) : () => {};
    try { return await runWithMcpCallerResolution(() => service.callTool(tool, args, context)); }
    finally { finish(); }
  } });
}

/**
 * The original-key recovery contract (#1490), published on both mutations
 * whose response can be lost after the server may already hold the request.
 */
export const RECOVERY_CONTRACT_DESCRIPTION = [
  "Recovery under the ORIGINAL `clientRequestId` (#1490): the claim is bound server-side to the calling conversation, its project, the canonical target and the exact downstream key BEFORE the one dispatch, and the request is sent exactly once — never re-POSTed after it may have reached Delegatus.",
  "Repeat the same call with the same arguments (with or without `recoveryOnly: true`) to learn what became of it. A fresh ordinary call claims and dispatches once; an existing claim is answered by READING the durable downstream record, never by dispatching again; `recoveryOnly: true` never claims an absent key or starts any work. Changed arguments under an existing key are an `idempotency_conflict`; another caller or project is refused without disclosure, and a caller whose identity the server cannot establish is refused (`caller_unidentified`) before anything is claimed or dispatched.",
  "The answer's `outcome` is closed: `accepted` (durably admitted, with its actual ids), `in-flight` (executing), `settled` (terminal, with the actual state and resend guidance), `not-executed` (the server proves dispatch never began and the attempt is permanently closed), or `unknown` (timeout, interrupted claim, an unreadable receipt record, unreadable or ambiguous evidence, or absence while execution is still possible). `nextAction` says what is permitted: on `unknown`, `accepted` and `in-flight` ONLY another lookup under the same key — `retryable` never means a new key may be used, and nothing is ever redelivered automatically. `message_receipt(operationId)` remains available for an accepted send.",
  "A remote seat relay whose sender outbox row is absent stays unknown for up to 30 seconds from its claim. Recovery then atomically fences that admission and returns not-executed with state not-delivered, hop mcp-to-outbox, resend safe and nextAction retry-same-key. Recovery-only calls retain that answer. The next ordinary call with identical arguments and the original clientRequestId may retry; the old attempt stays fenced and all admitted copies share one peer message id.",
  "For a direct `send_message`, a refused TCP connection is retried within the call only when the kernel proves no request was sent. If every attempt is refused, the unadmitted claim is released: the answer gives `outcome: not-executed`, `evidence: not-admitted` and `nextAction: retry-same-key`, and the caller may repeat the identical call under its original key. This exception never applies after a timeout, reset, proxy error or unreadable answer, when the request may have reached Delegatus.",
].join(" ");

const TOOL_DESCRIPTIONS: Record<McpToolName, string> = {
  list_agents: "List the operator's agents: named specialists with their own instructions, knowledge and memory, which any project or orchestrator may ask. Each row: id, name, description (what the agent is for; read it to choose whom to ask), baseRole, runtime, level (work, analyse or answer), askable, state and busy (running and queued asks). query narrows by name or description; includeArchived adds archived agents, which refuse asks. The knowledge summary is null until agents have a knowledge shelf. A read; any caller except a workspace member.",
  get_agent: "Read one agent by id or name (ignoring case): its definition (description, instructions, base role, runtime, level, sandbox, web, concurrency, askable, feeding, memory), state, definitionRevision and busy. The knowledge index is null until agents have a knowledge shelf. An agent's own run may read only its own agent; another id is refused with agent_tool_refused.",
  ask_agent: [
    "Ask an agent a question; it answers in a fresh session of its own, started from its definition, and never sees your conversation. Pass clientRequestId, agent (id or name) and question (up to 32000 bytes); level narrows the ask to answer (read and web search only) or analyse (also files in its run folder in its home, and commands only when the agent's sandbox is full) and never widens it.",
    "An agent set to work in projects (the default), asked without level from a conversation running in a git checkout of your project, works in its own new worktree of that repository on its own agent/… branch, started from your checkout's commit (your uncommitted changes are not in it). It cannot push. When its turn ends Delegatus commits what it left to that branch, and its answer names the branch, its commits and filesChanged; you decide whether to merge, cherry-pick or drop it. A project without a git repository, or the operator's own session, gets the ask in the agent's home at analyse, and the answer says why (note).",
    "Answers at once with runId, conversationId (once started), state (starting, running or queued), queuePosition (0 when it runs now), answerDelivery, note, and work (branch, worktree, baseCommit, then commits and filesChanged once settled; null for an ask in the agent's home). The agent's answer arrives later as a message in your conversation when its turn ends (notify defaults to true); follow up with send_message to its conversationId. An ask that is admitted but ends without an answer (its run failed or timed out, or the agent became unavailable while it waited) sends one notice naming the code instead. Each agent runs at most its concurrency of asks at once; further asks queue first in, first out.",
    "Who asks is the server's attribution, never an argument, and is recorded with your project. Refusals launch nothing and name their reason: agent_not_found, agent_archived, agent_not_askable, agent_busy (its queue is full), agent_ask_quota (you hold too many open asks), agent_depth (an agent's own run cannot ask an agent), agent_caller_unidentified, agent_caller_unknown, agent_scope_refused. A refusal is not remembered: repeat the same clientRequestId once its cause is gone (retryable says whether that can help). Idempotent by clientRequestId.",
  ].join(" "),
  feed_agent: [
    "Add knowledge to an agent's shelf: a title and markdown text (up to 1000000 bytes), as a new source, or as a new version of an existing source when you pass source (its ks-… id, from an earlier feed_agent answer or, in the agent's own run, its knowledge index). Pass clientRequestId, agent (id or name), title (one line; it names a new source, and with source the source keeps its own title) and text; asOf is the period the text covers (YYYY, YYYY-MM or YYYY-MM-DD, default today). Text only: never a file path or a URL.",
    "The shelf is shared with every project in scope: anything you add can be quoted into any project's answers, so add nothing private to your project. Answers with sourceId, version, outcome (added, unchanged when the text equals the current version, replayed), current, asOf, addedBy (your kind, project, conversation and run, as Delegatus recorded them), scan (privacy classes found) and shared. Versions are append-only; the operator can make an earlier one current or remove everything one caller added.",
    "Who adds is the server's attribution, never an argument: a project's orchestrator, a conversation in a project, or the agent's own run, which may feed only its own agent. Refusals store nothing and name their reason: agent_feed_closed (the operator set feeding to only me), agent_feed_locked (the source is locked; add a new source), agent_feed_quota (20 additions a day from one conversation to any one agent, and 50 a day to one agent from all tools together), agent_feed_credential (the text holds a secret), agent_knowledge_too_large, agent_knowledge_not_found (no such source), agent_knowledge_full, agent_not_found, agent_archived, agent_scope_refused (a conversation in no project), agent_tool_refused, agent_caller_unidentified, agent_caller_unknown, agent_feed_busy. A refusal is not remembered: repeat the same clientRequestId once its cause is gone (retryable says whether that can help). Idempotent by clientRequestId.",
  ].join(" "),
  spawn_agent: [
    "Create a Delegatus-managed agent conversation and return its durable conversation and launch ids.",
    'For role: "deployer", pass top-level confirm: "deploy" and quote the operator\'s approval in the brief. Only the target project\'s designated orchestrator seat or the operator\'s own session may launch a deployer; other callers are refused before any request is claimed. Other roles ignore confirm.',
    "Pass `taskId` to admit the agent onto an existing board task (#1720), reviewers included. A launch that names none joins the tasks held by the parent it names (`parentConversationId`, `src` or `parent`) and by the conversation it `reviews`; naming neither, or when neither holds a task, it is given a named task of its own — a duplicate card.",
    "When a turn of the new agent ends, Delegatus sends you, the caller, one message from it: its title and id, how long it ran, its Verdict line first, and its final message (up to 4 KB). Briefs need no 'report back' line. Pass `notifyLauncher: false` to turn this off; the answer's `launcherNotice` says whether it is on.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  send_message: [
    "Deliver a message to a Delegatus conversation through its registered runtime host.",
    "A reclaimed conversation host is resumed after the instruction is durably reserved, and the delivery queue keeps that single operation through publication.",
    "The answer reports acceptance. `outcome` is `held`, `queued` or `delivering` until the delivery record settles, and `settled` says whether arrival is established. Hold `operationId` and ask `message_receipt` what became of it — never treat an unsettled outcome as terminal, and never re-send an unsettled operation, because a send whose fate is unknown can be delivered twice.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  message_receipt: [
    "Answer what became of one accepted send, by the `operationId` `send_message` returned.",
    "`state` is `delivered`, `failed` or `in-flight`, read from the durable delivery record and reconciled against the delivery journal's current answer rather than from what the send call reported at the time. Asking is also what ENDS an accepted send that was dropped: `in-flight` means it is still progressing — the recipient may be mid-turn — and asking again later reaches `delivered` or `failed`.",
    "`resend` says what is safe to do next: `not-needed` (it arrived), `safe` (the record proves it never executed and it is fenced, so the same instruction may be sent again), or `verify-first` (`duplicateRisk` is true — delivery began, or nothing proves it did not, so check the recipient before sending again).",
    "A resend is a NEW `send_message` under a NEW `clientRequestId`: the settled operation is fenced, so repeating the original `clientRequestId` replays that settled answer instead of delivering anything.",
    "`delivery: \"interrupt-then-turn-started\"` with `interruptedTurnId` means the recipient's engine cannot steer (Copilot), so your message interrupted its running turn and started the next one; it is present while that delivery is in flight and after it settles, and absent on every other send.",
  ].join(" "),
  create_task: [
    "Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record.",
    "Create a durable board task. Give every promise a future dueAt. Pass dueTz with dueAt when creating the task. A promise within an existing outcome is an open step on that task, whose dueAt must be no later than the earliest open promise.",
    "When work stops, set hold with its kind and one-line reason, plus a reference or until date when relevant. A wait for a free worker slot is kind worker; resource means the machine is short of memory, disk or similar, named in note. Stop work while waiting, then clear or update the hold when work resumes. A bare blocked status remains accepted and reads as no reason given.",
    "Use steps for partial outcomes: each step has a stable id, human text, declared state, and optional pipeline, issue or PR reference; attach hold to an open step when it waits.",
    "`text` is written for the HUMAN who reviews the board: a title of 3 to 10 words on the first line, then at most a few plain sentences saying what the work has to achieve. A role name, a stage id, a prompt excerpt or a state dump is not a title.",
    "Everything an AGENT needs and the operator does not (the prompt, the working context, the rules, the ids, the file fences, a state card) goes in `details`, condensed. The card and the task's opened view show it behind one collapsed Details row, so long agent text costs the operator one line instead of the whole description.",
    "Write `text` in the operator's interface language (operatorLocale in get_orchestrator); `details` stays in whatever language serves the agent. A `text` in another language is stored with a warning.",
    "Pass `icon` (a lucide icon name) and `color` on every task you create, both picked by the rule below, so the card reads at a glance.",
    renderTaskColorRule(),
    renderTaskPriorityRule(),
  ].join(" "),
  update_task: [
    "The orchestrator may set or correct the task summary with summary; null clears it.",
    "Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record.",
    "Give an undated open task a dueAt when you touch it. Reschedule with a future dueAt and dueReason (1 to 200 characters) when moving a passed date later; this records a slip. Moves before the date passes or to an earlier instant count nothing. Only the operator may clear a date. Keep the task due no later than its earliest open promise.",
    "Update a durable board task. Orchestrators and stage agents: set note whenever the situation changes — why it is parked, what or whom it waits for, or what runs now. Keep it current in one or two short plain sentences in the operator's language (at most 280 characters). A write replaces it; null clears it.",
    "When work stops, set hold with its kind and one-line reason, plus a reference or until date when relevant. A wait for a free worker slot is kind worker; resource means the machine is short of memory, disk or similar, named in note. Stop work while waiting, then clear or update the hold when work resumes. A bare blocked status remains accepted and reads as no reason given.",
    "Use steps for partial outcomes: each step has a stable id, human text, declared state, and optional pipeline, issue or PR reference; attach hold to an open step when it waits.",
    "`text` and `details` are separate fields: an update carrying only `details` leaves `text` untouched, and the reverse. `text` stays the human title and description; agent context goes in `details`, and null or an empty string clears it.",
    "`refine` writes only the human part, as it always has. `text` and `refine.text` are written in the operator's interface language; another language is stored with a warning.",
    "To change one line of `details`, send `replaceLine`, `removeLine` or `appendLine` instead of the whole field; the answer carries detailsLength and the revision, never the field.",
    "`icon` and `color` set the card's lucide icon and colour; give both to a task you touch that lacks them, picked by the colour and icon rule in create_task's description.",
    renderTaskPriorityRule(),
  ].join(" "),
  curate_rules: "Only the machine's live scheduled curator conversation may call. read lists this pass's scopes, import batch and any one-time machine budgetSweep candidate counts; scope imports reads up to 40 candidate parts / 64 KB, with every occurrence; adopt/drop/defer account for that entire batch. adopt orders use adopt:<candidate>:<index>. Ordinary scope reads page its active rules, versions, budget archives, unexplained sweep archives, recent departures, role scaffold, role attempts and other-project evidence within 24 KB (follow cursor). apply accounts for every active rule of the named scopes at their read revisions, orders survivors best first, and can rewrite, merge, move, split, archive with reasons or restore. Every change needs a note; role moves up to project or machine require why every role there acts on it. Split placeholders: split:<source-id>:1 for the second part and so on; the first keeps its id. Refused calls store nothing; after CURATE_STALE read again. problem [{id, statement, evidence, note}] transfers a concrete defect or mismatch to its original project seat agenda and archives it reversibly. The seat decides whether to propose a task or issue and asks the operator; create none yourself. Writes stay local. Operator-kept rules remain whole and active. Earlier texts and pass history are immutable and reversible from the learned-rules window.",
  leave_lesson: [
    "When an operator corrects a result or reveals a misunderstood task, call in that same turn with correction:true and lesson, naming the misread in why and the preventing practice in rule at the narrowest true level. This includes seat-relayed corrections. A registered role conversation may leave corrections, using its server-attributed role and project; each call is independent of any closing request. Correction calls carry no applied/misled measurements. New work alone needs no correction lesson.",
    "Any stage answer may include applied and misled, each up to five distinct exact ids of rules this attempt received: applied changed what you did; misled was wrong or stale. An id may appear in only one field. These measurements are optional and may accompany none, lesson, rewrite or problem.",
    "A project's designated orchestrator seat may also call unasked, with lesson or rewrite, for a practice that can come back; a defect goes to a board task (create_task). While Delegatus memory is on, the operator's own root conversation may call unasked too, with lesson at scope project or machine or with rewrite of a rule it reads. Write no names of people, accounts, emails, tokens, ids or absolute paths.",
    "Answer a lesson request exactly once with rewrite {id, rule, why}, lesson {scope, role?, rule, why}, problem {statement, evidence}, or none (usual for a stage handed no findings; on a fix round, say why the class cannot recur).",
    "A new lesson must change what this role does on a different task and use the narrowest true level: own-role work here; every role in this project; or every role in every project on this machine. The curator alone widens role rules across projects.",
    "Rewrite an active rule this stage reads, keeping its id and level and a reversible version. A lesson is active immediately. Task narration belongs only in the stage report: a fixed identifier check refuses it and stores nothing.",
    "Report a concrete project defect, inconsistency or documentation/specification mismatch with problem and evidence. It goes to the project's designated seat as a wake item; the seat decides whether to propose a task or issue and asks the operator. Agents create none from this answer. Concrete file paths and broken facts are steered to problem; machine rules must hold across projects.",
    "A run of an agent (its chat, or an ask) leaves lessons with lesson at scope agent, or rewrite of one of its agent's rules: they reach every later run of that agent. The server resolves the agent from the run itself; any other caller is refused at scope agent.",
    "The server resolves the conversation's attempt. Clean roles and review gates leave only correction lessons. Every accepted closing answer consumes the request; refusals leave it open. Why stays on the record and out of startup instructions. Privacy detectors give hints; they do not refuse lessons.",
  ].join(" "),
  list_conversations: "List scanned Delegatus conversations with durable ids and transcript paths, compact titles by default, within a 12 KB answer budget. project/query filters run server-side. Follow nextCursor as cursor for the next page. compact:false retains full titles; get_conversation reads a full conversation.",
  backfill_worktree_projects: "Read-only diagnostic for the automatic worktree project recovery that runs at Viewer startup and after full catalog rescans. dryRun defaults to true and writes nothing, including no MCP receipt. dryRun:false is refused. Optional project narrows the target repository. Reports corroborated folded candidates and leftAlone entries with reasons.",
  search_memory: "Search Claude and Codex memories, global instructions, single-fact skills and active learned role rules. Role rules use their exact r_ ids and are read live from the role-memory store. Supply query with optional project and kind; results rank by text relevance and include source paths, kinds, scopes and dates, bounded to 16 KB. Omit project for cross-project search. Supply a hit id in a second call to open its bounded body and record an opened outcome. Background information may be stale; verify the source before relying on it. The engines remain the only writers of their memory stores.",
  get_conversation: "Read a conversation summary and its recent messages and tools, newest kept within an answer budget: each record keeps its first maxChars characters with truncated:true when cut, and omitted counts the older records left out. full:true returns complete records and tail lines. With tailLines, conversationId or selectedContext uses the bounded identity path, while transcriptPath uses the validated pinned reader; both return a bounded raw tail without a corpus scan. For normalized, filtered, paged messages use conversation_messages.",
  conversation_deliverability: "Read whether one conversation currently has a deliverable host from the durable registry record. An accepted resume stays synchronizing until the current generation records a claimed process; reclaimed, synchronizing, superseded, and unknown are distinct conditions.",
  conversation_messages: "Read one conversation newest-first as engine-normalized records; Claude and Codex return the same shape, while hook attachments and usage envelopes are omitted. Identity accepts conversationId, transcriptPath, or selectedContext and resolves through the same bounded paths as get_conversation. kinds is a non-empty subset of message | reasoning | tool_call | tool_result | trace (default message). roles is a non-empty subset of user | assistant | system | tool (default all). since is an inclusive ISO timestamp lower bound. limit clamps to 1..200 (default 20); maxChars clamps to 1..16000 (default 4000), and truncated marks cut text after secret redaction. Records are newest-first. Pass the opaque cursor unchanged with an omitted or fresh clientRequestId for each next-older page while hasMore is true; cursors are bound to the transcript and filters. A normal empty page returns records: []. File work is bounded by the page, so a 100 MB rollout is never parsed in full.",
  deploy_exact_sha: "Deploy the serving Delegatus application by commit SHA or unique prefix of at least 7 characters on the tracked branch. Never a branch name. Only its server-attributed designated seat deploys; other projects cannot deploy through this tool. Idempotent by clientRequestId; deployments serialize at admission. After a control timeout, the first reply returns the accepted id when reconciliation proves admission. Otherwise it answers outcome_unknown: read deployment_status and replay the original clientRequestId to resolve admission. A matching SHA already deploying joins that deployment; a different SHA stays busy. An accepted deploy records wakeOnSettle:true for the seat: end the turn, and its next wake reports the terminal phase and paused lanes.",
  board_snapshot: "Read a bounded, redacted snapshot of the Delegatus board, durable placement, and the selected project's hidden conversation count.",
  conversation_action: "Control or archive Delegatus conversations. speed applies serviceTier in place without cutting a turn; stage conversations use the stage runtime switch. interrupt, kill, resume, compact, dialog-key and permission accept one conversation by id, transcript path, or selected-card reference. dialog-key presses a key in a terminal-hosted dialog; a structured host has no terminal, so its tool permission requests are answered with permission and decision allow (once) or deny, optionally naming requestId, and its native question or plan with answer, requestId (the question's reason id) and answers, text, or approve. archive and unarchive also accept up to 100 targets; they update the existing board hidden placement without requiring a live host or readable transcript. Each archive or unarchive target expands to every registered generation path while preserving an exact transcriptPath and a spawn:<launchId> placeholder. Each per-target outcome lists the paths actually written by this call; already-archived means the full expanded set was already hidden. Archive execution requires the operator root or a designated orchestrator seat and retains conversation_action's existing cross-project reach.",
  operator_snapshot: "Read the bounded, secret-redacted Delegatus state currently visible to the operator.",
  list_tasks: "List durable board tasks, newest updatedAt first, compact by default: id, project, status, first line of text, updatedAt, revision, pipelineIds, assignmentCount, detailsLength. Filter by status set, openOnly, updatedSince, ids, query and placement. Pages stop at the row limit or 24 KB (one explicit full record can exceed it); follow nextCursor with the same filters. Every omitted page/record is counted. full:true reads complete records; compact:false restores the previous truncated-details projection. get_task reads one complete record; never write a truncated value back.",
  get_task: "Read one durable board task, including the whole agent-facing `details`.",
  deployment_status: "Read Delegatus deployment or runtime operation status, or list recent deployments, newest first. `compact: true` answers each deployment as {deploymentId, phase, sha, terminal, startedAt, finishedAt, error}; without it, the full record. `kind: host-retirement` with project lets its designated seat and Delegatus-spawned workers read their own project. The server attributes your session; workers resolve their own spawn receipt automatically. Optional callerLaunchId selects an explicit receipt belonging to your session; a designated seat needs no receipt. This reads the latest durable sweep report, capped at 100 records and 100 examined subjects per page, at most 20 pages. Pass cursor unchanged with a fresh clientRequestId while hasMore. A changed report requires restarting pagination. Historical operation/PID identity and current ownership remain explicitly unknown where the authority does not record them; current registry identity is separate. `refusedByFlag` counts, across the whole sweep and every project, the flags behind each no-active-flags refusal, and a refused item names its own `flags`. No sweep or process control is triggered. Earlier individual refusals are not retained, so an absent target never proves completion.",
  resources: "Read system memory, session count/memory totals and Delegatus's own processes. full:true or compact:false includes complete session rows. freshness reports requestedAt, the system block's capturedAt and ageMs, the session table's sessionsCapturedAt, sessionsAgeMs and sessionsStale, the cache source, and refreshSucceeded (fresh:true only). A process with no observation yet answers within a second: freshness.pending is true with reason \"collecting\", the system block is current and the session table is empty until a later call; fresh:true waits for the collection instead. When the session collector failed, the rows come from an earlier capture: sessionsStale is true and every row carries stale:true with its capturedAt, so read them as history of what ran then. viewer lists the web server, runtime host and workers with their memory; it is not actionable, since nothing in it is an agent to kill. Launched agents delegate this read to the Viewer, over either transport. A legacy stdio client without a launch capability measures locally and returns viewer:null with viewerUnavailable \"not-the-viewer\".",
  conversation_migration: "Select an explicit account for a structured conversation, automatically reseat by quota, retry, roll back or cancel a migration, withdraw an unclaimed account switch, or send messages a failed switch held on the current account. Explicit selection uses the browser account picker's semantics and never substitutes another account.",
  agent_fleet: "Read the fleet summary first for counts by engine, model, effort and account, pipeline/seat/other placement, stalled and limit-wait counts, and account session/weekly use. Counts are [live, running]; default summary stays under 2 KB with folding. detail:true or an engine/model/effort/account/state/pipelineId/conversationId filter adds per-agent rows, cached memory where available, and a 24 KB page with nextCursor. No transcript bodies or paths. Account/model/effort come from durable host, generation and launch records; absent accounts are unknown. A seat, deputy or worker sees its own project; operator root sees all; unidentified callers must name project. Name accounts as account A / account B in public bridge reports. Some counts may be partial: read coverage.",
  agent_activity: "Use agent_fleet first for compact fleet counts and account usage. Read agent liveness, compact by default. liveOnly:true excludes gone lifecycles and dead hosts after verification; excludedGoneCount says how many were removed from the bounded observation. includeGone:true includes them. Recent unproven launches and verified live hosts remain visible; expired unproven launches are excluded. Compact answers stay within 24 KB; follow nextCursor with the same options for rows deferred by the byte budget. compact:false or full:true returns the full evidence: last transcript record, turn state, host state, provider-throttle retry time, and confirmed stalls. `compact: true` answers each conversation as {conversationId, title, turnState, lifecycle, silentForMs, stalledForMs, pipeline}, plus reason and permission {tool, command, reason, since} for an unanswered tool permission (reason permission_request), or question {tool, toolUseId, questions, since} for an unanswered native question (reason question); answer it with conversation_action answer using toolUseId as requestId. Compact answers drop the transcript paths, host detail and the selection and timing reports. Every answer returns within a second and names what it could not confirm. catalog:\"pending\" means this process holds no completed conversation catalog yet: the rows are the hosts the registry names, and a later call lists the rest. catalog:\"stale\" means the rows come from an earlier catalog while a newer one is read; call again for conversations started since. evidence:\"pending\" with unverifiedCount means that many rows are projected without their transcript tail (evidenceSource \"projection\" in the full answer), and undescribedHostCount (undescribedTargetCount for a transcript the call named) counts those with no row yet; a later call returns them verified.",
  lifecycle_events: "Query the durable lifecycle event journal by lineage and cursor, or poll a bounded relay digest of what changed since the last one.",
  request_attention: [
    'Use waitFor:"accepted" to return after durable acceptance with accepted:true, arrival:"pending" and handoff:null. The default waits for durable browser arrival.',
    "Move the operator's one active Delegatus view to a typed target immediately and verify the arrival — no confirmation prompt, no pending offer. Execution is gated on server-derived authority: only the operator's root/gateway session or the target project's designated orchestrator seat may direct it; workers and unidentified callers are refused (ATTENTION_NOT_PERMITTED) with nothing recorded. The latest-interaction active view is chosen deterministically (down to the one executing browser tab); success is returned only after that view's camera/focus actually landed, and a missing view, lost target, or timeout is an explicit bounded failure. Durably attributed to the calling session, idempotent by clientRequestId across restarts, and the operator keeps a one-action Return control that restores exactly where they were. On a phone the request shows as a notice; the phone's view never moves. With no desktop to move and a phone open, the call answers at once with delivered: \"notice\" and no handoff.",
    `Targets are typed and discriminated by \`kind\`, one shape per kind: ${FOCUS_TARGET_SHAPES.map((shape) => `${shape.kind} — ${shape.example}`).join("; ")}.`,
    "A conversation target takes either its durable conversationId (resolved server-side to that conversation's current transcript, and the form to prefer because it survives resume and migration) or that transcript's path.",
    "A draft target also needs the top-level project argument; region and point accept intent \"show\" only. A rejected target names the kind it read and the fields that kind expects.",
  ].join(" "),
  publish_prototype_review: "questions (3–7 on a task, 1–7 without one): {id, text, options: 2–6 {label, recommended?} with exactly one recommended, multiple?, other?}; a review may carry questions without variants. Publish a prototype review on a TASK. Variants require a lane visual-critic pass or a passed fix after its last fail; use prototype → critic → proto-fix (2 rounds) → publish, whose publish stage calls this tool. A refusal names the missing evidence; retry after it is resolved with a new clientRequestId. Supply taskId in your own project. A seat may omit taskId: the form (questions required) then lives in its conversation and the «Рішення» column. Short form: title, dir, variants [{number:1..9,name,description}]; immediate files use variant-N or vN, viewport width, en/uk and caption in their filenames. Matching -original and -changed suffixes form before/after pairs. Full form: variants with frames [{path,originalPath?,caption,width?,lang?}] and videos [{path,caption}]. Every variant needs a short name, one or two lines about its character and differences, and media. Delegatus copies PNG/JPEG/WebP and MP4/WebM to local state. Bounds: 9 variants, 240 files including originals, 4 MiB/image, 64 MiB/video, 48 MiB images and 192 MiB total. Read roots match the image viewer: home/worktrees, stage scratch and evidence roots (the durable evidence folder and legacy /var/tmp); unreadable sources refuse the whole review with a copy instruction. Same clientRequestId replays the original publication. The operator opens the task review, chooses one variant or a combination and comments; read_prototype_review returns the saved decision and history.",
  read_prototype_review: "Rounds carry questions; decision.answers holds option indexes per question id; decision.skipped:true means the operator took the recommendations, and an answer's skipped:true (no options) means the operator set that question aside as already decided or no longer relevant: do not ask it again. Read a task's prototype reviews, newest waiting round, chosen variant numbers, exact operator comment, time and delivery state. Only the newest round can wait; an undecided round a later decision retired stays in the history with supersededBy naming that decided round. Pipeline callers may omit taskId; a seat that omits it reads its own taskless questions; other callers supply it. Only your own project is readable. Media URLs are installation-local and absent where copies are unavailable. This tool makes no choice and sends no message.",
  dismiss_attention: [
    "Omit target to read exactly this project's Waiting-for-you panel, with each row's clear target and server evidence as hints. project defaults to your seat or maintenance run; the operator names one. Compact by default: 40 rows, 24 KB, nextCursor for more; kinds filters and full evidence are available. Use a fresh clientRequestId for each observation.",
    "With target, clear one conversation reason, parked lane, report question or waiting prototype round; task targets include the waiting round. Only the operator's root/gateway session and this project's designated seat may clear. Its maintainer may read and cannot clear; workers and unidentified callers are refused. Update decisions stay answer-only.",
    'Targets: {kind:"conversation",conversationId|path,reasonId}, {kind:"pipeline",pipelineId,laneMovedAt}, {kind:"report",seq}, {kind:"prototype",taskId,reviewId}, {kind:"task",taskId}. Optional reason is one line up to 200 characters, retained beside server attribution in the read\'s cleared list. undo:true restores the mark. New reasons and rounds ask again. Dismissal resolves a report question in its log and leaves prototype choices open. pipeline_action dismiss/undismiss is the same lane write.',
    "A worker's ask, question, plan, memory kill or permission request in a project with a seat waits on that seat first and are off the operator's list; your wakes name them. Answer each where it asked (send_message to the conversation, conversation_action answer or permission). Only when the operator alone can decide, ask them in a decision form (publish_prototype_review with questions, in their language), then pass escalate {reviewId} with a conversation target and its reasonId: the form's row stands for the wait until they answer, and their answer comes to you to carry back. undo:true withdraws it.",
  ].join(" "),
  bridge_report: [
    "Append one report to the durable bridge log: the report log beside the orchestrator chat, and the voice relay. Callable from any session; the origin is labeled server-side and a non-orchestrator report is visibly attributed to its own session. While the project's Bridge reports setting is off, nothing is stored and the answer says so (recorded:false, bridgeReports:false).",
    "Pass `summary` (one line, at most 120 characters: what is now true, or the ask on blocked and question) and `sections` of short items: prod (on production), merged (merged, goes out with the next deploy), inProgress, queued (what comes next), decision (what the operator must answer or do). Each item is one or two plain sentences, at most 200 characters; name work by its title and #PR, a deploy by its 8-character sha, and no URLs. Delegatus renders the header, the local time, the emoji and, on a deploy report, the task changes since the previous deploy, and cuts whole items when the report is too long. `body` is the older free-text form.",
    "Write it in the operator's interface language (operatorLocale in get_orchestrator; each wake names it). A report may be read in a public group: never local paths, hosts, ports, domains, URLs, IPs, emails, account names or ids, usage limits or plans, people's names, other projects, quotes, secrets, or card, conversation and deployment ids. An item carrying one is dropped with a warning, and a report with nothing left is refused (report_empty_after_scrub) and stays owed.",
    "Use the key the seat tick's wake gives. `covers` lists further keys this report speaks for; `coversOwed: true` settles every outcome the tick owed whose wake reached you before this report. `outcome` (incident or publication) marks the orchestrator's report of a handled incident or an outside publication, which waits in the operator's panel until acknowledged; from any other session it is ignored with a warning. The answer carries `warnings` (language, private information, shape) and `destinations`; the same key again is a replay that stores nothing.",
  ].join(" "),
  bridge_directive: "Relay the user's intent to the designated manager. The recipient and the delivery id are derived server-side, so a retry of the same root turn is one instruction, never two.",
  get_orchestrator: "Read a project's designated orchestrator: designation, health and activity, model and prompt version, transcript size, message/tool/compaction counts, context usage against its model's configured window (clearly labelled when estimated), predecessor lineage, and a bounded rotation recommendation — STRONGLY_RECOMMEND_ROTATION once usage reaches the configured threshold. Compact by default: the seat record without its mandate and role table, and counts for intentHistory and lineage; full:true returns them whole. Words only: it never rotates, creates, or interrupts anything itself.",
  create_orchestrator: "Create a project's orchestrator or adopt one eligible registered conversation: designate it as the project's selected orchestrator and deliver the approved versioned mandate (editable). Idempotent by clientRequestId.",
  send_message_to_orchestrator: [
    "A designated orchestrator seat may relay to another project's designated seat. The recipient sees the sending project and agent authorship, never operator authority. Other workers, deputies and unidentified callers are refused. If a handoff fails, carry on with your available tools or explain the failure and the owner's concrete next action. Seat relays must omit Delegatus authority markers and bridge trailers; a seat cannot create a missing recipient. The operator's voice gateway keeps its existing path.",
    "For a shared project, pass machine as the linked machine label, install id or prefix; get_orchestrator names linkedSeats. Both machines must support seat messages. Unshared, revoked, unreachable and older peers are refused with project_not_linked, link_revoked, peer_unreachable or peer_cannot_relay. Only the shared project's seat sends remotely. Replies use the same tool back to the sending machine. A remote operationId has prefix seatmsg_; message_receipt reports queued, accepted or refused.",
    "Deliver a message to the project's selected orchestrator, resolved server-side. A dead selected conversation is resumed; with none designated, one is created first. A message still queued when the seat rotates is carried to the new seat; recovery under the same key never sends twice. The answer reports acceptance: ask message_receipt what became of the operationId.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  ask_orchestrator_in_parallel: "While the project's orchestrator seat is busy with a turn, start its parallel self for one side ask: a fork of the seat's conversation that answers this one message with the seat's authority (no deploy, no rotation), shows live in the seat's own feed, and queues a note to the seat when it ends. For the voice gateway (the operator's root session) relaying the operator; any other agent is refused with asker_refused and sends to the orchestrator instead. Claude seats only; refused with seat_not_busy when the seat is idle (send to it directly then) and with deputy_limit while another parallel self is running. Idempotent by clientRequestId.",
  seat_tick_settings: [
    "Turbo is off by default. While turbo.active, Delegatus itself moves this project's live Codex conversations to each account's fastest tier and back when it ends; you decide upcoming stages and new launches with serviceTier. turbo.progress counts the switches; verbose:true lists each conversation with its previous tier.",
    "Full autonomy is off by default. Only the operator enables or extends it; this project's seat may shorten or turn it off with why. Read autonomy.active immediately before acting. Log decisions with autonomyDecision including why and undo; verbose:true reads the rules, episodes and log. An ended episode owes one status report with outcome autonomy and its episode key, including when wakes or bridge reports are off.",
    "curation reads or changes the role memory curator timer and shows its latest conversation and result counts; verbose includes its untouched defaults. maintenance reads or changes the board maintenance timer and reads its run records; verbose adds the previous run log.",
    "Read — and change — one project's seat tick: whether Delegatus wakes that project's seat at all, how often, and what your own monitor prompt tells the wake to look at.",
    "Called with no change fields it is a read. `project` defaults to your own, and naming another project's is allowed rather than refused; the answer says which of the two you did, and the record, the board card and the tick's journal all carry who changed whose tick.",
    "`enabled: false` stops work wakes for that project (an ended autonomy episode still owes its report) until someone turns it back on — indefinitely, if that is the decision. `wakeIntervalMinutes` sets how often a wake may be sent (null restores the default hour); the tick cannot wake more often than it checks, so a value under the check interval simply means every check. `untilMinutes` is an optional expiry after which the setting lapses back to the default — omit it and the setting stands until it is changed.",
    "`reason` is the tick panel’s instruction field: what to do next and when to stop. Each reason write replaces only the caller’s own lines: operator lines from the UI or verified gateway, or notes from the identified seat epoch/session. Other authors’ text and write dates survive. A verbose read includes instructionLines with server-derived author and date; callers cannot supply attribution. Wakes separate operator instructions, seat notes and legacy text (author unknown), alongside `monitorPrompt` and derived items. It also explains the cadence on the board card and is required whenever the settings leave the default. It can be set at the default cadence. Instructions over 500 characters are refused without storing a shortened version. Restoring the schedule and `untilMinutes` expiry preserve both fields; `reason: null` explicitly clears the caller’s own lines; other authors’ lines remain. Restoring the default needs no new reason.",
    "`monitorPrompt` is your own additional prompt for this project's monitor, in your own words: it is appended to every later scheduler-fired wake beside the reasons and items the tick derives, never replacing them or the contract. Send a new `monitorPrompt` to replace it and `monitorPrompt: null` to clear it; to change one line, send `replaceLine`, `removeLine` or `appendLine` instead of the whole note. It is redacted before it is stored and refused, never cut, when it is over the limit the error names. A write answers only `{changed, revision, changedFields, monitorPromptLength}` (plus `project` and `scope` when it changed another project's tick). A read carries `monitorPromptLength`, and `verbose: true` returns the stored note once, as `monitorPrompt`. A wake shows the note only when it changed since the last wake the seat received, and then as a marked preview of a long note. It changes what a wake says and never whether or when one is sent, so a prompt on its own needs no reason and leaves the project on the default tick — and `untilMinutes` expires the on/off and cadence setting, not the prompt.",
    "A project nobody has configured runs on the defaults, which are exactly the behaviour the tick has always had.",
    "The answer carries each fact once: the reason under `effective` (and under `settings` only when an expiry has set the two apart), and a standing fence as the `fence` object. `verbose: true` adds the stored reason under `settings`, the `defaults` block, and `fenceDetail`, the fence restated as one sentence.",
  ].join(" "),
  account_project_binding: [
    "List and change the bindings that decide which accounts a project's work may run on. `action` is list (the default), add, remove or set-fallback; mutations need `engine`, `accountId` and `project`. Add accepts `fallback:true`; set-fallback requires a boolean `fallback` and an existing binding. Fallback accounts are selected only after primary allowed accounts lose capacity. Named pins retain their choice.",
    "Every answer is a READ of the record. A list answers the whole binding table. An add or a remove answers the row it changed — `engine`, `accountId`, `project`, `changed`, and `bound` re-read from the store after the write — with that project's allowed accounts for that engine; a mutation the re-read does not show is refused rather than reported ok.",
    "A project with no binding for an engine allows every account of that engine, which is exactly the behaviour it has always had; `restricted: false` on an engine's block says so. Binding a project to a subset fences every selection for its work, including the automatic switch under rate-limit pressure: when every allowed account is out of capacity that is reported and the work parks, and an account outside the set is never chosen.",
    "`project` defaults to your own on a list, and is required to add or remove.",
  ].join(" "),
  role_presets: [
    "workerLimit reads the machine default and each project's own worker limit, with current running counts; detail:true adds overrides and the newest 20 changes. Set workerLimit {value: 1..64 or null, project?: project, reason: required text up to 300 characters} to change the machine default or one project's limit; running seats read it at their next wake. Do not combine workerLimit with overrides; expectedRevision applies only to overrides.",
    "Read — and change — which engine, model and effort each role runs on (builder, reviewer, verifier, architect, orchestrator, cleaner, prod-auditor, deployer, maintainer, and the builder and reviewer variants such as `trivial`, `frontend` or `apply-fixes`), the mapping the Settings agent mapping edits and `PUT /api/roles` writes.",
    "Called without `overrides` or `workerLimit` it is a read: per role its `config` and its `variants`, plus the registry `revision`, its `health` and any `resets` a retirement made. `detail: true` adds each role's `shipped` values and whether its prompt text is overridden, and `choices`, every valid model per engine with the efforts each accepts.",
    "`overrides` writes, in the shape of the PUT: `{ [roleId]: { config?, variants? } }`, where a full `{ engine, model, effort }` sets a row and `null` resets it to the shipped default; an absent key is left alone, and `promptScaffold: null` restores the shipped prompt text (a scaffold cannot be set from here). Example: `{ builder: { config: { engine: \"claude\", model: \"claude-sonnet-5-5\", effort: \"high\" } }, reviewer: { config: null } }`.",
    "Only the designated orchestrator seat and the operator's own session write; any other caller reads, and its write is refused with `role_presets_write_refused` before anything else is checked.",
    "The whole write is refused, and nothing is stored, when a row names an engine, model or effort outside the launch catalogue (`role_presets_invalid`, with the offending `violations` and `choices`) or when `expectedRevision` is not the current revision (`role_presets_stale_revision`, carrying the current registry to resend against). `expectedRevision` is optional.",
    "A write answers `{changed, revision, previousRevision, health, rows}`, each row as `{row, before, after}`. The revision check, the write and its audit record are one step under a lock shared by every process that writes the registry: every write is appended, with who made it, to `role-presets-audit.jsonl` beside role-presets.json, and a write whose record cannot be stored is undone and refused with `role_presets_audit_unavailable`. A change reaches launches that start after it; running agents keep the runtime they started on.",
  ].join(" "),
  grant_agent_browser_access: "Place Delegatus's saved agent browser-check member in the workspace holding your designated seat's own project, with role member, on the operator's authority. Only the currently designated seat itself may call. Identity comes from the server's saved browser login; missing, expired or revoked logins refuse. Omit workspaceId to resolve it automatically, or assert that exact workspace. Another member, workspace or role is refused. Repeats are idempotent and changes are recorded in team activity. Existing workspace managers can reverse the grant through the usual membership controls.",
  auto_updates: [
    "Read — and switch on or off — automatic updates of the Delegatus install that serves this MCP: the same state and the same switch as the Update dialog.",
    "Enabling means: Delegatus follows `main`; once a newer merge's required checks are green it waits for a quiet or stable-work window (the operator not active, no update in progress, enough free memory) and then deploys that revision by itself. A deployment that fails rolls back to the running release, and automatic updates then switch themselves off and say why (`off`) until someone turns them on again.",
    "Called without `enabled` it is a read, open to every caller: `mode`, `availability` (`available`, or why this install cannot update itself), `enabled`, `off` (when and why they switched themselves off), `phase`, `target`, `green`, `blockers` (turn and stage totals plus bounded named `turnList`/`stageList`, `discounted` rows whose host is gone, `unresolved` rows with no liveness record, `busyReason` and `operatorWindowMs`), `drain` (draining start or six-hour operator notice), `decision` (the pending operator choice), `waitingSince`, `longWait`, `changedAt`/`changedBy` and the latest switches as `recentChanges`.",
    "Automatic waiting holds new pipeline stages and autonomous launches for at most ten minutes, then opens admission for ten minutes and exposes `deferred` with reason `launch-hold-expired` and a retry time. A quiet minute admits the update; after two minutes without new starts it can also admit as soon as all live turns and stages finish. Running work is protected through final admission. Fresh checks, ancestry, healthy processes, idle controllers, operator inactivity, readable evidence and memory still gate admission. Accepted deployment custody lasts through success or observed rollback. Only verified live turns count; dead hosts and turns silent beyond the shared ten-minute stall window without active-check evidence do not count. Long tools, verified child checks and new accepted turns remain protected. Unverified launches are separate `unresolved` diagnostics with at most five minutes of grace. A launch refused with `launch_held_for_update` names the wait in `waitingFor`.",
    "`enabled: true|false` writes, and answers the same view afterwards. Only the designated orchestrator seat of the Delegatus project and the operator's own session write; any other caller, a seat of another project and a seat's parallel self included, is refused with `auto_updates_write_refused` (with a `reason`) before anything changes. Turning them on where `availability` is not `available` is refused with `auto_updates_unavailable`.",
    "Every write is recorded with who made it and when, on the setting and in the Update dialog's history. Idempotent by clientRequestId.",
  ].join(" "),
  account_limits: "Read each account's last observed usage: per account `engine`, `accountId`, `active`, `nextChosen` (the account the reset-aware selector would choose for unpinned work in the caller's project, when available), `fresh` (recent enough for the automatic switch to act on), `plan`, the `session` and `weekly` windows and every metered model tier as {usedPercent, resetsAt}, and `observedAt`. Narrow with `engine` and `accountId`; the next choice is computed before narrowing. A read of the durable observations the accounts panel shows; it never asks a provider.",
  rotate_orchestrator: "Explicitly hand a project's orchestrator seat to a fresh successor: bounded handoff (predecessor transcript reference, open tasks, optional notes), atomic designation switch, manager-authority-only revocation of the predecessor, bidirectional lineage. Callable by the project's designated seat (rotating itself) and by the operator's own session; any other agent is refused (rotation_not_seat) and should ask the seat or the operator. The answer and the durable record both name who triggered it.",
};

const clientRequestIdSchema = z.string().min(1).describe("Stable idempotency key for this logical call.");
/** Lesson text limits count code points, as the role memory store does; a
    UTF-16 bound would refuse valid text in supplementary scripts. */
const lessonTextSchema = (min: number, max: number) => z.string()
  .refine((value) => { const length = lessonTextLength(value); return length >= min && length <= max; }, { message: `must be ${min}–${max} characters (Unicode code points)` });
/* #1490: the one recovery switch. Excluded from the argument digest, so the
   same logical call with and without it is one call. */
const recoveryOnlySchema = z.boolean().optional()
  .describe("Default false. true: read what became of the call already made under this clientRequestId with these same arguments, and never claim an absent key or start any work — an absent claim is answered unknown (the original may still be on its way), nothing is written under the key, and nothing is disclosed — without a claim no durable binding establishes whose work a downstream record would be. false: claim and dispatch once if the key is new; otherwise recover exactly as with true. Excluded from the argument digest.");
/* #844 §7: the selected-card reference an operator turn carried, in either of
   the two forms a caller actually holds — the `ctx=` token copied off the
   structured-user marker, or that token already decoded. The object stays open
   because the reference is versioned and validated by its own parser; a schema
   that pinned today's fields would reject tomorrow's evidence at the door. */
const selectedContextSchema = z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional()
  .describe("Selected-card reference from the operator's turn (the `ctx=` marker token, or the decoded object). Resolves the conversation through a bounded identity lookup — no operator_snapshot needed.");
const conversationArchiveTargetSchema = z.object({
  conversationId: z.string().min(1).optional()
    .describe("Durable Delegatus conversation id. Archive and unarchive actions expand it to every registered generation path."),
  transcriptPath: z.string().min(1).optional()
    .describe("Exact board transcript path, including a spawn:<launchId> placeholder. Archive and unarchive actions preserve it and add every generation of the resolved conversation."),
}).strict().refine((target) => Boolean(target.conversationId || target.transcriptPath), {
  message: "conversationId or transcriptPath is required",
});
const entityIdSchema = z.string().min(1);
const snapshotStringSchema = z.string()
  .min(MIN_SNAPSHOT_STRING_LENGTH)
  .max(MAX_SNAPSHOT_STRING_LENGTH);
const snapshotPathsSchema = z.array(snapshotStringSchema)
  .max(MAX_SCOPE_PATHS)
  .refine((paths) => new Set(paths).size === paths.length, {
    message: "scope.paths must contain unique paths",
  });
const snapshotScopeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(VIEW_SCOPE_KINDS).exclude(["paths"]),
  }).strict(),
  z.object({
    kind: z.literal("paths"),
    paths: snapshotPathsSchema,
  }).strict(),
]);

const agentMemoryMaxSchema = z.number().int().min(2 ** 30).max(2 ** 40).nullable().optional()
  .describe("Agent memory cap in bytes, 1 GiB through 1 TiB; null inherits. Launch clamps to the shared machine budget.");

/* #1016: the typed target contract, published rather than guessed. `target` was
   declared as a free-form record with a prose list of kind names, so the
   discriminator and every per-kind field lived only in `FocusTarget` — five
   plausible guesses in a row were rejected with one undifferentiated sentence.
   Each branch here is exactly as wide as `isFocusTarget`, and each stays open
   (`passthrough`) so the binding, not the protocol boundary, answers a
   mis-shaped target with the sentence that names the way through. The
   conversation branch is the one that carries two accepted forms, so both its
   fields are optional here and the binding requires one of them. */
const focusTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("conversation"),
    conversationId: z.string().min(1).optional()
      .describe('Durable "conversation_…" id, resolved server-side to that conversation\'s current transcript. The form to prefer: it survives resume and migration, which a path does not.'),
    path: z.string().min(1).optional()
      .describe("Transcript .jsonl path of the conversation. Accepted alongside conversationId; supply at least one."),
  }).passthrough().describe("A conversation card, named by durable id or by transcript path."),
  z.object({
    kind: z.literal("pipeline"),
    pipelineId: z.string().min(1).describe("Pipeline id; the request frames that pipeline's group on the board."),
  }).passthrough(),
  z.object({
    kind: z.literal("stage"),
    pipelineId: z.string().min(1).describe("Pipeline the stage belongs to."),
    stageId: z.string().min(1).describe("Stage id within that pipeline. Resolves to the stage slot before it materializes and to the running agent's conversation afterwards."),
  }).passthrough(),
  z.object({
    kind: z.literal("task"),
    taskId: z.string().min(1).describe("Board task id."),
  }).passthrough(),
  z.object({
    kind: z.literal("draft"),
    draftId: z.string().min(1).describe("Board draft id. A draft exists only on the operator's canvas, so this target also needs the top-level project argument."),
  }).passthrough(),
  z.object({
    kind: z.literal("region"),
    project: z.string().min(1).describe("Project whose board the rect is in."),
    rect: z.object({
      x: z.number(), y: z.number(),
      w: z.number().min(0), h: z.number().min(0),
    }).passthrough().describe("World-space box, in the board's own geometry."),
  }).passthrough().describe("A board area. Geometric targets accept intent \"show\" only."),
  z.object({
    kind: z.literal("point"),
    project: z.string().min(1).describe("Project whose board the point is in."),
    x: z.number(), y: z.number(),
    zoom: z.number().gt(0).optional().describe("Optional explicit zoom; otherwise the point frames a card's worth of context around itself."),
  }).passthrough().describe("A board coordinate. Geometric targets accept intent \"show\" only."),
]).describe(
  `Typed focus target, discriminated by "kind": ${FOCUS_TARGET_SHAPES.map((shape) => `${shape.kind} — ${shape.example}`).join("; ")}.`,
);

function boundedNumericInput(toolName: McpToolName, fieldPath: string): z.ZodType {
  const spec = MCP_BOUNDED_NUMERIC_ARGS[toolName]?.find((candidate) => candidate.path.join(".") === fieldPath);
  if (!spec) throw new Error(`missing bounded numeric MCP specification for ${toolName}.${fieldPath}`);
  return z.json().optional().describe(
    `Integer ${spec.min}..${spec.max}. Numeric strings are coerced, out-of-range values clamp to the nearest bound, and other values use ${spec.fallback}.`,
  );
}

const taskHoldInputSchema = z.object({
  kind: z.string().describe(`Why work is waiting: ${TASK_HOLD_KINDS.join(", ")}. worker is a wait for a free worker slot: a worker cap, a launch not admitted yet, or capacity another lane will free; use it for every slot wait. resource is a shortage on the machine such as memory or disk; say which one in note, since the card shows it. limit is an account usage limit, with until. Kinds are trimmed and case-insensitive. Unknown kinds normalize to unstated with a warning in notes.`),
  ref: z.union([z.string(), z.number().int().positive()]).optional().describe("Task id, PR or issue number, or external URL when the kind uses a reference."),
  note: z.string().optional().describe("One short sentence saying what ends the wait; whitespace is normalized and text clamps to 200 characters. Omitted when no reason is known."),
  until: z.string().optional().describe("ISO date for limit or postponed waits."),
}).describe("Structured reason a task or checklist step is waiting. Provenance and since are assigned by the server.");

const taskStepsInputSchema = z.array(z.object({
  id: z.string().min(1).max(40),
  text: z.string().trim().min(1).max(120),
  state: z.enum(["done", "open", "dropped"]),
  ref: z.union([z.string(), z.number()]).optional(),
  hold: taskHoldInputSchema.nullable().optional().describe("Why this open step is not moving; null clears its reason."),
})).max(TASK_STEPS_LIMIT).describe("Up to twenty checklist steps. Pipeline references derive live step motion; other references are links.");

const taskSummaryInputSchema = z.object({
  headline: z.string().min(1).max(TASK_SUMMARY_HEADLINE_LIMIT),
  text: z.string().min(1).max(TASK_SUMMARY_TEXT_LIMIT),
  left: z.string().max(TASK_SUMMARY_LEFT_LIMIT).optional(),
});

export const TOOL_INPUT_SCHEMAS: Record<McpToolName, z.ZodObject> = {
  list_agents: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    query: z.string().trim().max(200).optional().describe("Only agents whose name or description contains this text, ignoring case."),
    includeArchived: z.boolean().optional().describe("true adds archived agents; they refuse asks."),
    full: z.unknown().optional(),
    includeHints: z.boolean().optional(),
  }).strict(),
  get_agent: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    agent: z.string().trim().min(1).max(128).describe("The agent's id (agent-…) or its name, ignoring case."),
    full: z.unknown().optional(),
    includeHints: z.boolean().optional(),
  }).strict(),
  ask_agent: z.object({
    clientRequestId: clientRequestIdSchema,
    agent: z.string().trim().min(1).max(128).describe("The agent's id (agent-…) or its name, ignoring case."),
    question: z.string().min(1).describe("What you ask, complete on its own: the agent does not see your conversation. Up to 32000 bytes."),
    level: z.enum(["answer", "analyse"]).optional().describe("Narrow this ask: answer (read and web search only) or analyse (also files in its run folder; commands only with a full sandbox). Never widens the agent's level."),
    taskId: z.string().trim().min(1).max(64).optional().describe("The board task this ask serves, recorded with the ask."),
    notify: z.boolean().optional().describe("false: no answer message; read the run with conversation_messages instead. Default true."),
  }).strict(),
  feed_agent: z.object({
    clientRequestId: clientRequestIdSchema,
    agent: z.string().trim().min(1).max(128).describe("The agent's id (agent-…) or its name, ignoring case."),
    title: z.string().min(1).max(512).describe("One line of up to 120 characters. Names a new source; with source the source keeps its own title."),
    text: z.string().min(1).describe("The markdown to add, up to 1000000 bytes. Text only: never a file path or a URL."),
    source: z.string().trim().regex(/^ks-[0-9a-f]{16}$/).optional().describe("An existing source's id (ks-…): the text becomes its next version."),
    asOf: z.string().trim().regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/).optional().describe("The period the text covers: YYYY, YYYY-MM or YYYY-MM-DD. Default today."),
  }).strict(),
  publish_prototype_review: prototypePublishSchema,
  read_prototype_review: z.object({ clientRequestId: clientRequestIdSchema.optional(), taskId: z.string().min(1).optional() }).strict(),
  spawn_agent: z.object({
    clientRequestId: clientRequestIdSchema,
    cwd: z.string().min(1).describe("Existing working directory for the new agent."),
    "prompt": z.string().describe("First instruction sent to the agent."),
    title: z.string().min(1).optional().describe("Semantic conversation title. When omitted, the server derives a short title from the prompt before launch admission."),
    /* Blank is refused HERE because nothing downstream refuses it: the spawn
       route reads a blank taskId as absent and admits the launch anyway — onto
       the tasks of whatever parent or reviewed conversation the call names, or
       onto a fresh placeholder card when it names none. Either way the
       outcome's card records nothing and the caller is told nothing, so the
       boundary is the only place that can answer. This dispatch reaches
       /api/spawn same-origin with the operator capability, so the route never
       infers the caller as parent; only body selectors set one. */
    taskId: z.string().refine((value) => value.trim().length > 0, { message: "taskId must name a board task; omit the field to launch without one" }).optional()
      .describe("Board task this agent works on (#1720). The launch joins that task when its receipt is reserved, and an id naming no task refuses the launch before any agent starts — a blank id is refused here, since the launch would otherwise read it as no task at all. The task must belong to the project resolved from cwd after project aliases are resolved; a task from another project is refused before any request is claimed or dispatched. Use a task on the target project's board, or omit taskId. Omitting it, the launch joins every task held by the parent this call names (parentConversationId, src or parent — this tool never infers one from the caller) and by the conversation it reviews; when the call names neither, or neither holds a task, it is given a named task of its own, which is a duplicate card. A reviewer that names a parent therefore joins that parent's card beside the reviewed work's, so pass taskId on reviewer spawns too — an explicit id wins over inheritance."),
    engine: z.enum(["claude", "codex", "copilot"]).optional()
      .describe("Agent CLI. copilot runs the GitHub Copilot CLI over ACP on the structured transport; its account is named or the selected one (no automatic pick), model auto or an id the account offers, effort none…max."),
    account: z.string().nullable().optional()
      .describe("Account this agent runs on, including role-preset spawns, or null to let the project's own selection choose. Honored only when the target project allows that account; an account outside the project's allowed set is refused with the allowed ones named. A project with no binding allows every account. The launch receipt records the account used."),
    model: z.string().optional(),
    effort: z.string().optional(),
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional()
      .describe("Codex only: catalog tier id such as priority or ultrafast; refused if the model/account does not offer it. default or standard opts out of a role tier."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier when both are present."),
    role: z.enum(ROLE_IDS).optional(),
    confirm: z.string().optional()
      .describe('For deployer, must be "deploy": honoured only for the target project\'s designated orchestrator seat and the operator\'s own session. Other roles ignore this field.'),
    roleParams: z.record(z.string(), z.unknown()).optional()
      .describe("Role-specific parameters. Bounded integers accept numeric strings, clamp to their declared role bounds, and report the applied value in clamped."),
    reviews: z.string().optional(),
    parentConversationId: z.string().optional(),
    project: z.string().optional()
      .describe("Optional project key, display name or repository name, in any letter case with surrounding whitespace. Must agree with cwd; unknown, ambiguous or contradictory values refuse before claim or dispatch."),
    allowSubagents: z.boolean().optional(),
    crossProjectRequest: z.string().optional()
      .describe("Only for a designated orchestrator seat acting on ANOTHER project's board, which is refused by default: hand the work to that project's seat with send_message_to_orchestrator. When the operator explicitly asked you to act on that project directly, quote their request here."),
    notifyLauncher: z.boolean().optional()
      .describe("Default true: each time a turn of the new agent ends, you receive one message from it with its final message. false turns that off for this launch."),
    mcpServers: z.array(z.string().regex(/^[^\s\u0000-\u001f\u007f]{1,128}$/u))
      .optional()
      .describe("Per-spawn MCP server allowlist, resolved server-side. Accepted names are the ones Delegatus grants and the servers registered at the operator's own Claude user level; any other name is refused outright, never silently trimmed. `viewer` is always included. A child receives only `viewer` unless its launcher is the operator's orchestrator seat: the seat may name any operator server it holds itself, for a Claude child. Any other caller naming one is refused, so a worker cannot widen its own or its children's surface."),
    images: z.array(z.unknown()).optional(),
    recoveryOnly: recoveryOnlySchema,
  }).passthrough(),
  send_message: z.object({
    clientRequestId: clientRequestIdSchema,
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    text: z.string().min(1),
    recoveryOnly: recoveryOnlySchema,
  }).passthrough(),
  message_receipt: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    operationId: z.string().min(1).describe("The operationId a send_message call returned."),
  }).passthrough(),
  create_task: z.object({
    progress: z.number().int().min(0).max(100).nullable().optional()
      .describe("Task progress estimate from 0 to 100; omitted or null leaves it absent on creation. On a finding match, omitted preserves it and null clears it. Time and reporter are server-derived. Maintain it whenever you update the task."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    findingKey: z.string().max(400).refine(value => [...value].length <= 200).optional()
      .describe("Opaque finding identity, at most 200 characters, unique among this project's open tasks. A recurring create increments count and lastSeenAt, replaces note (omitted clears it), preserves text, and answers the existing id with matched:true. After Done a new task links through finding.previousTaskId. Local to this install; never synced."),
    note: z.string().nullable().optional().describe("Current situation for a keyed finding, at most 280 characters. Author and time are server-derived; omitted clears the previous note on a match."),
    project: z.string().min(1).describe("Known project key, display name or repository name; case and surrounding whitespace are ignored. Unknown or ambiguous names refuse immediately without waiting for a catalog scan."),
    crossProjectRequest: z.string().optional()
      .describe("Only for a designated orchestrator seat acting on ANOTHER project's board, which is refused by default: hand the work to that project's seat with send_message_to_orchestrator. When the operator explicitly asked you to act on that project directly, quote their request here."),
    text: z.string().min(1).describe("The HUMAN part of the card: a title of 3 to 10 words on the first line, then at most a few plain sentences about the outcome. Agent context belongs in details."),
    hold: taskHoldInputSchema.optional(),
    steps: taskStepsInputSchema.optional(),
    details: z.string().optional()
      .describe("Agent-facing context, kept off the human description (#1834): the prompt, the working notes, the ids, the rules, the state. Plain text, no markdown rendering, capped at 20000 characters, condensed to what an agent picking the task up actually needs. The card shows it behind one collapsed Details row; a blank value creates a task with no details."),
    placement: z.enum(["pinned", "unplaced"]).optional().describe("Omitted placement creates an unplaced task. Pinned requires pos; unplaced must omit pos."),
    pos: z.object({ x: z.number().finite(), y: z.number().finite() }).optional(),
    dueAt: z.string(),
    dueTz: z.string().optional(),
    attachments: z.array(z.unknown()).optional(),
    board: z.enum(["shown", "hidden"]).optional()
      .describe("Board membership of the new task's band (#1627). Omitted creates a task the board shows, and the per-project limit counts only those; hidden records the task off the board, which is how work is kept when the board is full. Either way the task keeps its row in the task list, and update_task moves it between the two."),
    /* Unknown, so the command clamps what the schema would refuse (#2102). */
    icon: z.unknown().optional()
      .describe("A lucide icon name for the card (#2102), kebab-case: bug, smartphone, rocket, search-check, shield. Bug and lucide:bug mean the same. A name lucide does not have, or a value that is no name, is stored as no icon and the answer carries a note."),
    /* Unknown too, so an unknown colour is clamped with a note like an icon. */
    color: z.unknown().optional()
      .describe(`Colour label for the card: none, ${TASK_COLORS.join(", ")}, picked by the rule in this tool's description. A value that is no colour is stored as no colour and the answer carries a note.`),
    priority: z.unknown().optional()
      .describe(`${TASK_PRIORITIES.join(", ")}; omitted is normal. Picked by the rule in this tool's description. A value that is no priority creates a normal task and the answer carries a note.`),
    machine: z.literal("here").optional()
      .describe("The machine that runs the task on a linked board; a new task always runs on the machine that creates it, so the only value is \"here\"."),
  }).passthrough(),
  update_task: z.object({
    summary: taskSummaryInputSchema.nullable().optional().describe("The task's Summary panel: headline, two or three sentences, what is left. Replaces it; null clears it. Author and time are server-derived."),
    progress: z.number().int().min(0).max(100).nullable().optional()
      .describe("Task progress estimate from 0 to 100; null clears it, omitted preserves it. Use taskId; cannot combine with refine. Time and reporter are server-derived. Maintain it whenever you update the task."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    findingKey: z.string().max(400).refine(value => [...value].length <= 200).nullable().optional()
      .describe("Set an opaque finding identity of at most 200 characters; null clears it and its occurrence metadata. Another open task holding it in this project refuses the update, including a reopen. Setting a new key starts count at one. Local to this install; never synced."),
    note: z.string().nullable().optional().describe("Current situation for the operator, at most 280 characters; replaces the note, null clears it. Author and updatedAt are server-derived."),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    taskId: entityIdSchema.optional().describe("Required for every update except refine; refine defaults to every pending task the calling conversation is linked to."),
    refine: z.object({ text: z.string().trim().min(1).max(600).describe("Short human title on the first line (3–10 words), then up to two concise sentences.") }).optional()
      .describe("Optional fallback naming for a legacy placeholder task your conversation is linked to, once. Replaying the same text returns the prior result; an already named task answers already-named and keeps its title."),
    expectedProject: z.string().min(1).optional().describe("Required for pos or placement updates: copy the current task project exactly."),
    expectedRevision: z.string().min(1).optional().describe("For pos/placement: the revision get_task or list_tasks answered."),
    text: z.string().optional().describe("The HUMAN part: a title of 3 to 10 words on the first line, then at most a few plain sentences about the outcome. Agent context does not belong here; pass it as details."),
    hold: taskHoldInputSchema.nullable().optional(),
    steps: taskStepsInputSchema.nullable().optional(),
    details: z.string().nullable().optional()
      .describe("Agent-facing context (#1834): a string sets or replaces it, null or an empty string clears it. Its own field, so an update carrying only details leaves text byte for byte and the reverse. Read the current value with get_task first, since list_tasks truncates it and a write replaces the whole field rather than appending. To change one line, send replaceLine, removeLine or appendLine instead."),
    replaceLine: z.object({
      prefix: z.string().min(1).optional().describe("Replace the one details line starting with this text (leading spaces ignored). More or fewer than one match is refused and nothing is stored."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
      text: z.string().describe("The new line."),
    }).optional().describe("Replace one line of the stored details without resending the rest."),
    removeLine: z.object({
      prefix: z.string().min(1).optional().describe("Remove the one details line starting with this text (leading spaces ignored)."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
    }).optional().describe("Remove one line of the stored details."),
    appendLine: z.string().min(1).optional()
      .describe("Append one line to the stored details. Edits apply in the order replaceLine, removeLine, appendLine, atomically against the details stored at the write and under the details limit; not combined with details."),
    status: z.enum(["inbox", "assigned", "blocked", "done"]).optional(),
    placement: z.enum(["pinned", "unplaced"]).optional().describe("Pinned requires pos {x, y} when no position is stored; otherwise pos may be omitted and the stored position is kept. Unplaced removes pos. Placement updates require expectedProject and expectedRevision."),
    pos: z.object({ x: z.number().finite(), y: z.number().finite() }).optional().describe("Required for a first pin when no position is stored; omit to keep an existing position when pinning."),
    dueAt: z.string().nullable().optional(),
    dueTz: z.string().nullable().optional(),
    dueReason: z.string().optional().describe("Reason for moving a passed due date to a later instant: 1 to 200 characters. Validated against the current task before admission."),
    board: z.enum(["shown", "hidden"]).optional()
      .describe("Board membership of this task's band (#1614). hidden takes the band off the board and shown puts it back; the task itself is never removed, keeps its row in the task list and every assignment, and either direction is one write. It governs EMPTY tasks only — a task holding a durable agent association draws its band whatever this says."),
    color: z.enum(["none", ...TASK_COLORS]).optional()
      .describe("Colour label shown on the task's kanban card (#1695). none clears it."),
    priority: z.enum(TASK_PRIORITIES).optional()
      .describe("How soon to take the task, picked by the rule in this tool's description; normal clears a high or low. Leaves updatedAt unchanged."),
    icon: z.unknown().optional()
      .describe("A lucide icon name for the card (#2102), read like create_task's icon; none, null or an empty string clears it. Leaves updatedAt unchanged."),
    attachLinks: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional()
      .describe("PRs or issues to attach to the task's card by hand (#2059): \"#123\", \"123\", \"PR 123\", \"owner/repo#123\" or a github.com pull/issue URL, one or a list. A bare number means the task's repository. Attaching one already attached changes nothing. The card also shows every link its pipelines discover, so attach only what discovery cannot see. Leaves updatedAt unchanged."),
    detachLinks: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional()
      .describe("PRs or issues to remove, in the same forms as attachLinks. Only links attached by hand are removed; a discovered one answers WORK_LINK_AUTO with its evidence."),
    linkKind: z.enum(["pr", "issue"]).optional().describe("Whether attachLinks names pull requests or issues, when the number alone leaves it open."),
    hide: z.boolean().optional()
      .describe("Hide (true) or show (false) the task's whole group on the kanban board (#1695). Requires expectedProject and expectedRevision. Nothing is stopped, sent or changed besides the hide: conversations keep running and pipelines keep their state. The group comes back by itself when something newer needs the operator (a decision request, a newly linked conversation, a pipeline newly waiting on a decision). The task holding the project's orchestrator seat conversation cannot be hidden (TASK_HIDE_PROTECTED)."),
  }).passthrough(),
  curate_rules: z.object({
    clientRequestId: clientRequestIdSchema,
    action: z.enum(["read", "apply"]),
    scope: z.string().min(1).max(512).optional(), cursor: z.string().max(2048).optional(),
    scopes: z.array(z.object({ scope: z.string().min(1).max(512), revision: z.number().int().nonnegative(), order: z.array(z.string().min(1).max(128)).max(512) }).strict()).min(1).max(64).optional(),
    rewrite: z.array(z.object({ id: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional(), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
    merge: z.array(z.object({ into: z.string(), from: z.array(z.string()).min(1).max(512), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional(), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
    move: z.array(z.object({ id: z.string(), to: z.string(), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
    split: z.array(z.object({ id: z.string(), parts: z.array(z.object({ to: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional() }).strict()).min(2).max(16), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
    archive: z.array(z.object({ id: z.string(), reason: z.enum(["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate", "budget"]), against: z.string().optional(), where: z.string().max(512).optional(), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
    adopt: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512), parts: z.array(z.object({ to: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS) }).strict()).min(1).max(16), note: z.string().trim().min(1).max(1000) }).strict()).max(40).optional(),
    drop: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512), reason: z.enum(["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate"]), where: z.string().max(512).optional(), note: z.string().trim().min(1).max(1000), forRoom: z.boolean().optional() }).strict()).max(40).optional(),
    defer: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512) }).strict()).max(40).optional(),
    restore: z.array(z.string()).max(512).optional(),
    problem: z.array(z.object({ id: z.string(), statement: lessonTextSchema(1, PROBLEM_MAX_CHARS), evidence: lessonTextSchema(1, PROBLEM_EVIDENCE_MAX_CHARS), note: z.string().trim().min(1).max(1000) }).strict()).max(512).optional(),
  }).strict().refine(args => args.action === "read" ? ![args.scopes, args.rewrite, args.merge, args.move, args.split, args.archive, args.restore, args.problem, args.adopt, args.drop, args.defer].some(value => value !== undefined) : !!args.scopes && args.scope === undefined && args.cursor === undefined, "read takes scope/cursor; apply takes scopes and editorial operations"),
  leave_lesson: z.object({
    clientRequestId: clientRequestIdSchema,
    correction: z.literal(true).optional().describe("A same-turn operator correction lesson, independent of the closing stage request."),
    applied: z.array(z.string().regex(/^r_[a-f0-9]{16}$/)).max(5).optional().describe("Delivered rule ids that changed what this stage did."),
    misled: z.array(z.string().regex(/^r_[a-f0-9]{16}$/)).max(5).optional().describe("Delivered rule ids that were wrong or stale."),
    lesson: z.object({
      scope: z.enum(["role", "project", "machine", "agent"]).describe("The narrowest true level: this role here, every role here, or every role in every project; in a run of an agent, agent is that agent's own memory."),
      role: z.enum(ROLE_IDS).optional().describe("With scope role only: another role that acts on this rule."),
      rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS).describe("An imperative rule useful on a different task; no task identifiers."),
      why: lessonTextSchema(1, WHY_MAX_CHARS).describe("One line of provenance, kept out of startup instructions; at least 16 letters or digits."),
    }).strict().optional(),
    rewrite: z.object({
      id: z.string().trim().min(1).max(128).describe("An active rule this stage reads; its id and scope stay."),
      rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS),
      why: lessonTextSchema(1, WHY_MAX_CHARS),
    }).strict().optional(),
    problem: z.object({ statement: lessonTextSchema(1, PROBLEM_MAX_CHARS), evidence: lessonTextSchema(1, PROBLEM_EVIDENCE_MAX_CHARS) }).strict().optional().describe("Observed project defect or mismatch with evidence, for the designated seat to decide and ask the operator."),
    none: lessonTextSchema(1, WHY_MAX_CHARS).optional().describe("One line: on a fix round say why the class cannot recur on another task; otherwise why there is no lesson."),
  }).strict().refine(args => [args.none, args.rewrite, args.lesson, args.problem].filter(value => value !== undefined).length === 1, "give exactly one of none, rewrite, lesson or problem").refine(args => !args.correction || (args.lesson !== undefined && args.applied === undefined && args.misled === undefined), "a correction requires lesson without delivery measurements"),
  list_conversations: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().optional(),
    query: z.string().optional(),
    cursor: z.string().optional().describe("Opaque nextCursor from the previous page; pass the same project/query."),
    compact: z.unknown().optional().describe("Compact titles by default; false retains the full title."),
    limit: boundedNumericInput("list_conversations", "limit"),
  }).passthrough(),
  backfill_worktree_projects: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    dryRun: z.boolean().optional().describe("Defaults to true. Set false only for an explicit operator-requested recovery."),
    project: z.string().regex(/^(repo|dir)-[0-9a-f]{7,32}$/i).optional(),
  }).passthrough(),
  search_memory: z.object({
    clientRequestId: clientRequestIdSchema.max(256, "clientRequestId must be at most 256 characters for the bounded memory response"),
    query: z.string().trim().min(1).max(2000).optional().describe("Terms to match in the shared memory index. Supply query or id."),
    id: z.string().regex(/^(?:m_[a-zA-Z0-9_]+|r_[a-fA-F0-9]{16})$/).max(64).optional().describe("Open one memory or active role-rule search hit by its exact id and record its opened outcome in the local ledger."),
    project: z.string().trim().min(1).max(256).optional().describe("Canonical project key; includes that project's entries and global entries. Omit for cross-project search."),
    kind: z.enum(MEMORY_KINDS).optional(),
    limit: boundedNumericInput("search_memory", "limit"),
  }).passthrough(),
  get_conversation: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    maxRecords: boundedNumericInput("get_conversation", "maxRecords"),
    maxChars: boundedNumericInput("get_conversation", "maxChars")
      .describe("Characters retained per record or raw tail line after secret redaction. Integer 1..16000; default 4000 for messages and tail lines, 1000 for tools."),
    full: z.boolean().optional().describe("true returns complete record texts and tail lines with no answer budget."),
    selectedContext: selectedContextSchema,
    tailLines: boundedNumericInput("get_conversation", "tailLines")
      .describe("Read this many trailing transcript lines instead of the scanned summary. Use conversationId or selectedContext for the bounded identity path, or transcriptPath for the validated pinned reader; all alternatives keep answering while corpus scans are degraded."),
  }).passthrough(),
  conversation_deliverability: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().min(1).optional(),
    transcriptPath: z.string().min(1).optional(),
  }).passthrough(),
  conversation_messages: z.object({
    full: z.boolean().optional().describe("true includes diagnostic metadata."),
    includeMetadata: z.boolean().optional().describe("true includes transcriptPath, engine, lastRecordAt and scanned. Capped scan evidence is always returned."),
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().min(1).optional()
      .describe("Durable Delegatus conversation id. Supply this, transcriptPath, or selectedContext."),
    transcriptPath: z.string().min(1).optional()
      .describe("Transcript under a registered scanner root. Supply this, conversationId, or selectedContext."),
    selectedContext: selectedContextSchema,
    kinds: z.array(z.enum(["message", "reasoning", "tool_call", "tool_result", "trace"])).min(1).optional()
      .describe("Record kinds to return: message, reasoning, tool_call, tool_result, trace. Defaults to message; duplicates are ignored."),
    roles: z.array(z.enum(["user", "assistant", "system", "tool"])).min(1).optional()
      .describe("Record roles to return: user, assistant, system, tool. Defaults to all four; duplicates are ignored."),
    since: z.string().min(1).optional()
      .describe("Inclusive ISO-8601 timestamp lower bound with Z or a numeric offset."),
    limit: boundedNumericInput("conversation_messages", "limit")
      .describe("Newest-first records per page. Integer 1..200, default 20; numeric strings coerce and out-of-range values clamp."),
    maxChars: boundedNumericInput("conversation_messages", "maxChars")
      .describe("Characters retained per record after secret redaction. Integer 1..16000, default 4000; truncated is true when text was cut."),
    cursor: z.string().min(1).optional()
      .describe("Opaque cursor from the preceding page. Pass it unchanged with an omitted or fresh clientRequestId for the next-older page while hasMore is true."),
  }).passthrough(),
  deploy_exact_sha: z.object({
    clientRequestId: clientRequestIdSchema,
    /* #795: authority is the caller's server-attributed designated-seat
       identity; the arguments carry only WHAT ships, never a proof. */
    revision: z.string().regex(/^[0-9a-f]{7,40}$/i).describe("Commit SHA or unique tracked-branch prefix (7+ hex); never a branch name."),
  }).passthrough(),
  board_snapshot: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().optional(),
    activity: z.enum(["live", "stalled", "recent", "idle"]).optional(),
    liveOnly: z.boolean().optional(),
    limit: boundedNumericInput("board_snapshot", "limit"),
  }).passthrough(),
  conversation_action: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    conversationId: z.string().optional()
      .describe("Durable Delegatus conversation id. Archive and unarchive actions expand it to every registered generation path."),
    transcriptPath: z.string().optional()
      .describe("Exact transcript or spawn:<launchId> board path. Archive and unarchive actions preserve it and add every generation of the resolved conversation."),
    selectedContext: selectedContextSchema,
    targets: z.array(conversationArchiveTargetSchema).min(1).max(100).optional()
      .describe("Archive/unarchive list form. Cannot be combined with the single-target fields."),
    action: z.enum(["interrupt", "kill", "resume", "compact", "dialog-key", "permission", "answer", "speed", "archive", "unarchive"]),
    key: z.enum(["1", "2", "3", "4", "5", "6", "7", "8", "9", "Tab", "Enter", "Escape"]).optional(),
    decision: z.enum(["allow", "deny"]).optional()
      .describe("permission only: allow once or deny the structured host's pending tool permission request."),
    requestId: z.string().optional()
      .describe("permission: the request to answer, when the conversation holds more than one; defaults to the oldest. answer: the pending question or plan's reason id, required."),
    answers: z.array(z.union([z.number().int(), z.array(z.number().int())])).optional()
      .describe("answer only, for a question: one entry per question, the chosen option number counted from 1, or a list of them where the question takes several."),
    text: z.string().optional()
      .describe("answer only: a free answer to a single question instead of its options."),
    approve: z.boolean().optional()
      .describe("answer only, for a plan: approve it, or reject it."),
    message: z.string().optional()
      .describe("answer only, for a rejected plan: what the agent is told."),
    label: z.string().optional(),
    question: z.string().optional(),
  }).passthrough(),
  /* #774: these nested objects were `z.record(z.string(), z.unknown())`, so the
     published schema said "any object" while `validateSnapshotRequest` admitted
     an exact key set — 119 calls in ten days were rejected for a guessed key the
     caller had no way to look up. `.strict()` keeps an unknown key a loud
     rejection; plain `z.object` would silently strip it, which trades a wrong
     answer for a wasted round trip. */
  operator_snapshot: z.object({
    clientRequestId: clientRequestIdSchema,
    schemaVersion: z.literal(1).optional(),
    view: z.object({
      id: snapshotStringSchema.optional(),
      deviceId: snapshotStringSchema.optional(),
      resolution: z.enum(VIEW_RESOLUTIONS).optional(),
    }).strict().optional(),
    scope: snapshotScopeSchema.optional(),
    text: z.object({
      include: z.boolean().optional(),
      lastMessages: boundedNumericInput("operator_snapshot", "text.lastMessages"),
      maxCharsPerConversation: boundedNumericInput("operator_snapshot", "text.maxCharsPerConversation"),
    }).strict().optional(),
    caller: z.object({
      pid: z.number().int().min(1).optional(),
      transcriptPath: snapshotStringSchema.optional(),
    }).strict().optional(),
  }).strict(),
  list_tasks: z.object({
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema.optional(),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().optional(),
    status: z.unknown().optional().describe("One status or an array: inbox, assigned, blocked, done. Unknown values are ignored."),
    statuses: z.unknown().optional().describe("Alias for a status set; takes precedence over status."),
    openOnly: z.unknown().optional().describe("true excludes done tasks."),
    compact: z.unknown().optional().describe("Compact by default. false restores the previous projection with truncated details; full:true includes all details."),
    placement: z.unknown().optional().describe("pinned or unplaced; unknown values are ignored."),
    priority: z.unknown().optional().describe("One priority or an array: high, normal, low. Unknown values are ignored. Compact rows carry priority only when it is not normal."),
    limit: boundedNumericInput("list_tasks", "limit"),
    cursor: z.unknown().optional().describe("Pass nextCursor unchanged with the same filters and a fresh clientRequestId. Invalid cursors restart with cursorReset:true."),
    ids: z.unknown().optional().describe("Only these durable ids (array or comma-separated string). Unknown ids match no records."),
    query: z.string().optional().describe("Case-insensitive text query, or whole PR reference (2800, #2800, PR 2800, pull request 2800). PR references match stored links and linked pipelines on tasks. A designated seat reads only its own project; omission uses its designation."),
    updatedSince: z.unknown().optional().describe("Inclusive ISO timestamp. Invalid timestamps are ignored. Tasks use updatedAt; pipelines use createdAt."),
  }).passthrough(),
  get_task: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    compact: z.unknown().optional().describe("true returns a compact task row; the default remains the complete record."),
    taskId: entityIdSchema,
  }).passthrough(),
  deployment_status: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    kind: z.literal("host-retirement").optional().describe("Read the latest bounded host retirement observations for your project; omit for deployment status."),
    callerLaunchId: z.string().min(1).max(256).optional().describe("Optional for host-retirement: resolved server-side from your session. An explicit launchId from your task assignment must belong to you. A designated seat needs no spawn receipt."),
    project: z.string().min(1).max(256).optional().describe("Required for host-retirement; must match the authenticated caller's project."),
    cursor: z.string().min(1).max(512).optional().describe("Opaque page cursor: host-retirement returns cursor; deployment lists return nextCursor. Pass unchanged with the same query and a fresh clientRequestId; stop when hasMore is false."),
    deploymentId: z.string().min(1).optional(),
    operationId: z.string().min(1).optional(),
    limit: boundedNumericInput("deployment_status", "limit"),
    compact: z.boolean().optional()
      .describe("true: each deployment as {deploymentId, phase, sha, terminal, startedAt, finishedAt, error}."),
  }).passthrough(),
  resources: z.object({
    full: z.boolean().optional().describe("true includes every session row; default returns system/viewer and session memory totals with freshness."),
    compact: z.boolean().optional().describe("false restores the full session view."),
    clientRequestId: clientRequestIdSchema.optional(),
    fresh: z.boolean().optional(),
  }).passthrough(),
  conversation_migration: z.object({
    clientRequestId: clientRequestIdSchema,
    conversationId: z.string().min(1),
    action: z.enum(["reseat", "select-account", "retry", "rollback", "cancel", "withdraw", "keep-current"]).describe("select-account: explicit browser account choice, requires accountId; preserves the current model and effort and records an out-of-pool choice with caller attribution. reseat: on a structured conversation, records the chosen account as the conversation's intended account (reseat: intended); it moves there when it is next engaged. keep-current: messages held by a failed account switch go out on the account the conversation runs on. cancel: a claimed switch still waiting for its turn, by expectedRevision; the migration is rolled back and the reconfigure that owned it never applies, and the same cancel again answers cancel: replayed. withdraw: a queued switch the queue has not claimed, by operationId; a claimed one is refused with code SWITCH_CLAIMED and expectedRevision, the revision to cancel it by once its migration exists (null before)."),
    accountId: z.string().trim().min(1).optional().describe("select-account only: exact account to select. Never substituted. reseat remains automatic and refuses account fields."),
    expectedRevision: z.number().int().min(0).optional().describe("The migration's revision: required by retry, rollback and cancel."),
    operationId: z.string().min(1).optional().describe("withdraw: the queued reconfigure operation."),
    transcriptPath: z.string().optional(),
  }).passthrough(),
  agent_fleet: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().min(1).max(200).optional(),
    detail: z.boolean().optional(),
    conversationId: z.string().optional(),
    pipelineId: z.string().optional(),
    engine: z.enum(["claude", "codex", "copilot"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    account: z.string().optional(),
    state: z.enum(["running", "waiting", "stalled", "limitWait", "throttled", "permission"]).optional(),
    limit: boundedNumericInput("agent_fleet", "limit"),
    cursor: z.string().optional().describe("Follow nextCursor with the same filters; expires after five minutes."),
  }).passthrough(),
  agent_activity: z.object({
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    project: z.string().optional(),
    includeGone: z.unknown().optional().describe("true includes gone lifecycles and dead hosts even with liveOnly:true."),
    liveOnly: z.boolean().optional(),
    cursor: z.string().optional().describe("Opaque nextCursor for remaining rows of the same observed page; use the same filters and options."),
    stallAfterMs: boundedNumericInput("agent_activity", "stallAfterMs")
      .describe("Silence under a live host that counts as a stall. A dead host over an open turn is always stalled."),
    limit: boundedNumericInput("agent_activity", "limit"),
    compact: z.boolean().optional()
      .describe("Compact by default; false retains full evidence fields. Each conversation as {conversationId, title, turnState, lifecycle, silentForMs, stalledForMs, pipeline}, plus reason and permission when a tool permission request holds the turn."),
  }).passthrough(),
  lifecycle_events: z.object({
    clientRequestId: clientRequestIdSchema,
    mode: z.enum(["query", "digest"]).optional().describe('"query" reads the journal; "digest" polls the bounded relay.'),
    project: z.string().optional(),
    pipelineId: z.string().optional(),
    conversationId: z.string().optional(),
    stageId: z.string().optional(),
    type: z.string().optional(),
    afterSeq: boundedNumericInput("lifecycle_events", "afterSeq").describe("Exclusive journal cursor for mode=query. Values clamp at zero and invalid values default to zero."),
    limit: boundedNumericInput("lifecycle_events", "limit"),
    subscriberId: z.string().optional().describe("Durable digest cursor owner; required for mode=digest."),
    maxItems: boundedNumericInput("lifecycle_events", "maxItems"),
    acknowledge: z.boolean().optional().describe("false polls the digest without advancing the cursor."),
  }).passthrough(),
  request_attention: z.object({
    clientRequestId: clientRequestIdSchema,
    waitFor: z.enum(["arrived", "accepted"]).optional().describe("Default arrived waits for durable browser arrival. accepted returns after the durable handoff is recorded, with arrival pending."),
    target: focusTargetSchema,
    reason: z.string().min(1).describe("One operator-safe sentence saying why it is worth looking at. Never the target's contents."),
    intent: z.enum(["show", "open"]).optional().describe("show frames and highlights; open also opens the target's own surface. Default show."),
    zoom: z.enum(["inspect", "situate"]).optional(),
    contextLabel: z.string().optional().describe("Named in the spoken sentence but never navigated to."),
    project: z.string().optional().describe("Required only for a target the server cannot attribute on its own (a board draft)."),
  }).passthrough(),
  dismiss_attention: z.object({
    clientRequestId: clientRequestIdSchema,
    target: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("conversation"),
        conversationId: z.string().min(1).optional().describe('Durable "conversation_…" id. The form to prefer.'),
        reasonId: z.string().min(1).optional(),
        path: z.string().min(1).optional().describe("Transcript .jsonl path. Supply at least one of the two."),
      }).passthrough(),
      z.object({ kind: z.literal("pipeline"), pipelineId: z.string().min(1), laneMovedAt: z.number().nullable().optional() }).passthrough(),
      z.object({ kind: z.literal("task"), taskId: z.string().min(1).describe("Board task id: its assignments and the lanes filed under it.") }).passthrough(),
      z.object({ kind: z.literal("update"), decisionId: z.string().optional() }).passthrough(),
      z.object({ kind: z.literal("report"), seq: z.number().int().positive() }).passthrough(),
      z.object({ kind: z.literal("prototype"), taskId: z.string().min(1), reviewId: z.string().min(1) }).passthrough(),
    ]).optional().describe("What to clear; omit to read the project panel."),
    project: z.string().min(1).optional().describe("Read form; defaults to your seat or maintenance project."),
    kinds: z.array(z.enum(["decision", "question", "plan", "permission", "delivery", "launch", "memory", "ask", "lane-decision", "lane-review", "prototype", "update"])).optional(),
    full: z.boolean().optional(),
    cursor: z.string().optional(),
    reason: z.string().max(200).optional().describe("One line retained beside who cleared the row."),
    undo: z.boolean().optional().describe("true brings back what an earlier dismissal cleared."),
    escalate: z.object({
      reviewId: z.string().min(1).max(200).optional().describe("The decision round publish_prototype_review answered; required unless undo."),
    }).optional().describe("Hand a wait routed to you to the operator through a decision form instead of clearing it."),
  }).passthrough(),
  bridge_report: z.object({
    clientRequestId: clientRequestIdSchema,
    key: z.string().min(1).describe("Stable identity of this report. The same key always yields one log entry, so a retry after a host death is a no-op."),
    class: z.enum(["status", "completed", "failed", "blocked", "review_verdict", "question"]),
    summary: z.string().optional().describe("One line, at most 120 characters: what is now true, or the ask on blocked and question. In the operator's interface language."),
    sections: z.object({
      prod: z.array(z.string()).optional().describe("What reached production."),
      merged: z.array(z.string()).optional().describe("Merged, goes out with the next deploy."),
      inProgress: z.array(z.string()).optional().describe("What is running, a failure being retried included."),
      queued: z.array(z.string()).optional().describe("What starts next."),
      decision: z.array(z.string()).optional().describe("What the operator has to answer or do; at most 3."),
    }).partial().optional().describe("Short items, each one or two plain sentences of at most 200 characters."),
    covers: z.array(z.string().min(1)).optional().describe("Keys of further outcomes this report speaks for."),
    coversOwed: z.boolean().optional().describe("true settles every outcome the seat tick owed whose wake reached you before this report."),
    body: z.string().optional().describe("Older free-text form, filed as one in-progress item per line. Prefer summary and sections."),
    correlatesDirective: z.string().optional().describe("clientRequestId of the directive this answers."),
    outcome: z.enum(["incident", "publication", "autonomy"]).optional().describe("Orchestrator only: autonomy for an ended episode appears in Done, uses its autonomy:<startedAt> key and returns chatText to repeat exactly in the seat conversation; incident when the report tells of something that went wrong and was handled (a lane stuck and restarted, lanes paused by the credit guard, a step done by hand); publication when something was published outside Delegatus's own deploy (the landing site, a release tag). Incident and publication outcomes retain their existing acknowledgement flow; body and Telegram copy are unchanged."),
    answersDirective: z.boolean().optional().describe("With correlatesDirective: true when this report answers that request in full, false for progress, a partial answer or a question back."),
  }).passthrough(),
  bridge_directive: z.object({
    clientRequestId: clientRequestIdSchema,
    rootTurnId: z.string().regex(/^[A-Za-z0-9_.:-]+$/).describe("The realtime turn this instruction came from. The delivery id derives from it, so a retry must reuse the same value."),
    utterance: z.number().int().min(0).describe("Index of this instruction within that turn, from 0."),
    instruction: z.string().min(1).describe("What the user asked for, in plain words. No board state, no tool output."),
    project: z.string().optional().describe("Route to THIS project's designated orchestrator (validated seat). Absent: routes to the orchestrator of the calling voice session's own canonical project."),
    ref: z.number().int().positive().optional().describe("seq of the report this answers, when it answers one."),
  }).passthrough(),
  get_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().min(1).describe("Project key, display name or repository name whose designated orchestrator to report on. Case and surrounding whitespace are ignored; lookup never waits for a completed catalog scan."),
    full: z.boolean().optional().describe("Compact by default: the seat without its mandate and role table, and counts for intentHistory and lineage. true returns every record whole."),
  }).passthrough(),
  create_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier."),
    project: z.string().min(1).describe("Known project key, display name or repository name this orchestrator will own. Case and surrounding whitespace are ignored."),
    conversationId: z.string().regex(/^conversation_/).optional().describe("Existing registered conversation to adopt. Delegatus validates its project, cwd, transcript, lifecycle, and operator authority before seating it."),
    mandate: z.string().optional().describe("Edited mandate text; defaults to the approved versioned orchestrator prompt."),
    cwd: z.string().optional().describe("Working directory; defaults to Delegatus's own checkout."),
    engine: z.enum(["claude", "codex"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    accountId: z.string().optional(),
  }).passthrough(),
  send_message_to_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    recoveryOnly: recoveryOnlySchema,
    project: z.string().min(1).describe("Known project key, display name or repository name whose selected orchestrator receives the message. Case and surrounding whitespace are ignored; ambiguous and unknown names refuse immediately with candidates or close matches."),
    machine: z.string().min(1).optional().describe("Linked machine label, install id or 8-hex prefix for this shared project; omit for the local seat."),
    text: z.string().min(1).describe("The message. The recipient is resolved server-side; a dead session is resumed, a missing one created first."),
  }).passthrough(),
  ask_orchestrator_in_parallel: z.object({
    clientRequestId: clientRequestIdSchema,
    project: z.string().min(1).describe("Known project key, display name or repository name whose busy orchestrator seat takes the side ask in parallel. Case and surrounding whitespace are ignored."),
    text: z.string().min(1).describe("The side ask, exactly as the operator gave it."),
  }).passthrough(),
  rotate_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier."),
    project: z.string().min(1).describe("Known project key, display name or repository name whose orchestrator seat rotates to a fresh successor. Case and surrounding whitespace are ignored."),
    mandate: z.string().optional().describe("Successor mandate. Omitted: render the current built-in default and stamp its current prompt version, including when the incumbent has bespoke rules. Bounded predecessor handoff history is retained. Explicit text overrides the core; custom rules carry no default-version stamp."),
    keepIncumbentMandate: z.boolean().optional().describe("Deprecated compatibility flag; accepted and ignored. Omitted mandate always selects the current built-in default. To retain custom rules, pass their text explicitly as mandate."),
    handoffNotes: z.string().optional().describe("Bounded free-text handoff notes appended for the successor."),
    cwd: z.string().optional(),
    engine: z.enum(["claude", "codex"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional().describe("Reasoning effort for the successor; round-trips into its spawn like create_orchestrator's."),
    accountId: z.string().optional(),
  }).passthrough(),
  account_project_binding: z.object({
    clientRequestId: clientRequestIdSchema,
    fallback: z.boolean().optional().describe("Use this binding only when primary allowed accounts have no capacity. Required for set-fallback; optional on add."),
    action: z.enum(["list", "add", "remove", "set-fallback"]).optional()
      .describe("list reads the record; add, remove and set-fallback change a binding and return its stored state."),
    engine: z.enum(["claude", "codex"]).optional()
      .describe("Engine the account belongs to. Required for mutations."),
    accountId: z.string().trim().min(1).optional()
      .describe("Account to allow on, or stop allowing on, the project. Required for mutations."),
    project: z.string().trim().min(1).optional()
      .describe("Project whose allowed set to read or change. Defaults to your own on a list; required for mutations."),
  }).passthrough(),
  seat_tick_settings: z.object({
    turbo: z.object({ enabled: z.boolean().optional(), hours: z.number().nullable().optional(), credits: z.boolean().optional(), creditAccounts: z.array(z.string()).optional(), why: z.string().max(500).nullable().optional() }).optional()
      .describe("Turbo: this project's live Codex conversations run their account's fastest tier. Operator enables/extends (1, 2, 4 or 8 hours, default 2; null until off). The seat may only shorten, turn off or withdraw credits (credits:false), with why. credits:true (paid-credit approval) is operator-only, from the panel."),
    autonomy: z.object({ enabled: z.boolean().optional(), hours: z.number().nullable().optional(), why: z.string().max(500).nullable().optional(), proactive: z.object({ enabled: z.boolean() }).strict().optional() }).optional()
      .describe("Full autonomy: operator enables/extends, default 8 hours, null unlimited. The seat may only shorten or turn off, with why. Other agents are refused. Wakes must be on. proactive.enabled is an episode-local, operator-enabled permission, off for old/imported and new episodes; the seat may turn it off with why. This flag alone does not start discovery or tasks."),
    autonomyDecision: z.object({ startedAt: z.string(), id: z.string().min(1).max(2000), decision: z.string().min(1).max(2000), why: z.string().min(1).max(2000), undo: z.string().min(1).max(2000), taskId: z.string().optional(), review: z.object({ reviewId: z.string(), chosen: z.array(z.number()), comment: z.string(), skip: z.literal(true).optional(), reject: z.literal(true).optional(), answers: z.array(z.object({ questionId: z.string(), options: z.array(z.number()), other: z.boolean().optional(), customText: z.string().optional(), skipped: z.literal(true).optional() })).optional() }).optional() }).optional()
      .describe("The active project's seat records every autonomous decision with its reason and concrete undo path. startedAt binds the episode; id makes retries idempotent. review optionally settles an open form (taskId omitted for a seat form); native caller approvals remain operator-only. Read verbose:true for the full log."),
    problemId: z.string().trim().min(1).max(128).optional().describe("Read the full local problem report named by a wake, including after delivery. Undo or replacement returns null for the old identity."),
    autoRotate: z.object({ enabled: z.boolean().optional(), thresholdPercent: z.union([z.number(), z.string(), z.null()]).optional(), why: z.string().nullable().optional() }).optional()
      .describe("Automatic context rotation, off by default. thresholdPercent is 50–90 (default 50; null restores it). Every non-gateway change requires why, naming the request."),
    curation: z.object({ enabled: z.boolean().optional(), intervalHours: z.union([z.number(), z.string()]).nullable().optional() }).optional()
      .describe("Role memory curator: independent per-project timer, enabled by default, minimum gap 1–168 hours, default 6; null restores 6. Every trigger respects this gap. Needs no reason."),
    maintenance: z.object({ enabled: z.boolean().optional(), intervalHours: z.union([z.number(), z.string()]).nullable().optional(), window: z.object({ timeZone: z.string(), weekdays: z.array(z.number()), startHour: z.number(), endHour: z.number() }).nullable().optional() }).optional()
      .describe("Board maintenance (#2162): one built-in agent on the seat tick, off until enabled. intervalHours is the minimum gap (1–168, default 3; null restores 3). Needs no reason. Optional window: IANA timeZone, ISO weekdays 1–7, startHour inclusive and endHour exclusive (0–24, same day); null removes it. Missed windows skip and overdue intervals coalesce into one run."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().trim().min(1).optional()
      .describe("Project whose tick to read or change. Defaults to your own; another project's is allowed and is recorded as such."),
    enabled: z.boolean().optional()
      .describe("false stops every wake for that project until it is turned back on. There is no expiry unless untilMinutes gives one."),
    wakeIntervalMinutes: z.number().positive().nullable().optional()
      .describe("Minutes between wakes for that project; null restores the default hour."),
    untilMinutes: z.number().positive().nullable().optional()
      .describe("Optional expiry, in minutes from now, after which the on/off and cadence setting lapses back to the default. It preserves instruction authorship and the monitor prompt. Omit for a setting that stands until it is changed."),
    reason: z.string().trim().min(1).nullable().optional()
      .describe("Instructions the agent receives in full on every wake: what to do next and when to stop. Also the board card’s cadence explanation, required off the default schedule. A write replaces only your own authored lines and preserves other authors verbatim. null clears your own lines. Read instructionLines with verbose:true for authors and write dates. Preserved on schedule reset and expiry; the combined text is limited to 500 characters without truncation."),
    monitorPrompt: z.string().trim().min(1).nullable().optional()
      .describe("Your own additional prompt for this project's monitor: what every later scheduler-fired wake should look at, appended to the reasons and items the tick derives. Send a new one to replace it, null to clear it. Redacted before it is stored; refused, not truncated, when over the limit. It never changes whether or when a wake is sent, and needs no reason."),
    replaceLine: z.object({
      prefix: z.string().min(1).optional().describe("Replace the one note line starting with this text (leading spaces ignored). More or fewer than one match is refused."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
      text: z.string().describe("The new line."),
    }).optional().describe("Replace one line of the stored note without resending the rest."),
    removeLine: z.object({
      prefix: z.string().min(1).optional().describe("Remove the one note line starting with this text (leading spaces ignored)."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
    }).optional().describe("Remove one line of the stored note."),
    appendLine: z.string().min(1).optional()
      .describe("Append one line to the stored note. Edits apply in the order replaceLine, removeLine, appendLine, under the monitorPrompt limit and redaction; not combined with monitorPrompt."),
    verbose: z.boolean().optional()
      .describe("true: return the stored note once, as monitorPrompt, with the full settings. Every answer carries monitorPromptLength."),
  }).passthrough(),
  role_presets: z.object({
    clientRequestId: clientRequestIdSchema,
    workerLimit: z.object({ value: z.number().int().min(1).max(64).nullable(), project: z.string().trim().min(1).optional(), reason: z.string().trim().min(1).max(300) }).optional(),
    overrides: z.record(z.string(), z.object({
      config: z.object({ agentMemoryMaxBytes: agentMemoryMaxSchema, engine: z.string(), model: z.string(), effort: z.string(), serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional() }).nullable().optional()
        .describe("A full { engine, model, effort } sets the role's row; null resets it to the shipped default."),
      variants: z.record(z.string(), z.object({ agentMemoryMaxBytes: agentMemoryMaxSchema, engine: z.string(), model: z.string(), effort: z.string(), serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional() }).nullable()).optional()
        .describe("Builder and reviewer only, keyed by variant (trivial, frontend, docs, apply-fixes, frontend-fixes, docs-fixes; reviewer: trivial). A full config sets the variant, null resets it."),
      promptScaffold: z.null().optional().describe("null restores the shipped prompt text. A scaffold cannot be set from here."),
    }).passthrough()).optional()
      .describe("The mapping change, keyed by role id. Omit to read the registry. Engine and model must be in the launch catalogue and the effort valid for them, or the whole write is refused."),
    expectedRevision: z.string().trim().min(1).optional()
      .describe("The registry revision this change was made against; a stale one is refused with the current registry. Only with overrides."),
    detail: z.boolean().optional()
      .describe("true: a read also carries each role's shipped values, whether its prompt is overridden, and the launch choices. Ignored with overrides."),
  }).passthrough(),
  grant_agent_browser_access: z.object({
    clientRequestId: clientRequestIdSchema,
    workspaceId: z.string().optional().describe("Optional assertion of the workspace holding your seat's project. Omit to resolve it server-side."),
  }).passthrough(),
  auto_updates: z.object({
    clientRequestId: clientRequestIdSchema,
    enabled: z.boolean().optional()
      .describe("true turns automatic updates on, false turns them off. Omit to read the state."),
  }).passthrough(),
  account_limits: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    engine: z.enum(["claude", "codex", "copilot"]).optional().describe("Only this engine's accounts."),
    accountId: z.string().trim().min(1).optional().describe("Only this account."),
  }).passthrough(),
};

/**
 * The sentence the session instructions carry about the operator's interface
 * language (docs/design/orchestrator-reports.md §4.2), composed when the
 * session starts, so every spawned agent reads it before its first `refine`.
 * Empty while no client has reported a language.
 */
export function operatorLanguageInstruction(locale: "en" | "uk" | null = readOperatorLocale()): string {
  if (!locale) return "";
  const language = locale === "uk" ? "Ukrainian" : "English";
  return ` The operator's interface language is ${language}: write board task text (create_task and update_task text, refine) and bridge reports in ${language}. Chat replies follow the language the operator writes to you in; task details, prompts and GitHub stay as they are.`;
}

function readOperatorLocale(): "en" | "uk" | null {
  try {
    return operatorLocale();
  } catch {
    return null;
  }
}

export function viewerMcpInstructions(locale?: "en" | "uk" | null): string {
  return `${VIEWER_MCP_BASE_INSTRUCTIONS}${operatorLanguageInstruction(locale === undefined ? readOperatorLocale() : locale)}`;
}

const VIEWER_MCP_BASE_INSTRUCTIONS = "This server is Delegatus, registered under the MCP key `viewer`, so its tools are named mcp__viewer__*. List tasks newest-first with status sets, openOnly, ids or query and follow nextCursor. Lists are compact by default; full:true retrieves complete records. Use get_task for a complete task record. Writes acknowledge changedFields and revision. Use seat_tick_settings verbose:true to read the complete monitor note. Use clientRequestId on mutations; pure reads may omit it for a fresh observation. Static readMore hints require includeHints:true or full:true. Reuse it only when replaying the same logical operation. Launch admission names new tasks before the agent starts, using the supplied title and a concise launcher brief or a short title derived from the prompt. Refinement is optional: for a legacy placeholder, update_task with refine: { text } supplies a short human title (3–10 words) on the first line and at most two concise sentences. Read-only roles skip refinement. A refine that answers TASK_NOT_FOUND means your conversation holds no task; carry on. Keep an existing meaningful title; the reply says already-named when one exists. Reuse the same text on retry. A task's text is for the human who reviews the board, and refine writes only that; agent-facing context (the prompt, the working notes, the ids, the rules, the state) belongs in the separate details field of create_task and update_task, condensed, which the card shows behind one collapsed Details row. Use agent_fleet first for compact counts by engine, model, effort and account; request detail or filters only when needed. Read the board through these tools rather than curl: list_tasks for the board, deployment_status and agent_activity with compact: true, and account_limits for each account's usage windows.";

function shortenSchemaDescriptions<T extends z.ZodType>(schema: T): T {
  const def = (schema as unknown as { _zod?: { def?: { type?: string; element?: z.ZodType } } })._zod?.def;
  let output: z.ZodType = schema;
  if (schema instanceof z.ZodObject) {
    output = schema.safeExtend(Object.fromEntries(Object.entries(schema.shape).map(([key, child]) => [key, shortenSchemaDescriptions(child)])));
  } else if (def?.type === "array" && def.element) {
    output = z.array(shortenSchemaDescriptions(def.element));
  }
  const description = schema.description;
  if (description) output = output.meta({ ...output.meta(), description: shortenHashesInText(description) });
  return output as T;
}

// The hook supplies this transport proof automatically. It is never part of
// the logical arguments, their digest, downstream payload or durable answer.
for (const name of MCP_TOOL_NAMES) TOOL_INPUT_SCHEMAS[name] = TOOL_INPUT_SCHEMAS[name].extend({ nativeCallerProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Injected by the synchronous Delegatus Claude hook. Omit in ordinary arguments; never invent or copy a proof.") });

// Build fixed protocol schemas once beside the tool definitions.
// Invalid optional task fields still reach the strict
// task validation callback below before a receipt can be acquired.
export const TOOL_TRANSPORT_SCHEMAS = Object.fromEntries(MCP_TOOL_NAMES.map(toolName => {
  const schema = TOOL_INPUT_SCHEMAS[toolName];
  if (toolName !== "create_task" && toolName !== "update_task") return [toolName, schema];
  const transport = schema.extend(Object.fromEntries(
    Object.entries(schema.shape).filter(([field, fieldSchema]) => fieldSchema.isOptional() || toolName === "create_task" && field === "dueAt")
      .map(([field, fieldSchema]) => [field, (field === "dueAt" && toolName === "create_task" ? fieldSchema.optional() : fieldSchema)
        .catch((context: { input: unknown } | undefined) => context?.input)]),
  ));
  // Advertise the strict requirement while missing/invalid dates reach our
  // callback for TASK_DUE_REQUIRED, before any receipt is acquired.
  return [toolName, toolName === "create_task" ? transport.meta({
    required: Object.entries(schema.shape).filter(([, field]) => !field.isOptional()).map(([name]) => name),
  }) : transport];
})) as typeof TOOL_INPUT_SCHEMAS;

/** Presentation only: neither a client name nor a User-Agent
 * grants caller identity or authority. */
export function mcpTextResultClient(name: unknown): boolean {
  return name === "codex-mcp-client" || name === "claude-code";
}

export function mcpToolResponse(result: McpToolResult, textOnly: boolean) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    ...(textOnly ? {} : { structuredContent: result }),
    ...(result.ok ? {} : { isError: true }),
  };
}

export function createViewerMcpServer(service: McpToolService, tools: readonly McpToolName[] = MCP_TOOL_NAMES, textOnly = false): McpServer {
  // The SDK uses JSON Schema validation for outgoing elicitation, while tool
  // inputs use Zod. Stateless tool calls need no AJV instance or meta-schemas.
  // Keep the SDK's validator and its lifetime local to this server when used.
  let elicitationValidator: AjvJsonSchemaValidator | undefined;
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "1.0.0" }, {
    maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
    instructions: viewerMcpInstructions(),
    jsonSchemaValidator: { getValidator(schema) {
      return (elicitationValidator ??= new AjvJsonSchemaValidator()).getValidator(schema);
    } },
    capabilities: { experimental: { [MCP_TOOL_CATALOG_CAPABILITY]: { version: 1, tools: [...MCP_TOOL_NAMES] } } },
  });
  // Codex code mode can forward the whole envelope to its model. Claude
  // forwards content and retains structuredContent as metadata. Keep their
  // JSON text once; internal clients still consume the structured object.
  // No registered tool declares outputSchema, so text-only output is valid.
  const response = (result: McpToolResult) => mcpToolResponse(result,
    textOnly || mcpTextResultClient(server.server.getClientVersion()?.name));
  for (const toolName of tools) {
    const taskMutation = toolName === "create_task" || toolName === "update_task";
    const schema = TOOL_INPUT_SCHEMAS[toolName];
    server.registerTool(toolName, {
      description: TOOL_DESCRIPTIONS[toolName] + (MCP_PAGE_CURSOR_TOOLS.has(toolName) ? ` ${MCP_PAGE_CURSOR_DESCRIPTION}` : ""),
      inputSchema: shortenSchemaDescriptions(TOOL_TRANSPORT_SCHEMAS[toolName]).meta(TOOL_TRANSPORT_SCHEMAS[toolName].meta() ?? {}),
    }, async (args, extra) => {
      if (taskMutation) {
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          const issues = parsed.error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message }));
          const missingDue = toolName === "create_task" && ((args as McpToolArgs).dueAt === undefined || (args as McpToolArgs).dueAt === null || (args as McpToolArgs).dueAt === "");
          const result = failure(toolName, String((args as McpToolArgs).clientRequestId), missingDue ? "TASK_DUE_REQUIRED" : "TASK_INVALID_FIELD",
            issues.map(issue => `${issue.field}: ${issue.message}`).join("; "), false, false,
            { field: missingDue ? "dueAt" : issues[0]?.field, issues });
          return response(result);
        }
      }
      /* A call over the shared HTTP endpoint names its caller by the
         capability the route authenticated; it runs as that caller so every
         resolver reads the request's identity rather than this process's. */
      const httpCaller = mcpHttpCallerFromAuthInfo((extra as { authInfo?: unknown }).authInfo);
      const forwardedDeadline = ((extra as { _meta?: Record<string, unknown> })._meta)?.["delegatus/deadlineAt"];
      const callBudgetMs = 30_000;
      const timeoutMs = typeof forwardedDeadline === "number" && Number.isFinite(forwardedDeadline)
        ? Math.max(0, Math.min(callBudgetMs, forwardedDeadline - Date.now())) : callBudgetMs;
      const deadline = deadlineSignal(timeoutMs, {
        /* Over stdio a client's cancel reaches `extra.signal`. Over the
           stateless HTTP endpoint it arrives on a later POST, to another
           server, so the route hands over a signal of its own for this call:
           aborted by that cancel, or by the client walking away. */
        signal: (() => {
          const cancelled = httpCaller?.cancelSignal(extra.requestId) ?? null;
          return cancelled ? AbortSignal.any([extra.signal, cancelled]) : extra.signal;
        })(),
        reason: "MCP tool deadline exceeded",
      });
      const finishClaim = trackMcpClaim(`${toolName}:${clientRequestId(args as McpToolArgs) ?? "unkeyed"}`);
      try {
        const call = () => service.callTool(toolName, args as McpToolArgs, {
          signal: deadline.signal,
          deadlineAt: Date.now() + timeoutMs,
          /* #1629: the SDK hands the request's own `_meta` through on `extra`,
             which is the only place native work identity exists — the model
             never sees it and its arguments travel in a different namespace.
             Forwarded as context so a voice-selected card can be resolved for
             the turn that actually asked, rather than for whatever the
             conversation last pointed at. */
          nativeWork: nativeWorkFromRequestMeta((extra as { _meta?: unknown })._meta),
        });
        const result = await (httpCaller ? runAsMcpHttpCaller(httpCaller, call) : call());
        return response(result);
      } finally {
        finishClaim();
        deadline.release();
      }
    });
  }
  return server;
}

/** The retired name exists only for a runtime-host-admitted update probe.
 * Ordinary stdio and HTTP servers never register it, so agents cannot discover
 * the compatibility surface in tools/list. */
export function createViewerMcpHealthProbeServer(service: McpToolService): McpServer {
  const server = createViewerMcpServer(service);
  // Older installed deployers compare the candidate against their full catalog.
  // Removal conditions: docs/verification/managed-mcp-catalog.md#bridge-removal.
  // This registration never enters bindings, policy, receipts or agent prompts.
  server.registerTool("suggest_replies", {
    description: "Deprecated update compatibility entry. Always refuses; use publish_prototype_review with a decision form.",
    inputSchema: z.looseObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async () => {
    const result = {
      ok: false, code: "tool_retired", retryable: false,
      error: "Reply drafts are retired. Use publish_prototype_review with questions and no taskId to ask the operator in a decision form.",
    };
    return { isError: true, structuredContent: result, content: [{ type: "text", text: result.error }] };
  });
  return server;
}

/** The `authInfo.clientId` the HTTP route stamps on an authenticated request. */
export const MCP_HTTP_CLIENT_ID = "llv-spawn-capability";

/** The authenticated HTTP caller the route attached to this request, or null
    for a request that did not come through it (every stdio call). */
function mcpHttpCallerFromAuthInfo(authInfo: unknown): (McpHttpCaller & { cancelSignal: (requestId: unknown) => AbortSignal | null }) | null {
  if (!authInfo || typeof authInfo !== "object") return null;
  const { clientId, token, extra } = authInfo as { clientId?: unknown; token?: unknown; extra?: { cancelSignal?: unknown; nativePeer?: McpHttpCaller["nativePeer"]; unidentified?: boolean; paginationIdentity?: unknown } };
  if (clientId !== MCP_HTTP_CLIENT_ID || typeof token !== "string" || !token) return null;
  const lookup = typeof extra?.cancelSignal === "function" ? extra.cancelSignal as (requestId: unknown) => unknown : null;
  return {
    ...(extra?.nativePeer ? { nativePeer: extra.nativePeer } : extra?.unidentified ? {
      ...(typeof extra.paginationIdentity === "string" && extra.paginationIdentity ? { paginationIdentity: extra.paginationIdentity } : {}),
    } : { capability: token }),
    cancelSignal: (requestId) => {
      const signal = lookup?.(requestId);
      return signal instanceof AbortSignal ? signal : null;
    },
  };
}

/**
 * The Viewer owns production bindings, durable receipts, policy and recovery.
 * Forwarded stdio calls use that same service and original request key.
 */
export async function createProductionViewerMcpService(hostHealthProbe = false, stdio = false, taskExecutor = false): Promise<McpToolService> {
  /* Forward before importing policy, bindings or receipts. The Viewer owns
     one service and rechecks authority before disclosing a saved result.
     Linux native clients prove their process through a per-call Unix peer
     challenge. The admitted host probe keeps its local candidate service. */
  if (stdio && !hostHealthProbe) {
    const { callViewerMcp } = await import("./largeReads");
    let active = 0;
    return {
      async callTool(toolName, args, context = {}) {
        if (active >= 32) return failure(toolName, typeof args.clientRequestId === "string" ? args.clientRequestId : null,
          "tool_failed", "The MCP adapter has 32 calls in progress; retry with the original request key.", true);
        active++;
        try { return await callViewerMcp(toolName as McpToolName, args, context); }
        catch (error) {
          // Once fetch starts, a lost reply cannot establish whether a write
          // committed. Only the shared service may resolve the original key.
          const mutation = isMutatingMcpTool(toolName as McpToolName);
          return failure(toolName, typeof args.clientRequestId === "string" ? args.clientRequestId : null,
            mutation ? "outcome_unknown" : "tool_failed",
            error instanceof Error ? error.message : "Viewer MCP request failed", !mutation, false,
            mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
        } finally { active--; }
      },
    };
  }
  // Initialize the Viewer's binding graph before the first tool dispatch.
  // Receipt construction remains lazy for the inline service; task calls keep
  // their complete service and protocol work in the owned executor.
  const {
    productionViewerControlDependencies,
    productionDomainDependencies,
    viewerMcpBindings,
    viewerMcpRecoverableTools,
    viewerMcpToolPolicy,
  } = await import("./bindings");
  if (!hostHealthProbe && !taskExecutor) {
    const { TASK_EXECUTOR_TOOLS, viewerTaskExecutor } = await import("./taskExecutor");
    const { currentMcpHttpCaller } = await import("./callerContext");
    let inline: Promise<McpToolService> | undefined;
    return { async callTool(name, args, context) {
      if (TASK_EXECUTOR_TOOLS.has(name) && currentMcpHttpCaller()) {
        try { return await viewerTaskExecutor().callTool(name, args, context); }
        catch (error) {
          return taskExecutorFailure(name, args, error);
        }
      }
      if (!inline) {
        const created = createProductionViewerMcpService(hostHealthProbe, false, true);
        inline = created;
        created.catch(() => { if (inline === created) inline = undefined; });
      }
      let ready: McpToolService;
      try { ready = await inline; }
      catch (error) { return taskExecutorFailure(name, args, error); }
      return ready.callTool(name, args, context);
    } };
  }
  const controlDependencies = productionViewerControlDependencies(hostHealthProbe);
  const { withWorkspaceMcpFence } = await import("./workspaceFence");
  const service = createMcpToolService(
    viewerMcpBindings(undefined, controlDependencies),
    await openAsyncMcpReceiptStore(statePath("mcp-receipts.sqlite"), {
      legacyFilePath: statePath("mcp-receipts.json"),
    }),
    viewerMcpToolPolicy(undefined, hostHealthProbe),
    { timings: productionMcpToolTimings, recovery: viewerMcpRecoverableTools() },
  );
  return withMcpDispatchTurns(hostHealthProbe ? service : withWorkspaceMcpFence(service, productionDomainDependencies));
}

export function taskExecutorFailure(name: string, args: McpToolArgs, error: unknown): McpToolResult {
  if (error instanceof McpReceiptsNotReadyError) {
    return failure(name, clientRequestId(args), "receipts_not_ready", error.message, true);
  }
  const mutation = isMutatingMcpTool(name as McpToolName);
  return failure(name, clientRequestId(args), mutation ? "outcome_unknown" : "tool_failed",
    error instanceof Error ? error.message : "task executor unavailable", !mutation, false,
    mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
}

/** Start one request per timer turn so a burst of synchronous store reads
 * leaves the Viewer time to service sockets, cancellation and loop probes.
 * Awaited operations remain concurrent; no transaction or request key is
 * combined. Awaiting in the caller preserves its AsyncLocalStorage identity. */
export function withMcpDispatchTurns(service: McpToolService): McpToolService {
  const waiting: Array<() => void> = [];
  let scheduled = false;
  const next = () => {
    const resume = waiting.shift();
    if (!resume) { scheduled = false; return; }
    setTimeout(() => { resume(); next(); }, 0);
  };
  return { async callTool(name, args, context) {
    await new Promise<void>(resolve => {
      waiting.push(resolve);
      if (!scheduled) { scheduled = true; next(); }
    });
    if (context?.signal?.aborted || (context?.deadlineAt !== undefined && context.deadlineAt <= Date.now())) {
      // This queued invocation has entered no policy or receipt code. A prior
      // invocation under the same key may still have committed, so cancellation
      // cannot establish that the logical mutation was never executed.
      const mutation = isMutatingMcpTool(name as McpToolName);
      return failure(name, clientRequestId(args), mutation ? "outcome_unknown" : "tool_failed",
        "The MCP request ended while waiting for a dispatch turn.", !mutation, false,
        mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
    }
    return service.callTool(name, args, context);
  } };
}

export async function startViewerMcpServer(): Promise<void> {
  installMcpLifecycle("mcp-stdio");
  const { admittedMcpHealthProbe, MCP_HEALTH_PROBE_CAPABILITY_ENV } = await import("./healthProbeAdmission");
  const healthProbeCapability = process.env[MCP_HEALTH_PROBE_CAPABILITY_ENV];
  delete process.env[MCP_HEALTH_PROBE_CAPABILITY_ENV];
  const hostHealthProbe = await admittedMcpHealthProbe(healthProbeCapability);
  const service = await createProductionViewerMcpService(hostHealthProbe, true);
  await serveViewerMcpStdio(service, hostHealthProbe);
}

/** Dedicated stdio entry lifetime, also used by process-level rehearsals. */
export async function serveViewerMcpStdio(service: McpToolService, healthProbe = false): Promise<void> {
  installMcpLifecycle("mcp-stdio");
  let shuttingDown = false;
  const admittedService: McpToolService = { callTool: (tool, args, context) => shuttingDown
    ? Promise.resolve(failure(tool, clientRequestId(args), "not_executed", "MCP is draining; retry the original clientRequestId", true, false,
      { outcome: "not-executed", nextAction: "retry-same-key" }))
    : service.callTool(tool, args, context) };
  const server = healthProbe
    ? createViewerMcpHealthProbeServer(admittedService)
    : createViewerMcpServer(admittedService);
  const transport = new StdioServerTransport();
  if (!healthProbe) {
    const { guardViewerMcpStartup } = await import("./startup");
    guardViewerMcpStartup(transport);
  }
  // The SDK does not close its transport on EOF. A dead client (including a
  // killed launcher) must not leave domain timers or in-flight reads resident.
  // This entry point owns a dedicated stdio process, never the Viewer server.
  const shutdown = async (reason: string, signal?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logMcpLifecycle(reason, { signal });
    const timer = setTimeout(() => { logMcpLifecycle("drain-deadline"); process.exit(1); }, 35_000);
    // Closing the SDK first cancels requests that may still be committing.
    // Drain receipt writes before transport teardown and process exit.
    await drainMcpClaims();
    // Let the SDK enqueue the answer returned by the last completed handler,
    // then flush stdout before exit (including backpressured large receipts).
    await new Promise<void>(resolve => setImmediate(resolve));
    await server.close();
    await new Promise<void>(resolve => process.stdout.end(resolve));
    clearTimeout(timer);
    process.exit(0);
  };
  const end = (reason: string, signal?: string) => {
    void shutdown(reason, signal).catch(() => { logMcpLifecycle("shutdown-failed"); process.exit(1); });
  };
  process.stdin.once("end", () => end("stdio-eof"));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => end("signal", signal));
  }
  await server.connect(transport);
}

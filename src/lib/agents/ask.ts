import type { NextRequest } from "next/server";

import type { MessageOrigin } from "@/lib/runtime/messageOrigin";

import {
  admitAsk,
  AGENT_ASK_QUESTION_MAX_BYTES,
  agentAskQueue,
  AskStoreError,
  claimNextQueuedAsk,
  getAsk,
  mintAskRunId,
  openAsks,
  plannedAskWork,
  recordAskDelivery,
  recordAskLaunched,
  recordAskNote,
  requeueStartingAsk,
  settleAsk,
  updateAskWork,
  type AgentAskRecord,
  type AskCaller,
  type AskLevel,
  type AskWorkRecord,
} from "./asks";
import { AskAttachmentError, attachAskRun, type AskRunAttachments } from "./askAttachments";
import { instructionsSection, readProjectInstructions } from "./askInstructions";
import { AskRunDirectoryError, ensureAskRunDirectory } from "./askRuns";
import type { AgentDefinition } from "./definition";
import { agentRunFromMemberships, askLevel, isAgentLevel } from "./levels";
import { resolveAgentReference } from "./reference";
import { getAgent } from "./store";
import {
  ASK_ANSWER_COMMITS_MAX,
  ASK_ANSWER_FILES_MAX,
  AskBranchHeldError,
  AskWorktreeAddError,
  createAskWorktree,
  deleteAskBranch,
  removeAskWorktree,
  resolveAskWorkBase,
  settleAskWorktree,
  type AskWorkBasePorts,
  type AskWorkPlan,
} from "./askWorktree";
import { activeDrain } from "@/lib/selfUpdate/drain";
import type { ExecPort } from "@/lib/proc/exec";

/**
 * Asking an agent (docs/design/agents-entity.md §6.1–§6.4): a fresh session
 * per ask, started from the agent's definition. At Answer only or Analyse it
 * runs in its folder of the agent home. At Work (§6.3) it runs in its own
 * worktree of the asking project's repository, on its own `agent/…` branch
 * started from the caller's commit; at settle the Viewer commits what it left
 * pending, and the answer names the branch, its commits and changed files. A
 * Work ask from a project without a repository, or from the operator's own
 * session, runs in the agent home at Analyse and says so.
 *
 * Who asks is never an argument. The Viewer route takes the caller only from
 * the Delegatus MCP server (its internal service claim), which takes it from
 * its own attribution, and this module checks it once more against the
 * registry: the conversation exists, its project is the one the registry
 * records, and it is not itself an agent run (no agent asks an agent, §6.2).
 *
 * Every refusal has a code and launches nothing:
 * `agent_invalid`, `agent_caller_unidentified`, `agent_caller_unknown`,
 * `agent_depth`, `agent_not_found`, `agent_archived`, `agent_not_askable`,
 * `agent_busy`, `agent_ask_quota`, `agent_ask_request_conflict`,
 * `agent_scope_refused`. A Work ask whose checkout cannot be made fails with
 * `agent_worktree_failed`, naming git's reason.
 *
 * The answer reaches the caller as a message from the run once its first turn
 * ends, which the pump below notices; the slot frees then and the next queued
 * ask starts.
 */

export interface TrustedAskCaller {
  kind: "agent" | "manager" | "gateway" | "unidentified";
  conversationId: string | null;
  deputyConversationId?: string | null;
}

export interface AskInput {
  clientRequestId?: unknown;
  agent?: unknown;
  question?: unknown;
  level?: unknown;
  taskId?: unknown;
  notify?: unknown;
}

export type AskLaunch = { agentId: string; mode: "ask"; level: Exclude<AskLevel, "work">; runId: string; sandbox: "restricted" | "full" }
  | { agentId: string; mode: "ask"; level: "work"; runId: string; sandbox: "restricted" | "full"; project: string; worktreeDir: string };

export interface AskDependencies {
  now(): string;
  mintRunId?(): string;
  /** The caller's conversation as the registry records it; null when unknown. Its
      `cwd` is the folder it runs in, where a Work ask finds its repository. */
  callerConversation(conversationId: string): { project: string | null; cwd?: string | null; memberships: readonly { kind: string; containerId: string; role: string; slot: string }[] } | null;
  /** Run one spawn request in process with the agent seam set. */
  spawn(body: Record<string, unknown>, launch: AskLaunch): Promise<{ status: number; body: Record<string, unknown> }>;
  /** The conversation an earlier launch of this attempt already made. */
  conversationForAttempt(clientAttemptId: string): string | null;
  attachments?: AskRunAttachments;
  /** Start the pump after a write; production schedules it, tests run it. */
  wake?(): void;
  /** The automatic-update drain holds new agent launches; an ask waits in its queue until it lifts. */
  drainHeld?(): boolean;
  /** Git and the project lookups a Work ask's checkout uses; production when absent. */
  work?: AskWorkBasePorts;
}

export type AskRefusalCode =
  | "agent_invalid" | "agent_caller_unidentified" | "agent_caller_unknown" | "agent_depth" | "agent_not_found"
  | "agent_archived" | "agent_not_askable" | "agent_busy" | "agent_ask_quota"
  | "agent_ask_request_conflict" | "agent_scope_refused";

export type AskResult =
  | { ok: true; status: 200 | 201 | 202; ask: AskView }
  | { ok: false; status: number; code: AskRefusalCode | string; error: string; ask?: AskView };

/** A Work ask's checkout as its caller sees it (§6.1: `branch`, `commits`, `filesChanged`). */
export interface AskWorkView {
  branch: string;
  worktree: string;
  baseCommit: string;
  baseSource: AskWorkRecord["baseSource"];
  state: AskWorkRecord["state"];
  checkout: AskWorkRecord["checkout"];
  branchState: AskWorkRecord["branchState"];
  head: string | null;
  commits: string[];
  commitCount: number;
  filesChanged: string[];
  fileCount: number;
  removeAfter: string | null;
  error: string | null;
}

export interface AskView {
  runId: string;
  agentId: string;
  agentName: string;
  level: AskLevel;
  /** A Work ask's branch and checkout; null for an ask in the agent home. */
  work: AskWorkView | null;
  /** Why the ask runs narrower than the agent's level, when it does. */
  note: string | null;
  state: AgentAskRecord["state"];
  /** 0 when it runs now; otherwise its place in the agent's queue, from 1. */
  queuePosition: number;
  conversationId: string | null;
  project: string | null;
  replayed: boolean;
  /** How the answer arrives: a message to the caller, or none (read the conversation). */
  answerDelivery: "message" | "none";
  error: { code: string; message: string } | null;
}

const refuse = (status: number, code: AskRefusalCode, error: string): AskResult => ({ ok: false, status, code, error });

export { resolveAgentReference };

/** Whether the agent's scope reaches a project (§6.4): every project in this release. */
export function agentScopeAllows(definition: Pick<AgentDefinition, "scope">, project: string | null): boolean {
  void project;
  return definition.scope === "all";
}

export function askWorkView(work: AskWorkRecord | null): AskWorkView | null {
  if (!work) return null;
  return {
    branch: work.branch, worktree: work.worktreeDir, baseCommit: work.baseCommit, baseSource: work.baseSource, state: work.state,
    checkout: work.checkout, branchState: work.branchState, head: work.head, commits: [...work.commits], commitCount: work.commitCount,
    filesChanged: [...work.filesChanged], fileCount: work.fileCount, removeAfter: work.removeAfter, error: work.error,
  };
}

function askView(record: AgentAskRecord, agentName: string, queuePosition: number, replayed: boolean): AskView {
  return {
    runId: record.runId, agentId: record.agentId, agentName, level: record.level, work: askWorkView(record.work), note: record.note,
    state: record.state, queuePosition,
    conversationId: record.conversationId, project: record.project, replayed,
    answerDelivery: deliversAnswer(record) ? "message" : "none", error: record.error,
  };
}

function deliversAnswer(record: Pick<AgentAskRecord, "notify" | "caller">): boolean {
  return record.notify && (record.caller.kind === "agent" || record.caller.kind === "manager") && record.caller.conversationId !== null;
}

/** The conversation the answer goes to: a seat's live deputy is the one waiting, as for spawn notices. */
export function askAnswerRecipient(record: Pick<AgentAskRecord, "caller">): string | null {
  return record.caller.deputyConversationId ?? record.caller.conversationId;
}

export async function askAgent(input: AskInput, trusted: TrustedAskCaller, dependencies: AskDependencies): Promise<AskResult> {
  if (typeof input.clientRequestId !== "string" || !/^[A-Za-z0-9_.:-]{8,128}$/.test(input.clientRequestId)) {
    return refuse(400, "agent_invalid", "clientRequestId must be 8–128 URL-safe characters");
  }
  if (typeof input.agent !== "string" || !input.agent.trim()) return refuse(400, "agent_invalid", "agent must name an agent by id or name");
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) return refuse(400, "agent_invalid", "question is required");
  if (Buffer.byteLength(question, "utf8") > AGENT_ASK_QUESTION_MAX_BYTES) return refuse(413, "agent_invalid", `question must be at most ${AGENT_ASK_QUESTION_MAX_BYTES} bytes`);
  if (input.level !== undefined && (!isAgentLevel(input.level) || input.level === "work")) {
    return refuse(400, "agent_invalid", "level narrows an ask to answer or analyse; omit it for the agent's own level");
  }
  if (input.taskId !== undefined && (typeof input.taskId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(input.taskId))) return refuse(400, "agent_invalid", "taskId must be a board task id");
  if (input.notify !== undefined && typeof input.notify !== "boolean") return refuse(400, "agent_invalid", "notify must be a boolean");

  /* Who asks: only what the MCP server attributed, checked against the registry. */
  if (trusted.kind === "unidentified") {
    return refuse(403, "agent_caller_unidentified", "Delegatus cannot tell which conversation is asking, so it cannot record the ask or return its answer");
  }
  let project: string | null = null;
  let callerCwd: string | null = null;
  if (trusted.kind === "agent" || trusted.kind === "manager") {
    const id = trusted.conversationId;
    const conversation = id?.startsWith("conversation_") ? dependencies.callerConversation(id) : null;
    if (!conversation) return refuse(403, "agent_caller_unknown", "the asking conversation is not one Delegatus knows");
    if (agentRunFromMemberships(conversation.memberships)) {
      return refuse(403, "agent_depth", "an agent's own run cannot ask an agent; agents asking agents is not available");
    }
    project = conversation.project;
    callerCwd = conversation.cwd ?? null;
  } else if (trusted.conversationId) {
    const conversation = trusted.conversationId.startsWith("conversation_") ? dependencies.callerConversation(trusted.conversationId) : null;
    if (conversation && agentRunFromMemberships(conversation.memberships)) {
      return refuse(403, "agent_depth", "an agent's own run cannot ask an agent; agents asking agents is not available");
    }
  }

  const agent = resolveAgentReference(input.agent);
  if (!agent || agent.state === "deleted") return refuse(404, "agent_not_found", "no agent has that id or name");
  if (agent.state === "archived") return refuse(409, "agent_archived", `${agent.definition.name} is archived; the operator restores it before it can be asked`);
  if (!agent.definition.askable) return refuse(403, "agent_not_askable", `${agent.definition.name} is kept for the operator's own chats and does not take asks`);
  if (!agentScopeAllows(agent.definition, project)) return refuse(403, "agent_scope_refused", `${agent.definition.name} does not take asks from this project`);
  const requestLevel = askLevel(agent.definition.level, input.level as AskLevel | undefined) as AskLevel;
  const runId = (dependencies.mintRunId ?? mintAskRunId)();
  let level = requestLevel;
  let work: AskWorkRecord | null = null;
  let note: string | null = null;
  if (level === "work") {
    /* §6.3–§6.4: a Work ask runs only in the caller's own project, from its checkout. */
    const base = trusted.kind === "gateway" || !project
      ? { ok: false as const, reason: "the operator's own session belongs to no project" }
      : await resolveAskWorkBase({ callerCwd, project, agentName: agent.definition.name, runId }, dependencies.work ?? await productionWorkPorts());
    if (base.ok) work = plannedAskWork(base.plan);
    else {
      level = "analyse";
      note = `${agent.definition.name} works in project checkouts, but this ask runs in its home at the Analyse level: ${base.reason}.`;
    }
  }

  const caller: AskCaller = {
    kind: trusted.kind,
    conversationId: trusted.conversationId ?? null,
    deputyConversationId: trusted.deputyConversationId ?? null,
  };
  let admission;
  try {
    admission = admitAsk({
      runId, agentId: agent.id, caller, project,
      clientRequestId: input.clientRequestId, question, level, requestLevel, taskId: (input.taskId as string | undefined) ?? null,
      notify: input.notify !== false, work, note, concurrency: agent.definition.concurrency, now: dependencies.now(),
    });
  } catch (error) {
    if (error instanceof AskStoreError) return refuse(error.code === "agent_ask_request_conflict" ? 409 : 429, error.code as AskRefusalCode, error.message);
    throw error;
  }
  let record = admission.record;
  let queuePosition = admission.queuePosition;
  if (!admission.replayed && record.state === "starting") {
    record = await launchAsk(record, dependencies);
    /* A drain sent it back to the head of the queue. */
    if (record.state === "queued") queuePosition = Math.max(1, agentAskQueue(record.agentId).queued.indexOf(record.runId) + 1);
  }
  dependencies.wake?.();
  const view = askView(record, agent.definition.name, queuePosition, admission.replayed);
  if (record.state === "failed") return { ok: false, status: 502, code: record.error?.code ?? "agent_ask_failed", error: record.error?.message ?? "the ask could not be started", ask: view };
  return { ok: true, status: admission.replayed ? 200 : record.state === "queued" ? 202 : 201, ask: view };
}

/** A launch that fails under the caller's own request is answered to it directly (502); one the pump starts later has no waiting request, so its caller is told by message. */
function failLaunch(record: AgentAskRecord, code: string, message: string, now: string, notify: boolean): AgentAskRecord {
  return settleAsk(record.runId, { state: "failed", now, error: { code, message }, deliver: notify && deliversAnswer(record) }) ?? { ...record, state: "failed", error: { code, message } };
}

/** A Work ask's launch failed before any run worked in its checkout: what it made is removed with it, or listed for the pump when a run may still be in it. */
async function failWorkLaunch(record: AgentAskRecord, code: string, message: string, now: string, notify: boolean, dependencies: AskDependencies): Promise<AgentAskRecord> {
  if (record.work?.state === "created") {
    const ports = dependencies.work ?? await productionWorkPorts();
    /* A run an earlier attempt already started may still work in it: the pump removes the checkout once that run has ended. */
    const started = record.conversationId ?? dependencies.conversationForAttempt(record.clientAttemptId);
    await settleWork(record, ports.exec, now, { removeNow: !started });
  } else if (record.work?.state === "planned") {
    updateAskWork(record.runId, work => ({ ...work, state: "unused" }));
  }
  return failLaunch(getAsk(record.runId) ?? record, code, message, now, notify);
}

/**
 * Launch one ask that holds a slot: its run folder, its attachments, then the
 * spawn through the agent seam. The spawn attempt is derived from the run, so
 * a relaunch after a lost answer replays the same launch.
 */
export async function launchAsk(record: AgentAskRecord, dependencies: AskDependencies, options: { notifyOnFailure?: boolean } = {}): Promise<AgentAskRecord> {
  const notify = options.notifyOnFailure === true;
  const now = dependencies.now();
  /* Read now: the agent may have changed while the ask waited. */
  const agent = getAgent(record.agentId);
  /* A relaunch can find the checkout already made (a drain requeue, stale-start recovery): every refusal from here settles it, so it is never left behind. */
  if (!agent || agent.state === "deleted") return failWorkLaunch(record, "agent_not_found", "the agent was deleted before the ask started", now, notify, dependencies);
  if (agent.state === "archived") return failWorkLaunch(record, "agent_archived", `${agent.definition.name} was archived before the ask started`, now, notify, dependencies);
  if (!agent.definition.askable) return failWorkLaunch(record, "agent_not_askable", `${agent.definition.name} stopped taking asks before this one started`, now, notify, dependencies);
  /* A level lowered in Settings while the ask waited applies; a raised one does not. */
  const level = askLevel(agent.definition.level, record.level) as AskLevel;
  const prior = record.conversationId ?? dependencies.conversationForAttempt(record.clientAttemptId);
  /* A Work ask whose agent was lowered below Work while it waited runs in the home instead, and says so. */
  if (record.work && level !== "work" && record.work.state === "planned" && !prior) {
    updateAskWork(record.runId, work => ({ ...work, state: "unused" }));
    record = recordAskNote(record.runId, `${agent.definition.name}'s level was lowered to ${level} while this ask waited, so it ran in the agent's home without a checkout.`) ?? record;
  }
  /* A drain holds new launches, not a run an earlier attempt already made; the ask waits for its turn, with nothing written. */
  if (!prior && dependencies.drainHeld?.()) return requeueStartingAsk(record.runId) ?? record;
  const question = record.question;
  if (!prior && !question) return failWorkLaunch(record, "agent_ask_lost", "the ask's question is no longer held, so it cannot be started again", now, notify, dependencies);

  let runDirectory: string;
  try { runDirectory = ensureAskRunDirectory(agent.id, record.runId); }
  catch (error) {
    if (error instanceof AskRunDirectoryError) return failWorkLaunch(record, "agent_home_unsafe", error.message, now, notify, dependencies);
    throw error;
  }
  let attached;
  try {
    attached = await attachAskRun({ agentId: agent.id, runId: record.runId, runDirectory, level, definitionRevision: agent.definitionRevision }, dependencies.attachments);
  } catch (error) {
    if (error instanceof AskAttachmentError) return failWorkLaunch(record, error.code, error.message, now, notify, dependencies);
    throw error;
  }
  const work = level === "work" ? record.work : null;
  if (work && work.state === "planned") {
    /* The checkout, made once: a replay adopts what an earlier attempt made. */
    const ports = dependencies.work ?? await productionWorkPorts();
    try { await createAskWorktree(work, record.runId, ports.exec); }
    catch (error) {
      /* What became of the branch the failed add made: deleted, gone, or kept (a worktree holds it) for cleanup and Discard branch. */
      const branchState = error instanceof AskWorktreeAddError ? error.branchState : "none";
      updateAskWork(record.runId, current => ({ ...current, state: "unused", branchState, error: errorText(error) }));
      return failLaunch(getAsk(record.runId) ?? record, "agent_worktree_failed", `the ask's worktree could not be made: ${errorText(error)}`, dependencies.now(), notify);
    }
    record = updateAskWork(record.runId, current => ({ ...current, state: "created", checkout: "present", branchState: "present", head: current.baseCommit, createdAt: dependencies.now() })) ?? record;
  }
  let conversationId = prior;
  if (!conversationId) {
    const { definition } = agent;
    let instructions = "";
    if (work) {
      /* From the base commit by git in the main checkout, never from the checkout the run writes (askInstructions.ts). */
      try {
        const ports = dependencies.work ?? await productionWorkPorts();
        instructions = instructionsSection(await readProjectInstructions(work.repoDir, work.baseCommit, ports.exec), work.baseCommit);
      } catch (error) { console.warn(`[agents] a Work ask's project instruction files could not be read (${errorText(error)}); it starts without them`); }
    }
    const prompt = askPrompt(record, question!, level, definition.sandbox, instructions);
    const body: Record<string, unknown> = {
      engine: definition.engine,
      model: definition.model,
      ...(definition.effort ? { effort: definition.effort } : {}),
      ...(definition.account !== "auto" ? { account: definition.account } : {}),
      cwd: work ? work.worktreeDir : runDirectory,
      project: work ? record.project : agent.id,
      title: `${definition.name} · ask`,
      prompt,
      clientAttemptId: record.clientAttemptId,
    };
    const launch: AskLaunch = work && record.project
      ? { agentId: agent.id, mode: "ask", level: "work", runId: record.runId, sandbox: definition.sandbox, project: record.project, worktreeDir: work.worktreeDir }
      : { agentId: agent.id, mode: "ask", level: level === "work" ? "analyse" : level, runId: record.runId, sandbox: definition.sandbox };
    const response = await dependencies.spawn(body, launch);
    /* A drain that began after the check above refused before any receipt: wait, do not fail. The checkout stays for the relaunch. */
    if (response.status === 503 && response.body.code === "AUTO_UPDATE_DRAIN") return requeueStartingAsk(record.runId) ?? record;
    conversationId = typeof response.body.conversationId === "string" ? response.body.conversationId : null;
    if (response.status >= 400 || response.body.ok !== true || !conversationId) {
      const code = typeof response.body.code === "string" ? response.body.code : "agent_ask_launch_failed";
      const message = typeof response.body.error === "string" ? response.body.error.slice(0, 500) : "the ask's run could not be started";
      return failWorkLaunch(record, code, message, dependencies.now(), notify, dependencies);
    }
  }
  return recordAskLaunched(record.runId, {
    conversationId, definitionRevision: agent.definitionRevision, knowledge: attached.knowledge, memory: attached.memory, now: dependencies.now(),
  });
}

/** The first message of an Ask run: who asks, from where, what the run may do, and the question. */
function askPrompt(record: AgentAskRecord, question: string, level: AskLevel, sandbox: "restricted" | "full", instructions = ""): string {
  const who = record.caller.kind === "gateway" ? "the operator's own session" : record.caller.kind === "manager" ? "the orchestrator of a project" : "an agent working in a project";
  const where = record.project ? `project ${record.project}` : "no project";
  const work = level === "work" ? record.work : null;
  const may = work
    ? [
      `You work in your own git worktree of the project's repository, your working directory ${work.worktreeDir}, on the branch ${work.branch}, started from ${work.baseSource === "caller" ? "the commit the asker's checkout is on" : "the repository's default branch"} (${work.baseCommit.slice(0, 12)}). The asker's uncommitted changes are not in it.`,
      sandbox === "full"
        ? "You may read the checkout, edit files and run commands inside it and inside your scratch folder. Committing is optional, and your sandbox may not allow it: Delegatus commits what you leave. The project's own instruction files apply to you as to any session there."
        : "You may read the checkout and edit its files with your file tools, which reach only your working directory and your knowledge copy. You have no command tool in this sandbox, so you cannot run tests or git: say in your answer what you did not run. You do not commit; Delegatus commits what you leave. The project's own instruction files apply to you as to any session there.",
      "You may not push, open or merge a pull request, tag, deploy, restart a service, or touch the asker's checkout or any other worktree. When your turn ends Delegatus commits whatever you left uncommitted to your branch and returns the branch, its commits and the changed files to the asker with your answer.",
    ].join("\n")
    : level === "answer"
      ? "You may read files and use web search; you cannot run commands or change files."
      : sandbox === "full"
        ? "You may read files, use web search, and run commands and write files inside your run folder (your working directory)."
        : "You may read files, use web search, and create and edit files inside your run folder (your working directory). You have no command tool in this sandbox, so you cannot run scripts: say in your answer what you did not run.";
  return [
    `An ask from ${who}, in ${where}. Answer it from who you are and what you know.`,
    may,
    ...(record.note ? [record.note] : []),
    ...(instructions ? [instructions] : []),
    "Your final message in this turn is returned to the asker as your answer, so make it complete on its own.",
    "",
    "Question:",
    question,
  ].join("\n");
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 400);

/* ── A Work ask's checkout: the receipt at settle, removal, Discard branch ── */

/** A checkout with commits stays this long after its ask settles, as a finished pipeline's does (worktreeSweep.ts). */
export const ASK_CHECKOUT_RETENTION_MS = 4 * 24 * 60 * 60_000;

/**
 * Commit what the run left pending to the ask's branch and record the
 * receipt (§6.3, enforcement 4). A checkout with commits is kept for
 * ASK_CHECKOUT_RETENTION_MS; one without is due for removal at once, its
 * branch with it. `removeNow` removes it here (a launch that failed before
 * any run worked in it); otherwise the pump removes it once its run has ended.
 * A commit that fails keeps the checkout and its pending work as they are.
 */
async function settleWork(record: AgentAskRecord, exec: ExecPort, now: string, options: { removeNow?: boolean } = {}): Promise<AgentAskRecord> {
  const work = record.work;
  if (!work || work.state !== "created") return record;
  let receipt;
  try { receipt = await settleAskWorktree(work, settleMessage(record), exec); }
  catch (error) {
    return updateAskWork(record.runId, current => ({ ...current, state: "failed", error: errorText(error), settledAt: now, removeAfter: null })) ?? record;
  }
  const removeAfter = receipt.commitCount > 0 ? new Date(Date.parse(now) + ASK_CHECKOUT_RETENTION_MS).toISOString() : now;
  let next = updateAskWork(record.runId, current => ({
    ...current, state: "settled", head: receipt.head, commits: receipt.commits, commitCount: receipt.commitCount,
    filesChanged: receipt.filesChanged, fileCount: receipt.fileCount, error: null, settledAt: now, removeAfter,
  })) ?? record;
  if (options.removeNow && receipt.commitCount === 0) next = await removeCheckout(next, exec, now);
  return next;
}

function settleMessage(record: Pick<AgentAskRecord, "agentId" | "runId">): string {
  const name = getAgent(record.agentId)?.definition.name ?? "agent";
  return `Agent ${name}: work from ask ${record.runId}`;
}

/**
 * Remove a settled ask's checkout: first commit anything a follow-up turn
 * left in it, so nothing uncommitted is lost, then remove the folder and, when
 * the branch holds no commit of the ask's, the branch with it.
 */
async function removeCheckout(record: AgentAskRecord, exec: ExecPort, now: string): Promise<AgentAskRecord> {
  const work = record.work;
  if (!work || work.checkout !== "present") return record;
  let receipt;
  try { receipt = await settleAskWorktree(work, settleMessage(record), exec); }
  catch (error) {
    return updateAskWork(record.runId, current => ({ ...current, error: `kept: ${errorText(error)}`, removeAfter: null })) ?? record;
  }
  try {
    await removeAskWorktree(work, record.runId, exec);
    const branchGone = receipt.commitCount === 0 && await deleteAskBranch(work, receipt.head, exec);
    return updateAskWork(record.runId, current => ({
      ...current, head: receipt.head, commits: receipt.commits, commitCount: receipt.commitCount, filesChanged: receipt.filesChanged, fileCount: receipt.fileCount,
      checkout: "removed", branchState: branchGone ? "deleted" : current.branchState, removeAfter: null, removedAt: now, error: null,
    })) ?? record;
  } catch (error) {
    /* The folder is already gone; only the branch stays, because someone's checkout holds it. */
    if (error instanceof AskBranchHeldError) {
      return updateAskWork(record.runId, current => ({
        ...current, head: receipt.head, commits: receipt.commits, commitCount: receipt.commitCount, filesChanged: receipt.filesChanged, fileCount: receipt.fileCount,
        checkout: "removed", removeAfter: null, removedAt: now, error: `kept: ${errorText(error)}`,
      })) ?? record;
    }
    return updateAskWork(record.runId, current => ({ ...current, error: `kept: ${errorText(error)}`, removeAfter: null })) ?? record;
  }
}

export type DiscardResult =
  | { ok: true; ask: AskView }
  | { ok: false; status: number; code: "agent_ask_not_found" | "agent_ask_no_branch" | "agent_ask_running" | "agent_ask_branch_checked_out" | "agent_ask_discard_failed"; error: string; heldBy?: string };

/**
 * **Discard branch** (§6.3, "Cleanup"): remove a Work ask's checkout and
 * delete its branch, commits included. Refused while the ask or its run may
 * still be working (repeat once it ends), and for an ask with no branch left.
 * Only what this ask created is removed: the checkout by its provenance, the
 * branch by compare-and-swap against the tip read here.
 */
export async function discardAskBranch(runId: string, dependencies: { now(): string; work?: AskWorkBasePorts; runMayBeLive(conversationId: string): boolean }): Promise<DiscardResult> {
  const record = getAsk(runId);
  if (!record) return { ok: false, status: 404, code: "agent_ask_not_found", error: "no ask has that run id" };
  const work = record.work;
  if (!work || work.branchState !== "present" || work.state === "planned") return { ok: false, status: 409, code: "agent_ask_no_branch", error: "this ask has no branch to discard" };
  if (["queued", "starting", "running"].includes(record.state) || (record.conversationId && dependencies.runMayBeLive(record.conversationId))) {
    return { ok: false, status: 409, code: "agent_ask_running", error: "the ask's run may still be working in its checkout; discard it once the run has ended" };
  }
  const ports = dependencies.work ?? await productionWorkPorts();
  const now = dependencies.now();
  try {
    if (work.checkout === "present") await removeAskWorktree(work, runId, ports.exec);
    await deleteAskBranch(work, null, ports.exec);
  } catch (error) {
    updateAskWork(runId, current => ({ ...current, error: `discard: ${errorText(error)}` }));
    if (error instanceof AskBranchHeldError) return { ok: false, status: 409, code: "agent_ask_branch_checked_out", error: errorText(error), heldBy: error.heldBy };
    return { ok: false, status: 409, code: "agent_ask_discard_failed", error: errorText(error) };
  }
  const next = updateAskWork(runId, current => ({
    ...current, checkout: current.checkout === "present" ? "removed" : current.checkout, branchState: "discarded",
    removeAfter: null, removedAt: current.removedAt ?? now, error: null,
  })) ?? record;
  return { ok: true, ask: askView(next, getAgent(next.agentId)?.definition.name ?? "agent", 0, false) };
}

/** The scanner's and git's production lookups for a Work ask, loaded on first use. */
async function productionWorkPorts(): Promise<AskWorkBasePorts> {
  const [{ realExec }, { projectForCwd, projectRootForCwd }, { canonicalProject }] = await Promise.all([
    import("@/lib/proc/exec"), import("@/lib/scanner/describe"), import("@/lib/projects/aliases"),
  ]);
  return { exec: realExec, projectForCwd, repositoryRootForCwd: cwd => projectRootForCwd(cwd) ?? null, canonical: canonicalProject };
}

/* ── The pump: settle finished runs, deliver answers, start queued asks ─── */

/** A `starting` ask with no run after this long is recovered from its spawn receipt. */
export const ASK_STARTING_STALE_MS = 2 * 60_000;
/** A run whose host is gone without an answer is failed after this grace. */
export const ASK_HOST_GRACE_MS = 5 * 60_000;
/** The longest one ask holds its slot, starting or running. Past it the slot frees and an alarm is logged. */
export const ASK_RUN_SLOT_MAX_MS = 60 * 60_000;
/** Uncertain deliveries retried before an answer is marked undelivered. */
export const ASK_DELIVERY_MAX_ATTEMPTS = 20;
/** The answer's share of the message to the caller. */
export const ASK_ANSWER_MESSAGE_BYTES = 16_384;

export interface AskRunFacts {
  runtime: { host: string | null; turn: string | null } | null;
  answer: { text: string | null; error: string | null };
}

export type AskRunVerdict =
  | { kind: "wait" }
  | { kind: "recover" }
  | { kind: "answered" }
  | { kind: "failed"; code: string; message: string }
  | { kind: "expired" }
  | { kind: "launch_failed" };

/** Pure: what one open ask's facts say should happen to it now. */
export function askRunVerdict(record: Pick<AgentAskRecord, "state" | "conversationId" | "startedAt" | "launchedAt">, facts: AskRunFacts | null, nowMs: number, readable = true): AskRunVerdict {
  if (record.state === "starting") {
    const started = Date.parse(record.startedAt ?? "");
    if (!Number.isFinite(started)) return { kind: "wait" };
    /* A launch that has not made a run by the slot bound is a fault no retry cleared. */
    if (nowMs - started >= ASK_RUN_SLOT_MAX_MS) return { kind: "launch_failed" };
    return nowMs - started >= ASK_STARTING_STALE_MS ? { kind: "recover" } : { kind: "wait" };
  }
  if (record.state !== "running") return { kind: "wait" };
  const launched = Date.parse(record.launchedAt ?? "");
  const age = Number.isFinite(launched) ? nowMs - launched : Number.POSITIVE_INFINITY;
  const answered = Boolean(facts?.answer.text);
  const host = facts?.runtime?.host ?? null;
  const turn = facts?.runtime?.turn ?? null;
  const gone = host === "dead" || host === "unhosted";
  const idle = turn === "idle" && (host === "hosted" || gone);
  if (answered && (idle || gone)) return { kind: "answered" };
  if (idle && facts?.answer.error) return { kind: "failed", code: "agent_run_failed", message: "the agent's run ended on an engine error before it answered" };
  if (age >= ASK_RUN_SLOT_MAX_MS) return { kind: "expired" };
  /* Only a host observed gone counts toward the grace; a read that failed says nothing about the run. */
  if (readable && (gone || !facts?.runtime) && age >= ASK_HOST_GRACE_MS) {
    return { kind: "failed", code: "agent_run_ended", message: "the agent's run ended without an answer" };
  }
  return { kind: "wait" };
}

export interface AskDeliveryRequest {
  conversationId: string;
  path: string;
  clientMessageId: string;
  text: string;
  origin: MessageOrigin;
}

export type AskDeliveryAnswer = { ok: true } | { ok: false; error: string; uncertain: boolean };

export interface AskPumpDependencies extends AskDependencies {
  facts(conversationId: string): Promise<AskRunFacts>;
  recipient(conversationId: string): { kind: "deliver"; conversationId: string; path: string } | { kind: "skip"; reason: string };
  /** Authorship of a message from the run; null when the ask never got a run. */
  origin(childConversationId: string | null): MessageOrigin;
  deliver(request: AskDeliveryRequest): Promise<AskDeliveryAnswer>;
  /** Whether a run's engine may still be working, by the registry's own ended-host rule; unreadable means live. */
  runMayBeLive?(conversationId: string): boolean;
  log?(message: string, detail?: unknown): void;
}

function cutBytes(text: string, limit: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return { text, cut: false };
  let end = limit;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/** The message that carries an answer back to its caller. */
export function askAnswerMessage(record: AgentAskRecord, agentName: string, answer: string): string {
  const body = cutBytes(answer.trim(), ASK_ANSWER_MESSAGE_BYTES);
  return [
    `Answer from agent "${agentName}" (${record.agentId}) to your ask ${record.runId}, level ${record.level}:`,
    ...(record.note ? ["", record.note] : []),
    "",
    body.text,
    ...workReceiptLines(record.work),
    "",
    `${body.cut ? "The answer was cut to fit this message; read the rest with conversation_messages. " : ""}Its run is ${record.conversationId}; send follow-ups there with send_message.`,
  ].join("\n");
}

/** A Work ask's result for its caller (§6.3, "The result"): the branch, its commits and the changed files. */
export function workReceiptLines(work: AskWorkRecord | null): string[] {
  if (!work || work.state === "planned" || work.state === "unused") return [];
  const lines = ["", "Work:", `- branch: ${work.branch} (from ${work.baseCommit.slice(0, 12)}, ${work.baseSource === "caller" ? "your checkout's commit" : "the default branch"})`];
  if (work.state === "failed" || work.state === "created") {
    lines.push(`- its pending work could not be committed${work.error ? `: ${work.error}` : ""}; the checkout is left as it is at ${work.worktreeDir}`);
    return lines;
  }
  if (work.commitCount === 0) {
    lines.push("- commits: none; the ask changed nothing, so its worktree and branch are removed");
    return lines;
  }
  const more = (shown: number, total: number) => total > shown ? ` (and ${total - shown} more)` : "";
  lines.push(`- commits (${work.commitCount}): ${work.commits.slice(0, ASK_ANSWER_COMMITS_MAX).map(sha => sha.slice(0, 12)).join(", ")}${more(work.commits.length, work.commitCount)}`);
  lines.push(`- filesChanged (${work.fileCount}): ${work.filesChanged.slice(0, ASK_ANSWER_FILES_MAX).join(", ")}${more(work.filesChanged.length, work.fileCount)}`);
  lines.push(`- checkout: ${work.worktreeDir}${work.removeAfter ? `, kept until ${work.removeAfter}` : ""}; the branch stays until you merge it or the operator discards it. Nothing was pushed.`);
  return lines;
}

async function settleRunning(record: AgentAskRecord, dependencies: AskPumpDependencies, nowMs: number, answers: Map<string, string>): Promise<boolean> {
  let facts: AskRunFacts | null = null;
  let readable = true;
  if (record.conversationId) {
    try { facts = await dependencies.facts(record.conversationId); }
    catch (error) {
      /* The runtime host cannot be read (a restart, a socket error): the run may be healthy, so wait. */
      dependencies.log?.("[agent asks] run facts unavailable", error instanceof Error ? error.name : typeof error);
      facts = null;
      readable = false;
    }
  }
  const verdict = askRunVerdict(record, facts, nowMs, readable);
  const now = new Date(nowMs).toISOString();
  if (verdict.kind === "wait") return false;
  /* A Work ask's receipt is recorded before the ask settles, so its answer names the branch, its commits and files. */
  if (verdict.kind !== "recover" && record.work?.state === "created") {
    await settleWork(record, (dependencies.work ?? await productionWorkPorts()).exec, now);
  }
  if (verdict.kind === "launch_failed") {
    dependencies.log?.(`[agent asks] alarm: ask ${record.runId} of ${record.agentId} could not start within ${ASK_RUN_SLOT_MAX_MS / 60_000} minutes; its slot is released`);
    settleAsk(record.runId, { state: "failed", now, error: { code: "agent_ask_launch_failed", message: "the agent's run could not be started within an hour; its slot was released" }, deliver: deliversAnswer(record) });
    return true;
  }
  if (verdict.kind === "recover") {
    /* A drain holds the retry too; the launch waits in the queue. */
    const next = await launchAsk(record, dependencies, { notifyOnFailure: true });
    return next.state !== "starting";
  }
  if (verdict.kind === "answered") {
    if (facts?.answer.text) answers.set(record.runId, facts.answer.text);
    settleAsk(record.runId, { state: "answered", now, deliver: deliversAnswer(record) });
    return true;
  }
  if (verdict.kind === "expired") {
    dependencies.log?.(`[agent asks] alarm: ask ${record.runId} of ${record.agentId} held its slot for ${ASK_RUN_SLOT_MAX_MS / 60_000} minutes without an answer; its slot is released`);
    settleAsk(record.runId, { state: "expired", now, error: { code: "agent_ask_expired", message: "the run did not answer within an hour; its slot was released" }, deliver: deliversAnswer(record) });
    return true;
  }
  settleAsk(record.runId, { state: "failed", now, error: { code: verdict.code, message: verdict.message }, deliver: deliversAnswer(record) });
  return true;
}

async function deliverAnswer(record: AgentAskRecord, dependencies: AskPumpDependencies, answerText: string | null): Promise<void> {
  const now = dependencies.now();
  const attempts = (record.answer?.attempts ?? 0) + 1;
  const target = askAnswerRecipient(record);
  const failed = record.state !== "answered";
  if (!target || (!record.conversationId && !failed)) {
    recordAskDelivery(record.runId, { state: "skipped", attempts, at: now, reason: "no-caller" });
    return;
  }
  const recipient = dependencies.recipient(target);
  if (recipient.kind === "skip") {
    recordAskDelivery(record.runId, { state: "skipped", attempts, at: now, reason: recipient.reason });
    return;
  }
  const agentName = getAgent(record.agentId)?.definition.name ?? "agent";
  if (failed) {
    /* One short notice naming the code, under a key of its own: a retry after an uncertain send replays the same message. */
    const outcome = await dependencies.deliver({
      conversationId: recipient.conversationId, path: recipient.path, clientMessageId: `agentask_failed_${record.runId.slice(4)}`,
      text: askFailureMessage(record, agentName), origin: dependencies.origin(record.conversationId),
    });
    recordDeliveryOutcome(record, outcome, attempts, now);
    return;
  }
  let text = answerText;
  if (!text) {
    try { text = (await dependencies.facts(record.conversationId!)).answer.text; } catch { text = null; }
  }
  if (!text) {
    recordAskDelivery(record.runId, attempts >= ASK_DELIVERY_MAX_ATTEMPTS
      ? { state: "failed", attempts, at: now, reason: "answer-unreadable" }
      : { state: "pending", attempts, at: now, reason: "answer-unreadable" });
    return;
  }
  const outcome = await dependencies.deliver({
    conversationId: recipient.conversationId, path: recipient.path, clientMessageId: `agentask_answer_${record.runId.slice(4)}`,
    text: askAnswerMessage(record, agentName, text), origin: dependencies.origin(record.conversationId),
  });
  recordDeliveryOutcome(record, outcome, attempts, now);
}

function recordDeliveryOutcome(record: AgentAskRecord, outcome: AskDeliveryAnswer, attempts: number, now: string): void {
  if (outcome.ok) recordAskDelivery(record.runId, { state: "delivered", attempts, at: now, reason: null });
  else if (outcome.uncertain && attempts < ASK_DELIVERY_MAX_ATTEMPTS) recordAskDelivery(record.runId, { state: "pending", attempts, at: now, reason: outcome.error.slice(0, 200) });
  else recordAskDelivery(record.runId, { state: "failed", attempts, at: now, reason: outcome.error.slice(0, 200) });
}

/** The notice that tells a caller its ask ended without an answer. */
export function askFailureMessage(record: Pick<AgentAskRecord, "runId" | "agentId" | "level" | "state" | "error" | "conversationId"> & { work?: AskWorkRecord | null }, agentName: string): string {
  const code = record.error?.code ?? (record.state === "expired" ? "agent_ask_expired" : "agent_ask_failed");
  return [
    `Agent "${agentName}" (${record.agentId}) ${record.state === "expired" ? "did not answer" : "could not answer"} your ask ${record.runId}, level ${record.level}: ${code}.`,
    "",
    record.error?.message ?? "the ask ended without an answer",
    ...workReceiptLines(record.work ?? null),
    "",
    "Nothing more will arrive for this ask; ask again when it is worth retrying.",
  ].join("\n");
}

async function pumpOneAgent(agentId: string, dependencies: AskPumpDependencies, answers: Map<string, string>): Promise<void> {
  const nowMs = Date.parse(dependencies.now());
  for (const runId of agentAskQueue(agentId).running) {
    const record = getAsk(runId);
    if (!record) continue;
    try { await settleRunning(record, dependencies, nowMs, answers); }
    catch (error) { dependencies.log?.(`[agent asks] ask ${runId} could not be settled`, error instanceof Error ? error.name : typeof error); }
  }
  /* While the drain holds, running asks settle and answers arrive, but nothing is claimed. */
  if (dependencies.drainHeld?.()) return;
  const agent = getAgent(agentId);
  for (;;) {
    const claimed = claimNextQueuedAsk(agentId, agent?.definition.concurrency ?? 1, dependencies.now());
    if (!claimed) break;
    try {
      const launched = await launchAsk(claimed, dependencies, { notifyOnFailure: true });
      if (launched.state === "queued") break;
    } catch (error) {
      dependencies.log?.(`[agent asks] ask ${claimed.runId} could not be started`, error instanceof Error ? error.name : typeof error);
      break;
    }
  }
}

/**
 * One pass: for every agent with open asks, settle the runs whose turn ended,
 * recover stale starts, then fill free slots from the queue; then deliver the
 * answers still owed. It reads only the open index and the rows it names.
 */
export async function pumpAgentAsks(dependencies: AskPumpDependencies): Promise<void> {
  const open = openAsks();
  const answers = new Map<string, string>();
  for (const agentId of open.agents) {
    /* One agent's fault (an unreadable definition, a busy store) never stops the others or the deliveries. */
    try { await pumpOneAgent(agentId, dependencies, answers); }
    catch (error) { dependencies.log?.(`[agent asks] agent ${agentId} could not be pumped`, error instanceof Error ? error.name : typeof error); }
  }
  for (const runId of openAsks().deliveries) {
    const record = getAsk(runId);
    if (!record || record.answer?.state !== "pending") {
      if (record) recordAskDelivery(runId, record.answer ?? { state: "skipped", attempts: 0, at: null, reason: "not-answered" });
      continue;
    }
    try { await deliverAnswer(record, dependencies, answers.get(runId) ?? null); }
    catch (error) { dependencies.log?.(`[agent asks] answer of ${runId} could not be delivered`, error instanceof Error ? error.name : typeof error); }
  }
  await removeDueCheckouts(dependencies);
}

/** Checkouts removed per pass, so one pass never holds the pump for long. */
export const ASK_CHECKOUT_REMOVALS_PER_PASS = 4;

/**
 * Remove the ask checkouts that are due: one without commits once its run
 * has ended, one with commits ASK_CHECKOUT_RETENTION_MS after it settled. A
 * run that may still be working (a follow-up turn) keeps its checkout until a
 * later pass finds it ended; reads only the due entries of the open index.
 */
async function removeDueCheckouts(dependencies: AskPumpDependencies): Promise<void> {
  const now = dependencies.now();
  const due = openAsks().checkouts.filter(entry => entry.at <= now);
  let removed = 0;
  for (const entry of due) {
    if (removed >= ASK_CHECKOUT_REMOVALS_PER_PASS) break;
    const record = getAsk(entry.runId);
    if (!record?.work || record.work.checkout !== "present") { updateAskWork(entry.runId, work => ({ ...work, removeAfter: null })); continue; }
    if (["queued", "starting", "running"].includes(record.state)) continue;
    let live: boolean;
    try { live = record.conversationId ? (dependencies.runMayBeLive?.(record.conversationId) ?? true) : false; }
    catch { live = true; }
    if (live) continue;
    removed += 1;
    try {
      const next = await removeCheckout(record, (dependencies.work ?? await productionWorkPorts()).exec, now);
      if (next.work?.checkout === "present") dependencies.log?.(`[agent asks] alarm: the checkout of ask ${record.runId} was kept: ${next.work.error ?? "unknown reason"}`);
    } catch (error) {
      dependencies.log?.(`[agent asks] checkout of ${record.runId} could not be removed`, error instanceof Error ? error.name : typeof error);
    }
  }
}

/* ── Production ──────────────────────────────────────────────────────── */

type CallerSnapshot = Pick<import("@/lib/agent/registry").RegistryFile, "conversations" | "memberships" | "receipts" | "conversationAliases">;

/**
 * The asking conversation from one keyed registry read: its record, or the
 * spawn receipt of a conversation whose transcript has not materialised yet
 * (a worker asking in its first turn), with its project resolved the way
 * message authorship resolves it. Null when the registry holds neither.
 */
export function askCallerFromSnapshot(
  snapshot: CallerSnapshot,
  conversationId: string,
  projectKey: typeof import("@/lib/accounts/conversationProject").conversationProjectKey,
): ReturnType<AskDependencies["callerConversation"]> {
  type Id = import("@/lib/accounts/migration/contracts").ViewerConversationId;
  const id: Id = snapshot.conversationAliases?.[conversationId] ?? conversationId as Id;
  const conversation = snapshot.conversations[id];
  const receipt = Object.values(snapshot.receipts).find(row => row.conversationId === id) ?? null;
  if (!conversation && !receipt) return null;
  const profile = conversation?.generations.at(-1)?.launchProfile ?? receipt?.launchProfile;
  const cwd = profile?.cwd ?? receipt?.cwd;
  return {
    project: projectKey(conversation?.projectOwnership, profile, { project: receipt?.explicitProject, cwd }),
    cwd: cwd ?? null,
    memberships: snapshot.memberships[id] ?? [],
  };
}

export const drainHeld = (): boolean => !!activeDrain();

/** What marks a spawn as an ask's: the agent seam, and the drain hold every agent-initiated launch carries. */
export const askSpawnSeams = (launch: AskLaunch) => ({ agentLaunch: () => launch, autonomousAdmissionHeld: drainHeld });

async function productionSpawn(body: Record<string, unknown>, launch: AskLaunch): Promise<{ status: number; body: Record<string, unknown> }> {
  const [{ executeSpawnRequest, productionSpawnCommandDependencies }, { ensureOperatorSpawnCapability }, { VIEWER_SPAWN_CAPABILITY_HEADER }, { internalSpawnHeaders }] = await Promise.all([
    import("@/lib/agent/spawnCommand"), import("@/lib/agent/operatorCapability"), import("@/lib/agent/spawnPolicy"), import("@/lib/agent/autonomousConversation"),
  ]);
  const request = { headers: internalSpawnHeaders(ensureOperatorSpawnCapability(), VIEWER_SPAWN_CAPABILITY_HEADER), json: async () => body } as unknown as NextRequest;
  const response = await executeSpawnRequest(request, { ...productionSpawnCommandDependencies, ...askSpawnSeams(launch) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** The Viewer's own dependencies: the in-process spawn lane and the registry. */
export async function productionAskDependencies(): Promise<AskPumpDependencies> {
  const [{ agentRegistry }, { conversationProjectKey }, { readRuntimeSession, runtimeHostClient }, notice, { agentMessageOrigin }, { deliverConversationMessage }, { lookupOriginalSend, resolveSendReceipt }, { conversationMayBeRunning }, work] = await Promise.all([
    import("@/lib/agent/registry"), import("@/lib/accounts/conversationProject"), import("@/lib/runtime/client"),
    import("@/lib/spawnNotice/production"), import("@/lib/runtime/agentMessageAuthor"), import("@/lib/delivery"), import("@/lib/runtime/sendSettlement"),
    import("./block"), productionWorkPorts(),
  ]);
  return {
    now: () => new Date().toISOString(),
    work,
    runMayBeLive: conversationId => conversationMayBeRunning(agentRegistry(), conversationId),
    callerConversation: conversationId => askCallerFromSnapshot(agentRegistry().curatorConversationSnapshot(conversationId), conversationId, conversationProjectKey),
    spawn: productionSpawn,
    drainHeld,
    conversationForAttempt: attempt => agentRegistry().spawnReceiptForClientAttempt(attempt)?.conversationId ?? null,
    wake: () => scheduleAgentAskPump(),
    async facts(conversationId) {
      const client = runtimeHostClient();
      const session = client ? await readRuntimeSession(client, { conversationId }) : null;
      return { runtime: session ? { host: session.host, turn: session.turn } : null, answer: notice.spawnNoticeFinalMessage(conversationId) };
    },
    recipient: conversationId => notice.spawnNoticeRecipient(conversationId),
    origin: child => child ? agentMessageOrigin(agentRegistry().conversationDeliverySnapshot({ conversationId: child }), child) : agentMessageOrigin(agentRegistry().readOnlySnapshot(), null),
    async deliver(request) {
      const original = lookupOriginalSend(agentRegistry().readOnlySnapshot(), { conversationId: request.conversationId, clientMessageId: request.clientMessageId });
      if (original.kind === "found") {
        const receipt = await resolveSendReceipt(original.operationId);
        if (receipt?.state === "delivered") return { ok: true };
        if (!receipt || receipt.state === "in-flight") return { ok: false, error: "answer awaits its delivery receipt", uncertain: true };
      }
      const outcome = await deliverConversationMessage({ pid: null, path: request.path, conversationId: request.conversationId, clientMessageId: request.clientMessageId,
        text: request.text, images: [], origin: request.origin, policy: "steer-or-queue" });
      if (outcome.ok) {
        if (!outcome.operationId) return { ok: true };
        const receipt = await resolveSendReceipt(outcome.operationId);
        return receipt?.state === "delivered" ? { ok: true } : { ok: false, error: "answer awaits its delivery receipt", uncertain: true };
      }
      return { ok: false, error: outcome.error, uncertain: outcome.actuation === "started" || outcome.resend !== undefined || outcome.status >= 500 };
    },
    log: (message, detail) => console.error(message, detail ?? ""),
  };
}

const pumpHost = globalThis as typeof globalThis & { __llvAgentAskPump?: Promise<void> | null; __llvAgentAskPumpAgain?: boolean };

/** Fire-and-forget, one pass at a time; a wake during a pass runs one more. The
    pipeline controller calls it on every cycle (the runtime host's
    `turn-ended` signal and the 30 s watchdog), and every admitted ask wakes it. */
export function scheduleAgentAskPump(load: () => Promise<AskPumpDependencies> = productionAskDependencies): void {
  if (pumpHost.__llvAgentAskPump) {
    pumpHost.__llvAgentAskPumpAgain = true;
    return;
  }
  const run = (async () => {
    do {
      pumpHost.__llvAgentAskPumpAgain = false;
      const open = openAsks();
      if (open.agents.length === 0 && open.deliveries.length === 0 && !open.checkouts.some(entry => entry.at <= new Date().toISOString())) continue;
      const dependencies = await load();
      await pumpAgentAsks({ ...dependencies, wake: undefined });
    } while (pumpHost.__llvAgentAskPumpAgain);
  })()
    .catch(error => console.error("[agent asks] pump failed", error instanceof Error ? error.name : typeof error))
    .finally(() => { pumpHost.__llvAgentAskPump = null; });
  pumpHost.__llvAgentAskPump = run;
}

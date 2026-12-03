import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { claudeAccountsForPrivacy } from "@/lib/accounts/claude";
import { codexAccountsForPrivacy } from "@/lib/accounts/codex";
import { copilotAccountsForPrivacy } from "@/lib/accounts/copilot";
import { existingInternalServiceHeaders } from "@/lib/agent/callerClaims";
import { EMPTY_DENY_LIST, type PublicDenyList } from "@/lib/bridge/publicSafe";
import { statePath } from "@/lib/configDir";
import { ownerTierFor } from "@/lib/externalRelay/profile";
import { ownerDeliverySchema, type ExternalRelayAnswer, type ExternalRelayRequest } from "@/lib/externalRelay/protocol";
import { externalRelayFile, type PairedRelay, type RelayStore, type RelayTargetSettings } from "@/lib/externalRelay/store";
import { agentLivenessSnapshot, livenessRecordIsLive, productionLivenessSources } from "@/lib/lifecycle/liveness";
import { viewerControlOrigin, viewerControlToken } from "@/lib/mcp/controlEndpoint";
import { operatorLocale } from "@/lib/operator/settings";
import { deputyConversationRefsIn, readDeputyFileOrNull } from "@/lib/orchestrator/deputies";
import { activeOrchestratorSeats, allSeatConversations, seatTaskLookup } from "@/lib/orchestrator/seats";
import { translate } from "@/lib/i18n/core";
import { seatOnlyTask, type SeatRefs } from "@/lib/tasks/groupHide";
import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";
import { loadPipelinesForListAsync } from "@/lib/pipelines/store";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { effectiveReportTelegram, projectReportDestinations } from "@/lib/projects/settings";
import { openCurrentDatabase } from "@/lib/state/currentDatabase";
import { loadTasksForListAsync, mutateTasksFile } from "@/lib/tasks/store";
import { createTask, patchTask } from "@/lib/tasks/commands";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { waitForStateLock } from "@/lib/state/lockWait";
import { existingTeamStore } from "@/lib/team/store";
import { workspaceDefaultsForProject } from "@/lib/team/workspaceDefaultsRead";
import { reportReplyOperatorId, workspaceDirectiveChatAllowed } from "@/lib/telegram/bot/reportReplies";
import { telegramBotService, type TelegramBotService } from "@/lib/telegram/bot/service";
import type { TelegramBotStore, TgUpdate } from "@/lib/telegram/bot/store";
import { answerCommand, mappedProject, parseCommand, verifiedCommandOwner, type CommandBoard, type CommandBoardTask, type CommandDestination, type CommandPorts, type TaskDraft } from "./commands";
import { BOARD_MESSAGE_LIMIT } from "./boardMessage";
import { prepareDestination, projectName } from "./index";
import { captureReportBoard, sendMediaReport } from "./mediaReport";

export interface CommandRuntime {
  destinations(resolveChat: (chat: string) => string | null): readonly CommandDestination[];
  board(project: string): Promise<CommandBoard>;
  createTask(destination: CommandDestination, draft: TaskDraft, key: string, authorized: () => boolean): Promise<string>;
  deny(): PublicDenyList;
  locale(): CommandPorts["locale"];
  /** `bot` is the bot that posted the text answer; null lets the configured
      report bot stand in (the relay path, which posts no text itself). */
  screenshot(destination: CommandDestination, titles: readonly string[], key: string, messageId: number, authorized: () => boolean,
    service: Pick<TelegramBotService, "sendMedia">, bot: string | null): Promise<boolean>;
  react(destination: CommandDestination, messageId: number, authorized: () => boolean, service: Pick<TelegramBotService, "react">): Promise<boolean>;
}

/** Read-only bot lookup; never opens a writable bot store in a relay worker. */
function botRead<T>(read: (db: import("bun:sqlite").Database) => T, absent: T): T {
  const file = statePath("telegram/bot.sqlite");
  if (!fs.existsSync(file)) return absent;
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Telegram commands require the Bun runtime");
  const db = openCurrentDatabase(file, () => new sqlite.Database(file, { readonly: true }));
  try { return read(db); } finally { db.close(); }
}
function recordedChat(chat: string): string | null {
  return botRead(db => db.query<{ chat_id: string }, [string, string]>("SELECT chat_id FROM chats WHERE lower(alias) = ? OR chat_id = ?")
    .get(chat.toLowerCase(), chat)?.chat_id ?? null, null);
}

export function commandDestinations(resolveChat: (chat: string) => string | null): CommandDestination[] {
  const aliases = projectAliasSnapshot();
  const projects = new Set([...projectReportDestinations().map(d => canonicalProject(d.project)),
    ...Object.keys(aliases.displayNames).map(canonicalProject), ...activeOrchestratorSeats().map(s => canonicalProject(s.project))]);
  return [...projects].flatMap(project => {
    const destination = prepareDestination(project, effectiveReportTelegram(project));
    const chat = destination && resolveChat(destination.chat);
    const allowed = workspaceDefaultsForProject(project)?.directiveChats;
    return destination?.topicId && chat && (!allowed?.length || allowed.some(alias => resolveChat(alias) === chat))
      ? [{ project, projectName: projectName(project), topicId: destination.topicId, chat }] : [];
  });
}

export function commandDenyList(): PublicDenyList {
  const accounts = [...claudeAccountsForPrivacy(), ...codexAccountsForPrivacy(), ...copilotAccountsForPrivacy()];
  const members = existingTeamStore()?.members() ?? [];
  const people = botRead(db => db.query<{ from_name: string | null; from_username: string | null }, []>(
    "SELECT DISTINCT from_name, from_username FROM messages WHERE direction = 'in'").all()
    .flatMap(m => [m.from_name, m.from_username].filter((s): s is string => !!s)), []);
  return { ...EMPTY_DENY_LIST, accounts: accounts.flatMap(a => [a.id, a.label]),
    people: [...people, ...members.flatMap(m => [m.name, m.telegram?.username ?? "", m.telegram?.firstName ?? ""])],
    local: [os.userInfo().username, os.hostname().split(".")[0]!, os.homedir().split(/[\\/]/).at(-1)!] };
}

const WAITING_LANE_STATES = new Set(["needs_decision", "needs_review"]);

/** Every seat conversation the board hides rows for (current, pending, revoked,
    superseded) with the deputies' beside them; null when the seat record is unreadable. */
function boardSeatRefs(): SeatRefs | null {
  const all = allSeatConversations();
  if (!all) return null;
  const deputies = readDeputyFileOrNull();
  const refs = deputies ? deputyConversationRefsIn(deputies.deputies, deputies.retired) : null;
  return refs && (refs.conversationIds.length || refs.paths.length) ? { ...all, deputies: refs } : all;
}

/** A launch placeholder still titled by its mandate, which no row may carry. */
const MANDATE_PLACEHOLDER = /^orchestrator\s*·/i;

/** The board rows a command shows (docs/design/task-keys.md §6): every task of
    the project except the seat's own and the tasks only a seat conversation
    holds, which the board draws no card for, with its key, progress, priority
    and whether it waits on the operator. A row still titled by its mandate
    (a seat task that keeps real work, or any task when the seat record is
    unreadable) shows as "Orchestrator", never as its mandate text. */
export function commandBoardTasks(tasks: readonly BoardTask[], lanes: readonly Pick<Pipeline, "state" | "taskIds">[],
  project: string, seats: readonly { project: string; conversationId: string | null; path: string | null }[],
  refs: SeatRefs | null = null): CommandBoardTask[] {
  const lookup = seatTaskLookup(tasks, project);
  const seatTasks = new Set(seats.filter(seat => canonicalProject(seat.project) === project)
    .flatMap(seat => { const task = lookup(seat); return task ? [task.taskId] : []; }));
  const waitingIds = new Set(lanes.filter(lane => WAITING_LANE_STATES.has(lane.state)).flatMap(lane => lane.taskIds ?? []));
  return tasks.filter(task => !seatTasks.has(task.id) && !seatOnlyTask(task, refs, lanes.map(lane => ({ taskIds: lane.taskIds ?? [] })))).map(task => ({
    id: task.id,
    text: task.origin?.refinement === "pending" && MANDATE_PLACEHOLDER.test(task.text.trimStart()) ? "Orchestrator" : task.text,
    status: task.status,
    ...(task.key ? { key: task.key } : {}),
    ...(task.progress ? { progress: task.progress.value } : {}),
    ...(task.priority ? { priority: task.priority } : {}),
    ...(task.hold?.kind === "operator" || waitingIds.has(task.id) ? { waiting: true } : {}),
  }));
}

export async function commandBoard(project: string): Promise<CommandBoard> {
  const key = canonicalProject(project);
  const all = (await loadTasksForListAsync()).filter(t => canonicalProject(t.project) === key);
  const lanes = (await loadPipelinesForListAsync()).filter(p => canonicalProject(p.project) === key);
  const tasks = commandBoardTasks(all, lanes, key, activeOrchestratorSeats(), boardSeatRefs());
  // Read the existing bounded liveness catalog. Degraded coverage is unknown, never a false zero.
  let agents: number | null = null;
  try {
    const live = await agentLivenessSnapshot({ project: key, liveOnly: true, limit: 200, answerBudgetMs: 800 }, productionLivenessSources());
    if (live.selection.cacheStatus !== "pending" && live.selection.cacheStatus !== "stale" && !live.selection.recoveryPending
      && !live.selection.recoveryTruncated && !live.selection.projected && !live.selection.unreadable
      && live.selection.matched === live.selection.selected && live.selection.budget === "complete") {
      agents = live.conversations.filter(r => canonicalProject(r.project) === key && livenessRecordIsLive(r)).length;
    }
  } catch { /* Counts of lanes and tasks remain usable without a live catalog. */ }
  return { tasks, runningLanes: lanes.filter(p => p.state === "running" || p.state === "provisioning").length,
    waitingDecisions: lanes.filter(p => p.state === "needs_decision" || p.state === "needs_review").length, agents };
}

/** Shared with create_task's API: one serialized store transaction, with authority
 * rechecked inside admission. A stable task id survives the bounded create-receipt
 * window and also deduplicates Bot API and relay deliveries of the same message. */
export function taskMessageKey(chat: string, messageId: number): string {
  return `telegram-task:${createHash("sha256").update(`${chat}:${messageId}`).digest("hex")}`;
}
export async function createCommandTask(destination: CommandDestination, draft: TaskDraft, key: string, authorized: () => boolean): Promise<string> {
  return waitForStateLock("telegram.task.create", () => mutateTasksFile(state => {
    if (!authorized()) throw new Error("Telegram command authority changed");
    const prior = state.tasks.find(task => task.id === key);
    if (prior) return { state: undefined, result: prior.text };
    const outcome = createTask(state.tasks, { project: destination.project, text: draft.title, details: draft.description,
      priority: draft.priority, placement: "unplaced", clientRequestId: key }, state.recentCreates,
    { id: () => key, explicit: true, statusActor: OPERATOR_PAUSE_RESUME_ACTOR });
    if (!outcome.ok) throw new Error(outcome.error);
    if (outcome.replay) return { state: undefined, result: outcome.task.text };
    // Use the existing persisted note contract; Telegram is not a transcript engine.
    const noted = patchTask(outcome.tasks, outcome.task.id, { note: "Created from Telegram" }, outcome.task.createdAt);
    if (!noted.ok) throw new Error(noted.error);
    return { state: { tasks: noted.tasks, recentCreates: outcome.recentCreates }, result: outcome.task.text };
  }), { waitMs: 5000, subject: key });
}

// The Bot API type intentionally models only the reply id. Read optional wire
// text here without changing the core connector's contract.
function repliedText(message: { reply_to_message?: { message_id: number } }): string | undefined {
  const reply = message.reply_to_message as { text?: unknown; caption?: unknown } | undefined;
  return typeof reply?.text === "string" ? reply.text : typeof reply?.caption === "string" ? reply.caption : undefined;
}

export const productionCommandRuntime: CommandRuntime = {
  destinations: commandDestinations, board: commandBoard, createTask: createCommandTask, deny: commandDenyList, locale: () => operatorLocale() ?? "en",
  react: (destination, messageId, authorized, service) => service.react({ chatId: destination.chat, messageId }, () => {
    if (!authorized()) throw new Error("Telegram command authority changed");
  }),
  screenshot: async (destination, titles, key, messageId, authorized, service, bot) => {
    const origin = viewerControlOrigin();
    const token = viewerControlToken(process.env, origin);
    const headers = { ...existingInternalServiceHeaders("mcp"), ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const expectedBot = process.env.LLV_TELEGRAM_REPORT_BOT;
    const sent = await sendMediaReport({ ...destination, reportId: key, reportClass: "status", sections: [], messageIds: [messageId],
      locale: operatorLocale() ?? "en", bot: bot ?? expectedBot }, {
      expectedBot, maySend: authorized,
      capture: input => captureReportBoard({ ...input, safeTitles: titles }, { origin, headers }),
      telegram_bot_send_media: input => service.sendMedia({ ...input, conversationId: null }, () => {
        if (!authorized()) throw new Error("Telegram command authority changed");
      }),
    });
    // The reason or code only; a skip names why no photo followed the text.
    if (sent.state !== "sent") console.error(`[telegram] ${translate(operatorLocale() ?? "en", "fork.telegram.commandMediaMissing")} (${sent.state === "failed" ? sent.code : sent.reason})`);
    return sent.state === "sent";
  },
};

function sameDestination(current: CommandDestination | null, expected: CommandDestination): boolean {
  return current?.project === expected.project && current.chat === expected.chat && current.topicId === expected.topicId;
}

interface BotCommandContext {
  service: Pick<TelegramBotService, "send" | "sendMedia" | "react">;
  store: TelegramBotStore;
  updates: readonly TgUpdate[];
  botId: string | null;
  operatorId?: () => string | null;
}
export async function interceptBotUpdates(context: BotCommandContext, runtime = productionCommandRuntime): Promise<readonly TgUpdate[]> {
  if (process.env.LLV_TELEGRAM_COMMANDS === "0") return context.updates;
  const { store, service } = context;
  const remaining: TgUpdate[] = [];
  for (const update of context.updates) {
    const command = parseCommand(update.message?.text ?? update.message?.caption);
    if (!command) { remaining.push(update); continue; }
    // Consume even refused commands, including commands sent as replies to bridge reports.
    const message = update.message!;
    const operatorId = context.operatorId ?? reportReplyOperatorId;
    const bot = store.bot()?.username ?? null;
    const current = () => mappedProject(runtime.destinations(chat => store.resolveChat(chat)?.chatId ?? null), String(message.chat.id), message.message_thread_id);
    let destination: CommandDestination | null = null;
    const authorized = () => process.env.LLV_TELEGRAM_COMMANDS !== "0" && verifiedCommandOwner(update, operatorId())
      && (!command.bot || command.bot === bot?.toLowerCase()) && !!destination && sameDestination(current(), destination)
      && workspaceDirectiveChatAllowed(store, destination.project, destination.chat);
    try {
      destination = current();
      if (!authorized() || !destination) continue;
      const key = `telegram-command:${createHash("sha256").update(`${context.botId}:${message.chat.id}:${message.message_id}`).digest("hex")}`;
      await answerCommand(command, destination, { locale: runtime.locale(), authorized, board: runtime.board, deny: runtime.deny,
        replyText: repliedText(message), html: true, limit: BOARD_MESSAGE_LIMIT,
        createTask: draft => runtime.createTask(destination!, draft, taskMessageKey(String(message.chat.id), message.message_id), authorized),
        // The photo goes through the bot that posted the text, the rule report
        // media follows; a reply that names no bot gets no photo.
        screenshot: async (d, titles, sentBy) => !!sentBy && runtime.screenshot(d, titles, key, message.message_id, authorized, service, sentBy),
        acknowledge: () => runtime.react(destination!, message.message_id, authorized, service),
        reply: async (text, format) => {
          const sent = await service.send({ conversationId: null, clientRequestId: key, chat: destination!.chat,
            topicId: destination!.topicId, replyToMessageId: message.message_id, text, format, silent: true }, () => {
            if (!authorized()) throw new Error("Telegram command authority changed");
          });
          return { sentBy: sent?.sentBy?.username ?? null };
        },
      });
    } catch { /* Intake remains consumed if a read or send fails. */ }
  }
  return remaining;
}

/** Runs after strict wire parsing and before account selection or any agent spawn. */
export async function answerRelayCommand(relay: PairedRelay, target: RelayTargetSettings, request: ExternalRelayRequest,
  runtime = productionCommandRuntime): Promise<ExternalRelayAnswer | null> {
  if (process.env.LLV_TELEGRAM_COMMANDS === "0") return null;
  const trigger = request.input.conversation.find(m => m.id === request.input.respond_to);
  const command = parseCommand(trigger?.text);
  if (!command) return null;
  const ignored: ExternalRelayAnswer = { action: "ignore", text: "", reply_to: null };
  const owner = ownerTierFor(target, request);
  const delivery = ownerDeliverySchema.safeParse(request.owner_delivery);
  if (!owner || relay.owner.namespace !== "telegram" || !delivery.success || !delivery.data.message_thread_id || delivery.data.chat_id >= 0
    || command.bot && command.bot !== process.env.LLV_TELEGRAM_REPORT_BOT?.replace(/^@/, "").toLowerCase()) return ignored;
  const current = () => mappedProject(runtime.destinations(recordedChat), String(delivery.data.chat_id), delivery.data.message_thread_id!);
  let destination: CommandDestination | null = null;
  const authorized = () => {
    // Authority reads must not initialize settings or prune pending pairings.
    const saved = JSON.parse(fs.readFileSync(externalRelayFile("relays"), "utf8")) as RelayStore;
    if (saved.v !== 1 || !Array.isArray(saved.relays)) return false;
    const latest = saved.relays.find(r => r.id === relay.id && r.credential === relay.credential && !r.paused
      && r.owner.namespace === relay.owner.namespace && r.owner.id === relay.owner.id);
    const selected = latest?.targets.find(t => t.id === target.id && t.enabled && t.answered_by === "install" && t.ownerTier);
    return process.env.LLV_TELEGRAM_COMMANDS !== "0" && !!selected && !!ownerTierFor(selected, request)
      && !!destination && sameDestination(current(), destination);
  };
  let answer: ExternalRelayAnswer = ignored;
  try {
    destination = current();
    if (!destination || !authorized()) return ignored;
    await answerCommand(command, destination, { locale: runtime.locale(), authorized, board: runtime.board, deny: runtime.deny,
      replyText: trigger?.reply_to ? request.input.conversation.find(m => m.id === trigger.reply_to)?.text : undefined,
      html: false, limit: Math.min(BOARD_MESSAGE_LIMIT, request.answer.max_chars),
      createTask: draft => runtime.createTask(destination!, draft, taskMessageKey(String(delivery.data.chat_id), delivery.data.reply_to_message_id), authorized),
      screenshot: (d, titles) => runtime.screenshot(d, titles, `relay-command:${relay.id}:${request.request_id}`, delivery.data.reply_to_message_id,
        authorized, telegramBotService(), null),
      acknowledge: () => runtime.react(destination!, delivery.data.reply_to_message_id, authorized, telegramBotService()),
      reply: async text => { answer = { action: "reply", text: [...text].slice(0, Math.min(BOARD_MESSAGE_LIMIT, request.answer.max_chars)).join(""), reply_to: owner.messageId }; },
    });
  } catch { /* Never hand a recognized command to an owner agent on failure. */ }
  // The relay delivers the answer only when it is returned: authority that
  // changed during the board capture withholds it.
  if (answer.action !== "reply") return answer;
  try { return authorized() ? answer : ignored; } catch { return ignored; }
}

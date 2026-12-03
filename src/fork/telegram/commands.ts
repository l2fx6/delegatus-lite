import { privateClasses, type PublicDenyList } from "@/lib/bridge/publicSafe";
import type { Locale } from "@/lib/i18n/core";
import type { TgUpdate } from "@/lib/telegram/bot/store";
import { boardMessage, type BoardMessageTask } from "./boardMessage";

export type Command = "task" | "tasks" | "status" | "board" | "help";
export interface ParsedCommand { command: Command; bot?: string; arguments: boolean; text?: string }
export function parseCommand(text: string | undefined): ParsedCommand | null {
  const match = text?.trimStart().match(/^\/(task|tasks|status|board|help)(?:@([a-z0-9_]{1,32}))?(?=\s|$)([\s\S]*)$/i);
  return match ? { command: match[1]!.toLowerCase() as Command, ...(match[2] ? { bot: match[2].toLowerCase() } : {}), arguments: !!match[3]?.trim(), ...(match[1]!.toLowerCase() === "task" ? { text: match[3] ?? "" } : {}) } : null;
}

export interface TaskDraft { title: string; description: string; priority?: "high" }
/** Flags belong to the title line; quoted text is data, never another command. */
export function parseTask(text: string, replyText?: string): TaskDraft | null {
  const split = splitTask(text, replyText);
  return split && split.valid && split.title.length <= TITLE_LIMIT ? split.draft : null;
}
export const TITLE_LIMIT = 200;
function splitTask(text: string, replyText?: string): { draft: TaskDraft; title: string; valid: boolean } | null {
  if (text.length > 4000) return null;
  const [first, ...rest] = text.trim().split(/\r?\n/);
  const high = /(?:^|\s)!high(?=\s|$)/.test(first!);
  const title = first!.replace(/(?:^|\s)!high(?=\s|$)/g, " ").trim();
  const description = [rest.join("\n").trim(), replyText?.trim()].filter(Boolean).join("\n\n");
  const valid = !!title && description.length <= 20000 && !/[\u0000-\u001f\u007f-\u009f]/.test(title);
  return { title, valid, draft: { title, description, ...(high ? { priority: "high" } : {}) } };
}
/** Title length when the title is the only reason the command is refused; otherwise null. */
export function titleOverflow(text: string, replyText?: string): number | null {
  const split = splitTask(text, replyText);
  return split && split.valid && split.title.length > TITLE_LIMIT ? split.title.length : null;
}

/** Same strict boundary as report replies, including forwarded and edited messages. */
export function verifiedCommandOwner(update: TgUpdate, operatorId: string | null): boolean {
  const m = update.message;
  return !!operatorId && !!m && !update.edited_message && !update.edited_channel_post && m.edit_date == null
    && m.from?.is_bot === false && Number.isSafeInteger(m.from.id) && m.from.id > 0 && String(m.from.id) === operatorId
    && !m.sender_chat && !Object.keys(m).some(key => key.startsWith("forward_")) && !m.is_automatic_forward
    && m.chat.type === "supergroup" && Number.isSafeInteger(m.chat.id) && m.chat.id < 0
    && m.is_topic_message === true && Number.isSafeInteger(m.message_thread_id) && m.message_thread_id! > 0
    && Number.isSafeInteger(m.message_id) && m.message_id > 0;
}

export interface CommandBoardTask {
  id: string;
  text: string;
  status: "inbox" | "assigned" | "blocked" | "done";
  key?: string;
  progress?: number;
  priority?: "high" | "low";
  /** Waits on the operator although its status is not blocked. */
  waiting?: boolean;
}
export interface CommandBoard {
  tasks: readonly CommandBoardTask[];
  runningLanes: number;
  waitingDecisions: number;
  agents: number | null;
}
export interface CommandDestination { project: string; projectName: string; topicId: number; chat: string }
export function mappedProject(destinations: readonly CommandDestination[], chatId: string, topicId: number | undefined): CommandDestination | null {
  const matches = destinations.filter(d => d.chat === chatId && d.topicId === topicId);
  const projects = new Set(matches.map(d => d.project));
  return projects.size === 1 ? matches[0]! : null;
}

const words = {
  en: { empty: "No open tasks.", hidden: "Private task", unavailable: "Project state is unavailable. Try again later.", status: "Project status", lanes: "Running lanes", decisions: "Waiting decisions", agents: "Live agents", unknown: "unavailable", created: "Created in Inbox", tooLong: (n: number, max: number) => `Title is too long: ${n} characters, the limit is ${max} (${n - max} over). Put a short title on the first line and the rest on the next lines.`, usage: "Usage: /task [!high] <title>\nNext lines or the replied message become the description. Title: 1–200 characters; command text: at most 4000; description: at most 20000.", help: "/task [!high] <title> — create in Inbox (next lines or reply: description)\n/tasks — open tasks\n/status — lanes, decisions, agents\n/board — tasks by state and board image\n/help — commands\nOther commands take no arguments." },
  uk: { empty: "Відкритих задач немає.", hidden: "Приватна задача", unavailable: "Стан проєкту недоступний. Спробуйте пізніше.", status: "Стан проєкту", lanes: "Активні лінії", decisions: "Очікують рішення", agents: "Активні агенти", unknown: "недоступно", created: "Створено у Вхідних", tooLong: (n: number, max: number) => `Назва задовга: ${n} символів, ліміт ${max} (на ${n - max} більше). Напишіть коротку назву в першому рядку, а решту з нового рядка.`, usage: "Вживання: /task [!high] <назва>\nНаступні рядки або повідомлення, на яке відповідаєте, стануть описом. Назва: 1–200 символів; текст команди: до 4000; опис: до 20000.", help: "/task [!high] <назва> — створити у Вхідних (наступні рядки або відповідь: опис)\n/tasks — відкриті задачі\n/status — лінії, рішення, агенти\n/board — задачі за станами і знімок дошки\n/help — команди\nІнші команди без аргументів." },
} as const;

export function safeTitle(text: string, locale: Locale, deny: PublicDenyList): string {
  // Inspect the complete title before truncation so a secret cannot straddle the limit.
  const title = text.split(/\r?\n/)[0]!.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return !title || privateClasses(title, deny).length || /@[\p{L}\p{N}_]+/u.test(title)
    ? words[locale].hidden : clip(title, 110);
}
function clip(text: string, limit: number): string {
  let out = "";
  for (const point of text) { if (out.length + point.length > limit - 1) return out + "…"; out += point; }
  return out;
}
/** The `/tasks` and `/board` text (docs/design/task-keys.md §6), or the
    empty answer. Titles pass the privacy filter before anything else. */
export function taskText(board: CommandBoard, projectName: string, locale: Locale, deny: PublicDenyList,
  options: { html: boolean; limit?: number }): string {
  const rows: BoardMessageTask[] = board.tasks.map(t => ({ id: t.id, title: safeTitle(t.text, locale, deny), status: t.status,
    ...(t.key ? { key: t.key } : {}), ...(t.progress !== undefined ? { progress: t.progress } : {}),
    ...(t.priority ? { priority: t.priority } : {}), ...(t.waiting ? { waiting: true } : {}) }));
  return boardMessage(rows, projectName, locale, options) ?? words[locale].empty;
}

export interface CommandPorts {
  locale: Locale;
  replyText?: string;
  createTask?(draft: TaskDraft): Promise<string>;
  authorized(): boolean;
  board(project: string): Promise<CommandBoard>;
  deny(): PublicDenyList;
  /** The connector sends HTML (the Bot API); the relay takes plain text. */
  html?: boolean;
  /** Visible characters the connector accepts in one answer. */
  limit?: number;
  /** `sentBy` names the bot that posted the text answer, when it said. */
  screenshot(destination: CommandDestination, safeTitles: readonly string[], sentBy: string | null): Promise<boolean>;
  /** Confirms a created task with a reaction on the command; false keeps the text. */
  acknowledge?(): Promise<boolean>;
  reply(text: string, format: "plain" | "html"): Promise<{ sentBy?: string | null } | void>;
}
/** Once admitted, failures remain connector replies and never become owner requests. */
export async function answerCommand(command: ParsedCommand, destination: CommandDestination, ports: CommandPorts): Promise<void> {
  const w = words[ports.locale];
  if (!ports.authorized()) return;
  let text: string;
  let format: "plain" | "html" = "plain";
  let bounded = false;
  let capture: readonly string[] | null = null;
  try {
    if (command.command === "task") {
      const draft = parseTask(command.text ?? "", ports.replyText);
      const over = draft ? null : titleOverflow(command.text ?? "", ports.replyText);
      if (!draft) text = over === null ? w.usage : w.tooLong(over, TITLE_LIMIT);
      else {
        if (!ports.createTask) throw new Error("Task creation unavailable");
        const title = await ports.createTask(draft);
        if (!ports.authorized()) return;
        if (ports.acknowledge && await ports.acknowledge().catch(() => false)) return;
        text = `${w.created}: ${safeTitle(title, ports.locale, ports.deny())}`;
      }
    }
    else if (command.command === "help" || command.arguments) text = w.help;
    else {
      const board = await ports.board(destination.project);
      if (!ports.authorized()) return;
      if (command.command === "status") text = `${w.status}\n${w.lanes}: ${board.runningLanes}\n${w.decisions}: ${board.waitingDecisions}\n${w.agents}: ${board.agents ?? w.unknown}`;
      else {
        const deny = ports.deny();
        const html = ports.html === true;
        text = taskText(board, destination.projectName, ports.locale, deny, { html, limit: ports.limit });
        if (text !== w.empty) { format = html ? "html" : "plain"; bounded = true; }
        // The capture keeps only these labels readable: titles as the filter
        // shows them, and the task keys the cards carry.
        if (command.command === "board") capture = board.tasks.filter(t => t.status !== "done").slice(0, 200)
          .flatMap(t => [safeTitle(t.text, ports.locale, deny), ...(t.key ? [t.key] : [])]);
      }
    }
  } catch { text = w.unavailable; format = "plain"; bounded = false; capture = null; }
  if (!ports.authorized()) return;
  // The board text is already bounded to the connector; other answers are short.
  const sent = await ports.reply(bounded ? text : clip(text, 2400), format);
  if (!capture) return;
  // Text first, then the photo replying to the command. A failed photo sends nothing more.
  try { await ports.screenshot(destination, capture, (sent && typeof sent === "object" && typeof sent.sentBy === "string") ? sent.sentBy : null); }
  catch { /* A browser or media failure leaves the text answer standing. */ }
}

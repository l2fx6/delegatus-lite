/**
 * The `/board` and `/tasks` answer (docs/design/task-keys.md §6): one message
 * of open tasks grouped by state, each line `KEY Title`, in-progress lines with
 * their percent. HTML for the Bot API, the same layout as plain text for the
 * relay. Pure: the command hook hands in rows already scoped to one project.
 */
import type { Locale } from "@/lib/i18n/core";

export interface BoardMessageTask {
  id: string;
  key?: string;
  /** Already privacy-checked and single-line (`safeTitle`). */
  title: string;
  status: "inbox" | "assigned" | "blocked" | "done";
  /** 0–100 when the task records progress. */
  progress?: number;
  priority?: "high" | "low";
  /** Waits on the operator: an operator hold or a lane that needs a decision. */
  waiting?: boolean;
}

export type BoardSection = "inbox" | "progress" | "waiting";
export const BOARD_SECTIONS: readonly BoardSection[] = ["inbox", "progress", "waiting"];

/** Telegram counts 4096 characters after entity parsing; this keeps a margin. */
export const BOARD_MESSAGE_LIMIT = 3800;
const TITLE_CHARS = 80;
const FIRST_CAP = 15;

export const boardWords = {
  en: { open: "open tasks", inbox: "Inbox", progress: "In Progress", waiting: "Waiting", none: "none", more: "more" },
  uk: { open: "відкриті задачі", inbox: "Вхідні", progress: "У роботі", waiting: "Очікують", none: "немає", more: "ще" },
} as const satisfies Record<Locale, Record<string, string>>;

/** The one section a task shows in, or null for a done task. The first match
    wins: waiting, then in progress, then inbox. */
export function boardSection(task: Pick<BoardMessageTask, "status" | "waiting">): BoardSection | null {
  if (task.status === "done") return null;
  if (task.status === "blocked" || task.waiting) return "waiting";
  return task.status === "assigned" ? "progress" : "inbox";
}

/** A stored title's first part: cut at a literal `\n`, clipped to 80 points. */
export function boardTitle(title: string): string {
  const cut = title.split(/\\n|[\r\n\u2028\u2029]/, 1)[0]!.trim();
  return clip(cut, TITLE_CHARS);
}

function clip(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let out = "";
  for (const point of text) {
    if (out.length + point.length > limit - 1) return out.trimEnd() + "…";
    out += point;
  }
  return out;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 } as const;
const keyNumber = (key: string | undefined) => key ? Number(key.slice(key.indexOf("-") + 1)) : Number.POSITIVE_INFINITY;

function ordered(tasks: readonly BoardMessageTask[]): BoardMessageTask[] {
  return [...tasks].sort((a, b) => PRIORITY_RANK[a.priority ?? "normal"] - PRIORITY_RANK[b.priority ?? "normal"]
    || keyNumber(a.key) - keyNumber(b.key) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One rendered line: what Telegram shows, and what is sent. */
type Line = { shown: string; sent: string };

function taskLine(task: BoardMessageTask, section: BoardSection, html: boolean): Line {
  const title = boardTitle(task.title);
  const percent = section === "progress" && task.progress !== undefined ? ` (${Math.round(task.progress)}%)` : "";
  const shown = `${task.key ? `${task.key} ` : ""}${title}${percent}`;
  if (!html) return { shown, sent: shown };
  return { shown, sent: `${task.key ? `<code>${task.key}</code> ` : ""}${escapeHtml(title)}${percent}` };
}

/**
 * The whole message, or null when no open task remains (the caller answers
 * "No open tasks."). Each section starts with at most 15 lines; the cap falls
 * until the shown text fits `limit`, and a cut section ends with `+N more`.
 */
export function boardMessage(tasks: readonly BoardMessageTask[], projectName: string, locale: Locale,
  options: { html: boolean; limit?: number }): string | null {
  const w = boardWords[locale];
  const limit = Math.min(BOARD_MESSAGE_LIMIT, options.limit ?? BOARD_MESSAGE_LIMIT);
  const grouped = new Map<BoardSection, BoardMessageTask[]>(BOARD_SECTIONS.map(section => [section, []]));
  for (const task of tasks) {
    const section = boardSection(task);
    if (section) grouped.get(section)!.push(task);
  }
  const total = [...grouped.values()].reduce((sum, list) => sum + list.length, 0);
  if (!total) return null;
  const bold = (text: string) => options.html ? `<b>${escapeHtml(text)}</b>` : text;
  const name = clip(projectName.replace(/[\r\n\u2028\u2029]/g, " "), TITLE_CHARS);
  const header: Line = { shown: `${name} · ${w.open}: ${total}`, sent: `${bold(name)} · ${w.open}: ${total}` };
  const lines = new Map(BOARD_SECTIONS.map(section => [section, ordered(grouped.get(section)!).map(task => taskLine(task, section, options.html))]));
  const render = (cap: number): Line => {
    const blocks: Line[][] = [[header]];
    for (const section of BOARD_SECTIONS) {
      const list = lines.get(section)!;
      const title = `${w[section]} · ${list.length}`;
      const block: Line[] = [{ shown: title, sent: options.html ? `<b>${title}</b>` : title }];
      if (!list.length) block.push({ shown: w.none, sent: w.none });
      block.push(...list.slice(0, cap));
      if (list.length > cap) block.push({ shown: `+${list.length - cap} ${w.more}`, sent: `+${list.length - cap} ${w.more}` });
      blocks.push(block);
    }
    const join = (pick: (line: Line) => string) => blocks.map(block => block.map(pick).join("\n")).join("\n\n");
    return { shown: join(line => line.shown), sent: join(line => line.sent) };
  };
  for (let cap = FIRST_CAP; cap > 0; cap--) {
    const message = render(cap);
    if (message.shown.length <= limit) return message.sent;
  }
  const empty = render(0);
  // Tiny relay budgets can be shorter than the three headers themselves.
  // A plain bounded count remains complete, including in the HTML transport.
  return empty.shown.length <= limit ? empty.sent : clip(`${total} ${w.open}`, Math.max(0, limit));
}

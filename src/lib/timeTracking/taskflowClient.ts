import { validTicketKey } from "./tickets";

/*
 * The ticket system's external REST API (docs/design/time-tracking.md §7):
 * `X-API-Key` authentication, JSON in and out. Only the calls time tracking
 * needs. The key is never logged or echoed; an error carries the status and a
 * fixed, key-free reason.
 */

export interface TicketInfo {
  key: string;
  title: string;
  status: string;
  done: boolean;
  projectSlug: string | null;
  sprint: { id: string; name: string; status: string | null } | null;
}

export class TaskflowError extends Error {
  constructor(readonly status: number | "unreachable", message: string) {
    super(message);
    this.name = "TaskflowError";
  }
}

export type FetchPort = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>;

export interface TaskflowClient {
  getTicket(key: string): Promise<TicketInfo | null>;
  listTickets(projectSlug: string): Promise<TicketInfo[]>;
  createTicket(input: { projectSlug: string; title: string; description: string; sprintId?: string }): Promise<string>;
  logTime(key: string, input: { minutes: number; description: string; date: string }): Promise<{ id: string | null; loggedAt: string | null }>;
}

/* An edge in front of the tracker refuses the default runtime agent. */
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function ticketInfoOf(value: unknown): TicketInfo | null {
  const r = record(value);
  if (!r || !validTicketKey(r.key)) return null;
  const sprint = record(r.sprint);
  const project = record(r.project);
  if (["title", "status"].some(field => r[field] !== undefined && typeof r[field] !== "string")
    || ["isDone", "archived"].some(field => r[field] !== undefined && typeof r[field] !== "boolean")
    || (r.projectSlug !== undefined && r.projectSlug !== null && (typeof r.projectSlug !== "string" || !r.projectSlug))
    || (r.project !== undefined && r.project !== null && (!project || (project.slug !== undefined && (typeof project.slug !== "string" || !project.slug))))
    || (r.sprint !== undefined && r.sprint !== null && (!sprint || typeof sprint.id !== "string" || !sprint.id
      || (sprint.name !== undefined && typeof sprint.name !== "string")
      || (sprint.status !== undefined && sprint.status !== null && typeof sprint.status !== "string")))) return null;
  const slug = typeof r.projectSlug === "string" ? r.projectSlug : typeof project?.slug === "string" ? project.slug : null;
  return {
    key: r.key,
    title: typeof r.title === "string" ? r.title : "",
    status: typeof r.status === "string" ? r.status : "",
    done: r.isDone === true || r.archived === true,
    projectSlug: slug,
    sprint: sprint && typeof sprint.id === "string" ? { id: sprint.id, name: String(sprint.name ?? ""), status: typeof sprint.status === "string" ? sprint.status : null } : null,
  };
}

/** A plain-text description as the tracker's rich-text document. */
export function richText(text: string): object {
  return { type: "doc", content: text.split(/\n{2,}/).filter(Boolean).map(paragraph => ({ type: "paragraph", content: [{ type: "text", text: paragraph }] })) };
}

export function taskflowClient(baseUrl: string, apiKey: string, fetchPort: FetchPort = (url, init) => fetch(url, init)): TaskflowClient {
  async function call(method: string, pathname: string, body?: unknown): Promise<unknown> {
    let response;
    try {
      response = await fetchPort(baseUrl + pathname, {
        method,
        headers: { "X-API-Key": apiKey, "User-Agent": USER_AGENT, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new TaskflowError("unreachable", "the ticket system did not answer");
    }
    const refused = response.status < 200 || response.status >= 300;
    let text: string;
    try { text = await response.text(); }
    catch { throw new TaskflowError(refused ? response.status : "unreachable", "the answer could not be read"); }
    if (refused) throw new TaskflowError(response.status, "the ticket system refused the request");
    try { return text ? JSON.parse(text) : {}; } catch { throw new TaskflowError(response.status, "the answer was not JSON"); }
  }

  return {
    async getTicket(key) {
      try {
        const info = ticketInfoOf(await call("GET", `/api/external/tasks/${encodeURIComponent(key)}`));
        if (!info || info.key !== key) throw new TaskflowError(200, "invalid ticket response");
        return info;
      }
      catch (error) { if (error instanceof TaskflowError && error.status === 404) return null; throw error; }
    },
    async listTickets(projectSlug) {
      const out: TicketInfo[] = [];
      const seen = new Set<string>();
      for (let page = 1; page <= 20; page += 1) {
        const answer = record(await call("GET", `/api/external/tasks?${new URLSearchParams({ projectSlug, pageSize: "100", page: String(page) })}`));
        if (!answer || !Array.isArray(answer.tasks) || !Number.isSafeInteger(answer.total) || (answer.total as number) < 0) {
          throw new TaskflowError(200, "invalid ticket list response");
        }
        const total = answer.total as number;
        for (const row of answer.tasks) {
          const info = ticketInfoOf(row);
          if (!info || typeof record(row)?.title !== "string" || seen.has(info.key)) throw new TaskflowError(200, "invalid ticket in list response");
          seen.add(info.key);
          out.push({ ...info, projectSlug: info.projectSlug ?? projectSlug });
        }
        if (out.length === total) return out;
        if (!answer.tasks.length || out.length > total) throw new TaskflowError(200, "incomplete ticket list response");
      }
      throw new TaskflowError(200, "ticket list exceeds pagination bound");
    },
    async createTicket(input) {
      const answer = record(await call("POST", "/api/external/tasks", {
        projectSlug: input.projectSlug, title: input.title, description: richText(input.description),
        typeName: "Task", priority: "MEDIUM", ...(input.sprintId ? { sprintId: input.sprintId } : {}),
      }));
      const key = answer?.key;
      if (!validTicketKey(key)) throw new TaskflowError(200, "the created ticket has no key");
      return key;
    },
    async logTime(key, input) {
      const answer = record(await call("POST", `/api/external/tasks/${encodeURIComponent(key)}/time-logs`, {
        duration: input.minutes, description: input.description,
        /* Noon UTC keeps the log on its date in every zone the team works in. */
        loggedAt: `${input.date}T12:00:00.000Z`,
      }));
      if (!answer || typeof answer.id !== "string" || !answer.id.trim()
        || (answer.loggedAt !== undefined && answer.loggedAt !== null && (typeof answer.loggedAt !== "string" || !Number.isFinite(Date.parse(answer.loggedAt))))) {
        throw new TaskflowError(200, "invalid time log response");
      }
      return { id: answer.id, loggedAt: typeof answer.loggedAt === "string" ? answer.loggedAt : null };
    },
  };
}

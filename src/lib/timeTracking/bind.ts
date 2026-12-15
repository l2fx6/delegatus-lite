import type { TaskBinding } from "./ledger";
import type { TicketInfo } from "./taskflowClient";
import { ticketCandidates } from "./tickets";

/*
 * Giving a board task its ticket (docs/design/time-tracking.md §5.3). Only a
 * task whose agent committed something is bound, so a question that never
 * touched a repository never reaches the ticket system. In order:
 *   1. a ticket the task's own text or details name;
 *   2. the open ticket of the project a small model judges to be the same work;
 *   3. the project's default ticket (the caller passes it);
 *   4. a new ticket titled after the task, when the operator allows it.
 * The binding is kept, so the task's later days go to the same ticket, and
 * the operator can replace it.
 */

export interface BindableTask {
  id: string;
  /** The board's short key, e.g. "DLG-12"; carried into a created ticket's description. */
  key?: string;
  text: string;
  details?: string;
  project: string;
}

export type TicketMatcher = (task: { title: string; text: string }, tickets: readonly { key: string; title: string }[]) => Promise<string | null>;

export interface BindPorts {
  exists: (key: string) => Promise<boolean>;
  /** Open tickets of the ticket-system project, or null when the project is unknown. */
  openTickets: () => Promise<TicketInfo[] | null>;
  match: TicketMatcher | null;
  /** Creates a ticket and answers its key; null when creation is off or the project is unknown. */
  create: ((title: string, description: string, sprintId: string | undefined) => Promise<string>) | null;
  defaultTicket: string | null;
  now: () => string;
}

export function taskTitle(text: string): string {
  return (text.split("\n").find(line => line.trim()) ?? "").trim().slice(0, 200);
}

/** The active sprint among a project's tickets, so a created ticket lands where the team is working. */
export function activeSprint(tickets: readonly TicketInfo[]): string | undefined {
  return tickets.find(ticket => ticket.sprint?.status === "ACTIVE")?.sprint?.id;
}

export async function bindTask(task: BindableTask, ports: BindPorts): Promise<TaskBinding | null> {
  const title = taskTitle(task.text);
  const base = { project: task.project, title, at: ports.now() };
  for (const key of ticketCandidates(`${task.text}\n${task.details ?? ""}`)) {
    if (await ports.exists(key)) return { ...base, ticket: key, source: "text" };
  }
  const tickets = await ports.openTickets().catch(() => null);
  if (tickets?.length && ports.match) {
    const open = tickets.filter(ticket => !ticket.done).map(ticket => ({ key: ticket.key, title: ticket.title }));
    const picked = open.length ? await ports.match({ title, text: task.text }, open).catch(() => null) : null;
    if (picked && open.some(ticket => ticket.key === picked)) return { ...base, ticket: picked, source: "matched" };
  }
  if (ports.defaultTicket) return null;
  if (ports.create && tickets) {
    const description = [task.text.trim(), task.key ? `Delegatus task ${task.key}. Created by time tracking.` : "Created by Delegatus time tracking."].join("\n\n");
    const key = await ports.create(title || "Untitled work", description, activeSprint(tickets));
    return { ...base, ticket: key, source: "created" };
  }
  return null;
}

/** The matcher's prompt and schema: one key from the list, or null. */
export function matchPrompt(task: { title: string; text: string }, tickets: readonly { key: string; title: string }[]): string {
  const list = tickets.slice(0, 200).map(ticket => `${ticket.key}: ${ticket.title.replace(/\s+/g, " ").slice(0, 160)}`).join("\n");
  return [
    "A developer's board task and the open tickets of the project's tracker.",
    "Answer with the key of the ticket this task's work belongs to. Answer null unless one ticket clearly describes the same work; a loosely related ticket is null.",
    "", "Task:", task.text.slice(0, 2000), "", "Tickets:", list,
  ].join("\n");
}

export const MATCH_SCHEMA = {
  type: "object",
  properties: { ticket: { type: ["string", "null"] } },
  required: ["ticket"],
  additionalProperties: false,
} as const;

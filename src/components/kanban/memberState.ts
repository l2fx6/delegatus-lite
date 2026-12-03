import { hostGoneWorkExpired, turnIsRunning, turnLeftOpen } from "@/components/turnDuration";
import { workingSince } from "@/components/workingSince";
import { attentionReason, reasonAsksOperator, stalledAttention, type ConversationReason } from "@/components/attention";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { activeCardMigration } from "@/lib/accounts/migration";
import type { TFunction } from "@/lib/i18n";
import { fileAgentActivity, type AgentActivity } from "@/lib/lifecycle/agentActivity";
import type { FileEntry } from "@/lib/types";

/*
 * The one state of one conversation, as the board's cards, readers and the
 * agent window name it. Precedence:
 *
 *     killed > waiting > stalled > limit > held > working > returned > done
 *
 * «waiting» is the only state that needs the operator
 * (docs/design/needs-attention.md §3); a stalled or rate-limited conversation
 * keeps its word, because its turn is still open and nothing is asked of
 * anyone. It is i18n-free: it answers with facts and numbers, and the
 * component turns them into the operator's words (`memberStateWord`).
 */

export type MemberStateKey =
  | "killed"
  | "waiting"
  | "stalled"
  | "limit"
  | "held"
  | "working"
  | "returned"
  | "done";

/** The trailing badge of a conversation that needs the operator: its reason. */
export type MemberBadge = "question" | "plan" | "decision" | "permission" | "delivery" | "launch" | "memory" | "ask";

export type MemberDot = "success" | "warning" | "danger" | "accent" | "neutral";

export interface MemberState {
  key: MemberStateKey;
  dot: MemberDot;
  badge: MemberBadge | null;
  /** Seconds behind the state phrase: waiting for, stalled for, working, age. */
  seconds: number | null;
  /** Messages queued behind a held delivery. */
  held: number;
  /** What a running agent is doing by its transcript, when the scan carries that fact. */
  activity?: AgentActivity["state"] | null;
  /** Epoch seconds the blocked account's window reopens, when the engine says. */
  resetAt: number | null;
  /** The account the wall belongs to, when the read names one. */
  account: string | null;
}

function waitingBadge(reason: ConversationReason): MemberBadge {
  switch (reason.kind) {
    case "decision": return "decision";
    case "plan": return "plan";
    case "question": return "question";
    case "permission": return "permission";
    case "delivery": return "delivery";
    case "launch": return "launch";
    case "memory": return "memory";
    case "ask": return "ask";
  }
  return "question";
}

function heldDeliveries(file: FileEntry): number {
  return activeCardMigration(file.migration, accountIdFromPath(file.path))?.heldDeliveries ?? 0;
}

/** The one state of one conversation. `now` is in epoch seconds, like every other clock the board reads. */
export function memberState(file: FileEntry, now: number = Date.now() / 1000): MemberState {
  const bits = (over: Partial<MemberState> & { key: MemberStateKey }): MemberState => ({
    dot: "neutral",
    badge: null,
    seconds: null,
    held: 0,
    activity: null,
    resetAt: null,
    account: null,
    ...over,
  });
  /* A host that died while its turn was open is the one killed row worth the
     danger dot; one stopped after its turn settled reads as finished. */
  if ((file.proc === "killed" || file.proc === "done" || hostGoneWorkExpired(file, now)) && turnLeftOpen(file)) return bits({ key: "killed", dot: "danger", seconds: Math.max(0, now - file.mtime) });
  /* A question outranks a quiet turn: a turn that asked something and went quiet waits on the answer. */
  const reason = attentionReason(file, now);
  if (reason && reasonAsksOperator(reason)) {
    return bits({ key: "waiting", dot: "warning", badge: waitingBadge(reason), seconds: Math.max(0, now - reason.since) });
  }
  if (stalledAttention(file, now)) {
    const idle = file.agentActivity ? fileAgentActivity(file, now * 1000) : null;
    return bits({ key: "stalled", dot: "danger", activity: idle?.state ?? null, seconds: idle ? (idle.idleForMs ?? 0) / 1000 : Math.max(0, now - file.mtime) });
  }
  if (file.rateLimit) {
    return bits({ key: "limit", dot: "warning", resetAt: file.rateLimit.resetAt ?? null, account: file.rateLimit.accountId ?? null, seconds: Math.max(0, now - file.mtime) });
  }
  const held = heldDeliveries(file);
  if (held > 0) return bits({ key: "held", dot: "warning", held });
  /* A dead host runs nothing, whatever freshness the transcript still carries. */
  if (file.proc !== "killed" && turnIsRunning(file)) {
    const since = workingSince(file);
    const activity = file.agentActivity && file.proc === "running" ? fileAgentActivity(file, now * 1000).state : null;
    return bits({ key: "working", dot: "success", activity, seconds: since === null ? null : Math.max(0, now - since / 1000) });
  }
  if (file.activity === "recent") return bits({ key: "returned", dot: "accent", seconds: Math.max(0, now - file.mtime) });
  return bits({ key: "done", dot: "neutral", seconds: Math.max(0, now - file.mtime) });
}

/** The word a state is named by on the reader header, the agent window and
    the card: the activity's own word for an agent whose activity the scan
    knows, the state key's word otherwise. A launch placeholder that settled
    reads the finished word. */
export function memberStateWord(t: TFunction, row: { key: string; activity?: MemberState["activity"]; settledLaunch?: boolean }): string {
  if (row.key === "done" && row.settledLaunch) return t("kanban.memberState.launchDone");
  if (row.activity === "idle") return t("cardStatus.idle");
  if (row.activity === "checking") return t("cardStatus.checking");
  return t(`kanban.memberState.${row.key as MemberStateKey}`);
}

/** What the agent is doing right now, in its own words: its plan step, else
    the goal it declared; null when it published neither. */
export function nowFragment(file: FileEntry): string | null {
  const current = file.plan?.current?.trim();
  if (current) return current;
  const objective = file.goal?.status === "active" ? file.goal.objective?.trim() : null;
  return objective ? objective : null;
}

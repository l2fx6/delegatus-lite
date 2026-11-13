import type { AgentDefinition, AgentLevel } from "./definition";
import { isAgentProjectKey } from "./key";

/**
 * Tool levels of an Agent's runs (docs/design/agents-entity.md §7.2) and the
 * engine tool list each level starts with.
 *
 * Three levels, widest first: Work in projects, Analyse, Answer only. A run's
 * level is fixed where nothing the run says can reach it:
 *
 * - an Ask run records its level in its durable `agent` membership at launch
 *   (`ask:<level>:…` slot), narrowed from the agent's level by the caller;
 * - a Chat run takes the agent's current level, with Work read as Analyse,
 *   because a chat has no project checkout to work in (§3.1, §7.2 "In Chat").
 *
 * At every engine start, a resume included, the run's level is narrowed once
 * more by the agent's CURRENT level, so lowering it in Settings reaches the
 * next start and nothing a run does can widen it.
 */

const ORDER: Record<AgentLevel, number> = { answer: 0, analyse: 1, work: 2 };

export const AGENT_LEVELS: readonly AgentLevel[] = ["answer", "analyse", "work"];

export function isAgentLevel(value: unknown): value is AgentLevel {
  return value === "work" || value === "analyse" || value === "answer";
}

/** The narrower of two levels. */
export function narrowestLevel(left: AgentLevel, right: AgentLevel): AgentLevel {
  return ORDER[left] <= ORDER[right] ? left : right;
}

/** A Chat run's level: the agent's level, with Work read as Analyse. */
export function chatLevel(definitionLevel: AgentLevel): AgentLevel {
  return narrowestLevel(definitionLevel, "analyse");
}

/**
 * The level an Ask runs at: the agent's level, narrowed by what the caller
 * asked for. A caller may narrow and never widen (§6.3, "Narrowing per ask"),
 * so a request wider than the agent's level answers the agent's level.
 */
export function askLevel(definitionLevel: AgentLevel, requested: AgentLevel | null | undefined): AgentLevel {
  return requested ? narrowestLevel(definitionLevel, requested) : definitionLevel;
}

export type AgentRunMode = "chat" | "ask";

export interface AgentRunMembership {
  agentId: string;
  mode: AgentRunMode;
  /** The level recorded at launch; null for a chat, whose level follows the definition. */
  launchLevel: AgentLevel | null;
  /** The ask's run id, read from its slot; null for a chat. */
  runId: string | null;
}

/** The membership slot of an Ask run: its level and run id, fixed at launch. */
export function askMembershipSlot(level: AgentLevel, runId: string): string {
  return `ask:${level}:${runId}`;
}

const ASK_SLOT = /^ask:(work|analyse|answer):([A-Za-z0-9_-]{1,64})$/;

/**
 * Which agent run a conversation is, from its durable memberships. Null for
 * every conversation that is not exactly one agent's run. An `ask` membership
 * whose slot does not name a level reads as Answer only, the narrowest, never
 * as something wider.
 */
export function agentRunFromMemberships(rows: readonly { kind: string; containerId: string; role: string; slot: string }[]): AgentRunMembership | null {
  const agentRows = rows.filter(row => row.kind === "agent" && isAgentProjectKey(row.containerId));
  if (agentRows.length === 0) return null;
  const ids = new Set(agentRows.map(row => row.containerId));
  if (ids.size !== 1) return null;
  const agentId = agentRows[0]!.containerId;
  const ask = agentRows.find(row => row.role === "ask");
  if (ask) {
    const matched = ASK_SLOT.exec(ask.slot);
    return { agentId, mode: "ask", launchLevel: matched ? matched[1] as AgentLevel : "answer", runId: matched ? matched[2]! : null };
  }
  return { agentId, mode: "chat", launchLevel: null, runId: null };
}

/** The level a run starts with now: its launch level (or chat level), narrowed by the agent's current one. */
export function effectiveRunLevel(run: Pick<AgentRunMembership, "mode" | "launchLevel">, definition: Pick<AgentDefinition, "level">): AgentLevel {
  const current = run.mode === "chat" ? chatLevel(definition.level) : definition.level;
  return run.launchLevel ? narrowestLevel(run.launchLevel, current) : current;
}

/** Claude's built-in read tools, and the deferred-tool loader the Delegatus MCP tools need. */
const CLAUDE_READ_TOOLS = ["Read", "Grep", "Glob", "ToolSearch"] as const;
/** The acting tools of Work and Analyse under `sandbox: full`: commands and file edits. */
const CLAUDE_FULL_ACTING_TOOLS = ["Bash", "Edit", "Write"] as const;
/** What a restricted run (Work or Analyse) keeps of them: Claude's
    `--restricted` confines only the file tools to the working directories, and
    a shell it is given is not confined (probed with claude 2.1.322: a Bash
    `touch` outside the working folder succeeded, and the engine's own Bash
    sandbox needs binaries this host lacks). The run edits with the file tools;
    a Work ask is committed by Delegatus at settle. */
const CLAUDE_RESTRICTED_ACTING_TOOLS = ["Edit", "Write"] as const;
/** Codex features an Answer-only run starts without (the relay profile's
    disables, docs/design/relay.md §B.6.1): no command execution and no other
    acting tool; the read-only sandbox refuses every file write. */
export const CODEX_ANSWER_DISABLED_FEATURES = ["shell_tool", "unified_exec", "view_image", "image_generation"] as const;

export interface AgentEngineAccess {
  level: AgentLevel;
  /** Claude: the exact built-in tool list (`--tools`). MCP tools are separate
      and fenced by the agent tool contract (src/lib/agents/toolPolicy.ts). */
  claudeTools?: string[];
  /** Codex: the sandbox the thread starts with; a permission profile is dropped. */
  codexSandbox?: "read-only";
  /** Codex: features started off. */
  codexDisabledFeatures?: string[];
}

/**
 * The engine tool list of one level (§7.2). Work and Analyse start with the
 * same built-in tools (read, commands, file edits) when the agent's sandbox is
 * `full`; what differs is where the run starts: a Work ask in its own worktree
 * of the asking project (§6.3), an Analyse run in its folder of the agent home.
 * Under the default `restricted` sandbox NO level gets a command tool on
 * Claude, because the restricted boundary does not confine one (§6.3): Work
 * and Analyse edit with the confined file tools, and `sandbox: full` is the
 * per-agent opt-in for commands. So narrowing or lowering a Work agent never
 * adds a tool its Work list lacks. A missing sandbox reads as `restricted`. A
 * chat never reaches Work (`chatLevel`).
 */
export function agentEngineAccess(level: AgentLevel, definition: Pick<AgentDefinition, "web">, sandbox?: "restricted" | "full" | null): AgentEngineAccess {
  const web = definition.web ? ["WebSearch"] : [];
  if (level === "answer") {
    return {
      level,
      claudeTools: [...CLAUDE_READ_TOOLS, ...web],
      codexSandbox: "read-only",
      codexDisabledFeatures: [...CODEX_ANSWER_DISABLED_FEATURES],
    };
  }
  const acting = sandbox === "full" ? CLAUDE_FULL_ACTING_TOOLS : CLAUDE_RESTRICTED_ACTING_TOOLS;
  return { level: level === "work" ? "work" : "analyse", claudeTools: [...CLAUDE_READ_TOOLS, ...acting, ...web] };
}

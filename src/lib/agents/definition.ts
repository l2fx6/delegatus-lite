import { effortScale } from "@/lib/agent/efforts";
import { defaultModelFor, validateLaunchModel } from "@/lib/agent/models";
import { ROLE_IDS, type RoleId } from "@/lib/roles/types";

/**
 * What an Agent is, as the operator defines it (docs/design/agents-entity.md
 * §3.2). Lane 1a stores the definition the record and Chat runs need; the
 * knowledge shelf (§4, lane 1c) keeps its sources in a collection of its own,
 * and derived history (runs, cost) is read from memberships, never stored here.
 */

export const AGENT_NAME_MAX = 40;
export const AGENT_DESCRIPTION_MAX = 200;
/** The same cap as a role scaffold (`src/lib/roles/store.ts` MAX_SCAFFOLD_LENGTH). */
export const AGENT_INSTRUCTIONS_MAX = 12_000;
export const AGENT_CONCURRENCY_MAX = 4;
/** The design system's categorical series tokens (`--mark-series-1…8`). */
export const AGENT_COLOURS = ["series-1", "series-2", "series-3", "series-4", "series-5", "series-6", "series-7", "series-8"] as const;

export type AgentEngine = "claude" | "codex";
export type AgentColour = typeof AGENT_COLOURS[number];
export type AgentLevel = "work" | "analyse" | "answer";
export type AgentAvatar = { kind: "monogram" } | { kind: "costume"; role: RoleId };

export interface AgentDefinition {
  name: string;
  description: string;
  avatar: AgentAvatar;
  colour: AgentColour;
  baseRole: RoleId | null;
  instructions: string;
  engine: AgentEngine;
  model: string;
  /** null: the engine's own default, as the New-conversation composer opens. */
  effort: string | null;
  /** "auto" selects normally, fenced by the agent key's allowed accounts. */
  account: string;
  level: AgentLevel;
  sandbox: "restricted" | "full";
  web: boolean;
  concurrency: number;
  /** Only "all" in the first release (§6.4). */
  scope: "all";
  askable: boolean;
  feeding: "anyone" | "only-me";
  memory: boolean;
}

export const AGENT_INSTRUCTIONS_TEMPLATE = [
  "You are {name}. Describe who you are, what you know and how you answer.",
  "",
  "Ground your answers in your knowledge shelf. When you rely on a source, name it and its date.",
].join("\n");

export type DefinitionResult<T> = { ok: true; value: T } | { ok: false; error: string };

const EDITABLE_FIELDS = [
  "name", "description", "avatar", "colour", "baseRole", "instructions", "engine", "model", "effort",
  "account", "level", "sandbox", "web", "concurrency", "scope", "askable", "feeding", "memory",
] as const satisfies readonly (keyof AgentDefinition)[];
const EDITABLE = new Set<string>(EDITABLE_FIELDS);

/** Folded form for the case-insensitive uniqueness of names. */
export function foldAgentName(name: string): string {
  return name.normalize("NFC").trim().toLocaleLowerCase("en");
}

function hasControlCharacters(value: string, allowNewlines: boolean): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (allowNewlines && (character === "\n" || character === "\t")) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function codePoints(value: string): number {
  return [...value].length;
}

/** A stable colour from the id, so a new agent's colour never depends on order. */
export function colourForId(id: string): AgentColour {
  let sum = 0;
  for (const character of id) sum = (sum * 31 + character.charCodeAt(0)) >>> 0;
  return AGENT_COLOURS[sum % AGENT_COLOURS.length]!;
}

/** The defaults of §3.2 for a new agent, before the operator's fields apply.
    `runtime` is the base role's runtime row when one is named, else the
    New-conversation defaults. */
export function defaultAgentDefinition(id: string, name: string, runtime: { engine: AgentEngine; model: string; effort: string | null } | null): AgentDefinition {
  const engine = runtime?.engine ?? "claude";
  return {
    name,
    description: "",
    avatar: { kind: "monogram" },
    colour: colourForId(id),
    baseRole: null,
    instructions: AGENT_INSTRUCTIONS_TEMPLATE.replace("{name}", name.trim() || "an agent"),
    engine,
    model: runtime?.model ?? defaultModelFor(engine),
    effort: runtime?.effort ?? null,
    account: "auto",
    level: "work",
    sandbox: "restricted",
    web: true,
    concurrency: 2,
    scope: "all",
    askable: true,
    feeding: "anyone",
    memory: true,
  };
}

/**
 * Apply an operator patch to a definition and validate the whole result. Every
 * field is checked on the merged value, not only the submitted ones, so a
 * changed engine re-validates the stored model and effort.
 */
export function applyAgentPatch(current: AgentDefinition, patch: unknown): DefinitionResult<AgentDefinition> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { ok: false, error: "agent fields must be an object" };
  const input = patch as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!EDITABLE.has(key)) return { ok: false, error: `unknown agent field: ${key}` };
  }
  const next: AgentDefinition = { ...current, avatar: { ...current.avatar } };

  if ("name" in input) {
    if (typeof input.name !== "string") return { ok: false, error: "name must be a string" };
    const name = input.name.normalize("NFC").trim();
    if (!name || codePoints(name) > AGENT_NAME_MAX) return { ok: false, error: `name must be 1–${AGENT_NAME_MAX} characters` };
    if (hasControlCharacters(name, false)) return { ok: false, error: "name must not contain control characters" };
    next.name = name;
  }
  if ("description" in input) {
    if (typeof input.description !== "string") return { ok: false, error: "description must be a string" };
    const description = input.description.trim();
    if (codePoints(description) > AGENT_DESCRIPTION_MAX) return { ok: false, error: `description must be at most ${AGENT_DESCRIPTION_MAX} characters` };
    if (hasControlCharacters(description, false)) return { ok: false, error: "description must be one line" };
    next.description = description;
  }
  if ("instructions" in input) {
    if (typeof input.instructions !== "string") return { ok: false, error: "instructions must be a string" };
    if (codePoints(input.instructions) > AGENT_INSTRUCTIONS_MAX) return { ok: false, error: `instructions must be at most ${AGENT_INSTRUCTIONS_MAX} characters` };
    if (hasControlCharacters(input.instructions, true)) return { ok: false, error: "instructions must not contain control characters" };
    next.instructions = input.instructions;
  }
  if ("baseRole" in input) {
    if (input.baseRole !== null && (typeof input.baseRole !== "string" || !(ROLE_IDS as readonly string[]).includes(input.baseRole))) {
      return { ok: false, error: `baseRole must be null or one of: ${ROLE_IDS.join(", ")}` };
    }
    next.baseRole = input.baseRole as RoleId | null;
  }
  if ("avatar" in input) {
    const avatar = input.avatar as Record<string, unknown> | null;
    if (avatar && typeof avatar === "object" && avatar.kind === "monogram") next.avatar = { kind: "monogram" };
    else if (avatar && typeof avatar === "object" && avatar.kind === "costume"
      && typeof avatar.role === "string" && (ROLE_IDS as readonly string[]).includes(avatar.role)) next.avatar = { kind: "costume", role: avatar.role as RoleId };
    else return { ok: false, error: "avatar must be { kind: \"monogram\" } or { kind: \"costume\", role }" };
  }
  if ("colour" in input) {
    if (typeof input.colour !== "string" || !(AGENT_COLOURS as readonly string[]).includes(input.colour)) {
      return { ok: false, error: `colour must be one of: ${AGENT_COLOURS.join(", ")}` };
    }
    next.colour = input.colour as AgentColour;
  }
  if ("engine" in input) {
    if (input.engine !== "claude" && input.engine !== "codex") return { ok: false, error: "engine must be claude or codex" };
    if (input.engine !== current.engine && !("model" in input)) next.model = defaultModelFor(input.engine);
    if (input.engine !== current.engine && !("effort" in input)) next.effort = null;
    next.engine = input.engine;
  }
  if ("model" in input) {
    if (typeof input.model !== "string") return { ok: false, error: "model must be a string" };
    next.model = input.model.trim();
  }
  const model = validateLaunchModel(next.engine, next.model);
  if ("error" in model) return { ok: false, error: model.error };
  next.model = model.model;
  if ("effort" in input) {
    if (input.effort !== null && typeof input.effort !== "string") return { ok: false, error: "effort must be a string or null" };
    next.effort = typeof input.effort === "string" && input.effort.trim() ? input.effort.trim() : null;
  }
  if (next.effort !== null) {
    const scale = effortScale(next.engine, next.model) ?? [];
    if (!scale.includes(next.effort)) return { ok: false, error: `effort for ${next.engine} must be one of: ${scale.join(", ")}` };
  }
  if ("account" in input) {
    if (typeof input.account !== "string" || !/^[A-Za-z0-9._:@+-]{1,128}$/.test(input.account.trim())) {
      return { ok: false, error: "account must be \"auto\" or an account id" };
    }
    next.account = input.account.trim();
  }
  if ("level" in input) {
    if (input.level !== "work" && input.level !== "analyse" && input.level !== "answer") return { ok: false, error: "level must be work, analyse or answer" };
    next.level = input.level;
  }
  if ("sandbox" in input) {
    if (input.sandbox !== "restricted" && input.sandbox !== "full") return { ok: false, error: "sandbox must be restricted or full" };
    next.sandbox = input.sandbox;
  }
  for (const flag of ["web", "askable", "memory"] as const) {
    if (!(flag in input)) continue;
    if (typeof input[flag] !== "boolean") return { ok: false, error: `${flag} must be a boolean` };
    next[flag] = input[flag] as boolean;
  }
  if ("concurrency" in input) {
    if (!Number.isInteger(input.concurrency) || (input.concurrency as number) < 1 || (input.concurrency as number) > AGENT_CONCURRENCY_MAX) {
      return { ok: false, error: `concurrency must be an integer from 1 to ${AGENT_CONCURRENCY_MAX}` };
    }
    next.concurrency = input.concurrency as number;
  }
  if ("scope" in input && input.scope !== "all") return { ok: false, error: "scope must be \"all\" in this release" };
  if ("feeding" in input) {
    if (input.feeding !== "anyone" && input.feeding !== "only-me") return { ok: false, error: "feeding must be anyone or only-me" };
    next.feeding = input.feeding;
  }
  return { ok: true, value: next };
}

/** Shape check of a stored definition. Deliberately not the edit validation:
    a model the catalogue later retires must not make a stored agent unreadable;
    the next edit or launch re-validates it. */
export function isAgentDefinition(value: unknown): value is AgentDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  const avatar = d.avatar as Record<string, unknown> | null;
  return EDITABLE_FIELDS.every(field => field in d)
    && typeof d.name === "string" && d.name.length > 0
    && typeof d.description === "string" && typeof d.instructions === "string"
    && !!avatar && typeof avatar === "object" && (avatar.kind === "monogram" || (avatar.kind === "costume" && typeof avatar.role === "string"))
    && typeof d.colour === "string" && (d.baseRole === null || typeof d.baseRole === "string")
    && (d.engine === "claude" || d.engine === "codex") && typeof d.model === "string"
    && (d.effort === null || typeof d.effort === "string") && typeof d.account === "string"
    && (d.level === "work" || d.level === "analyse" || d.level === "answer")
    && (d.sandbox === "restricted" || d.sandbox === "full")
    && typeof d.web === "boolean" && typeof d.askable === "boolean" && typeof d.memory === "boolean"
    && Number.isInteger(d.concurrency) && d.scope === "all" && (d.feeding === "anyone" || d.feeding === "only-me");
}

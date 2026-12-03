import { cleanTitle } from "@/components/utils";
import type { FrameRole } from "@/lib/roleFrames";

/**
 * Fork F17: better conversation display names.
 *
 * The upstream `readerNames` falls back to `file.title` which is the first
 * line of the agent prompt ("You are a Builder in plain mode…") or "Codex
 * session". This module provides a smarter fallback that prefers the task
 * card title combined with the conversation's role.
 */

const SCAFFOLD_PREFIXES = [
  "you are a ",
  "you are an ",
  "do the work in the pinned specification",
  "codex session",
  "implement the brief",
  "review the work",
  "fix the review findings",
];

/** True when the title looks like a role scaffold rather than a human name. */
export function isScaffoldTitle(title: string): boolean {
  const lower = title.toLowerCase().trimStart();
  return SCAFFOLD_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Capitalize the first letter. */
function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

const ROLE_LABELS: Partial<Record<FrameRole, string>> = {
  builder: "Builder",
  reviewer: "Reviewer",
  architect: "Architect",
  cleaner: "Cleaner",
  deployer: "Deployer",
  merger: "Merger",
  maintainer: "Maintainer",
  curator: "Curator",
  "visual-critic": "Visual critic",
  "issue-reporter": "Reporter",
  "prod-auditor": "Auditor",
  verifier: "Verifier",
  orchestrator: "Orchestrator",
};

export interface BetterTitleInput {
  /** The transcript-derived title (`file.title`). */
  fileTitle: string;
  /** The role the conversation's frame resolved to. */
  role: FrameRole;
  /** The task card title when the reader has an owner card. */
  cardTitle: string | null;
  /** True when file.autoTitle differs from file.title (user renamed). */
  userRenamed: boolean;
}

/**
 * Return an improved {name, card} pair for a conversation that is NOT a
 * pipeline stage and NOT the orchestrator seat. Pipeline stages already
 * have good names from `stageCardLabel`; seats say "Orchestrator".
 *
 * Priority:
 * 1. User's own rename → keep file.title as-is
 * 2. Card title + role label → "Builder · Personal fork"
 * 3. file.title when it is NOT a scaffold
 * 4. Role label alone
 */
export function betterTitle(input: BetterTitleInput): { name: string; card: string | null } {
  const { fileTitle, role, cardTitle, userRenamed } = input;
  const cleaned = cleanTitle(fileTitle ?? "", 90);
  const roleLabel = ROLE_LABELS[role] ?? cap(role);

  // 1. User renamed → trust it
  if (userRenamed && cleaned) {
    return { name: cleaned, card: cardTitle && cardTitle !== cleaned ? cardTitle : null };
  }

  // 2. Card title available → role · card
  if (cardTitle) {
    return { name: `${roleLabel} · ${cardTitle}`, card: null };
  }

  // 3. file.title is not a scaffold → use it
  if (cleaned && !isScaffoldTitle(cleaned)) {
    return { name: cleaned, card: null };
  }

  // 4. Role label alone
  return { name: roleLabel, card: null };
}

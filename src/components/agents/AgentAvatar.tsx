import { RoleAvatar } from "@/components/brand/RoleAvatar";
import type { AgentAvatar as AvatarSpec, AgentColour } from "@/lib/agents/definition";
import type { FrameRole } from "@/lib/roleFrames";

/** The letters a monogram shows: the first code point of the first two words,
    or the first two of a single word; "?" for an empty name. */
export function monogramOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length >= 2
    ? [[...words[0]!][0]!, [...words[1]!][0]!]
    : [...(words[0] ?? "")].slice(0, 2);
  return letters.length ? letters.join("").toLocaleUpperCase() : "?";
}

/**
 * An agent's picture: its role costume, or a monogram on a tinted disc. A
 * filled series colour fails 4.5:1 for both white and dark ink, so the disc is
 * a 24 % tint of the series colour with a ring in the full colour, and the
 * letters stay primary ink in both themes. Decorative: the name sits beside it.
 */
export function AgentAvatar({ name, avatar, colour, size }: { name: string; avatar: AvatarSpec; colour: AgentColour; size: 20 | 24 | 28 | 40 }) {
  if (avatar.kind === "costume") {
    return <RoleAvatar role={avatar.role as FrameRole} size={size} className="rounded-full" />;
  }
  const token = `var(--mark-${colour})`;
  return (
    <span
      aria-hidden
      data-agent-avatar={colour}
      className="inline-flex shrink-0 select-none items-center justify-center rounded-full font-bold leading-none text-primary"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.4),
        background: `color-mix(in srgb, ${token} 24%, var(--color-card))`,
        boxShadow: `inset 0 0 0 1.5px ${token}`,
      }}
    >
      {monogramOf(name)}
    </span>
  );
}

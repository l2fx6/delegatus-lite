/* The address of a task or a pipeline (audit F14): `#task=<id>` and
   `#pipeline=<id>`. The phone already speaks both through its navigation store
   (src/components/mobile/mobileNav.ts); this is the desktop's reading of the
   same two fragments, so one link opens on either device. */

export type EntityKind = "task" | "pipeline";
export interface EntityRef { kind: EntityKind; id: string }

/** An id is a short token, never content: anything longer is not an address. */
const MAX_ID_LENGTH = 256;

export function parseEntityFragment(hash: string): EntityRef | null {
  const match = /^#(task|pipeline)=(.+)$/.exec(hash);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  id = id.trim();
  if (!id || id.length > MAX_ID_LENGTH) return null;
  return { kind: match[1] as EntityKind, id };
}

/** The fragment the phone writes for the same screen (`mobileNav` encodes the id the same way). */
export function entityFragment(ref: EntityRef): string {
  return `#${ref.kind}=${encodeURIComponent(ref.id)}`;
}

export function entityLink(ref: EntityRef, where: { origin: string; pathname: string }): string {
  return `${where.origin}${where.pathname}${entityFragment(ref)}`;
}

/** The board key a card answers to: the key the focus handoff places by. */
export function entityBoardKey(ref: EntityRef): string {
  return ref.kind === "task" ? `task::${ref.id}` : `group::pipeline::${ref.id}`;
}

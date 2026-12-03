import type { KanbanMenuItem } from "@/components/kanban/kanbanMenus";
import type { TFunction } from "@/lib/i18n/core";

import { entityLink, type EntityRef } from "./entityFragment";

/* «Copy link» in a card's ⋯ (audit F14): the address `EntityFragmentHost` and
   the phone both open. */

export interface LinkItemDeps {
  t: TFunction;
  show: (text: string, undo?: undefined, options?: { error?: boolean }) => unknown;
  where?: { origin: string; pathname: string };
  clipboard?: Pick<Clipboard, "writeText"> | null;
}

export function copyLinkItem(ref: EntityRef, deps: LinkItemDeps): KanbanMenuItem {
  const { t, show } = deps;
  return {
    type: "item",
    id: "copyEntityLink",
    label: t(ref.kind === "task" ? "fork.addresses.copyTaskLink" : "fork.addresses.copyPipelineLink"),
    onSelect: () => {
      const where = deps.where ?? { origin: location.origin, pathname: location.pathname };
      const clipboard = deps.clipboard === undefined ? navigator.clipboard : deps.clipboard;
      const failed = () => show(t("fork.addresses.linkNotCopied"), undefined, { error: true });
      if (!clipboard) { failed(); return; }
      void clipboard.writeText(entityLink(ref, where)).then(() => show(t("fork.addresses.linkCopied")), failed);
    },
  };
}

import { Archive, ArchiveRestore, Copy, Crown, Trash2 } from "@/components/icons";
import { Eraser } from "lucide-react";

import type { TFunction } from "@/lib/i18n";

import type { AgentMenuItem } from "./AgentMenu";
import type { AgentTarget } from "./agentActions";

type Translate = TFunction;

const ICON = "h-3.5 w-3.5";

/** The one list of what can be done to an agent, for the rail row, the page's
    ⋯ and the phone's action sheet: an active agent can be pinned, duplicated
    and archived; an archived one restored or deleted permanently. */
export function agentMenuItems(t: Translate, input: {
  agent: AgentTarget;
  crowned: boolean;
  onToggleCrown?: (id: string, crowned: boolean) => void;
  onDuplicate: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  /** Only the page offers it, and only while the agent has a main chat. */
  onStartFresh?: () => void;
}): AgentMenuItem[] {
  const { agent } = input;
  if (agent.state === "archived") {
    return [
      { id: "restore", label: t("agent.restore"), icon: <ArchiveRestore className={ICON} />, act: input.onRestore },
      { id: "delete", label: t("agent.deletePermanently"), icon: <Trash2 className={ICON} />, danger: true, act: input.onDelete },
    ];
  }
  const items: AgentMenuItem[] = [];
  if (input.onToggleCrown) {
    items.push({
      id: "crown",
      label: input.crowned ? t("rail.uncrown") : t("rail.crown"),
      icon: <Crown className={`${ICON} ${input.crowned ? "fill-crown text-crown" : ""}`} />,
      act: () => input.onToggleCrown!(agent.id, !input.crowned),
    });
  }
  items.push({ id: "duplicate", label: t("agent.duplicate"), icon: <Copy className={ICON} />, act: input.onDuplicate });
  if (input.onStartFresh) items.push({ id: "fresh", label: t("agent.startFresh"), icon: <Eraser className={ICON} />, act: input.onStartFresh });
  items.push({ id: "archive", label: t("agent.archive"), icon: <Archive className={ICON} />, act: input.onArchive });
  return items;
}

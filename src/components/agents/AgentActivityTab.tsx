"use client";

import { ChevronRight } from "lucide-react";
import { useMemo } from "react";

import { attentionId } from "@/components/attention";
import { isChildConversation, isConversation, projectKey } from "@/components/projectModel";
import { fmtAge } from "@/components/utils";
import { isLaunchPlaceholder } from "@/lib/accounts/identity";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { FOCUS } from "../railParts";

/** The root conversations of one agent key, newest first, one row per conversation. */
export function agentRuns(files: readonly FileEntry[], agentId: string): FileEntry[] {
  const materialized = new Set(files.filter((file) => file.conversationId && !isLaunchPlaceholder(file)).map((file) => file.conversationId));
  return files
    .filter((file) => projectKey(file) === agentId && isConversation(file) && !isChildConversation(file))
    .filter((file) => !(isLaunchPlaceholder(file) && file.conversationId && materialized.has(file.conversationId)))
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * The Activity tab (docs/design/agents-entity.md §9.2): the agent's runs, read
 * from the files list, with the earlier chats the record names that the list
 * no longer holds as a link. A row opens its chat in the Chat tab.
 */
export function AgentActivityTab({ agentId, files, now, mainConversationId, previousConversationIds, onOpen }: {
  agentId: string;
  files: readonly FileEntry[];
  now: number;
  mainConversationId: string | null;
  previousConversationIds: readonly string[];
  /** `null` is the main chat. */
  onOpen: (conversationId: string | null) => void;
}) {
  const { t } = useLocale();
  const runs = useMemo(() => agentRuns(files, agentId), [files, agentId]);
  const listed = useMemo(() => new Set(runs.map((file) => file.conversationId).filter(Boolean)), [runs]);
  const missing = previousConversationIds.filter((id) => !listed.has(id));
  if (!runs.length && !missing.length) {
    return <p data-agent-activity-empty="" className="px-6 py-10 text-center text-ui text-secondary">{t("agent.activity.empty")}</p>;
  }
  const status = (file: FileEntry) => (attentionId(file, now) !== null ? t("agent.activity.waiting") : file.proc === "running" || file.activity === "live" ? t("agent.activity.working") : t("agent.activity.idle"));
  return (
    <ul data-agent-activity="" className="mx-auto flex w-full max-w-[720px] flex-col px-2 py-2">
      {runs.map((file) => {
        const current = Boolean(mainConversationId) && file.conversationId === mainConversationId;
        return (
          <li key={file.path}>
            <button
              type="button"
              data-agent-run={file.conversationId ?? file.path}
              onClick={() => onOpen(current ? null : file.conversationId ?? file.path)}
              className={`flex min-h-11 w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left hover:bg-canvas ${FOCUS}`}
            >
              <span className="w-[72px] shrink-0 text-caption tabular-nums text-muted">{fmtAge(file.mtime)}</span>
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-ui font-semibold text-primary">{t("agent.activity.chat")}</span>
                {current ? <span data-agent-run-current="" className="rounded-full border border-border px-1.5 text-caption font-semibold text-secondary">{t("agent.activity.current")}</span> : null}
              </span>
              <span className="shrink-0 text-caption text-secondary">{status(file)}</span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            </button>
          </li>
        );
      })}
      {missing.map((id) => (
        <li key={id}>
          <a data-agent-run-earlier={id} href={`#c=${encodeURIComponent(id)}`} className={`flex min-h-11 w-full items-center gap-3 rounded-[10px] px-3 py-2 hover:bg-canvas ${FOCUS}`}>
            <span className="min-w-0 flex-1 text-ui font-semibold text-primary">{t("agent.activity.earlierChat")}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </a>
        </li>
      ))}
    </ul>
  );
}

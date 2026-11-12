"use client";

import { useRef, useState } from "react";

import { BranchPane } from "@/components/BranchPane";
import { ComposerBar } from "@/components/ComposerBar";
import { useComposer, useKeyboardInset } from "@/hooks/useComposer";
import { useIsMobile } from "@/hooks/useIsMobile";
import { currentConversationFile } from "@/lib/accounts/identity";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { FOCUS } from "../railParts";
import { agentErrorText, mintClientId, startAgentChatCall, type AgentView } from "./agentsClient";

const NO_TASKS: FileEntry[] = [];

/**
 * The Chat tab (docs/design/agents-entity.md §9.2). The first message starts
 * the agent's main chat through `/api/agents/<id>/chat`; from then on the
 * ordinary conversation surface carries it. States: C1 no chat yet, C2
 * starting, C3 the main chat, C4 an earlier chat, C5 Start fresh, C6 archived.
 */
export function AgentChatTab({ agent, files, filesLoaded, earlierId, fresh, onBackToCurrent, onFreshDone, onAgentChanged, onRefetch, onRestore }: {
  agent: AgentView;
  files: readonly FileEntry[];
  /** The first files answer arrived, so a missing main chat is really missing. */
  filesLoaded: boolean;
  /** An earlier chat the operator opened from Activity or a `#c=` link. */
  earlierId: string | null;
  /** Start fresh: the next message begins a new main chat. */
  fresh: boolean;
  onBackToCurrent: () => void;
  onFreshDone: () => void;
  onAgentChanged: (agent: AgentView) => void;
  onRefetch: () => Promise<void>;
  onRestore: () => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const inset = useKeyboardInset();
  const name = agent.definition.name;
  const archived = agent.state === "archived";
  /* The conversation the first message started, until its file is in the list. */
  const [pending, setPending] = useState<{ text: string; conversationId: string } | null>(null);
  const [error, setError] = useState<{ text: string; retry: boolean } | null>(null);
  /* A refused first message stays in the box beside the chat it lost to. */
  const [kept, setKept] = useState(false);
  /* One attempt id per send: a retry of a failed start is the same start. */
  const attempt = useRef<{ id: string; prompt: string; fresh: boolean } | null>(null);

  const send = async (override?: string) => {
    const prompt = (override ?? composer.textRef.current).trim();
    if (!prompt || composer.busy || pending) return;
    if (!attempt.current || attempt.current.prompt !== prompt || attempt.current.fresh !== fresh) {
      attempt.current = { id: mintClientId("chat"), prompt, fresh };
    }
    composer.setBusy(true);
    setError(null);
    const answer = await startAgentChatCall(agent.id, { clientAttemptId: attempt.current.id, prompt, ...(fresh ? { fresh: true } : {}) });
    composer.setBusy(false);
    if (answer.ok) {
      attempt.current = null;
      composer.setText("");
      setPending({ text: prompt, conversationId: answer.body.conversationId });
      onAgentChanged(answer.body.agent);
      if (fresh) onFreshDone();
      requestFilesRefresh();
      return;
    }
    if (answer.code === "agent_chat_exists") {
      /* The agent already has a chat: show it, and keep what was typed. */
      setError({ text: agentErrorText(t, answer.code, answer.error, name), retry: false });
      setKept(true);
      await onRefetch();
      return;
    }
    if (answer.code === "agent_archived") {
      setError({ text: agentErrorText(t, answer.code, answer.error, name), retry: false });
      await onRefetch();
      return;
    }
    setError({ text: t("agent.error.chatFailed", { detail: answer.error }), retry: true });
  };
  const mainId = agent.mainConversationId;
  const main = mainId ? currentConversationFile(files, mainId) : null;
  /* C2 ends when the started conversation shows up in the list. */
  const pendingFile = pending ? currentConversationFile(files, pending.conversationId) : null;
  const starting = pending !== null && !pendingFile;
  const composer = useComposer({
    initialText: () => "",
    persistText: () => {},
    submit: (override) => send(override),
    disabled: pending !== null,
  });

  /* The lock ends with the start: once the started conversation is listed, or
     when Start fresh begins a new one, the next message is free to go. */
  if (pending && (pendingFile || fresh)) setPending(null);

  const composerBox = (placeholder: string, blocked?: string) => (
    <form
      data-agent-composer=""
      className="flex min-w-0 shrink-0 flex-col gap-1.5 px-3 pb-3 pt-1"
      aria-label={placeholder}
      onSubmit={(event) => { event.preventDefault(); void send(); }}
    >
      {error ? (
        <div role="alert" data-agent-chat-error="" className="flex items-center gap-2 rounded-control bg-danger-soft px-2 py-1 text-caption text-danger">
          <span className="min-w-0 flex-1 break-words">{error.text}</span>
          {error.retry ? <button type="button" data-agent-chat-retry="" onClick={() => void send()} className={`shrink-0 rounded-control border border-danger/30 bg-card px-2 py-1 font-semibold max-sm:min-h-11 ${FOCUS}`}>{t("agent.retry")}</button> : null}
        </div>
      ) : null}
      <ComposerBar
        composer={composer}
        placeholder={placeholder}
        textareaAriaLabel={placeholder}
        imageAriaLabel={t("draft.addImages")}
        sendLabelIdle={t("composer.sendToAgent")}
        sendIdleClassName="border-accent bg-accent hover:opacity-90"
        showImage={false}
        sendDisabledReason={blocked}
        leftSlot={null}
      />
    </form>
  );

  const body = (() => {
    if (archived) {
      return (
        <>
          {main ? <div className="flex min-h-0 flex-1 p-2 max-sm:p-0"><BranchPane file={main} tasks={NO_TASKS} isRoot readOnly /></div> : <div className="flex-1" />}
          <div data-agent-chat-archived="" className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-2 text-ui text-secondary">
            <span className="min-w-0 flex-1 break-words">{t("agent.chat.archived", { name })}</span>
            <button type="button" data-agent-restore="" onClick={onRestore} className={`shrink-0 rounded-control border border-border bg-card px-3 py-1.5 text-ui font-semibold hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.restore")}</button>
          </div>
        </>
      );
    }
    if (earlierId) {
      const earlier = currentConversationFile(files, earlierId);
      return (
        <>
          <div data-agent-chat-earlier="" className="flex shrink-0 items-center gap-3 border-b border-border px-3 py-2 text-ui text-secondary">
            <span className="min-w-0 flex-1 font-semibold">{t("agent.chat.earlier")}</span>
            <button type="button" data-agent-chat-back="" onClick={onBackToCurrent} className={`shrink-0 rounded-control px-2 py-1 font-semibold text-accent hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.chat.backToCurrent")}</button>
          </div>
          {earlier
            ? <div className="flex min-h-0 flex-1 p-2 max-sm:p-0"><BranchPane file={earlier} tasks={NO_TASKS} isRoot readOnly /></div>
            : <p className="px-3 py-4 text-ui text-muted">{t("agent.chat.notInList")}{" "}<a className="font-semibold text-accent" href={`#c=${encodeURIComponent(earlierId)}`}>{t("agent.chat.open")}</a></p>}
        </>
      );
    }
    if (fresh) {
      return (
        <>
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p data-agent-chat-fresh="" className="max-w-[420px] text-ui text-secondary">{t("agent.chat.freshNotice")}</p>
            <button type="button" data-agent-fresh-cancel="" onClick={onFreshDone} className={`rounded-control px-3 py-1.5 text-ui font-semibold text-muted hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("common.cancel")}</button>
          </div>
          {composerBox(t("agent.chat.placeholder", { name }))}
        </>
      );
    }
    if (starting) {
      return (
        <>
          <div data-agent-chat-starting="" className="flex min-h-0 flex-1 flex-col justify-end gap-2 overflow-y-auto px-3 py-3">
            <div className="ml-auto max-w-[85%] whitespace-pre-wrap break-words rounded-[12px] bg-sunken px-3 py-2 text-body text-primary">{pending!.text}</div>
            <div className="ml-auto text-caption text-muted">{t("agent.chat.starting")}</div>
          </div>
          {composerBox(t("agent.chat.placeholder", { name }))}
        </>
      );
    }
    const shown = main ?? pendingFile;
    if (shown) {
      return (
        <>
          <div className="flex min-h-0 flex-1 p-2 max-sm:p-0"><BranchPane file={shown} tasks={NO_TASKS} isRoot /></div>
          {kept ? composerBox(t("agent.chat.placeholder", { name }), error?.text ?? t("agent.error.chatExists")) : null}
        </>
      );
    }
    if (mainId && filesLoaded) {
      return (
        <>
          <p data-agent-chat-not-in-list="" className="min-h-0 flex-1 px-3 py-4 text-ui text-muted">
            {t("agent.chat.notInList")}{" "}
            <a className="font-semibold text-accent" href={`#c=${encodeURIComponent(mainId)}`}>{t("agent.chat.open")}</a>
          </p>
          {kept ? composerBox(t("agent.chat.placeholder", { name }), error?.text ?? t("agent.error.chatExists")) : null}
        </>
      );
    }
    return (
      <>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center">
          <p data-agent-chat-empty="" className="max-w-[420px] break-words text-ui text-secondary">{t("agent.chat.empty", { name })}</p>
        </div>
        {composerBox(t("agent.chat.placeholder", { name }))}
      </>
    );
  })();

  return (
    <div
      data-agent-chat=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      style={isMobile && inset > 0 ? { paddingBottom: inset } : undefined}
    >
      {body}
    </div>
  );
}

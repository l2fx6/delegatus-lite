"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { FOCUS } from "@/components/railParts";
import { useLocale } from "@/lib/i18n";

import { agentErrorText, deleteAgentCall, fetchAgent, refreshAgents } from "./agentsClient";

/** The server's own fold for the typed name: trimmed and lower-cased. */
const fold = (value: string) => value.normalize("NFC").trim().toLocaleLowerCase("en");

/**
 * Delete permanently, confirmed by typing the agent's name. Offered only on an
 * archived agent (the store refuses an active one). A modal: everything behind
 * it is inert, Tab stays inside, Escape and Cancel close it.
 */
export function AgentDeleteDialog({ agent, onDone, onDeleted }: {
  agent: { id: string; name: string; revision: number };
  onDone: () => void;
  onDeleted: (id: string) => void;
}) {
  const { t } = useLocale();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(agent.revision);
  const outer = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useModalLayer({ containerRef: dialog, onClose: () => { if (!busy) onDone(); }, manageFocus: false });
  useEffect(() => {
    const held = [...document.body.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child !== outer.current && !child.hasAttribute("inert"));
    for (const child of held) child.setAttribute("inert", "");
    input.current?.focus();
    return () => { for (const child of held) child.removeAttribute("inert"); };
  }, []);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);
  const matches = fold(typed) === fold(agent.name);
  const submit = async () => {
    if (busy || !matches) return;
    setBusy(true);
    setError(null);
    const answer = await deleteAgentCall(agent.id, revision, typed);
    if (answer.ok) { setBusy(false); onDeleted(agent.id); return; }
    if (answer.code === "agent_revision_conflict" || answer.code === "agent_not_archived") {
      /* Read the record again so the next press carries what is true now. */
      const current = await fetchAgent(agent.id);
      if (current.ok) setRevision(current.body.agent.revision);
      void refreshAgents();
    }
    setBusy(false);
    setError(agentErrorText(t, answer.code, answer.error, agent.name));
  };
  if (typeof document === "undefined") return null;
  return createPortal(
    <div ref={outer} className={`fixed inset-0 ${Z.modal} flex items-start justify-center bg-black/40 px-4 pt-[14vh] max-sm:pt-[8vh]`} role="presentation" onPointerDown={(event) => { if (event.target === event.currentTarget && !busy) onDone(); }}>
      <form
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-delete-title"
        tabIndex={-1}
        data-agent-delete=""
        className="flex w-[400px] max-w-full flex-col gap-2.5 rounded-[12px] border border-border bg-card p-4 shadow-2 outline-none"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        <h2 id="agent-delete-title" className="break-words text-[14px] font-bold text-primary">{t("agent.delete.title", { name: agent.name })}</h2>
        <p className="text-[12px] leading-[17px] text-secondary">{t("agent.delete.body")}</p>
        <label className="flex flex-col gap-1">
          <span className="break-words text-[11px] font-bold text-muted">{t("agent.delete.typeName", { name: agent.name })}</span>
          <input
            ref={input}
            data-agent-delete-input=""
            autoComplete="off"
            disabled={busy}
            value={typed}
            aria-invalid={error ? true : undefined}
            onChange={(event) => { setTyped(event.target.value); setError(null); }}
            className={`w-full rounded-[9px] border border-border bg-canvas px-2.5 py-1.5 text-[13px] outline-none max-sm:min-h-11 max-sm:text-[16px] ${FOCUS}`}
          />
        </label>
        {error ? <p role="alert" data-agent-delete-error="" className="text-[11px] font-semibold text-danger">{error}</p> : null}
        <div className="flex justify-end gap-1.5 pt-1">
          <button type="button" data-agent-delete-cancel="" disabled={busy} onClick={onDone} className={`rounded-[9px] px-2.5 py-1.5 text-[12px] font-semibold text-muted hover:bg-canvas disabled:opacity-60 max-sm:min-h-11 ${FOCUS}`}>{t("common.cancel")}</button>
          <button type="submit" data-agent-delete-confirm="" disabled={busy || !matches} className={`rounded-[9px] border border-danger/50 bg-card px-3 py-1.5 text-[12px] font-semibold text-danger hover:bg-danger-soft disabled:opacity-45 max-sm:min-h-11 ${FOCUS}`}>{busy ? t("agent.deleting") : t("agent.deletePermanently")}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

"use client";

import { Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ChevronRight, Crown, MoreHorizontal } from "@/components/icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { FOCUS, HEADER_SQUARE, MarkColumns, SectionLabel, SLOT_AGE, shortAge } from "../railParts";
import { OVERVIEW, type ProjectSummary } from "../projectModel";
import { AgentAvatar } from "./AgentAvatar";
import { AgentDeleteDialog } from "./AgentDeleteDialog";
import { AgentMenu } from "./AgentMenu";
import { runAgentAction, type AgentTarget } from "./agentActions";
import { agentMenuItems } from "./agentMenuItems";
import { createAgentCall, agentErrorText, mintClientId, refreshAgents, type AgentRow, type AgentsState } from "./agentsClient";
import { AGENT_NAME_MAX, codePointLength, limitCodePoints } from "./agentLimits";
import { addFile, announceShelfWrite, mintClientId as mintRequestId, precheckFile, precheckText, refusalText } from "./knowledgeClient";

/** Rows matching the rail's filter: the name or the description. */
export function matchAgents(agents: readonly AgentRow[] | null, query: string): AgentRow[] {
  const needle = query.trim().toLocaleLowerCase();
  return (agents ?? []).filter((agent) => !needle || agent.name.toLocaleLowerCase().includes(needle) || agent.description.toLocaleLowerCase().includes(needle));
}

/** Pinned first, then who waits on the operator, then who works, then recency, then name. */
export function orderAgents(rows: readonly AgentRow[], summaries: ReadonlyMap<string, ProjectSummary>, crowned: ReadonlySet<string>): AgentRow[] {
  const recency = (row: AgentRow) => summaries.get(row.id)?.smt || (Date.parse(row.updatedAt) || 0) / 1000;
  return [...rows].sort((a, b) => {
    const pin = Number(crowned.has(b.id)) - Number(crowned.has(a.id));
    if (pin) return pin;
    const sa = summaries.get(a.id);
    const sb = summaries.get(b.id);
    const needs = Number((sb?.attentionCount ?? 0) > 0) - Number((sa?.attentionCount ?? 0) > 0);
    if (needs) return needs;
    const live = (sb?.liveCount ?? 0) - (sa?.liveCount ?? 0);
    if (live) return live;
    return recency(b) - recency(a) || a.name.localeCompare(b.name);
  });
}

export interface AgentsRailSectionProps {
  state: AgentsState;
  /** Agent rows after the filter; the section is absent when a filter matches none. */
  rows: readonly AgentRow[];
  filtering: boolean;
  summaries: ReadonlyMap<string, ProjectSummary>;
  selected: string;
  now: number;
  crownedProjects: ReadonlySet<string>;
  columns: { anyNeeds: boolean; anyLive: boolean };
  onSelect: (id: string) => void;
  onToggleCrown?: (id: string, crowned: boolean) => void;
}

/**
 * The Agents section of the rail, below Projects in the same list
 * (docs/design/agents-entity.md §9.1): label with count and +, the inline
 * create form, the rows, and the folded Archived agents.
 */
export function AgentsRailSection({ state, rows, filtering, summaries, selected, now, crownedProjects, columns, onSelect, onToggleCrown }: AgentsRailSectionProps) {
  const { t, locale } = useLocale();
  const isMobile = useIsMobile();
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [menu, setMenu] = useState<{ id: string } | null>(null);
  const [deleting, setDeleting] = useState<AgentTarget | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  /* A file dropped on an active row goes to that agent's shelf; the row says how it went in the slot rowError uses. */
  const [rowAdded, setRowAdded] = useState<{ id: string; count: number } | null>(null);
  const [dropOver, setDropOver] = useState<string | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const rowEls = useRef(new Map<string, HTMLDivElement>());

  const active = useMemo(() => orderAgents(rows.filter((row) => row.state === "active"), summaries, crownedProjects), [rows, summaries, crownedProjects]);
  const archived = useMemo(() => orderAgents(rows.filter((row) => row.state === "archived"), summaries, crownedProjects), [rows, summaries, crownedProjects]);

  if (state.error === "forbidden") return null;
  if (!state.loaded) return null;
  /* A filter that matches no agent hides the whole section. */
  if (filtering && !rows.length) return null;

  const menuRow = menu ? rows.find((row) => row.id === menu.id) ?? null : null;
  const targetOf = (row: AgentRow): AgentTarget => ({ id: row.id, name: row.name, revision: row.revision, state: row.state });
  const act = async (kind: "archive" | "restore" | "duplicate", row: AgentRow) => {
    setMenu(null);
    setRowError(null);
    setRowAdded(null);
    const result = await runAgentAction(t, kind, targetOf(row));
    if (!result.ok) { setRowError({ id: row.id, text: result.text }); return; }
    if (kind === "duplicate") onSelect(result.agent.id);
  };

  const dropFiles = async (row: AgentRow, files: readonly File[]) => {
    setRowError(null);
    setRowAdded(null);
    let added = 0;
    for (const file of files) {
      const refused = precheckFile(file);
      if (refused) { setRowError({ id: row.id, text: precheckText(t, refused, file, locale) }); continue; }
      const answer = await addFile(row.id, file, { clientRequestId: mintRequestId("k") });
      if (answer.ok) { added += 1; announceShelfWrite(row.id); continue; }
      setRowError({ id: row.id, text: refusalText(t, answer, { filename: file.name, locale }) });
    }
    if (added) setRowAdded({ id: row.id, count: added });
  };
  const hasFiles = (event: { dataTransfer: DataTransfer | null }) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const agentRow = (row: AgentRow) => {
    const summary = summaries.get(row.id);
    const isSelected = selected === row.id;
    const pinned = crownedProjects.has(row.id);
    const quiet = row.state === "archived";
    const age = summary?.smt ? shortAge(summary.smt, now, t) : "";
    const title = [
      row.name,
      row.description || null,
      summary?.attentionCount ? t("rail.rowNeedsYou", { count: summary.attentionCount }) : null,
      summary?.liveCount ? t("rail.rowWorking", { count: summary.liveCount }) : null,
    ].filter(Boolean).join(" · ");
    const menuOpen = menu?.id === row.id;
    const actionsLabel = t("agent.actions", { name: row.name });
    const ageClass = isMobile ? "opacity-0" : menuOpen ? "opacity-0" : "group-hover:opacity-0 group-has-[[data-rail-row-menu]:focus-visible]:opacity-0";
    return (
      <div
        key={row.id}
        ref={(element) => { if (element) rowEls.current.set(row.id, element); else rowEls.current.delete(row.id); }}
        data-rail-agent-row={row.id}
        className={`group relative rounded-[10px] ${dropOver === row.id ? "outline outline-2 outline-accent" : ""}`}
        onContextMenu={(event) => { event.preventDefault(); setRowError(null); setRowAdded(null); setMenu({ id: row.id }); }}
        onDragOver={row.state === "active" ? (event) => { if (hasFiles(event)) { event.preventDefault(); setDropOver(row.id); } } : undefined}
        onDragLeave={row.state === "active" ? (event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropOver((over) => (over === row.id ? null : over)); } : undefined}
        onDrop={row.state === "active" ? (event) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          setDropOver(null);
          void dropFiles(row, Array.from(event.dataTransfer.files));
        } : undefined}
      >
        <button
          type="button"
          data-rail-agent={row.id}
          title={title}
          aria-current={isSelected ? "page" : undefined}
          onClick={() => { setRowAdded(null); onSelect(row.id); }}
          onKeyDown={(event) => {
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); setRowError(null); setRowAdded(null); setMenu({ id: row.id }); }
          }}
          className={`mb-px flex w-full items-start gap-2 rounded-[10px] border px-2.5 text-left ${FOCUS} ${isMobile ? "min-h-11" : ""} ${isSelected ? "border-border bg-canvas" : `border-transparent hover:bg-canvas ${menuOpen ? "bg-canvas" : ""}`}`}
        >
          <span className="mt-[5px] shrink-0"><AgentAvatar name={row.name} avatar={row.avatar} colour={row.colour} size={20} /></span>
          <span data-rail-name="" className={`my-1.5 line-clamp-2 min-w-0 flex-1 text-[13px] leading-[18px] ${isSelected ? "font-bold" : "font-semibold"} ${quiet ? "text-muted" : ""}`}>
            <span className="block break-words">
              <span className="float-right ml-1.5 flex h-[18px] items-center gap-1.5 font-normal">
                <MarkColumns needs={summary?.attentionCount ?? 0} live={summary?.liveCount ?? 0} {...columns} own />
                <span data-rail-slot="age" className={`${SLOT_AGE} ${ageClass}`}>{age}</span>
              </span>
              {pinned ? <Crown data-rail-pinned-mark="" className="mr-1 inline h-3 w-3 -translate-y-px fill-crown text-crown" aria-hidden /> : null}
              <span data-rail-agent-name="">{row.name}</span>
            </span>
          </span>
        </button>
        <button
          ref={(element) => { if (element) triggers.current.set(row.id, element); else triggers.current.delete(row.id); }}
          type="button"
          data-rail-row-menu={row.id}
          data-agent-menu-trigger=""
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={actionsLabel}
          title={actionsLabel}
          onClick={() => { setRowError(null); setRowAdded(null); setMenu((open) => (open?.id === row.id ? null : { id: row.id })); }}
          className={`absolute right-1.5 flex items-center justify-center rounded-[7px] border border-border bg-card text-secondary transition-opacity motion-reduce:transition-none hover:text-primary focus-visible:opacity-100 ${FOCUS} ${
            isMobile ? "top-1/2 h-6 w-6 -translate-y-1/2" : `top-1 h-6 w-6 ${menuOpen ? "text-primary opacity-100" : "opacity-0 group-hover:opacity-100"}`
          }`}
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
        </button>
        {rowError?.id === row.id ? <p role="alert" data-rail-row-error="" className="px-2.5 pb-1 text-[11px] font-semibold text-danger">{rowError.text}</p> : null}
        {rowAdded?.id === row.id ? (
          <p role="status" data-rail-row-added="" className="flex flex-wrap items-center gap-x-2 px-2.5 pb-1 text-[11px] font-semibold text-secondary">
            <span className="min-w-0 break-words">{t("agent.knowledge.added", { count: rowAdded.count, name: row.name })}</span>
            <button type="button" data-rail-row-added-open="" onClick={() => { setRowAdded(null); onSelect(row.id); }} className={`rounded-[7px] font-semibold text-accent hover:underline ${FOCUS} ${isMobile ? "min-h-11" : ""}`}>{t("agent.knowledge.open")}</button>
          </p>
        ) : null}
      </div>
    );
  };

  const listEmpty = !state.agents?.length;
  return (
    <div data-rail-agents="" className="mt-1.5">
      <div className="flex items-center">
        <div className="min-w-0 flex-1">
          <SectionLabel count={state.error === "unavailable" ? null : active.length}>{t("rail.agents")}</SectionLabel>
        </div>
        <button
          type="button"
          data-rail-agent-create=""
          className={`${HEADER_SQUARE} mr-0.5 ${createOpen ? "bg-canvas text-primary" : ""} ${isMobile ? "h-11 w-11" : ""}`}
          title={t("rail.createAgent")}
          aria-label={t("rail.createAgent")}
          aria-expanded={createOpen}
          onClick={() => setCreateOpen((value) => !value)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
      {createOpen ? (
        <CreateAgentForm
          onCancel={() => setCreateOpen(false)}
          onCreated={(id) => { setCreateOpen(false); onSelect(id); }}
        />
      ) : null}
      {state.error === "unavailable" ? (
        <div data-rail-agents-unavailable="" className="flex items-center gap-2 px-[11px] py-1 text-[11.5px] text-muted">
          <span className="min-w-0 flex-1">{t("rail.agentsUnavailable")}</span>
          <button type="button" data-rail-agents-retry="" onClick={() => void refreshAgents()} className={`shrink-0 rounded-[7px] px-1.5 py-0.5 font-semibold text-accent hover:bg-canvas ${FOCUS} ${isMobile ? "min-h-11" : ""}`}>{t("agent.retry")}</button>
        </div>
      ) : null}
      {listEmpty && !filtering && state.error === null && !createOpen ? (
        <button
          type="button"
          data-rail-agent-create-empty=""
          onClick={() => setCreateOpen(true)}
          className={`mt-0.5 flex w-full items-center rounded-[10px] border border-accent/45 px-2.5 text-left text-[12px] font-semibold text-accent hover:bg-accent/10 ${FOCUS} ${isMobile ? "min-h-11" : "min-h-[32px]"}`}
        >
          {t("rail.createAgent")}
        </button>
      ) : null}
      {active.map((row) => agentRow(row))}
      {archived.length ? (
        <>
          <button
            type="button"
            data-rail-agents-archive=""
            className={`mt-1.5 flex w-full items-center gap-1.5 rounded-[8px] px-[11px] text-left text-[11px] font-bold text-muted hover:bg-canvas ${FOCUS} ${isMobile ? "min-h-11" : "h-6"}`}
            aria-expanded={archiveOpen}
            onClick={() => setArchiveOpen((value) => !value)}
          >
            <span data-rail-label="">{t("rail.archivedAgents")}</span>
            <span data-rail-count="" className="font-semibold tabular-nums">{archived.length}</span>
            <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${archiveOpen ? "rotate-90" : ""}`} aria-hidden />
          </button>
          {archiveOpen ? <div data-rail-agents-archived="">{archived.map((row) => agentRow(row))}</div> : null}
        </>
      ) : null}
      {menu && menuRow ? (
        <AgentMenu
          key={menu.id}
          label={t("agent.actions", { name: menuRow.name })}
          anchor={{ kind: "rail", element: () => rowEls.current.get(menu.id) ?? null }}
          items={agentMenuItems(t, {
            agent: targetOf(menuRow),
            crowned: crownedProjects.has(menuRow.id),
            onToggleCrown: onToggleCrown ? (id, crowned) => { setMenu(null); onToggleCrown(id, crowned); } : undefined,
            onDuplicate: () => void act("duplicate", menuRow),
            onArchive: () => void act("archive", menuRow),
            onRestore: () => void act("restore", menuRow),
            onDelete: () => { setMenu(null); setDeleting(targetOf(menuRow)); },
          })}
          onClose={(refocus) => { const id = menu.id; setMenu(null); if (refocus) requestAnimationFrame(() => triggers.current.get(id)?.focus()); }}
        />
      ) : null}
      {deleting ? (
        <AgentDeleteDialog
          agent={deleting}
          onDone={() => setDeleting(null)}
          onDeleted={(id) => { setDeleting(null); if (selected === id) onSelect(OVERVIEW); }}
        />
      ) : null}
    </div>
  );
}

/** The inline create form: a name, Create and Cancel. Enter submits, Escape cancels. */
export function CreateAgentForm({ onCreated, onCancel }: { onCreated: (id: string) => void; onCancel: () => void }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /* One id per submitted name: a retry of a lost answer is the same create, a new name is a new one. */
  const request = useRef<{ name: string; id: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);
  const length = codePointLength(name);
  const submit = async () => {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) { setError(t("agent.error.nameEmpty")); return; }
    if (codePointLength(trimmed) > AGENT_NAME_MAX) { setError(t("agent.error.nameLong")); return; }
    if (request.current?.name !== trimmed) request.current = { name: trimmed, id: mintClientId("create") };
    setBusy(true);
    setError(null);
    const answer = await createAgentCall(trimmed, request.current.id);
    setBusy(false);
    if (answer.ok) { onCreated(answer.body.agent.id); return; }
    setError(agentErrorText(t, answer.code, answer.error, trimmed));
  };
  const button = `rounded-[9px] border border-border bg-card text-[12px] font-semibold hover:bg-canvas ${FOCUS} disabled:opacity-60 ${isMobile ? "min-h-11" : "py-1.5"}`;
  return (
    <form
      data-agent-create-form=""
      className="mx-0.5 mb-1 mt-0.5 flex flex-col gap-1.5 rounded-[10px] border border-border bg-canvas/60 p-2"
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); } }}
    >
      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-semibold text-muted">{t("agent.create.name")}</span>
        <input
          ref={input}
          data-agent-create-input=""
          className={`w-full rounded-[9px] border border-border bg-canvas px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${isMobile ? "min-h-11 text-[16px]" : "py-1.5 text-[12px]"}`}
          value={name}
          readOnly={busy}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          onChange={(event) => { setName(limitCodePoints(event.target.value, AGENT_NAME_MAX)); setError(null); }}
        />
      </label>
      {length > 30 ? <span data-agent-create-counter="" className="text-right text-[11px] tabular-nums text-muted">{t("agent.create.counter", { n: length })}</span> : null}
      {error ? <div role="alert" data-agent-create-error="" className="px-0.5 text-[11px] font-semibold text-danger">{error}</div> : null}
      <div className="flex gap-1.5">
        <button type="submit" disabled={busy} className={`flex-1 ${button}`}>{busy ? t("rail.creating") : t("agent.create.submit")}</button>
        <button type="button" onClick={onCancel} className={`rounded-[9px] px-2.5 text-[12px] font-semibold text-muted hover:bg-canvas ${FOCUS} ${isMobile ? "min-h-11" : "py-1.5"}`}>{t("common.cancel")}</button>
      </div>
    </form>
  );
}

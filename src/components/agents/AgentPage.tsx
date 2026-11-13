"use client";

import { Settings } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { MoreHorizontal } from "@/components/icons";
import { BarIslandSlot } from "@/components/ProjectBar";
import { OVERVIEW, projectKey } from "@/components/projectModel";
import { useEngineAccounts, type Engine } from "@/hooks/useEngineAccounts";
import { useIsMobile } from "@/hooks/useIsMobile";
import { listedModels } from "@/lib/agent/models";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { FOCUS } from "../railParts";
import { AgentActivityTab, agentRuns } from "./AgentActivityTab";
import { AgentAvatar } from "./AgentAvatar";
import { AgentChatTab } from "./AgentChatTab";
import { AgentDeleteDialog } from "./AgentDeleteDialog";
import { AgentKnowledgeTab } from "./AgentKnowledgeTab";
import { AgentMemoryTab } from "./AgentMemoryTab";
import { AgentMenu } from "./AgentMenu";
import { AgentSettingsTab } from "./AgentSettingsTab";
import { runAgentAction, type AgentTarget } from "./agentActions";
import { agentMenuItems } from "./agentMenuItems";
import { fetchAgent, refreshForSelection, useAgents, type AgentView } from "./agentsClient";
import { onShelfWrite, readMemory, readShelf } from "./knowledgeClient";
import { useAgentRead } from "./useAgentRead";

export const AGENT_TABS = ["chat", "knowledge", "memory", "activity", "settings"] as const;
export type AgentTab = typeof AGENT_TABS[number];

export interface AgentPageProps {
  agentId: string;
  /** The files list; the page keeps this agent key's. */
  files: readonly FileEntry[];
  filesLoaded: boolean;
  now: number;
  /** A request to show one conversation (a search hit, a `#c=` link). */
  focusRequest?: { path: string } | null;
  crownedProjects: ReadonlySet<string>;
  onToggleCrown?: (id: string, crowned: boolean) => void;
  onSelectProject: (project: string) => void;
}

/**
 * An agent's page, in the board's place (docs/design/agents-entity.md §9.2):
 * header, the five tabs, and the archived banner. The record is read when the
 * page opens and again after each write; nothing here polls.
 */
export function AgentPage({ agentId, files: allFiles, filesLoaded, now, focusRequest = null, crownedProjects, onToggleCrown, onSelectProject }: AgentPageProps) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const files = useMemo(() => allFiles.filter((file) => projectKey(file) === agentId), [allFiles, agentId]);
  const [agent, setAgent] = useState<AgentView | null>(null);
  const [gone, setGone] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [tab, setTab] = useState<AgentTab>("chat");
  const [earlierId, setEarlierId] = useState<string | null>(null);
  const [fresh, setFresh] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleting, setDeleting] = useState<AgentTarget | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const tabRefs = useRef(new Map<AgentTab, HTMLButtonElement>());
  const wantName = useRef(false);

  const load = useCallback(async () => {
    const answer = await fetchAgent(agentId);
    if (answer.ok) {
      setAgent(answer.body.agent);
      setGone(false);
      setLoadFailed(false);
    } else if (answer.status === 404) {
      setGone(true);
    } else {
      setLoadFailed(true);
    }
  }, [agentId]);
  /* The shelf and the memory are read once with the page, in parallel, for the tab counts; the tabs read again only after a write, a conflict or Retry. */
  const shelf = useAgentRead(agentId, () => readShelf(agentId), (view) => view, () => void load());
  const memory = useAgentRead(agentId, () => readMemory(agentId), (body) => body.memory, () => void load());
  /* A file dropped on this agent's rail row lands on the shelf this page shows: read it again. */
  const reloadShelf = shelf.reload;
  useEffect(() => onShelfWrite((id) => { if (id === agentId) void reloadShelf(); }), [agentId, reloadShelf]);
  const tabCount = (key: AgentTab): number => {
    if (key === "knowledge") return shelf.state.status === "ready" ? shelf.state.value.sources.length : 0;
    if (key === "memory") return memory.state.status === "ready" ? memory.state.value.active.length : 0;
    return 0;
  };
  useEffect(() => {
    refreshForSelection();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one read of the record when the page opens
    void load();
  }, [load]);

  /* A write made elsewhere (the rail's row menu, a duplicate) moves the list's revision past the record on screen: read the record again, once per revision. */
  const listed = useAgents().agents?.find((row) => row.id === agentId)?.revision ?? null;
  const shown = agent?.revision ?? null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one re-read when the list reports a newer revision
    if (listed !== null && shown !== null && listed > shown) void load();
  }, [listed, shown, load]);

  /* A request naming one of this agent's conversations opens it in Chat. */
  const [seenFocus, setSeenFocus] = useState(focusRequest);
  if (focusRequest !== seenFocus) {
    setSeenFocus(focusRequest);
    const file = focusRequest ? files.find((entry) => entry.path === focusRequest.path) : null;
    if (file && file.conversationId !== undefined && agentRuns(files, agentId).includes(file)) {
      setTab("chat");
      setFresh(false);
      setEarlierId(agent?.mainConversationId && file.conversationId === agent.mainConversationId ? null : file.conversationId ?? file.path);
    }
  }

  /* Edit: Settings opens with the Name field focused. */
  useEffect(() => {
    if (tab === "settings" && wantName.current) {
      wantName.current = false;
      nameRef.current?.focus();
    }
  }, [tab, agent]);

  const edit = () => { wantName.current = true; setTab("settings"); };
  const startFresh = () => { setTab("chat"); setEarlierId(null); setFresh(true); };
  const target: AgentTarget | null = agent && agent.state !== "deleted"
    ? { id: agent.id, name: agent.definition.name, revision: agent.revision, state: agent.state }
    : null;
  const act = async (kind: "archive" | "restore" | "duplicate") => {
    if (!target) return;
    setMenuOpen(false);
    setActionError(null);
    const result = await runAgentAction(t, kind, target);
    if (!result.ok) { setActionError(result.text); void load(); return; }
    if (kind === "duplicate") onSelectProject(result.agent.id);
    else setAgent(result.agent);
  };
  const items = target ? agentMenuItems(t, {
    agent: target,
    crowned: crownedProjects.has(agentId),
    onToggleCrown: onToggleCrown ? (id, crowned) => { setMenuOpen(false); onToggleCrown(id, crowned); } : undefined,
    onDuplicate: () => void act("duplicate"),
    onArchive: () => void act("archive"),
    onRestore: () => void act("restore"),
    onDelete: () => { setMenuOpen(false); setDeleting(target); },
    onStartFresh: agent?.mainConversationId && agent.state === "active" ? () => { setMenuOpen(false); startFresh(); } : undefined,
  }) : [];

  const onTabKey = (event: ReactKeyboardEvent, current: AgentTab) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const index = AGENT_TABS.indexOf(current);
    const next = event.key === "Home" ? AGENT_TABS[0] : event.key === "End" ? AGENT_TABS[AGENT_TABS.length - 1] : AGENT_TABS[(index + step + AGENT_TABS.length) % AGENT_TABS.length]!;
    setTab(next);
    tabRefs.current.get(next)?.focus();
  };

  const definition = agent?.definition ?? null;
  const name = definition?.name ?? "";
  const archived = agent?.state === "archived";

  const body = gone ? (
    <NotFound files={files} agentId={agentId} now={now} onOverview={() => onSelectProject(OVERVIEW)} />
  ) : !agent || !definition ? (
    <div className="flex flex-1 items-center justify-center px-6 text-center text-ui text-muted">
      {loadFailed ? (
        <span className="flex items-center gap-2">
          {t("agent.error.network")}
          <button type="button" onClick={() => void load()} className={`rounded-control px-2 py-1 font-semibold text-accent hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.retry")}</button>
        </span>
      ) : null}
    </div>
  ) : (
    <>
      <header data-agent-header="" className="flex shrink-0 flex-col gap-1.5 px-4 pt-4">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <AgentAvatar name={name} avatar={definition.avatar} colour={definition.colour} size={40} />
          <h1 data-agent-name="" className="min-w-[14rem] flex-1 break-words text-[20px] font-bold leading-tight text-primary">{name}</h1>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button type="button" data-agent-edit="" onClick={edit} className={`inline-flex h-8 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken ${FOCUS}`}>{t("agent.edit")}</button>
            <button
              ref={menuTrigger}
              type="button"
              data-agent-menu-trigger=""
              data-agent-page-menu=""
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t("agent.actions", { name })}
              title={t("agent.actions", { name })}
              onClick={() => setMenuOpen((open) => !open)}
              className={`flex h-8 w-8 items-center justify-center rounded-control border border-border bg-card text-secondary hover:text-primary ${FOCUS}`}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </button>
            {/* The Viewer's attention island is the row's last item, as in a project's bar, so it never covers Edit or ⋯. */}
            <BarIslandSlot />
          </div>
        </div>
        {definition.description ? <p data-agent-description="" title={definition.description} className="line-clamp-2 text-[13px] leading-snug text-muted">{definition.description}</p> : null}
        <RuntimeLine definition={definition} />
      </header>
      {archived ? (
        <div data-agent-archived-banner="" role="status" className="mx-4 mt-3 flex shrink-0 items-center gap-3 rounded-control border border-border bg-sunken px-3 py-2 text-ui text-secondary max-sm:mx-3">
          <span className="min-w-0 flex-1 break-words">{t("agent.archived.banner")}</span>
          <button type="button" data-agent-banner-restore="" onClick={() => void act("restore")} className={`shrink-0 rounded-control border border-border bg-card px-3 py-1 font-semibold hover:bg-canvas max-sm:min-h-11 ${FOCUS}`}>{t("agent.restore")}</button>
        </div>
      ) : null}
      {actionError ? <p role="alert" data-agent-action-error="" className="mx-4 mt-2 shrink-0 text-ui font-semibold text-danger max-sm:mx-3">{actionError}</p> : null}
      <div role="tablist" aria-label={t("agent.tabs.aria")} data-agent-tabs="" className="mt-3 flex shrink-0 gap-1 border-b border-border px-4 max-sm:mt-0 max-sm:gap-0 max-sm:overflow-x-auto max-sm:px-0">
        {AGENT_TABS.map((key) => {
          const iconOnly = isMobile && key === "settings";
          const count = tabCount(key);
          return (
            <button
              key={key}
              ref={(element) => { if (element) tabRefs.current.set(key, element); else tabRefs.current.delete(key); }}
              id={`agent-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={tab === key}
              aria-controls={`agent-panel-${key}`}
              aria-label={iconOnly ? t("agent.tab.settings") : undefined}
              tabIndex={tab === key ? 0 : -1}
              data-agent-tab={key}
              onClick={() => setTab(key)}
              onKeyDown={(event) => onTabKey(event, key)}
              className={`-mb-px min-h-9 border-b-2 px-3 text-ui font-semibold ${FOCUS} max-sm:flex max-sm:min-h-11 max-sm:items-center max-sm:justify-center max-sm:px-2 ${iconOnly ? "max-sm:w-11 max-sm:shrink-0" : "max-sm:flex-auto max-sm:shrink-0 max-sm:whitespace-nowrap"} ${tab === key ? "border-accent text-primary" : "border-transparent text-muted hover:text-primary"}`}
            >
              {iconOnly ? <Settings className="h-[18px] w-[18px]" aria-hidden /> : <><span data-agent-tab-label="">{t(`agent.tab.${key}`)}</span>{count > 0 ? <span data-agent-tab-count="" className="ml-1.5 tabular-nums text-muted">{count}</span> : null}</>}
            </button>
          );
        })}
      </div>
      <div
        role="tabpanel"
        id={`agent-panel-${tab}`}
        aria-labelledby={`agent-tab-${tab}`}
        data-agent-panel={tab}
        className={`flex min-h-0 min-w-0 flex-1 flex-col ${tab === "settings" || tab === "activity" || tab === "knowledge" || tab === "memory" ? "overflow-y-auto" : ""}`}
      >
        {tab === "chat" ? (
          <AgentChatTab
            agent={agent}
            files={files}
            filesLoaded={filesLoaded}
            earlierId={earlierId}
            fresh={fresh}
            onBackToCurrent={() => setEarlierId(null)}
            onFreshDone={() => setFresh(false)}
            onAgentChanged={setAgent}
            onRefetch={load}
            onRestore={() => void act("restore")}
          />
        ) : tab === "knowledge" ? <AgentKnowledgeTab key={agent.id} agent={agent} read={shelf} onAgentChanged={setAgent} />
          : tab === "memory" ? <AgentMemoryTab key={agent.id} agent={agent} read={memory} />
          : tab === "activity" ? (
            <AgentActivityTab
              agentId={agentId}
              files={files}
              now={now}
              mainConversationId={agent.mainConversationId}
              previousConversationIds={agent.previousConversationIds}
              onOpen={(id) => { setEarlierId(id); setFresh(false); setTab("chat"); }}
            />
          ) : (
            <AgentSettingsTab
              agent={agent}
              nameRef={nameRef}
              onSaved={setAgent}
              onLoadLatest={setAgent}
              footer={(
                <>
                  <button type="button" data-agent-footer="duplicate" onClick={() => void act("duplicate")} className={`inline-flex h-8 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken max-sm:h-11 ${FOCUS}`}>{t("agent.duplicate")}</button>
                  {archived ? (
                    <>
                      <button type="button" data-agent-footer="restore" onClick={() => void act("restore")} className={`inline-flex h-8 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken max-sm:h-11 ${FOCUS}`}>{t("agent.restore")}</button>
                      <button type="button" data-agent-footer="delete" onClick={() => target && setDeleting(target)} className={`inline-flex h-8 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold text-danger hover:border-danger/50 hover:bg-danger-soft max-sm:h-11 ${FOCUS}`}>{t("agent.deletePermanently")}</button>
                    </>
                  ) : (
                    <button type="button" data-agent-footer="archive" onClick={() => void act("archive")} className={`inline-flex h-8 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken max-sm:h-11 ${FOCUS}`}>{t("agent.archive")}</button>
                  )}
                </>
              )}
            />
          )}
      </div>
      {menuOpen && target ? (
        <AgentMenu
          label={t("agent.actions", { name })}
          anchor={{ kind: "below", element: () => menuTrigger.current }}
          items={items}
          onClose={(refocus) => { setMenuOpen(false); if (refocus) menuTrigger.current?.focus(); }}
        />
      ) : null}
    </>
  );

  return (
    <div data-agent-page={agentId} className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {body}
      {deleting ? (
        <AgentDeleteDialog
          agent={deleting}
          onDone={() => setDeleting(null)}
          onDeleted={() => { setDeleting(null); onSelectProject(OVERVIEW); }}
        />
      ) : null}
    </div>
  );
}

/** One line of what the agent runs on: engine · model · reasoning · account · level. */
function RuntimeLine({ definition }: { definition: AgentView["definition"] }) {
  const { t } = useLocale();
  const accounts = useEngineAccounts(definition.engine as Engine).accounts;
  const model = listedModels(definition.engine, definition.model).find((option) => option.id === definition.model)?.shortLabel ?? definition.model;
  const account = definition.account === "auto" ? t("agent.runtime.accountAuto") : accounts.find((entry) => entry.id === definition.account)?.label ?? definition.account;
  const line = [
    definition.engine === "codex" ? "Codex" : "Claude",
    model,
    definition.effort ?? t("agent.runtime.effortDefault"),
    account,
    t(`agent.level.${definition.level}`),
  ].join(" · ");
  return (
    <p data-agent-runtime="" title={line} className="break-words text-[12px] text-muted">{line}</p>
  );
}

function NotFound({ files, agentId, now, onOverview }: { files: readonly FileEntry[]; agentId: string; now: number; onOverview: () => void }) {
  const { t } = useLocale();
  const runs = useMemo(() => agentRuns(files, agentId), [files, agentId]);
  return (
    <div data-agent-not-found="" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-6">
      <p className="text-ui text-secondary">{t("agent.notFound")}</p>
      <button type="button" data-agent-back-overview="" onClick={onOverview} className={`self-start rounded-control border border-border bg-card px-3 py-1.5 text-ui font-semibold hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.backOverview")}</button>
      {runs.length ? (
        <AgentActivityTab agentId={agentId} files={files} now={now} mainConversationId={null} previousConversationIds={[]} onOpen={(id) => { if (id) location.hash = `#c=${encodeURIComponent(id)}`; }} />
      ) : null}
    </div>
  );
}

"use client";

import { AlignLeft, Pencil, Pin, PinOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from "react";

import { Check, ChevronDown, FileText, Loader2, Trash2 } from "@/components/icons";
import { formatArchiveBytes } from "@/components/AccountRemovalSummary";
import { KNOWLEDGE_FILE_TYPES } from "@/lib/agents/knowledgeLimits";
import { useLocale, type TFunction } from "@/lib/i18n";

import { FOCUS } from "../railParts";
import { AgentMenu, type AgentMenuItem } from "./AgentMenu";
import type { AgentAnswer, AgentView } from "./agentsClient";
import {
  addFile, addText, adderSelector, isCredentialRefusal, isKnowledgeConflict, isOwnerRefusal, markSeen, mintClientId, patchSource, precheckFile, precheckText,
  refusalText, removeByAdder, removeSource, restoreRemoval, setFeeding, type Refusal, type ShelfSource, type ShelfView,
} from "./knowledgeClient";
import { BTN, PRIMARY, SourceRow, TextForm, TrashFold, UploadRow, type TextDraft, type Upload } from "./knowledgeRows";
import type { AgentRead } from "./useAgentRead";

type Filter = "anyone" | "you" | "orchestrators" | "projects" | "agent";
const FILTERS: readonly Filter[] = ["anyone", "you", "orchestrators", "projects", "agent"];
const KIND_OF: Record<Exclude<Filter, "anyone">, string> = { you: "user", orchestrators: "orchestrator", projects: "project", agent: "agent" };
const ACCEPT = Object.keys(KNOWLEDGE_FILE_TYPES).join(",");

type Note = { tone: "error" | "info"; text: string; budget?: boolean };
type Form = { mode: "new" } | { mode: "version"; sourceId: string };

const currentOf = (source: ShelfSource) => source.versions.find((version) => version.current && !version.removed) ?? source.versions.find((version) => !version.removed);
const hasFiles = (event: ReactDragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

export interface AgentKnowledgeTabProps {
  agent: AgentView;
  read: AgentRead<ShelfView>;
  onAgentChanged: (agent: AgentView) => void;
}

/**
 * The agent's Knowledge tab (docs/design/agents-entity.md §9.2, §4): the shelf
 * with who added each version, versions and their removal, the trash, the
 * meters and who may feed the agent. Every write names the revision it read; a
 * moved revision re-reads the shelf once and keeps what the operator typed or
 * picked. Nothing here polls.
 */
export function AgentKnowledgeTab({ agent, read, onAgentChanged }: AgentKnowledgeTabProps) {
  const { t, locale } = useLocale();
  const name = agent.definition.name;
  const shelf = read.state.status === "ready" ? read.state.value : null;
  const shelfRef = useRef(shelf);
  useEffect(() => { shelfRef.current = shelf; });

  const [filter, setFilter] = useState<Filter>("anyone");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null);
  const [addMenu, setAddMenu] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, Note>>({});
  const [undo, setUndo] = useState<{ removalId: string; index: number } | null>(null);
  const [confirmBy, setConfirmBy] = useState<string | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formCredential, setFormCredential] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [newCount, setNewCount] = useState(0);

  const fileInput = useRef<HTMLInputElement | null>(null);
  const pickTarget = useRef<Upload["target"]>(null);
  const addTrigger = useRef<HTMLButtonElement | null>(null);
  const formRequest = useRef<{ signature: string; id: string } | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const counter = useRef(0);
  const depth = useRef(0);

  /* "N added by others since you looked": the tab reads the shelf itself when it opens (the page's read may be older), and marks it seen only after that read lands. The count read at open stays until the tab is left. */
  const seenSent = useRef(false);
  const visitStarted = useRef(false);
  const staleShelf = useRef<ShelfView | null>(null);
  const [visited, setVisited] = useState(false);
  const setShelf = read.set;
  const reloadShelf = read.reload;
  const markShelfSeen = useCallback((value: ShelfView) => {
    seenSent.current = true;
    setNewCount(value.addedByOthersSinceSeen);
    void markSeen(agent.id).then((answer) => {
      if (answer.ok) setShelf((previous) => ({ ...previous, addedByOthersSinceSeen: 0, seenAt: answer.body.seenAt }));
    });
  }, [agent.id, setShelf]);
  useEffect(() => {
    if (visitStarted.current) return;
    visitStarted.current = true;
    void reloadShelf().then((value) => {
      if (value) markShelfSeen(value); else staleShelf.current = shelfRef.current;
      setVisited(true);
    });
  }, [reloadShelf, markShelfSeen]);
  /* A visit whose first read failed marks the shelf seen on the first read that lands after it (Retry, or a later write). */
  useEffect(() => {
    if (!visited || !shelf || seenSent.current || shelf === staleShelf.current) return;
    markShelfSeen(shelf);
  }, [visited, shelf, markShelfSeen]);

  const setNote = (key: string, note: Note | null) => setNotes((previous) => {
    if (!note) { if (!(key in previous)) return previous; const rest = { ...previous }; delete rest[key]; return rest; }
    return { ...previous, [key]: note };
  });

  /** A later write ends every "nothing changed" note: they describe the last press only. */
  const dropInfo = () => setNotes((previous) => {
    const kept = Object.entries(previous).filter(([, note]) => note.tone !== "info");
    return kept.length === Object.keys(previous).length ? previous : Object.fromEntries(kept);
  });

  /** The outcome of a new version with the same bytes: on the row that was pressed, naming the source; on the shelf only when no row answers. */
  const noteUnchanged = (sourceId: string | null, fallbackTitle: string) => {
    const source = sourceId ? shelfRef.current?.sources.find((row) => row.id === sourceId) ?? null : null;
    const note: Note = { tone: "info", text: t("agent.knowledge.unchanged", { title: source?.title ?? fallbackTitle }) };
    if (source) setNote(source.id, note);
    else setNote("shelf", note);
  };

  /** The words for a refusal, and what it asks of the screen: an owner-only refusal hides the write controls. */
  const refuse = (answer: Refusal, context: { filename?: string; text?: boolean } = {}): string => {
    if (isOwnerRefusal(answer)) setReadOnly(true);
    return refusalText(t, answer, { ...context, locale });
  };

  /** One write: its note is cleared first, the shelf is read again after it, and a refusal lands on `key`. */
  async function mutate<T>(key: string, call: () => Promise<AgentAnswer<T>>): Promise<AgentAnswer<T>> {
    setBusy(true);
    dropInfo();
    setNote("shelf", null);
    setNote(key, null);
    setUndo(null);
    setConfirmBy(null);
    const answer = await call();
    if (answer.ok) {
      await read.reload();
    } else {
      if (isKnowledgeConflict(answer) || answer.code === "agent_knowledge_not_found") await read.reload();
      setNote(key, { tone: "error", text: refuse(answer), budget: answer.code === "agent_knowledge_budget" });
    }
    setBusy(false);
    return answer;
  }

  /* ---------- actions on a source ---------- */

  const patch = (source: ShelfSource, change: Parameters<typeof patchSource>[3]) => mutate(source.id, () => patchSource(agent.id, source.id, source.revision, change));
  const remove = async (source: ShelfSource, index: number, version?: number) => {
    const answer = await mutate(source.id, () => removeSource(agent.id, source.id, source.revision, version));
    if (answer.ok && answer.body.removal) setUndo({ removalId: answer.body.removal.id, index: version === undefined ? index : index + 1 });
  };
  const removeBy = async (index: number, adder: ReturnType<typeof adderSelector>) => {
    if (!shelf) return;
    const answer = await mutate("shelf", () => removeByAdder(agent.id, shelf.shelfRevision, adder));
    if (answer.ok && answer.body.removal) setUndo({ removalId: answer.body.removal.id, index });
  };
  const restore = async (removalId: string) => { await mutate("shelf", () => restoreRemoval(agent.id, removalId)); };
  const toggle = (id: string) => setExpanded((previous) => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next; });

  const feed = async (feeding: "anyone" | "only-me") => {
    if (feeding === agent.definition.feeding) return;
    setBusy(true);
    setNote("shelf", null);
    setNote("feeding", null);
    const answer = await setFeeding(agent.id, agent.revision, feeding);
    if (answer.ok) {
      onAgentChanged(answer.body.agent);
      await read.reload();
    } else {
      const current = answer.body.current as AgentView | undefined;
      if (answer.code === "agent_revision_conflict" && current) {
        onAgentChanged(current);
        await read.reload();
        setNote("feeding", { tone: "error", text: t("agent.knowledge.changed") });
      } else {
        setNote("feeding", { tone: "error", text: refuse(answer) });
      }
    }
    setBusy(false);
  };

  /* ---------- files ---------- */

  const revisionOf = (sourceId: string, fallback: number) => shelfRef.current?.sources.find((row) => row.id === sourceId)?.revision ?? fallback;

  async function send(item: Upload, allowCredential: boolean): Promise<void> {
    const target = item.target;
    dropInfo();
    setNote("shelf", null);
    const answer = await addFile(
      agent.id,
      item.file,
      { clientRequestId: item.requestId, allowCredential, ...(target ? { expectedRevision: revisionOf(target.sourceId, target.revision) } : {}) },
      target?.sourceId ?? null,
    );
    if (answer.ok) {
      setUploads((previous) => previous.filter((row) => row.key !== item.key));
      if (answer.body.outcome === "unchanged") noteUnchanged(target?.sourceId ?? null, item.file.name);
      await read.reload();
      return;
    }
    const conflict = isKnowledgeConflict(answer);
    if (conflict || answer.code === "agent_knowledge_not_found") await read.reload();
    const text = refuse(answer, { filename: item.file.name });
    setUploads((previous) => previous.map((row) => (row.key === item.key ? { ...row, state: "error", text, credential: isCredentialRefusal(answer), retry: conflict || answer.code === "network" || answer.status >= 500 } : row)));
  }

  const enqueue = (item: Upload, allowCredential = false) => {
    queue.current = queue.current.then(() => send(item, allowCredential));
  };

  const addFiles = (files: readonly File[], target: Upload["target"]) => {
    const fresh: Upload[] = files.map((file) => {
      counter.current += 1;
      const refused = precheckFile(file);
      const base = { key: `upload-${counter.current}`, file, target, requestId: mintClientId("k") };
      return refused
        ? { ...base, state: "error" as const, text: precheckText(t, refused, file, locale) }
        : { ...base, state: "reading" as const };
    });
    setUploads((previous) => [...fresh, ...previous]);
    for (const item of fresh) if (item.state === "reading") enqueue(item);
  };

  const retryUpload = (item: Upload, allowCredential: boolean) => {
    const next: Upload = { ...item, state: "reading", text: undefined, credential: false, retry: false };
    setUploads((previous) => previous.map((row) => (row.key === item.key ? next : row)));
    enqueue(next, allowCredential);
  };

  const choose = (target: Upload["target"]) => {
    pickTarget.current = target;
    const input = fileInput.current;
    if (!input) return;
    input.multiple = target === null;
    input.value = "";
    input.click();
  };

  /* ---------- the text form ---------- */

  const openForm = (next: Form) => {
    setForm(next);
    setFormError(null);
    setFormCredential(false);
    formRequest.current = null;
    setAddMenu(false);
  };
  const closeForm = () => { setForm(null); setFormError(null); setFormCredential(false); formRequest.current = null; };

  const submitText = async (draft: TextDraft, allowCredential: boolean) => {
    if (!form) return;
    const source = form.mode === "version" ? shelfRef.current?.sources.find((row) => row.id === form.sourceId) ?? null : null;
    const signature = JSON.stringify([draft, form]);
    if (formRequest.current?.signature !== signature) formRequest.current = { signature, id: mintClientId("k") };
    setFormBusy(true);
    setFormError(null);
    dropInfo();
    setNote("shelf", null);
    const common = { clientRequestId: formRequest.current.id, text: draft.text, effectiveDate: draft.effectiveDate.trim() || undefined, allowCredential };
    const answer = form.mode === "version"
      ? await addText(agent.id, { ...common, expectedRevision: source?.revision }, form.sourceId)
      : await addText(agent.id, { ...common, title: draft.title.trim(), summary: draft.summary.trim() || undefined });
    if (answer.ok) {
      closeForm();
      setFormBusy(false);
      if (answer.body.outcome === "unchanged") noteUnchanged(form.mode === "version" ? form.sourceId : null, draft.title.trim());
      await read.reload();
      return;
    }
    if (isKnowledgeConflict(answer) || answer.code === "agent_knowledge_not_found") await read.reload();
    setFormCredential(isCredentialRefusal(answer));
    setFormError(refuse(answer, { text: true }));
    setFormBusy(false);
  };

  /* ---------- the menus ---------- */

  const menuSource = menu ? shelf?.sources.find((row) => row.id === menu.id) ?? null : null;
  const sourceItems = (source: ShelfSource, index: number): AgentMenuItem[] => {
    const tick = (on: boolean) => (on ? <Check className="h-3.5 w-3.5" /> : <span className="h-3.5 w-3.5" />);
    return [
      { id: "rename", label: t("agent.knowledge.rename"), icon: <Pencil className="h-3.5 w-3.5" />, act: () => { setMenu(null); setRenaming(source.id); } },
      { id: "pin", label: source.pinned ? t("agent.knowledge.unpin") : t("agent.knowledge.pin"), icon: source.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />, act: () => { setMenu(null); void patch(source, { pinned: !source.pinned }); } },
      { id: "lock", label: t("agent.knowledge.lock"), icon: tick(source.locked), checked: source.locked, act: () => { setMenu(null); void patch(source, { locked: !source.locked }); } },
      { id: "not-for-work", label: t("agent.knowledge.notForWork"), icon: tick(!source.projectWork), checked: !source.projectWork, act: () => { setMenu(null); void patch(source, { projectWork: !source.projectWork }); } },
      { id: "remove", label: t("agent.knowledge.removeSource"), icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, act: () => { setMenu(null); void remove(source, index); } },
    ];
  };
  const addItems: AgentMenuItem[] = [
    { id: "file", label: t("agent.knowledge.addFile"), icon: <FileText className="h-3.5 w-3.5" />, act: () => { setAddMenu(false); choose(null); } },
    { id: "text", label: t("agent.knowledge.addText"), icon: <AlignLeft className="h-3.5 w-3.5" />, act: () => openForm({ mode: "new" }) },
  ];

  /* ---------- what is drawn ---------- */

  const sources = useMemo(() => shelf?.sources ?? [], [shelf]);
  const visible = useMemo(() => sources.filter((source) => {
    if (filter === "anyone") return true;
    return currentOf(source)?.provenance.kind === KIND_OF[filter];
  }), [sources, filter]);
  const titleOf = (id: string) => sources.find((row) => row.id === id)?.title ?? "";
  const empty = shelf !== null && sources.length === 0 && uploads.length === 0;

  const formEl = form ? (
    <TextForm
      key={form.mode === "version" ? form.sourceId : "new"}
      version={form.mode === "version"}
      initial={{ title: "", text: "", summary: "", effectiveDate: "" }}
      error={formError}
      credential={formCredential}
      busy={formBusy}
      onSubmit={(draft) => void submitText(draft, false)}
      onAddAnyway={(draft) => void submitText(draft, true)}
      onCancel={closeForm}
      onChange={() => setFormCredential(false)}
    />
  ) : null;

  const addButton = (primary: boolean) => (
    <button
      ref={addTrigger}
      type="button"
      data-knowledge-add=""
      data-agent-menu-trigger=""
      aria-haspopup="menu"
      aria-expanded={addMenu}
      onClick={() => setAddMenu((open) => !open)}
      className={primary ? PRIMARY : BTN}
    >
      {t("agent.knowledge.add")}<ChevronDown className="ml-1 h-3.5 w-3.5" aria-hidden />
    </button>
  );

  const undoRow = undo ? (
    <li key="undo" data-knowledge-undo="" role="status" className="flex flex-wrap items-center gap-2 rounded-control border border-dashed border-border bg-sunken px-3 py-2 text-ui text-secondary">
      <span className="min-w-0 flex-1 break-words">{t("agent.knowledge.removed")}</span>
      <button type="button" data-knowledge-undo-button="" disabled={busy} onClick={() => void restore(undo.removalId)} className={BTN}>{t("agent.knowledge.undo")}</button>
    </li>
  ) : null;

  const rows = visible.map((source, index) => (
    <SourceRow
      key={source.id}
      source={source}
      agentId={agent.id}
      readOnly={readOnly}
      expanded={expanded.has(source.id)}
      menuOpen={menu?.id === source.id}
      sources={sources}
      note={notes[source.id] ?? null}
      renaming={renaming === source.id}
      confirmingBy={confirmBy}
      busy={busy}
      onToggle={() => toggle(source.id)}
      onMenu={(trigger) => setMenu((open) => (open?.id === source.id ? null : { id: source.id, trigger }))}
      onNewVersion={() => {
        if (source.kind === "file") choose({ sourceId: source.id, revision: source.revision });
        else openForm({ mode: "version", sourceId: source.id });
      }}
      onMakeCurrent={(version) => void patch(source, { current: version })}
      onRemoveVersion={(version) => void remove(source, index, version)}
      onConfirmBy={setConfirmBy}
      onRemoveBy={(version) => void removeBy(index, adderSelector(version.provenance))}
      onRename={async (title, summary) => { const answer = await patch(source, { title, summary }); if (answer.ok) setRenaming(null); }}
      onCancelRename={() => setRenaming(null)}
    />
  ));
  const listed: ReactNode[] = [...rows];
  if (undoRow) listed.splice(Math.min(undo!.index, listed.length), 0, undoRow);

  const number = (value: number) => new Intl.NumberFormat(locale).format(value);

  let body: ReactNode;
  if (read.state.status === "loading") {
    body = <p role="status" data-knowledge-loading="" className="flex items-center gap-2 py-6 text-ui text-muted"><Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden /><span className="sr-only">{t("agent.knowledge.sources")}</span></p>;
  } else if (read.state.status === "failed") {
    body = read.state.ownerOnly ? (
      <p role="alert" data-knowledge-owner-only="" className="py-6 text-ui text-secondary">{t("agent.knowledge.ownerOnly")}</p>
    ) : (
      <div data-knowledge-load-failed="" role="alert" className="flex flex-wrap items-center gap-2 py-6 text-ui text-muted">
        <span>{t("agent.knowledge.loadFailed")}</span>
        <button type="button" data-knowledge-retry="" onClick={read.retry} className={BTN}>{t("agent.retry")}</button>
      </div>
    );
  } else if (shelf) {
    body = (
      <>
        {empty ? (
          <div data-agent-empty="knowledge" className="flex flex-col items-center gap-2 px-2 py-8 text-center">
            <h3 className="text-ui font-bold text-primary">{t("agent.knowledge.emptyTitle")}</h3>
            <p className="max-w-[420px] text-ui leading-snug text-secondary">{t("agent.knowledge.emptyBody")}</p>
            {readOnly ? null : addButton(true)}
            <p data-knowledge-drop-hint="" className="max-w-[420px] text-caption text-muted">{t("agent.knowledge.dropHint")}</p>
          </div>
        ) : (
          <div data-knowledge-header="" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {newCount > 0 ? <span data-knowledge-new-by-others="" className="min-w-0 break-words text-ui font-semibold text-primary">{t("agent.knowledge.newByOthers", { count: newCount })}</span> : null}
            <span className="ml-auto flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-caption font-semibold text-secondary">
                {t("agent.knowledge.filterAddedBy")}
                <select data-knowledge-filter="" value={filter} onChange={(event) => setFilter(event.target.value as Filter)} className={`h-8 rounded-control border border-border bg-canvas px-2 text-ui text-primary max-sm:h-11 max-sm:text-[16px] ${FOCUS}`}>
                  {FILTERS.map((value) => <option key={value} value={value}>{t(`agent.knowledge.filter.${value}`)}</option>)}
                </select>
              </label>
              {readOnly ? null : addButton(false)}
            </span>
          </div>
        )}
        {notes.shelf ? <p role={notes.shelf.tone === "error" ? "alert" : "status"} data-knowledge-shelf-note="" className={`break-words text-ui font-semibold ${notes.shelf.tone === "error" ? "text-danger" : "text-secondary"}`}>{notes.shelf.text}</p> : null}
        {formEl}
        {uploads.length || listed.length ? (
          <ul data-knowledge-list="" aria-label={t("agent.knowledge.sources")} className="flex flex-col gap-2">
            {uploads.map((upload) => (
              <UploadRow
                key={upload.key}
                upload={upload}
                onDismiss={() => setUploads((previous) => previous.filter((row) => row.key !== upload.key))}
                onAddAnyway={() => retryUpload(upload, true)}
                onRetry={() => retryUpload(upload, false)}
              />
            ))}
            {listed}
          </ul>
        ) : null}
        {sources.length && !visible.length ? (
          <p data-knowledge-filter-empty="" className="flex flex-wrap items-center gap-2 text-ui text-secondary">
            {t("agent.knowledge.filterEmpty", { who: t(`agent.knowledge.filter.${filter}`) })}
            <button type="button" data-knowledge-show-all="" onClick={() => setFilter("anyone")} className={`rounded-control font-semibold text-accent hover:underline max-sm:min-h-11 ${FOCUS}`}>{t("agent.knowledge.showAll")}</button>
          </p>
        ) : null}
        <TrashFold trash={shelf.trash} locale={locale} busy={busy} readOnly={readOnly} onRestore={(id) => void restore(id)} />
        <footer data-knowledge-foot="" className="flex flex-col gap-2 border-t border-border pt-3 text-caption text-secondary">
          <p data-knowledge-budget="">{t("agent.knowledge.budget", { used: number(shelf.budget.used), limit: number(shelf.budget.limit) })}</p>
          {shelf.budget.leftOut.flatMap((row) => {
            if (row.reason === "unreadable") return [];
            const key = row.reason === "other-adder" ? "agent.knowledge.leftOut.otherAdder" : "agent.knowledge.leftOut.overBudget";
            return [<p key={row.sourceId} data-knowledge-left-out={row.reason} className="break-words">{t(key, { title: titleOf(row.sourceId) })}</p>];
          })}
          <p data-knowledge-stored="" className="tabular-nums">
            {t("agent.knowledge.stored", {
              original: formatArchiveBytes(shelf.usage.originalBytes, t, locale),
              text: formatArchiveBytes(shelf.usage.textBytes, t, locale),
              sources: number(shelf.usage.sources),
            })}
          </p>
          <FeedingSwitch t={t} value={agent.definition.feeding} disabled={busy || readOnly} onChange={(value) => void feed(value)} note={notes.feeding?.text ?? null} />
        </footer>
      </>
    );
  }

  return (
    <div
      data-agent-knowledge=""
      className="relative mx-auto flex min-h-full w-full max-w-[860px] shrink-0 flex-col gap-3 px-4 py-4 max-sm:px-3"
      onDragEnter={(event) => { if (!readOnly && hasFiles(event)) { event.preventDefault(); depth.current += 1; setDragging(true); } }}
      onDragOver={(event) => { if (!readOnly && hasFiles(event)) event.preventDefault(); }}
      onDragLeave={() => { depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setDragging(false); }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth.current = 0;
        setDragging(false);
        if (!readOnly) addFiles(Array.from(event.dataTransfer.files), null);
      }}
    >
      <p data-knowledge-shared-notice="" className="break-words text-caption text-muted">{t("agent.knowledge.sharedNotice")}</p>
      {body}
      <input
        ref={fileInput}
        type="file"
        hidden
        accept={ACCEPT}
        data-knowledge-file-input=""
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length) addFiles(files, pickTarget.current);
        }}
      />
      {dragging ? (
        <div data-knowledge-drop-overlay="" aria-hidden className="pointer-events-none absolute inset-2 rounded-control border-2 border-dashed border-accent bg-canvas/95 px-6 pt-6 text-center text-body font-semibold text-primary">
          <p className="sticky top-[40%]">{t("agent.knowledge.dropOverlay", { name })}</p>
        </div>
      ) : null}
      {addMenu ? (
        <AgentMenu label={t("agent.knowledge.add")} anchor={{ kind: "below", element: () => addTrigger.current }} items={addItems} onClose={(refocus) => { setAddMenu(false); if (refocus) addTrigger.current?.focus(); }} />
      ) : null}
      {menu && menuSource ? (
        <AgentMenu
          label={t("agent.knowledge.actions", { title: menuSource.title })}
          anchor={{ kind: "below", element: () => menu.trigger }}
          items={sourceItems(menuSource, visible.indexOf(menuSource))}
          onClose={(refocus) => { setMenu(null); if (refocus) menu.trigger.focus(); }}
        />
      ) : null}
    </div>
  );
}

/** Who may add knowledge: two radio choices, the agent's own field. */
function FeedingSwitch({ t, value, disabled, onChange, note }: { t: TFunction; value: "anyone" | "only-me"; disabled: boolean; onChange: (value: "anyone" | "only-me") => void; note: string | null }) {
  const radio = "flex min-h-8 cursor-pointer items-center gap-2 text-ui text-primary max-sm:min-h-11";
  return (
    <fieldset data-knowledge-feeding="" disabled={disabled} className="flex flex-col gap-0.5">
      <legend className="mb-1 text-label font-semibold text-secondary">{t("agent.feeding.legend")}</legend>
      <label className={radio}>
        <input type="radio" name="agent-feeding" data-knowledge-feeding-value="anyone" checked={value === "anyone"} onChange={() => onChange("anyone")} />
        {t("agent.feeding.anyone")}
      </label>
      <label className={radio}>
        <input type="radio" name="agent-feeding" data-knowledge-feeding-value="only-me" checked={value === "only-me"} onChange={() => onChange("only-me")} />
        {t("agent.feeding.onlyMe")}
      </label>
      {note ? <p role="alert" data-knowledge-feeding-note="" className="break-words text-caption font-semibold text-danger">{note}</p> : null}
    </fieldset>
  );
}

"use client";

import { AlignLeft } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { formatArchiveBytes } from "@/components/AccountRemovalSummary";
import { ChevronRight, FileText, Loader2, MoreHorizontal } from "@/components/icons";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";

import { FOCUS } from "../railParts";
import { adderSelector, countByAdder, versionHref, whoLabel, type ShelfSource, type ShelfTrash, type ShelfVersion } from "./knowledgeClient";

/** Buttons the two tabs share: a bordered action, and a quiet text one. */
export const BTN = `inline-flex min-h-8 items-center justify-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken disabled:opacity-60 max-sm:min-h-11 ${FOCUS}`;
export const PRIMARY = `inline-flex min-h-8 items-center justify-center rounded-control bg-brand px-3 text-ui font-semibold text-on-brand hover:opacity-90 disabled:opacity-60 max-sm:min-h-11 ${FOCUS}`;
export const QUIET = `inline-flex min-h-8 items-center rounded-control px-2 text-ui font-semibold text-accent hover:bg-sunken disabled:opacity-60 max-sm:min-h-11 ${FOCUS}`;
export const FIELD = `w-full rounded-control border border-border bg-canvas px-3 text-ui text-primary outline-none placeholder:text-muted max-sm:text-[16px] ${FOCUS}`;

export function shortDate(iso: string, locale: Locale, now = Date.now()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return "";
  const sameYear = when.getUTCFullYear() === new Date(now).getUTCFullYear();
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" }).format(when);
}

/** The version's size on the shelf: the file's bytes, or a text's. */
export const versionBytes = (version: ShelfVersion) => version.original?.bytes ?? version.text.bytes;

/** What reading the version found: its kind, pages, a cut text, a scan's classes. */
export function extractionFacts(t: TFunction, version: ShelfVersion): string[] {
  const facts: string[] = [];
  const method = version.original ? version.extraction.method : "text";
  const kind = method === "pdf" ? "pdf" : method === "markdown" ? "markdown" : "text";
  const pages = version.extraction.pages;
  facts.push(pages ? `${t(`agent.knowledge.kind.${kind}`)} · ${t("agent.knowledge.pages", { count: pages })}` : t(`agent.knowledge.kind.${kind}`));
  if (version.text.truncated) facts.push(t("agent.knowledge.truncated"));
  if (version.scan.length) facts.push(t("agent.knowledge.scan", { classes: version.scan.map((found) => t(`agent.knowledge.scanClass.${found}`)).join(", ") }));
  return facts;
}

/** "run ›": the conversation an addition came from, when it names one. */
function RunLink({ conversationId }: { conversationId: string }) {
  const { t } = useLocale();
  return (
    <a data-knowledge-run="" href={`#c=${encodeURIComponent(conversationId)}`} className={`inline-flex items-center rounded-control font-semibold text-accent hover:underline max-sm:min-h-11 ${FOCUS}`}>
      {t("agent.knowledge.run")}<ChevronRight className="h-3 w-3" aria-hidden />
    </a>
  );
}

/** Parts of one line, separated by a middle dot that is not read out. A dot belongs to the part after it and is pushed out of the clipped box when that part starts a wrapped line, so no line begins with a dot. */
function Dotted({ parts }: { parts: ReactNode[] }) {
  const shown = parts.filter((part) => part !== null && part !== false && part !== "");
  return (
    <span className="min-w-0 max-w-full overflow-hidden">
      <span className="-ml-3 flex flex-wrap items-center gap-y-1">
        {shown.map((part, index) => (
          <span key={index} className={`relative inline-flex min-w-0 items-center pl-3 before:absolute before:left-[3px] before:text-muted before:content-['·'_/_'']`}>
            {part}
          </span>
        ))}
      </span>
    </span>
  );
}

export interface SourceRowProps {
  source: ShelfSource;
  agentId: string;
  readOnly: boolean;
  expanded: boolean;
  menuOpen: boolean;
  /** The row's shelf-wide list, for "Remove everything added by …" counts. */
  sources: readonly ShelfSource[];
  note: { tone: "error" | "info"; text: string; budget?: boolean } | null;
  renaming: boolean;
  /** The adder whose removal is being confirmed (a version's key). */
  confirmingBy: string | null;
  busy: boolean;
  onToggle: () => void;
  onMenu: (trigger: HTMLButtonElement) => void;
  onNewVersion: () => void;
  onMakeCurrent: (version: number) => void;
  onRemoveVersion: (version: number) => void;
  onConfirmBy: (key: string | null) => void;
  onRemoveBy: (version: ShelfVersion) => void;
  onRename: (title: string, summary: string) => void;
  onCancelRename: () => void;
}

export function SourceRow(props: SourceRowProps) {
  const { source, agentId, readOnly, expanded, sources, note, renaming, busy } = props;
  const { t, locale } = useLocale();
  /* A note answers a press on this row: it is brought on screen when it appears, since the row may stand at the window's foot. */
  const noteEl = useRef<HTMLParagraphElement>(null);
  const noteText = note?.text ?? null;
  useEffect(() => {
    if (noteText) noteEl.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [noteText]);
  const current = source.versions.find((version) => version.current && !version.removed) ?? source.versions.find((version) => !version.removed);
  if (!current) return null;
  const live = source.versions.filter((version) => !version.removed).sort((a, b) => b.version - a.version);
  const who = whoLabel(t, current.provenance);
  const facts = extractionFacts(t, current);
  const KindIcon = source.kind === "file" ? FileText : AlignLeft;
  const actions = t("agent.knowledge.actions", { title: source.title });
  return (
    <li data-knowledge-source={source.id} data-knowledge-title={source.title} className="flex flex-col gap-1 rounded-control border border-border bg-card px-3 py-2 max-sm:px-2.5">
      {renaming ? (
        <RenameForm title={source.title} summary={source.summary} busy={busy} onSave={props.onRename} onCancel={props.onCancelRename} />
      ) : (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <KindIcon className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <button
            type="button"
            data-knowledge-toggle=""
            aria-expanded={expanded}
            onClick={props.onToggle}
            className={`min-w-0 max-w-full break-words rounded-control text-left text-ui font-semibold text-primary hover:underline max-sm:min-h-11 max-sm:py-1 ${FOCUS}`}
          >
            {source.title}
          </button>
          <span data-knowledge-context={source.inContext ? "in" : "out"} className={`inline-flex items-center gap-1 text-caption font-semibold ${source.inContext ? "text-success" : "text-muted"}`}>
            <span aria-hidden>{source.inContext ? "●" : "○"}</span>{source.inContext ? t("agent.knowledge.inContext") : t("agent.knowledge.onDemand")}
          </span>
          <span data-knowledge-asof="" className="text-caption text-secondary">{t("agent.knowledge.asOf", { date: current.effectiveDate })}</span>
        </div>
      )}
      {!renaming && source.summary ? <p data-knowledge-summary="" className="break-words text-caption text-muted">{source.summary}</p> : null}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-secondary">
        <span data-knowledge-meta="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Dotted parts={[
            facts.join(" · "),
            formatArchiveBytes(versionBytes(current), t, locale),
            `v${current.version}`,
            <span key="by" data-knowledge-by="" className="break-words">{t("agent.knowledge.addedBy", { who })}</span>,
            shortDate(current.provenance.addedAt, locale),
            current.provenance.conversationId ? <RunLink key="run" conversationId={current.provenance.conversationId} /> : null,
            source.locked ? <span key="lock" data-knowledge-locked="" title={t("agent.knowledge.lock")} aria-label={`${t("agent.knowledge.locked")}: ${t("agent.knowledge.lock")}`} className="font-semibold">{t("agent.knowledge.locked")}</span> : null,
            source.projectWork ? null : <span key="kept" data-knowledge-kept-out="" className="font-semibold">{t("agent.knowledge.keptOut")}</span>,
          ]} />
        </span>
        {readOnly ? null : (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            <button type="button" data-knowledge-new-version="" onClick={props.onNewVersion} className={QUIET}>{t("agent.knowledge.newVersion")}</button>
            <button
              type="button"
              data-knowledge-menu={source.id}
              data-agent-menu-trigger=""
              aria-haspopup="menu"
              aria-expanded={props.menuOpen}
              aria-label={actions}
              title={actions}
              onClick={(event) => props.onMenu(event.currentTarget)}
              className={`flex h-8 w-8 items-center justify-center rounded-control border border-border bg-card text-secondary hover:text-primary max-sm:h-11 max-sm:w-11 ${FOCUS}`}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </button>
          </span>
        )}
      </div>
      {note ? (
        <p ref={noteEl} role={note.tone === "error" ? "alert" : "status"} data-knowledge-note={note.budget ? "budget" : note.tone} className={`break-words text-caption font-semibold ${note.tone === "error" ? "text-danger" : "text-secondary"}`}>{note.text}</p>
      ) : null}
      {expanded ? (
        <ul data-knowledge-versions="" aria-label={t("agent.knowledge.versions")} className="mt-1 flex flex-col divide-y divide-border border-t border-border">
          {live.map((version) => {
            const key = `${source.id}:${version.version}`;
            const adderWho = whoLabel(t, version.provenance);
            const selector = adderSelector(version.provenance);
            const count = countByAdder(sources, selector);
            return (
              <li key={version.id} data-knowledge-version={version.version} className="flex flex-col gap-1 py-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-secondary">
                  <Dotted parts={[
                    <span key="v" className="font-semibold text-primary">{`v${version.version}`}</span>,
                    t("agent.knowledge.asOf", { date: version.effectiveDate }),
                    formatArchiveBytes(versionBytes(version), t, locale),
                    <span key="by" className="break-words">{t("agent.knowledge.addedBy", { who: adderWho })}</span>,
                    shortDate(version.provenance.addedAt, locale),
                    version.provenance.conversationId ? <RunLink key="run" conversationId={version.provenance.conversationId} /> : null,
                  ]} />
                  {version.current ? <span data-knowledge-version-current="" className="rounded-full border border-border px-1.5 font-semibold text-primary">{t("agent.knowledge.current")}</span> : null}
                </div>
                <p className="break-words text-caption text-muted">{extractionFacts(t, version).join(" · ")}</p>
                <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
                  {readOnly || version.current ? null : <button type="button" data-knowledge-make-current={version.version} disabled={busy} onClick={() => props.onMakeCurrent(version.version)} className={QUIET}>{t("agent.knowledge.makeCurrent")}</button>}
                  <a data-knowledge-open-text="" href={versionHref(agentId, source.id, version.version)} target="_blank" rel="noreferrer" className={QUIET}>{t("agent.knowledge.openText")}</a>
                  {version.original ? <a data-knowledge-download="" href={versionHref(agentId, source.id, version.version, true)} className={QUIET}>{t("agent.knowledge.download")}</a> : null}
                  {readOnly || live.length < 2 ? null : <button type="button" data-knowledge-remove-version={version.version} disabled={busy} onClick={() => props.onRemoveVersion(version.version)} className={QUIET}>{t("agent.knowledge.removeVersion")}</button>}
                  {readOnly || version.provenance.kind === "user" ? null : props.confirmingBy === key ? (
                    <span data-knowledge-confirm-by="" role="group" className="flex flex-wrap items-center gap-1 rounded-control bg-sunken px-2 py-1 text-caption">
                      <span className="break-words font-semibold text-primary">{t("agent.knowledge.removeByConfirm", { count, who: adderWho })}</span>
                      <button type="button" data-knowledge-confirm-yes="" disabled={busy} onClick={() => props.onRemoveBy(version)} className={`${QUIET} text-danger`}>{t("agent.knowledge.remove")}</button>
                      <button type="button" data-knowledge-confirm-no="" onClick={() => props.onConfirmBy(null)} className={QUIET}>{t("agent.knowledge.cancel")}</button>
                    </span>
                  ) : (
                    <button type="button" data-knowledge-remove-by="" disabled={busy} onClick={() => props.onConfirmBy(key)} className={QUIET}>{t("agent.knowledge.removeBy", { who: adderWho })}</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

function RenameForm({ title, summary, busy, onSave, onCancel }: { title: string; summary: string; busy: boolean; onSave: (title: string, summary: string) => void; onCancel: () => void }) {
  const { t } = useLocale();
  const [draftTitle, setTitle] = useState(title);
  const [draftSummary, setSummary] = useState(summary);
  return (
    <form
      data-knowledge-rename=""
      className="flex flex-col gap-2"
      onSubmit={(event) => { event.preventDefault(); if (draftTitle.trim()) onSave(draftTitle.trim(), draftSummary.trim()); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); } }}
    >
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.knowledge.title")}</span>
        <input autoFocus data-knowledge-field="title" className={`${FIELD} h-9 max-sm:h-12`} value={draftTitle} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.knowledge.summary")}</span>
        <input data-knowledge-field="summary" className={`${FIELD} h-9 max-sm:h-12`} value={draftSummary} maxLength={200} onChange={(event) => setSummary(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !draftTitle.trim()} className={PRIMARY}>{t("agent.memory.save")}</button>
        <button type="button" onClick={onCancel} className={BTN}>{t("agent.knowledge.cancel")}</button>
      </div>
    </form>
  );
}

/* ---------- the text form ---------- */

export interface TextDraft { title: string; text: string; summary: string; effectiveDate: string }

/** Add → Text, or New version of a text source (only Text and As of). */
export function TextForm({ version, initial, error, credential, busy, onSubmit, onAddAnyway, onCancel, onChange }: {
  version: boolean;
  initial: TextDraft;
  error: string | null;
  /** A credential was found: the same text can be added anyway. */
  credential: boolean;
  busy: boolean;
  onSubmit: (draft: TextDraft) => void;
  onAddAnyway: (draft: TextDraft) => void;
  onCancel: () => void;
  onChange: () => void;
}) {
  const { t } = useLocale();
  const [draft, setDraft] = useState(initial);
  const set = (field: keyof TextDraft, value: string) => { setDraft((previous) => ({ ...previous, [field]: value })); onChange(); };
  const ready = draft.text.trim() !== "" && (version || draft.title.trim() !== "");
  return (
    <form
      data-knowledge-text-form=""
      className="flex flex-col gap-2 rounded-control border border-border bg-card p-3 max-sm:p-2.5"
      onSubmit={(event) => { event.preventDefault(); if (ready && !busy) onSubmit(draft); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); } }}
    >
      {version ? null : (
        <label className="flex flex-col gap-1">
          <span className="text-label font-semibold text-secondary">{t("agent.knowledge.title")}</span>
          <input autoFocus data-knowledge-field="title" className={`${FIELD} h-9 max-sm:h-12`} value={draft.title} maxLength={120} autoComplete="off" onChange={(event) => set("title", event.target.value)} />
        </label>
      )}
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.knowledge.text")}</span>
        <textarea autoFocus={version} data-knowledge-field="text" className={`${FIELD} min-h-[120px] py-2 leading-relaxed [field-sizing:content]`} value={draft.text} onChange={(event) => set("text", event.target.value)} />
      </label>
      {version ? null : (
        <label className="flex flex-col gap-1">
          <span className="text-label font-semibold text-secondary">{t("agent.knowledge.summary")}</span>
          <input data-knowledge-field="summary" className={`${FIELD} h-9 max-sm:h-12`} value={draft.summary} maxLength={200} autoComplete="off" onChange={(event) => set("summary", event.target.value)} />
        </label>
      )}
      <label className="flex flex-col gap-1">
        <span className="text-label font-semibold text-secondary">{t("agent.knowledge.asOfField")}</span>
        <input data-knowledge-field="effectiveDate" className={`${FIELD} h-9 max-sm:h-12`} value={draft.effectiveDate} maxLength={10} autoComplete="off" onChange={(event) => set("effectiveDate", event.target.value)} />
      </label>
      {error ? <p role="alert" data-knowledge-form-error="" className="break-words text-caption font-semibold text-danger">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" data-knowledge-form-submit="" disabled={!ready || busy} className={PRIMARY}>{t("agent.knowledge.save")}</button>
        {credential ? <button type="button" data-knowledge-add-anyway="" disabled={busy} onClick={() => onAddAnyway(draft)} className={BTN}>{t("agent.knowledge.addAnyway")}</button> : null}
        <button type="button" data-knowledge-form-cancel="" onClick={onCancel} className={BTN}>{t("agent.knowledge.cancel")}</button>
      </div>
    </form>
  );
}

/* ---------- uploads in flight ---------- */

export interface Upload {
  key: string;
  file: File;
  /** A new version of this source, read at this revision. */
  target: { sourceId: string; revision: number } | null;
  requestId: string;
  state: "reading" | "error";
  text?: string;
  credential?: boolean;
  /** The source moved: pressing Retry sends it again with the fresh revision. */
  retry?: boolean;
}

export function UploadRow({ upload, onDismiss, onAddAnyway, onRetry }: { upload: Upload; onDismiss: () => void; onAddAnyway: () => void; onRetry: () => void }) {
  const { t } = useLocale();
  if (upload.state === "reading") {
    return (
      <li data-knowledge-upload="reading" role="status" className="flex items-center gap-2 rounded-control border border-border bg-card px-3 py-2 text-ui text-secondary">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        <span className="min-w-0 break-words">{t("agent.knowledge.reading", { filename: upload.file.name })}</span>
      </li>
    );
  }
  return (
    <li data-knowledge-upload="error" className="flex flex-col gap-1 rounded-control border border-danger/40 bg-danger-soft px-3 py-2">
      <p role="alert" className="break-words text-ui font-semibold text-danger">{upload.text}</p>
      <div className="flex flex-wrap gap-2">
        {upload.credential ? <button type="button" data-knowledge-add-anyway="" onClick={onAddAnyway} className={BTN}>{t("agent.knowledge.addAnyway")}</button> : null}
        {upload.retry ? <button type="button" data-knowledge-upload-retry="" onClick={onRetry} className={BTN}>{t("agent.retry")}</button> : null}
        <button type="button" data-knowledge-dismiss="" onClick={onDismiss} className={BTN}>{t("agent.knowledge.dismiss")}</button>
      </div>
    </li>
  );
}

/* ---------- the trash ---------- */

export function TrashFold({ trash, locale, busy, readOnly, onRestore }: { trash: readonly ShelfTrash[]; locale: Locale; busy: boolean; readOnly: boolean; onRestore: (id: string) => void }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  if (!trash.length) return null;
  return (
    <section data-knowledge-trash="" className="flex flex-col gap-1">
      <button type="button" data-knowledge-trash-toggle="" aria-expanded={open} onClick={() => setOpen((value) => !value)} className={`flex min-h-8 items-center gap-1.5 self-start rounded-control px-1 text-ui font-semibold text-secondary hover:text-primary max-sm:min-h-11 ${FOCUS}`}>
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} aria-hidden />
        {t("agent.knowledge.trash", { count: trash.length })}
      </button>
      {open ? (
        <ul className="flex flex-col gap-1">
          {trash.map((entry) => (
            <li key={entry.id} data-knowledge-trash-entry={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-border bg-card px-3 py-2">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="break-words text-ui font-semibold text-primary">{trashWhat(t, entry)}</span>
                <span className="break-words text-caption text-secondary">
                  {trashWhy(t, entry)}
                  {" · "}
                  {t("agent.knowledge.trashUntil", { date: shortDate(entry.expiresAt, locale) })}
                </span>
              </span>
              {readOnly ? null : <button type="button" data-knowledge-restore={entry.id} disabled={busy} onClick={() => onRestore(entry.id)} className={BTN}>{t("agent.knowledge.restore")}</button>}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** What a trash entry took: each source's title, and the versions when it was not the whole source. */
function trashWhat(t: TFunction, entry: ShelfTrash): string {
  return entry.items
    .map((item) => {
      const title = item.title ?? t("agent.knowledge.trashUnknown");
      return item.wholeSource ? title : `${title} · ${item.versions.map((version) => `v${version}`).join(", ")}`;
    })
    .join("; ");
}

function trashWhy(t: TFunction, entry: ShelfTrash): string {
  if (entry.reason === "adder") {
    const adder = entry.adder;
    const who = adder?.kind ? whoLabel(t, { kind: adder.kind, project: adder.project ?? null }) : t("agent.knowledge.filter.anyone");
    return t("agent.knowledge.trashReason.adder", { who });
  }
  return t(`agent.knowledge.trashReason.${entry.reason}`);
}

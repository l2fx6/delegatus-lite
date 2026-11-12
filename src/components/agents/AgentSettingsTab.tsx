"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { roleNameById } from "@/components/builderCopy";
import { parseProjectAccountsView, type ProjectAccountsView } from "@/components/ProjectAccounts";
import { Select } from "@/components/ui/Select";
import { useEngineAccounts, type Engine } from "@/hooks/useEngineAccounts";
import { effortScale } from "@/lib/agent/efforts";
import { defaultModelFor, listedModels } from "@/lib/agent/models";
import type { AgentAvatar, AgentColour, AgentDefinition } from "@/lib/agents/definition";
import { useLocale } from "@/lib/i18n";
import { ROLE_IDS, type RoleId } from "@/lib/roles/types";

import { FOCUS } from "../railParts";
import { AGENT_COLOURS, AGENT_DESCRIPTION_MAX, AGENT_INSTRUCTIONS_MAX, AGENT_NAME_MAX, codePointLength } from "./agentLimits";
import { agentErrorText, patchAgentCall, type AgentView } from "./agentsClient";
import { AgentAvatar as Avatar } from "./AgentAvatar";

/** The fields this form edits; the rest of the definition waits for the lanes that give it effect. */
export const SETTINGS_FIELDS = ["name", "description", "avatar", "colour", "instructions", "baseRole", "engine", "model", "effort", "account", "level", "sandbox"] as const;
type SettingsField = typeof SETTINGS_FIELDS[number];
type Draft = Pick<AgentDefinition, SettingsField>;

const draftOf = (definition: AgentDefinition): Draft => ({
  name: definition.name,
  description: definition.description,
  avatar: { ...definition.avatar },
  colour: definition.colour,
  instructions: definition.instructions,
  baseRole: definition.baseRole,
  engine: definition.engine,
  model: definition.model,
  effort: definition.effort,
  account: definition.account,
  level: definition.level,
  sandbox: definition.sandbox,
});

/** Only what differs from the saved record: the PATCH never resends the rest. */
export function changedFields(saved: Draft, draft: Draft): Partial<Draft> {
  const out: Record<string, unknown> = {};
  for (const key of SETTINGS_FIELDS) {
    if (JSON.stringify(saved[key]) !== JSON.stringify(draft[key])) out[key] = draft[key];
  }
  return out as Partial<Draft>;
}

const FIELD = `w-full rounded-control border border-border bg-canvas px-3 text-body text-primary outline-none placeholder:text-muted ${FOCUS}`;
const LEVELS = ["work", "analyse", "answer"] as const;

function Group({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h3 id={id} className="text-label font-bold uppercase tracking-wide text-muted">{title}</h3>
      {children}
    </section>
  );
}

function Labelled({ label, children, error, id }: { label: string; children: ReactNode; error?: string | null; id?: string }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-label font-semibold text-secondary">{label}</span>
      {children}
      {error ? <span id={id} role="alert" className="text-caption font-semibold text-danger">{error}</span> : null}
    </label>
  );
}

/**
 * The Settings tab (docs/design/agents-entity.md §9.2): the definition fields
 * the first release gives an effect, saved with the revision they were read at.
 * A refused save for a stale revision keeps the edits and offers the two ways
 * out. Allowed accounts post immediately and are not part of the revision.
 */
export function AgentSettingsTab({ agent, onSaved, onLoadLatest, nameRef, footer }: {
  agent: AgentView;
  onSaved: (agent: AgentView) => void;
  onLoadLatest: (agent: AgentView) => void;
  nameRef?: React.RefObject<HTMLInputElement | null>;
  /** Duplicate / Archive / Restore / Delete, at the end of the form. */
  footer: ReactNode;
}) {
  const { t } = useLocale();
  const [saved, setSaved] = useState<Draft>(() => draftOf(agent.definition));
  const [draft, setDraft] = useState<Draft>(() => draftOf(agent.definition));
  const [revision, setRevision] = useState(agent.revision);
  const [busy, setBusy] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<AgentView | null>(null);
  const localName = useRef<HTMLInputElement | null>(null);
  const nameInput = nameRef ?? localName;

  /* The record changed under the form (a save elsewhere, a refetch): adopt it
     only while the form holds no edits, so typing is never overwritten. */
  const dirty = Object.keys(changedFields(saved, draft)).length > 0;
  const adopted = useRef(agent.revision);
  useEffect(() => {
    if (agent.revision === adopted.current) return;
    adopted.current = agent.revision;
    if (dirty) return;
    /* eslint-disable react-hooks/set-state-in-effect -- adopt a newer record into a clean form */
    setSaved(draftOf(agent.definition));
    setDraft(draftOf(agent.definition));
    setRevision(agent.revision);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [agent, dirty]);

  const set = <K extends SettingsField>(key: K, value: Draft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setJustSaved(false);
    if (key === "name") setNameError(null);
    setFormError(null);
  };
  const setEngine = (engine: Engine) => {
    setDraft((current) => ({ ...current, engine, model: defaultModelFor(engine), effort: null }));
    setJustSaved(false);
  };
  const setModel = (model: string) => {
    setDraft((current) => {
      const scale = effortScale(current.engine, model) ?? [];
      return { ...current, model, effort: current.effort && scale.includes(current.effort) ? current.effort : null };
    });
    setJustSaved(false);
  };

  const validate = (): boolean => {
    const name = draft.name.trim();
    if (!name) { setNameError(t("agent.error.nameEmpty")); return false; }
    if (codePointLength(name) > AGENT_NAME_MAX) { setNameError(t("agent.error.nameLong")); return false; }
    if (codePointLength(draft.description.trim()) > AGENT_DESCRIPTION_MAX) { setFormError(t("agent.error.descriptionLong")); return false; }
    if (codePointLength(draft.instructions) > AGENT_INSTRUCTIONS_MAX) { setFormError(t("agent.error.instructionsLong")); return false; }
    return true;
  };

  const save = async (expected: number) => {
    if (busy) return;
    if (!validate()) return;
    const fields = changedFields(saved, draft);
    if (!Object.keys(fields).length) return;
    setBusy(true);
    setFormError(null);
    setNameError(null);
    const answer = await patchAgentCall(agent.id, expected, fields);
    setBusy(false);
    if (answer.ok) {
      const next = answer.body.agent;
      adopted.current = next.revision;
      setSaved(draftOf(next.definition));
      setDraft(draftOf(next.definition));
      setRevision(next.revision);
      setConflict(null);
      setJustSaved(true);
      onSaved(next);
      return;
    }
    if (answer.code === "agent_revision_conflict") {
      const current = answer.body.current as AgentView | undefined;
      if (current) { setConflict(current); return; }
    }
    if (answer.code === "agent_name_taken") { setNameError(t("agent.error.nameTaken")); nameInput.current?.focus(); return; }
    setFormError(agentErrorText(t, answer.code, answer.error, draft.name));
  };

  const keepMine = () => { if (conflict) void save(conflict.revision); };
  const loadLatest = () => {
    if (!conflict) return;
    const latest = conflict;
    adopted.current = latest.revision;
    setSaved(draftOf(latest.definition));
    setDraft(draftOf(latest.definition));
    setRevision(latest.revision);
    setConflict(null);
    onLoadLatest(latest);
  };
  const discard = () => { setDraft(saved); setNameError(null); setFormError(null); setConflict(null); setJustSaved(false); };

  const engine = draft.engine as Engine;
  const models = listedModels(engine, draft.model);
  const efforts = effortScale(engine, draft.model) ?? [];
  const accounts = useEngineAccounts(engine).accounts;
  const radioRow = "flex min-h-8 cursor-pointer items-start gap-2 text-body max-sm:min-h-11";

  return (
    <form
      data-agent-settings=""
      className="mx-auto flex w-full max-w-[720px] flex-col"
      onSubmit={(event) => { event.preventDefault(); void save(revision); }}
    >
      <div className="flex flex-col gap-6 px-4 py-4 max-sm:px-3">
        {conflict ? (
          <div role="alert" data-agent-conflict="" className="flex flex-col gap-2 rounded-control border border-warning/40 bg-warning-soft p-3 text-ui text-primary">
            <p className="break-words">{t("agent.conflict.body", { n: conflict.revision })}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" data-agent-conflict-keep="" onClick={keepMine} disabled={busy} className={`rounded-control border border-border bg-card px-3 py-1.5 font-semibold hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.conflict.keepMine")}</button>
              <button type="button" data-agent-conflict-latest="" onClick={loadLatest} disabled={busy} className={`rounded-control border border-border bg-card px-3 py-1.5 font-semibold hover:bg-sunken max-sm:min-h-11 ${FOCUS}`}>{t("agent.conflict.loadLatest")}</button>
            </div>
          </div>
        ) : null}

        <Group id="agent-set-identity" title={t("agent.settings.identity")}>
          <Labelled label={t("agent.settings.name")} error={nameError} id="agent-name-error">
            <input
              ref={nameInput}
              data-agent-field="name"
              className={`${FIELD} h-10 max-sm:h-12`}
              value={draft.name}
              autoComplete="off"
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? "agent-name-error" : undefined}
              onChange={(event) => set("name", event.target.value)}
            />
          </Labelled>
          <Labelled label={t("agent.settings.description")}>
            <input data-agent-field="description" className={`${FIELD} h-10 max-sm:h-12`} value={draft.description} autoComplete="off" onChange={(event) => set("description", event.target.value)} />
          </Labelled>
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-label font-semibold text-secondary">{t("agent.settings.avatar")}</legend>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <Avatar name={draft.name} avatar={draft.avatar} colour={draft.colour} size={28} />
              <label className={radioRow}>
                <input type="radio" name="agent-avatar" data-agent-avatar-kind="monogram" checked={draft.avatar.kind === "monogram"} onChange={() => set("avatar", { kind: "monogram" } as AgentAvatar)} />
                <span>{t("agent.settings.monogram")}</span>
              </label>
              <label className={`${radioRow} ${draft.baseRole ? "" : "opacity-50"}`}>
                <input type="radio" name="agent-avatar" data-agent-avatar-kind="costume" disabled={!draft.baseRole} checked={draft.avatar.kind === "costume"} onChange={() => draft.baseRole && set("avatar", { kind: "costume", role: draft.baseRole })} />
                <span>{t("agent.settings.costume")}</span>
              </label>
            </div>
          </fieldset>
          <div className="flex flex-col gap-1">
          <span aria-hidden className="text-label font-semibold text-secondary">{t("agent.settings.colour")}</span>
          <div role="radiogroup" aria-label={t("agent.settings.colour")} className="flex flex-wrap gap-2 max-sm:gap-0">
            {AGENT_COLOURS.map((colour, index) => (
              <button
                key={colour}
                type="button"
                role="radio"
                aria-checked={draft.colour === colour}
                aria-label={t("agent.settings.colourN", { n: index + 1 })}
                data-agent-colour={colour}
                onClick={() => set("colour", colour as AgentColour)}
                className={`flex h-8 w-8 items-center justify-center rounded-full max-sm:h-11 max-sm:w-11 ${FOCUS}`}
              >
                <span className={`h-5 w-5 rounded-full ${draft.colour === colour ? "ring-2 ring-primary ring-offset-2 ring-offset-card" : ""}`} style={{ background: `var(--mark-${colour})` }} aria-hidden />
              </button>
            ))}
          </div>
          </div>
        </Group>

        <Group id="agent-set-instructions" title={t("agent.settings.instructions")}>
          <label className="flex flex-col gap-1">
            <span className="sr-only">{t("agent.settings.instructions")}</span>
            <textarea
              data-agent-field="instructions"
              className={`${FIELD} min-h-[180px] py-2 leading-relaxed max-sm:text-[16px]`}
              value={draft.instructions}
              onChange={(event) => set("instructions", event.target.value)}
            />
            <span data-agent-instructions-counter="" className={`self-end text-caption tabular-nums ${codePointLength(draft.instructions) > AGENT_INSTRUCTIONS_MAX ? "font-semibold text-danger" : "text-muted"}`}>
              {t("agent.settings.instructionsCounter", { n: codePointLength(draft.instructions) })}
            </span>
          </label>
        </Group>

        <Group id="agent-set-role" title={t("agent.settings.baseRole")}>
          <Select
            roomy
            data-agent-field="baseRole"
            aria-label={t("agent.settings.baseRole")}
            value={draft.baseRole ?? ""}
            className="max-sm:h-12"
            onChange={(event) => {
              const role = (event.target.value || null) as RoleId | null;
              setDraft((current) => ({ ...current, baseRole: role, avatar: role ? current.avatar : { kind: "monogram" } }));
              setJustSaved(false);
            }}
          >
            <option value="">{t("agent.settings.baseRoleNone")}</option>
            {ROLE_IDS.map((id) => <option key={id} value={id}>{roleNameById(t, id)}</option>)}
          </Select>
        </Group>

        <Group id="agent-set-runtime" title={t("agent.settings.runtime")}>
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Labelled label={t("agent.settings.engine")}>
              <Select roomy data-agent-field="engine" className="max-sm:h-12" value={draft.engine} onChange={(event) => setEngine(event.target.value as Engine)}>
                <option value="claude">Claude</option>
                <option value="codex">Codex</option>
              </Select>
            </Labelled>
            <Labelled label={t("agent.settings.model")}>
              <Select roomy data-agent-field="model" className="max-sm:h-12" value={draft.model} onChange={(event) => setModel(event.target.value)}>
                {models.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                {models.some((option) => option.id === draft.model) ? null : <option value={draft.model}>{draft.model}</option>}
              </Select>
            </Labelled>
            <Labelled label={t("agent.settings.effort")}>
              <Select roomy data-agent-field="effort" className="max-sm:h-12" value={draft.effort ?? ""} onChange={(event) => set("effort", event.target.value || null)}>
                <option value="">{t("agent.runtime.effortDefault")}</option>
                {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
              </Select>
            </Labelled>
            <Labelled label={t("agent.settings.account")}>
              <Select roomy data-agent-field="account" className="max-sm:h-12" value={draft.account} onChange={(event) => set("account", event.target.value)}>
                <option value="auto">{t("agent.runtime.accountAuto")}</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
                {draft.account !== "auto" && !accounts.some((account) => account.id === draft.account) ? <option value={draft.account}>{draft.account}</option> : null}
              </Select>
            </Labelled>
          </div>
        </Group>

        <AllowedAccounts agentId={agent.id} />

        <Group id="agent-set-access" title={t("agent.settings.access")}>
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-label font-semibold text-secondary">{t("agent.settings.level")}</legend>
            {LEVELS.map((level) => (
              <label key={level} className={radioRow}>
                <input type="radio" name="agent-level" data-agent-level={level} className="mt-1" checked={draft.level === level} onChange={() => set("level", level)} />
                <span className="flex min-w-0 flex-col">
                  <span className="font-semibold">{t(`agent.level.${level}`)}</span>
                  <span className="text-caption text-muted">{t(`agent.level.${level}Hint`)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-label font-semibold text-secondary">{t("agent.settings.sandbox")}</legend>
            {(["restricted", "full"] as const).map((mode) => (
              <label key={mode} className={radioRow}>
                <input type="radio" name="agent-sandbox" data-agent-sandbox={mode} className="mt-1" checked={draft.sandbox === mode} onChange={() => set("sandbox", mode)} />
                <span className="font-semibold">{t(`agent.sandbox.${mode}`)}</span>
              </label>
            ))}
          </fieldset>
        </Group>

        <div className="flex flex-wrap gap-2 border-t border-border pt-4">{footer}</div>
      </div>

      <div data-agent-savebar="" className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border bg-card px-4 py-2 max-sm:px-3">
        <button type="submit" data-agent-save="" disabled={!dirty || busy} className={`inline-flex h-9 items-center rounded-control bg-brand px-4 text-ui font-semibold text-on-brand hover:opacity-90 disabled:opacity-50 max-sm:h-11 ${FOCUS}`}>
          {busy ? t("agent.settings.saving") : t("agent.settings.save")}
        </button>
        <button type="button" data-agent-discard="" disabled={!dirty || busy} onClick={discard} className={`inline-flex h-9 items-center rounded-control border border-border bg-card px-3 text-ui font-semibold hover:bg-sunken disabled:opacity-50 max-sm:h-11 ${FOCUS}`}>
          {t("agent.settings.discard")}
        </button>
        <span className="ml-auto flex min-w-0 items-center gap-3 text-caption text-muted">
          {formError ? <span role="alert" data-agent-form-error="" className="min-w-0 break-words font-semibold text-danger">{formError}</span> : null}
          {justSaved && !dirty ? <span data-agent-saved="" role="status" className="font-semibold text-success">{t("agent.settings.saved")}</span> : null}
          <span data-agent-revision="" className="tabular-nums">{t("agent.settings.revision", { n: revision })}</span>
        </span>
      </div>
    </form>
  );
}

/** Which accounts may run this agent: a checkbox per account of each engine,
    posted at once (the fence is the agent key's binding, not part of the revision). */
function AllowedAccounts({ agentId }: { agentId: string }) {
  const { t } = useLocale();
  const [view, setView] = useState<ProjectAccountsView | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const claude = useEngineAccounts("claude").accounts;
  const codex = useEngineAccounts("codex").accounts;
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const response = await fetch(`/api/account-project-bindings?project=${encodeURIComponent(agentId)}`, { cache: "no-store" });
        if (!response.ok) return;
        const parsed = parseProjectAccountsView(await response.json());
        if (live && parsed) setView(parsed);
      } catch { /* the list stays unchecked rather than guessing at a fence */ }
    })();
    return () => { live = false; };
  }, [agentId]);
  const allowedIds = (engine: Engine) => new Set(view?.engines.find((entry) => entry.engine === engine)?.allowed.map((entry) => entry.accountId) ?? []);
  const toggle = async (engine: Engine, accountId: string, allow: boolean) => {
    const key = `${engine}:${accountId}`;
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
    try {
      const response = await fetch("/api/account-project-bindings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: allow ? "add" : "remove", project: agentId, engine, accountId }),
        cache: "no-store",
      });
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok) {
        setErrors((current) => ({ ...current, [key]: typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : t("agent.error.network") }));
        return;
      }
      const parsed = parseProjectAccountsView(body.project);
      if (parsed) setView(parsed);
    } catch {
      setErrors((current) => ({ ...current, [key]: t("agent.error.network") }));
    }
  };
  const engines: { engine: Engine; label: string; accounts: typeof claude }[] = [
    { engine: "claude", label: "Claude", accounts: claude },
    { engine: "codex", label: "Codex", accounts: codex },
  ];
  return (
    <Group id="agent-set-accounts" title={t("agent.settings.allowedAccounts")}>
      <p className="text-caption text-muted">{t("agent.settings.accountsHint")}</p>
      {engines.map(({ engine, label, accounts }) => (
        <fieldset key={engine} data-agent-accounts={engine} className="flex flex-col gap-1">
          <legend className="mb-1 text-label font-semibold text-secondary">{label}</legend>
          {accounts.length ? accounts.map((account) => {
            const checked = allowedIds(engine).has(account.id);
            const error = errors[`${engine}:${account.id}`];
            return (
              <div key={account.id} className="flex flex-col">
                <label className="flex min-h-8 cursor-pointer items-center gap-2 text-body max-sm:min-h-11">
                  <input type="checkbox" data-agent-account={`${engine}:${account.id}`} checked={checked} disabled={!view} onChange={(event) => void toggle(engine, account.id, event.target.checked)} />
                  <span className="min-w-0 break-words">{account.label}</span>
                </label>
                {error ? <span role="alert" className="pl-6 text-caption font-semibold text-danger">{error}</span> : null}
              </div>
            );
          }) : <span className="text-caption text-muted">{t("agent.settings.noAccounts")}</span>}
        </fieldset>
      ))}
    </Group>
  );
}

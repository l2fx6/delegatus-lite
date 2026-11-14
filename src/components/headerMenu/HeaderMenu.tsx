"use client";

import {
  Bell, Brain, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleArrowUp, Compass, FileText, KeyRound, Languages, LifeBuoy, Link2,
  LogOut, Power, Route, Settings, ShieldCheck, SlidersHorizontal, Users, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { ClientNavLink } from "@/fork/addresses/clientNav";
import { FORK_HELP_ROW_COUNT, ForkKeysHelpRow, openForkKeysHelp } from "@/fork/keys/ForkKeysHost";
import { EnterNewlineRow, FORK_SETTINGS_ROW_COUNT } from "@/fork/prefs/EnterNewlineRow";
import { useSettingsContributions } from "@/fork/slots/settings";
import { LanguageToggle } from "@/components/LanguageToggle";
import { openLinkedSettings } from "@/components/links/openLinkedSettings";
import { KeysImportPage, KeysMenuPage, KeysStateWord } from "@/components/keys/KeysSection";
import { featureName, OpenAiFeaturePage, type ServiceFeature } from "@/components/keys/OpenAiServices";
import { onOpenKeys, pendingKeys, settleKeys } from "@/components/keys/openKeys";
import { MemoryPanel, MemoryReadingProvider, MemoryStateWord } from "@/components/memory/MemoryPage";
import { MemorySourceRow } from "@/components/memory/MemorySourceRow";
import { openOnboarding } from "@/components/onboarding/useOnboarding";
import { startInterfaceWalk } from "@/components/onboarding/walkStop";
import { PushBell } from "@/components/PushBell";
import { openSelfUpdate } from "@/components/selfUpdate/openSelfUpdate";
import { useTeamView } from "@/components/team/teamClient";
import { openTelemetrySettings } from "@/components/telemetry/TelemetrySettings";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { KeyId } from "@/lib/keys/shared";
import { WorkerLimitSettingsRow } from "@/components/orchestrator/WorkerLimitChip";

import { HEADER_LAYOUTS, type HeaderItem } from "./headerMenuModel";

// Optional module mount: remove this block when removing the module directory.
if (typeof window !== "undefined" && process.env.NEXT_PUBLIC_BUILDSTATION !== "disabled") {
  void import("@/fork/buildstation/bootstrap").then(({ registerBuildStation }) => registerBuildStation());
}

/* The app header's ⋯ (docs/design/header-menu.md): variant 2's row of icon
   cells for the three places opened most, and variant 3's rows under it.
   Settings is a page of the menu with a back row
   (in place it would pass the menu's 360 px), and its memory and keys rows
   open a page each, «Keys» with «Import keys» under it
   (docs/design/keys-settings.md, Варіант 1) and a page for each feature the
   OpenAI key can serve (docs/design/openai-key-services.md, variant 3); Help
   and learning opens in place.
   Every entry calls the handler it called before the regrouping. */

type View = "rest" | "settings" | "memory" | "keys" | "keysImport" | "service";
/** The page a back row returns to. */
const PARENT: Record<Exclude<View, "rest">, View> = { settings: "rest", memory: "settings", keys: "settings", keysImport: "keys", service: "keys" };

/** Ends this browser's member session and goes to the sign-in page. */
async function signOutMember(): Promise<void> {
  try {
    await fetch("/api/team/session/sign-out", { method: "POST" });
  } finally {
    window.location.replace("/sign-in");
  }
}

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const ROW = `flex w-full min-h-[30px] items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[12px] font-semibold text-primary hover:bg-sunken ${FOCUS}`;
const STILL = "flex w-full min-h-[30px] items-center gap-2 rounded-[8px] px-2 py-1 text-[12px] font-semibold text-primary";
const CELL = `flex min-h-[60px] min-w-0 flex-col items-center justify-center gap-1 rounded-[8px] px-0.5 py-2 text-center text-[11.5px] font-semibold leading-tight text-primary hover:bg-sunken ${FOCUS}`;
/* A row inside a group opened in place hangs from one rule at its left. */
const WITHIN = "shadow-[inset_2px_0_0_var(--border-default)]";

const Icon = ({ icon: Glyph }: { icon: LucideIcon }) => <Glyph className="h-4 w-4 shrink-0 text-secondary" aria-hidden />;
const Count = ({ n }: { n: number }) => <span className="mr-0.5 shrink-0 text-[12px] font-medium tabular-nums text-muted">{n}</span>;
const Title = ({ children }: { children: ReactNode }) => <span className="min-w-0 flex-1 truncate">{children}</span>;
const TwoLines = ({ title, state }: { title: string; state: ReactNode }) => (
  <span className="flex min-w-0 flex-1 flex-col gap-px">
    <span className="truncate leading-4">{title}</span>
    {state}
  </span>
);

type StopPhase = { phase: "confirm" | "sending" | "started" } | { phase: "refused"; message: MessageKey };

const STOP_REFUSALS: Record<string, MessageKey> = {
  "no-launcher": "headerMenu.stopAll.noLauncher",
  unavailable: "headerMenu.stopAll.unavailable",
  owner_required: "headerMenu.stopAll.ownerOnly",
};

/** «Stop Delegatus» (`delegatus stop --all`, src/lib/stopAll.ts) is the owner's alone on a team install. */
function useMayStop(): boolean {
  const team = useTeamView({ load: false });
  return team?.mode !== "team" || team.me?.role === "owner";
}

/** The question and, once asked, the answer, which stays in place: the page
    that asked stops answering soon after. */
function StopAllQuestion({ onCancel, onPhase }: { onCancel: () => void; onPhase?: (phase: StopPhase["phase"]) => void }) {
  const { t, locale } = useLocale();
  const [state, setState] = useState<StopPhase>({ phase: "confirm" });
  useEffect(() => { onPhase?.(state.phase); }, [state.phase, onPhase]);
  const stop = async () => {
    setState({ phase: "sending" });
    try {
      const response = await fetch("/api/stop-all", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true, lang: locale }) });
      if (response.status === 202) { setState({ phase: "started" }); return; }
      const body = await response.json().catch(() => ({})) as { code?: unknown };
      setState({ phase: "refused", message: (typeof body.code === "string" && STOP_REFUSALS[body.code]) || "headerMenu.stopAll.failed" });
    } catch {
      setState({ phase: "refused", message: "headerMenu.stopAll.failed" });
    }
  };
  const asking = state.phase === "confirm" || state.phase === "sending";
  const text = asking ? t("headerMenu.stopAll.confirm") : state.phase === "started" ? t("headerMenu.stopAll.started") : state.phase === "refused" ? t(state.message) : "";
  const button = `inline-flex min-h-[28px] items-center rounded-[6px] px-2 py-0.5 text-[12px] font-semibold disabled:opacity-60 ${FOCUS}`;
  return (
    <div data-stop-all-phase={state.phase} className={`${WITHIN} ml-2 px-2 pb-1.5`}>
      <p data-stop-all-text="" role={asking ? undefined : "status"} className={`text-[12px] font-normal leading-snug text-secondary`}>{text}</p>
      {asking ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <button type="button" data-stop-all-go="" disabled={state.phase === "sending"} className={`${button} bg-danger text-white hover:opacity-90`} onClick={() => void stop()}>
            {state.phase === "sending" ? t("headerMenu.stopAll.stopping") : t("headerMenu.stopAll.go")}
          </button>
          <button type="button" data-stop-all-cancel="" disabled={state.phase === "sending"} className={`${button} text-primary hover:bg-sunken`} onClick={onCancel}>
            {t("headerMenu.stopAll.cancel")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The desktop row: the question opens under it. A stop once asked keeps its answer there. */
function StopAllRow() {
  const { t } = useLocale();
  const mayStop = useMayStop();
  const [open, setOpen] = useState(false);
  const [held, setHeld] = useState(false);
  const onPhase = useCallback((phase: StopPhase["phase"]) => setHeld(phase === "sending" || phase === "started"), []);
  if (!mayStop) return null;
  return (
    <div data-header-menu-stop-all="">
      <button type="button" data-rail-menu-stop-all="" aria-expanded={open} className={ROW} onClick={() => { if (!held) setOpen((was) => !was); }}>
        <Icon icon={Power} />
        <Title>{t("headerMenu.stopAll")}</Title>
      </button>
      {open ? <StopAllQuestion onCancel={() => setOpen(false)} onPhase={onPhase} /> : null}
    </div>
  );
}

/** The desktop panel's contents; the trigger and the dismissal stay with the rail's header. */
export function HeaderMenuPanel({ project, onClose }: { project: string | null; onClose: () => void }) {
  const contributions = useSettingsContributions();
  const { t, locale } = useLocale();
  /* A place that asked for a key opened this menu on «Keys» at that key. */
  const [view, setView] = useState<View>(() => pendingKeys() ? "keys" : "rest");
  const [focusKey, setFocusKey] = useState<KeyId | null>(() => pendingKeys()?.key ?? null);
  const [focusSeq, setFocusSeq] = useState(0);
  /* The feature whose provider page is open, and the one whose row back returns focus to. */
  const [service, setService] = useState<ServiceFeature>("asks");
  useEffect(() => {
    settleKeys();
    return onOpenKeys(({ key }) => { settleKeys(); setFocusKey(key); setFocusSeq((seq) => seq + 1); setView("keys"); });
  }, []);
  const [helpOpen, setHelpOpen] = useState(false);
  /* Passive: the app's session guard loads the team view once per page. */
  const team = useTeamView({ load: false });
  const teamMe = team?.mode === "team" ? team.me : null;
  const [push, setPush] = useState({ supported: false, enabled: false });
  const onPushStatus = useCallback((status: { supported: boolean; enabled: boolean }) => setPush(status), []);
  const panel = useRef<HTMLDivElement | null>(null);
  /* Where focus goes after a swap: the back row of a page that opened, or the row that opened the page left. */
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    if (!focusNext.current) return;
    panel.current?.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = null;
  }, [view]);
  const open = (next: View) => { focusNext.current = "[data-rail-menu-back]"; setFocusKey(null); setView(next); };
  const back = () => {
    if (view === "rest") return;
    /* «Import keys» has no row of its own on the page it returns to: focus lands on that page's back row. */
    focusNext.current = view === "keysImport" ? "[data-rail-menu-back]" : view === "service" ? `[data-openai-service="${service}"]` : `[data-rail-menu-${view}]`;
    setView(PARENT[view]);
  };
  const act = (run: () => void) => () => { onClose(); run(); };
  const pushLabel = !push.supported ? t("rail.menuNotificationsUnavailable") : push.enabled ? t("rail.menuNotificationsOn") : t("rail.menuNotificationsOff");
  const settingsItems = HEADER_LAYOUTS.desktop.rows.flatMap((row) => (row.kind === "page" ? row.items : []))
    .filter((item) => item !== "memory" || project);
  const helpItems = HEADER_LAYOUTS.desktop.rows.flatMap((row) => (row.kind === "fold" ? row.items : []));

  const settingsRow = (item: HeaderItem): ReactNode => {
    switch (item) {
      case "language":
        return (
          <div key={item} data-header-menu-language="" className={STILL}>
            <Icon icon={Languages} />
            <Title>{t("rail.menuLanguage")}: {locale === "en" ? "English" : "Українська"}</Title>
            <LanguageToggle />
          </div>
        );
      case "push":
        return (
          <div key={item} data-header-menu-push="" className={STILL}>
            <Icon icon={Bell} />
            <Title>{pushLabel}</Title>
            <PushBell onStatus={onPushStatus} />
          </div>
        );
      case "memory":
        return (
          <button key={item} type="button" data-rail-menu-memory="" className={`${ROW} py-1`} onClick={() => open("memory")}>
            <Icon icon={Brain} />
            <TwoLines title={t("headerMenu.memory")} state={<MemoryStateWord />} />
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        );
      case "memorySource":
        return <MemorySourceRow key={item} />;
      case "key":
        return (
          <button key={item} type="button" data-rail-menu-keys="" className={`${ROW} py-1`} onClick={() => open("keys")}>
            <Icon icon={KeyRound} />
            <TwoLines title={t("keys.title")} state={<KeysStateWord />} />
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        );
      case "mapping":
        return <button key={item} type="button" data-rail-menu-agent-mapping="" className={ROW} onClick={act(() => openOnboarding("mapping"))}><Icon icon={SlidersHorizontal} /><Title>{t("headerMenu.mapping")}</Title></button>;
      case "workers":
        return <WorkerLimitSettingsRow key={item} project={project} />;
      case "linked":
        return <button key={item} type="button" data-rail-menu-linked-settings="" className={ROW} onClick={act(openLinkedSettings)}><Icon icon={Link2} /><Title>{t("links.title")}</Title></button>;
      case "ping":
        return <button key={item} type="button" data-rail-menu-ping="" className={ROW} onClick={act(openTelemetrySettings)}><Icon icon={ShieldCheck} /><Title>{t("headerMenu.ping")}</Title></button>;
      default:
        return null;
    }
  };

  const backRow = (title: string) => (
    <button
      type="button"
      data-rail-menu-back=""
      className={`mb-1 flex w-full min-h-[30px] items-center gap-1.5 rounded-t-[8px] border-b border-border px-2 py-1.5 text-left text-[12px] hover:bg-sunken ${FOCUS}`}
      onClick={back}
    >
      <ChevronLeft className="h-4 w-4 shrink-0 text-secondary" aria-hidden />
      <span className="shrink-0 font-semibold text-secondary">{t("headerMenu.back")}</span>
      <span aria-hidden className="shrink-0 text-muted">·</span>
      <span className="min-w-0 flex-1 truncate font-bold text-primary">{title}</span>
    </button>
  );

  return (
    <MemoryReadingProvider project={project}>
      <div ref={panel} data-header-menu="" data-header-menu-view={view}>
        {view === "settings" ? (
          <div data-header-menu-page="settings">
            {backRow(t("headerMenu.settings"))}
            {settingsItems.map(settingsRow)}
            <EnterNewlineRow variant="menu" />
            {contributions.map(({ id, Component }) => <Component key={id} variant="menu" />)}
          </div>
        ) : view === "memory" ? (
          <div data-header-menu-page="memory">
            {backRow(t("headerMenu.memory"))}
            <MemoryPanel />
          </div>
        ) : view === "keys" ? (
          <div data-header-menu-page="keys">
            {backRow(t("keys.title"))}
            <KeysMenuPage focusKey={focusKey} focusSeq={focusSeq} onImport={() => open("keysImport")} onOpenService={(feature) => { setService(feature); open("service"); }} />
          </div>
        ) : view === "service" ? (
          <div data-header-menu-page="openai-service">
            {backRow(featureName(t, service))}
            <OpenAiFeaturePage feature={service} />
          </div>
        ) : view === "keysImport" ? (
          <div data-header-menu-page="keys-import">
            {backRow(t("keys.import"))}
            <KeysImportPage />
          </div>
        ) : (
          <>
            <div role="group" aria-label={t("headerMenu.cells")} data-header-menu-cells="" className="grid grid-cols-3 gap-0.5 pb-1">
              {/* Members, who did what, sessions and invitations (sign-in-and-team §6.9). */}
              <ClientNavLink href="/team" data-rail-menu-team="" title={t("team.menu")} className={CELL}><Users className="h-4 w-4 shrink-0" aria-hidden /><span className="max-w-full truncate">{t("headerMenu.cell.team")}</span></ClientNavLink>
              {/* Every project's HTML and Markdown reports, opened in the artifact preview. */}
              <ClientNavLink href="/reports" data-rail-menu-reports="" title={t("fork.reports.menu")} className={CELL}><FileText className="h-4 w-4 shrink-0" aria-hidden /><span className="max-w-full truncate">{t("fork.reports.menu")}</span></ClientNavLink>
              {/* #2007: how this install updates itself. */}
              <button type="button" data-rail-menu-update="" title={t("selfUpdate.menu")} className={CELL} onClick={act(openSelfUpdate)}><CircleArrowUp className="h-4 w-4 shrink-0" aria-hidden /><span className="max-w-full truncate">{t("headerMenu.cell.update")}</span></button>
            </div>
            <button type="button" data-rail-menu-settings="" className={`${ROW} ${project ? "py-1" : ""}`} onClick={() => open("settings")}>
              <Icon icon={Settings} />
              {project ? <TwoLines title={t("headerMenu.settings")} state={<MemoryStateWord short />} /> : <Title>{t("headerMenu.settings")}</Title>}
              <Count n={settingsItems.length + FORK_SETTINGS_ROW_COUNT + contributions.length} />
              <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            </button>
            {/* #1876: the setup guide; #2166: the interface walk. */}
            <button type="button" data-rail-menu-help="" aria-expanded={helpOpen} className={ROW} onClick={() => setHelpOpen((was) => !was)}>
              <Icon icon={LifeBuoy} />
              <Title>{t("headerMenu.help")}</Title>
              <Count n={helpItems.length + FORK_HELP_ROW_COUNT} />
              {helpOpen ? <ChevronUp className="h-4 w-4 shrink-0 text-muted" aria-hidden /> : <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden />}
            </button>
            {helpOpen ? (
              <div role="group" aria-label={t("headerMenu.help")}>
                <button type="button" data-rail-menu-setup-guide="" className={`${ROW} ${WITHIN}`} onClick={act(() => openOnboarding("guide"))}><Icon icon={Compass} /><Title>{t("onboarding.menu.guide")}</Title></button>
                <button type="button" data-rail-menu-interface-walk="" className={`${ROW} ${WITHIN}`} onClick={act(startInterfaceWalk)}><Icon icon={Route} /><Title>{t("onboarding.menu.walk")}</Title></button>
                <ForkKeysHelpRow className={`${ROW} ${WITHIN}`} onOpen={act(openForkKeysHelp)} />
              </div>
            ) : null}
            <StopAllRow />
            {teamMe ? (
              <button type="button" data-rail-menu-sign-out="" className={`${ROW} text-secondary hover:text-primary`} onClick={act(() => void signOutMember())}>
                <Icon icon={LogOut} />
                <Title>{t("team.signOut", { name: teamMe.name })}</Title>
              </button>
            ) : null}
          </>
        )}
      </div>
    </MemoryReadingProvider>
  );
}

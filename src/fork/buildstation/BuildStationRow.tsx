"use client";

import { useState, useSyncExternalStore } from "react";
import { Hammer } from "lucide-react";
import { ProjectSettingRow } from "@/components/ProjectSettingRow";
import { useLocale } from "@/lib/i18n";
import { useActiveBuilds } from "./activeBuilds";
import { clearApiKey, loadApiKey, onApiKeyChange, saveApiKey, verifyApiKey } from "./client";

export const FORK_BUILDSTATION_ROW_COUNT = 1;

export function BuildStationRow({ variant }: { variant: "menu" | "inline" }) {
  const { t } = useLocale();
  const hasKey = useSyncExternalStore(onApiKeyChange, () => !!loadApiKey(), () => false);
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useActiveBuilds().count ?? 0;

  const handleSave = async () => {
    const typed = input.trim();
    if (!typed) return;
    setVerifying(true);
    setError(null);
    const result = await verifyApiKey(typed);
    setVerifying(false);
    if (result === "valid") {
      saveApiKey(typed);
      setEditing(false);
      setInput("");
    } else {
      setError(t(result === "rejected" ? "fork.buildstation.apiKeyRejected" : result === "unreachable" ? "fork.buildstation.apiKeyUnreachable" : "fork.buildstation.apiKeyCheckFailed"));
    }
  };

  const handleClear = () => {
    clearApiKey();
    setEditing(false);
    setInput("");
    setError(null);
  };

  if (editing) {
    return (
      <div data-fork-buildstation-setup="" className="flex flex-col gap-1.5 px-3 py-2">
        <div className="flex items-center gap-2">
          <Hammer className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          <span className="text-body font-semibold text-primary">{t("fork.buildstation.title")}</span>
        </div>
        <input
          data-fork-buildstation-key-input=""
          type="password"
          autoComplete="off"
          autoFocus
          placeholder={t("fork.buildstation.apiKeyPlaceholder")}
          onInput={(e) => { setInput(e.currentTarget.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") void handleSave(); if (e.key === "Escape") setEditing(false); }}
          value={input}
          className="h-9 w-full rounded-control border border-border bg-canvas px-2.5 text-ui font-semibold text-primary placeholder:font-normal placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        />
        {error && <span className="text-caption font-semibold text-danger">{error}</span>}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={verifying || !input.trim()}
            onClick={() => void handleSave()}
            className="h-8 rounded-control bg-accent px-3 text-label font-bold text-white disabled:opacity-50"
          >
            {verifying ? t("fork.buildstation.verifying") : t("fork.buildstation.save")}
          </button>
          {hasKey && (
            <button
              type="button"
              onClick={handleClear}
              className="h-8 rounded-control border border-border px-3 text-label font-bold text-danger"
            >
              {t("fork.buildstation.clear")}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <ProjectSettingRow
      label={t("fork.buildstation.title")}
      hint={hasKey ? (running ? `${t("fork.buildstation.connected")} · ${t("fork.buildstation.running", { count: running })}` : t("fork.buildstation.connected")) : t("fork.buildstation.apiKey")}
      enabled={hasKey}
      disabled={false}
      failed={false}
      variant={variant}
      icon={variant === "menu" ? Hammer : undefined}
      rowProps={{ "data-fork-buildstation": hasKey ? "on" : "off" }}
      switchProps={{ "data-fork-buildstation-switch": "", onClick: () => setEditing(true) }}
    />
  );
}

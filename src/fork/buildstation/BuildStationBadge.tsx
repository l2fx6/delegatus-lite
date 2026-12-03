"use client";

import { Hammer } from "lucide-react";

import { useLocale } from "@/lib/i18n";

import { useActiveBuilds } from "./activeBuilds";

/**
 * How many BuildStation builds are running, in the rail header. Nothing shows
 * while no key is configured or no build is running; a failed poll keeps the
 * last count and says so in the tooltip.
 */
export function BuildStationBadge() {
  const { t } = useLocale();
  const { count, failed } = useActiveBuilds();
  if (!count) return null;
  const title = failed ? `${t("fork.buildstation.activeBuilds", { count })} — ${t("fork.buildstation.activeBuildsStale")}` : t("fork.buildstation.activeBuilds", { count });
  return (
    <span
      data-fork-buildstation-badge=""
      data-stale={failed ? "" : undefined}
      title={title}
      aria-label={title}
      role="status"
      className={`flex h-[22px] shrink-0 items-center gap-1 rounded-full border border-border bg-canvas px-1.5 text-[11px] font-semibold tabular-nums text-secondary ${failed ? "opacity-60" : ""}`}
    >
      <Hammer className="h-3 w-3" aria-hidden />
      <span aria-hidden>{count}</span>
    </span>
  );
}

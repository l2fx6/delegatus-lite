"use client";

import { Download, Upload } from "lucide-react";
import { useLocale } from "@/lib/i18n";

export function TemplateLibraryControls({ hasTemplates, onImport, onExport }: {
  hasTemplates: boolean;
  onImport: () => void;
  onExport: () => void;
}) {
  const { t } = useLocale();
  const button = "inline-flex min-h-8 pointer-coarse:min-h-11 items-center gap-1 rounded-control px-2 text-label font-semibold text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40";
  return <div className="mt-1 flex flex-wrap items-center gap-2">
    <span className="flex-1 text-caption font-semibold uppercase tracking-wide text-muted">{t("fork.pipelines.customSection")}</span>
    <button type="button" onClick={onExport} disabled={!hasTemplates} className={button}><Download className="h-3.5 w-3.5" aria-hidden />{t("fork.pipelines.exportTemplates")}</button>
    <button type="button" onClick={onImport} className={button}><Upload className="h-3.5 w-3.5" aria-hidden />{t("fork.pipelines.importTemplates")}</button>
  </div>;
}

"use client";

import { Workflow } from "lucide-react";
import { useLocale } from "@/lib/i18n";

export function NewPipelineButton({ onClick, row = false }: { onClick: () => void; row?: boolean }) {
  const { t } = useLocale();
  const button = <button type="button" className="btn" data-new-pipeline="" onClick={onClick}>
    <Workflow className="h-4 w-4 shrink-0" aria-hidden />
    <span className="whitespace-nowrap">{t("fork.pipeline.new")}</span>
  </button>;
  return row ? <div className="flex h-12 shrink-0 items-center justify-end border-b border-border px-3" data-pipeline-entry-row="">{button}</div> : button;
}

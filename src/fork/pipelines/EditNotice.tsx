"use client";

import { useLocale } from "@/lib/i18n";
import { useLayoutEffect, useRef } from "react";

export function EditNotice({ problem, reload, reapply }: { problem: "changed" | "unknown"; reload: () => void; reapply?: () => void }) {
  const { t } = useLocale();
  const notice = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    notice.current?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }, [problem]);
  return <div ref={notice} className="flex shrink-0 flex-col gap-2 border border-warning/40 bg-warning/10 p-2 text-label text-primary" role="alert" data-pipeline-edit-conflict={problem}>
    <span>{t(problem === "changed" ? "fork.pipeline.changed" : "fork.pipeline.unknown")}</span>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="btn" onClick={reload}>{t("fork.pipeline.reload")}</button>
      {problem === "changed" && reapply ? <button type="button" className="btn" onClick={reapply}>{t("fork.pipeline.reapply")}</button> : null}
    </div>
  </div>;
}

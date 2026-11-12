"use client";

import { useLocale } from "@/lib/i18n";

/** Knowledge and Memory in the first release: their empty states only. The
    shelf (lane 1c) and the learned rules (lane 1f) fill these tabs. */
export function AgentEmptyTab({ kind }: { kind: "knowledge" | "memory" }) {
  const { t } = useLocale();
  return (
    <div data-agent-empty={kind} className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <h3 className="text-ui font-bold text-primary">{t(`agent.${kind}.emptyTitle`)}</h3>
      <p className="max-w-[420px] text-ui leading-snug text-secondary">{t(`agent.${kind}.emptyBody`)}</p>
    </div>
  );
}

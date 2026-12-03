"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { X } from "lucide-react";

import { focusHandoffBus, type FocusHandoffBus } from "@/components/attention/focusHandoffBus";
import { useLocale } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import { parseEntityFragment } from "./entityFragment";
import { revealEntity, type RevealClock } from "./reveal";

/* The desktop's half of `#task=<id>` and `#pipeline=<id>` (audit F14). Every
   fragment the operator lands on — a pasted link, an edit of the address bar,
   Back and Forward — selects the project the card lives in and shows the card.
   The address is the history entry: this host writes none, so Back from a card
   opened by its link returns to what stood before it. */

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

const readHash = () => window.location.hash;
const serverHash = () => "";

export interface EntityFragmentHostProps {
  loaded: boolean;
  tasks: readonly Pick<BoardTask, "id" | "project">[];
  pipelines: readonly Pick<Pipeline, "id" | "project">[];
  bus?: Pick<FocusHandoffBus, "board" | "shell">;
  clock?: RevealClock;
}

export function EntityFragmentHost({ loaded, tasks, pipelines, bus = focusHandoffBus, clock }: EntityFragmentHostProps) {
  const { t } = useLocale();
  const hash = useSyncExternalStore(subscribe, readHash, serverHash);
  const ref = useMemo(() => parseEntityFragment(hash), [hash]);
  const target = ref ? (ref.kind === "task" ? tasks : pipelines).find((entity) => entity.id === ref.id) ?? null : null;
  const visited = useRef<string | null>(null);
  const handled = useRef(false);
  const turn = useRef(0);
  const [failed, setFailed] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  /* Every move to another address starts the notice's state afresh: coming back
     to an address, even one that could not be opened, opens it again. */
  const [seen, setSeen] = useState(hash);
  if (seen !== hash) {
    setSeen(hash);
    setFailed(null);
    setDismissed(null);
  }

  useEffect(() => () => { turn.current += 1; }, []);

  useEffect(() => {
    if (visited.current !== hash) {
      visited.current = hash;
      handled.current = false;
      /* A reveal still waiting for the previous address is no longer wanted. */
      turn.current += 1;
    }
    if (!ref || handled.current || !target) return;
    handled.current = true;
    const mine = ++turn.current;
    void revealEntity(ref, target.project, { bus, clock, current: () => turn.current === mine }).then((result) => {
      if (result === "missing" && turn.current === mine) setFailed(hash);
    });
  }, [hash, ref, target, bus, clock]);

  const gone = ref !== null && ((loaded && !target) || failed === hash) && dismissed !== hash;
  if (!gone || !ref) return null;
  return (
    <div className="pointer-events-none fixed bottom-6 right-4 z-40 w-max max-w-[min(520px,calc(100vw-288px))]" role="status" data-entity-fragment-notice={ref.kind}>
      <div className="pointer-events-auto flex items-start gap-2 rounded-[12px] border border-warning/45 bg-warning-soft py-2 pl-3.5 pr-2 text-[12px] font-semibold leading-snug text-warning shadow-1 backdrop-blur">
        <span className="min-w-0 flex-1">{t(ref.kind === "task" ? "fork.addresses.taskMissing" : "fork.addresses.pipelineMissing")}</span>
        <button
          type="button"
          onClick={() => setDismissed(hash)}
          aria-label={t("viewer.closeNotification")}
          className="rounded-full p-0.5 hover:bg-warning/15"
          data-entity-fragment-dismiss
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
    </div>
  );
}

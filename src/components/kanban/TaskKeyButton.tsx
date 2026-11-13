"use client";

import { useEffect, useRef, useState } from "react";

import { copyText } from "@/components/feed/CopyButton";
import { useLocale } from "@/lib/i18n";

/** How long the confirmation stays on the key. */
export const TASK_KEY_NOTE_MS = 1500;

/** The task's key on its card as a button that copies exactly the key
    (operator, 2026-11-13). The click is the code's own: it never reaches the
    card, so it opens, selects, drags and folds nothing. A native button, so
    Enter and Space copy it with no key handler of ours. */
export function TaskKeyButton({ taskKey }: { taskKey: string }) {
  const { t } = useLocale();
  const [note, setNote] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const label = t("kanban.copyTaskKey", { key: taskKey });
  const noteText = note ? t(note === "copied" ? "kanban.taskKeyCopied" : "kanban.taskKeyNotCopied") : "";
  return (
    <span className="task-key-wrap">
      <button
        type="button"
        className="task-key"
        data-task-key={taskKey}
        data-no-drag=""
        aria-label={label}
        title={noteText || label}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={async (event) => {
          event.stopPropagation();
          const ok = await copyText(taskKey);
          if (!mounted.current) return;
          if (timer.current) clearTimeout(timer.current);
          setNote(ok ? "copied" : "failed");
          timer.current = setTimeout(() => { timer.current = null; setNote(null); }, TASK_KEY_NOTE_MS);
        }}
      >
        {taskKey}
      </button>
      {/* The confirmation sits on the key's own box, so it covers no other text
          and the key keeps its width; the words are the title and the status. */}
      {note && <span className="task-key-mark" data-task-key-mark={note} aria-hidden="true">{note === "copied" ? "\u2713" : "\u2715"}</span>}
      {/* Always mounted so assistive tech announces the text when it fills in. */}
      <span className="task-key-note" role="status" data-task-key-note={note ?? undefined}>{noteText}</span>
    </span>
  );
}

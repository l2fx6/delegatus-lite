import { OVERVIEW } from "@/components/projectModel";
import { currentFocusEntry, parseFocusHistoryState, recordFocusNavigation, type FocusNavigationFile } from "@/lib/navigation/focusHistory";

/* The agent window and the browser's Back (audit F15). Opening an agent from
   the board is a deliberate gesture, so it takes one history step, and Back
   (⌘[, the mouse's side button) takes it back: the window closes and the board
   is where it was. Opens the operator did not make — a focus handoff, a launch
   landing — never come here, so they add nothing to the stack. */

/** One typed step for an agent opened from the board. A repeat of the entry the
    tab already stands on coalesces (`decideFocusAction`), which is also why an
    open the Viewer already recorded (a focus request) adds no second step. */
export function recordWindowOpen(file: FocusNavigationFile, project: string): void {
  if (typeof window === "undefined") return;
  /* A tab that arrived with no fragment stands on a board its URL does not
     name; Back onto that entry would read the empty fragment as the overview
     (the Viewer's hashchange rule). Name the board before leaving it. */
  if (!currentFocusEntry() && !window.location.hash && project !== OVERVIEW) {
    window.history.replaceState(window.history.state, "", `#p=${encodeURIComponent(project)}`);
  }
  recordFocusNavigation(file, project);
}

/** Whether a traversal onto `state` should close an open window. A typed entry
    names a conversation, and the Viewer's replay opens it; anything else is a
    board entry, and the window does not belong on it. */
export function closesWindowOnTraversal(state: unknown, windowOpen: boolean): boolean {
  return windowOpen && parseFocusHistoryState(state) === null;
}

export function attachWindowBack(isOpen: () => boolean, close: () => void): () => void {
  const onPop = (event: PopStateEvent) => {
    if (closesWindowOnTraversal(event.state, isOpen())) close();
  };
  window.addEventListener("popstate", onPop);
  return () => window.removeEventListener("popstate", onPop);
}

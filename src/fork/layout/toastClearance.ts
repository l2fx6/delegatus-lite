import { useEffect } from "react";

export const FORK_TOAST_ROOM_VAR = "--fork-toast-room";
const FOLDED_TOP_SEAT = '[data-kanban-seat][data-collapsed="1"]:not([data-placement="side"])';

/* The room the board page leaves above its content: what reaches from the page's top edge down to 8 px under the toast, or 0. */
export function toastRoom(toastBottom: number, pageTop: number, gap = 8): number {
  if (!Number.isFinite(toastBottom) || !Number.isFinite(pageTop)) return 0;
  return Math.max(0, Math.ceil(toastBottom + gap - pageTop));
}

/* While a desktop toast is up over a folded top seat, the board page starts below the toast, so the seat's name and unfold button, and the tabs under them, stay uncovered. */
export function useToastClearance(): void {
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    let frame = 0;
    const update = () => {
      frame = 0;
      const toast = document.querySelector<HTMLElement>("[data-attention-toast]");
      const seat = toast ? document.querySelector<HTMLElement>(FOLDED_TOP_SEAT) : null;
      const page = seat?.closest<HTMLElement>(".kb-page") ?? null;
      const room = toast && page ? toastRoom(toast.getBoundingClientRect().bottom, page.getBoundingClientRect().top) : 0;
      if (room > 0) root.style.setProperty(FORK_TOAST_ROOM_VAR, `${room}px`);
      else root.style.removeProperty(FORK_TOAST_ROOM_VAR);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-collapsed", "data-placement"] });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      mutations.disconnect();
      window.removeEventListener("resize", schedule);
      if (frame) window.cancelAnimationFrame(frame);
      root.style.removeProperty(FORK_TOAST_ROOM_VAR);
    };
  }, []);
}

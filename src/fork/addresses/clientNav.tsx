"use client";

import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { useCallback, useContext, type AnchorHTMLAttributes, type MouseEvent } from "react";

/* Client-side navigation for the rail menu's Activity and Team (audit F16).
   They were plain anchors, so every visit threw the document away: the board's
   state, the open windows and a running voice call went with it. The app router
   navigates inside the same document. It is read from its context rather than
   through `useRouter`, which throws where no app router is mounted (the
   fixtures the evidence drivers render); there the link is a plain anchor, as
   it was. */

type Router = { push(href: string): void };

/** A click the page should handle itself: the primary button with no modifier, on a link that stays in this tab. */
export function isPlainClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented">, target?: string | null): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  return !target || target === "_self";
}

/** `navigate(href)` goes through the app router, or loads the page when there is none. Its identity follows the router's, which the app keeps stable. */
export function useClientNavigate(): (href: string) => void {
  const router = useContext(AppRouterContext) as Router | null;
  return useCallback((href: string) => {
    if (router) router.push(href);
    else window.location.assign(href);
  }, [router]);
}

export function ClientNavLink({ href, onClick, target, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const router = useContext(AppRouterContext) as Router | null;
  return (
    <a
      {...rest}
      href={href}
      target={target}
      onClick={(event) => {
        onClick?.(event);
        if (!router || !isPlainClick(event, target)) return;
        event.preventDefault();
        router.push(href);
      }}
    />
  );
}

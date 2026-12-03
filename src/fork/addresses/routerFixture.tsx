import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { ReactElement } from "react";

/* The evidence fixtures render the Viewer with no app router, so Activity and
   Team fall back to plain anchors there. A fixture opened with `?router=1`
   mounts the Viewer inside a router that records each push and writes the
   history entry the app router writes, so a driver can tell a client-side
   navigation from a page load (src/fork/addresses/clientNav.tsx). */

export function withStubRouter(node: ReactElement): ReactElement {
  if (!new URLSearchParams(location.search).has("router")) return node;
  const pushes: string[] = [];
  Object.assign(window, { routerPushes: pushes });
  const router = {
    push: (href: string) => {
      pushes.push(href);
      window.history.pushState(null, "", href);
    },
  };
  return <AppRouterContext.Provider value={router as never}>{node}</AppRouterContext.Provider>;
}

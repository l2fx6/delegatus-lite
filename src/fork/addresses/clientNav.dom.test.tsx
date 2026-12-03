import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost/", width: 800, height: 600 });
installActEnv();
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = { window: dom, document: dom.document, MutationObserver: dom.MutationObserver };
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; } });
afterAll(() => { for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; } });

const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
const { ClientNavLink, isPlainClick, useClientNavigate } = await import("./clientNav");

let root: Root | null = null;
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  dom.document.body.innerHTML = "";
});

function mount(node: React.ReactNode) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  return act(async () => { root!.render(node); });
}

const click = async (init: Record<string, unknown> = {}) => {
  const link = dom.document.querySelector("a") as unknown as HTMLElement;
  const event = new dom.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  await act(async () => { link.dispatchEvent(event as unknown as Event); });
  return event;
};
const routerFor = (pushed: string[]) => ({ push: (href: string) => { pushed.push(href); } }) as never;

test("a plain click goes through the app router and keeps the document", async () => {
  const pushed: string[] = [];
  await mount(<AppRouterContext.Provider value={routerFor(pushed)}><ClientNavLink href="/activity" data-x="1">Activity</ClientNavLink></AppRouterContext.Provider>);
  const event = await click();
  expect(pushed).toEqual(["/activity"]);
  expect(event.defaultPrevented).toBe(true);
});

test("a modified click or another target is left to the browser", async () => {
  const pushed: string[] = [];
  await mount(<AppRouterContext.Provider value={routerFor(pushed)}><ClientNavLink href="/team" target="_blank">Team</ClientNavLink></AppRouterContext.Provider>);
  expect((await click()).defaultPrevented).toBe(false);
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
    expect(isPlainClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...init }, null)).toBe(false);
  }
  expect(pushed).toEqual([]);
});

test("with no app router the link stays an ordinary anchor", async () => {
  await mount(<ClientNavLink href="/team" title="Team">Team</ClientNavLink>);
  const event = await click();
  expect(event.defaultPrevented).toBe(false);
  const link = dom.document.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("/team");
  expect(link.getAttribute("title")).toBe("Team");
});

test("the navigate function keeps one identity while the app's router does, and follows it", async () => {
  const pushed: string[] = [];
  const seen: ((href: string) => void)[] = [];
  function Probe({ tick }: { tick: number }) {
    const navigate = useClientNavigate();
    useEffect(() => { seen.push(navigate); }, [navigate, tick]);
    return null;
  }
  const router = routerFor(pushed);
  const tree = (tick: number) => <AppRouterContext.Provider value={router}><Probe tick={tick} /></AppRouterContext.Provider>;
  await mount(tree(0));
  await act(async () => { root!.render(tree(1)); });
  expect(new Set(seen).size).toBe(1);
  seen[0]!("/team");
  expect(pushed).toEqual(["/team"]);
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost/", width: 1502, height: 806 });
installActEnv();
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, MutationObserver: dom.MutationObserver,
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
beforeAll(() => { for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; } });
afterAll(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

const { useToastClearance, FORK_TOAST_ROOM_VAR } = await import("./toastClearance");

function Probe() { useToastClearance(); return null; }

let root: Root | null = null;
const body = () => dom.document.body as unknown as HTMLElement;
const top = () => (dom.document.documentElement as unknown as HTMLElement).style.getPropertyValue(FORK_TOAST_ROOM_VAR);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

function seat(collapsed: boolean, placement: "top" | "side") {
  const page = dom.document.createElement("div");
  page.className = "kb-page";
  page.getBoundingClientRect = () => ({ bottom: 700, top: 48, left: 0, right: 100, width: 100, height: 652, x: 0, y: 48, toJSON() { return {}; } }) as never;
  body().appendChild(page as unknown as Node);
  const element = dom.document.createElement("section");
  element.setAttribute("data-kanban-seat", "p");
  element.setAttribute("data-collapsed", collapsed ? "1" : "0");
  element.setAttribute("data-placement", placement);
  page.appendChild(element);
  return element;
}
function toast() {
  const element = dom.document.createElement("div");
  element.setAttribute("data-attention-toast", "");
  element.getBoundingClientRect = () => ({ bottom: 116, top: 56, left: 0, right: 100, width: 100, height: 60, x: 0, y: 56, toJSON() { return {}; } }) as never;
  body().appendChild(element as unknown as Node);
  return element;
}

beforeEach(async () => {
  body().replaceChildren();
  root = createRoot(body().appendChild(dom.document.createElement("div") as unknown as Node) as HTMLElement);
  await act(async () => { root!.render(<Probe />); });
});
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; });

test("a toast over a folded top seat starts the page below the toast, and goes back when the toast is dismissed", async () => {
  seat(true, "top");
  const shown = toast();
  await settle();
  expect(top()).toBe("76px");
  shown.remove();
  await settle();
  expect(top()).toBe("");
});

test("an expanded seat, a side seat and a missing seat leave the toast where it is", async () => {
  const open = seat(false, "top");
  toast();
  await settle();
  expect(top()).toBe("");
  open.remove();
  seat(true, "side");
  await settle();
  expect(top()).toBe("");
});

test("unfolding the seat moves the toast back", async () => {
  const folded = seat(true, "top");
  toast();
  await settle();
  expect(top()).toBe("76px");
  folded.setAttribute("data-collapsed", "0");
  await settle();
  expect(top()).toBe("");
});

test("unmounting removes the variable", async () => {
  seat(true, "top");
  toast();
  await settle();
  expect(top()).toBe("76px");
  await act(async () => { root!.unmount(); });
  root = createRoot(body().appendChild(dom.document.createElement("div") as unknown as Node) as HTMLElement);
  expect(top()).toBe("");
});

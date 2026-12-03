import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";

const dom = new Window({ url: "http://localhost/", width: 1502, height: 806 });
installActEnv();
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, HTMLTextAreaElement: dom.HTMLTextAreaElement,
  MouseEvent: dom.MouseEvent, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MutationObserver: dom.MutationObserver,
  localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: (q: string) => ({ matches: false, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
for (const key of Object.keys(OVERRIDES)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: OVERRIDES[key] });

const { ForkKeysHost } = await import("./ForkKeysHost");
const { DecisionList } = await import("@/components/decisions/DecisionColumn");
const { PrototypeReview } = await import("@/components/prototypeReview/PrototypeReview");
const { resetDecisionDraftsForTests } = await import("@/components/prototypeReview/decisionDrafts");
const { resetPrototypeReviewStoreForTests } = await import("@/components/prototypeReview/prototypeReviewStore");
const { resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");

const SEAT = `pr_${"a".repeat(32)}`;
const TASK = `pr_${"b".repeat(32)}`;
const media = (id: string, url: string | null) => ({ id: id.repeat(64), mime: "image/png" as const, bytes: 8, available: url !== null, url });
function seatDecision(extra: Partial<OperatorDecisionView> = {}): OperatorDecisionView {
  return { id: SEAT, title: "Deploy tonight?", taskId: null, project: "project-a", createdAt: "2026-10-11T14:42:00.000Z", source: { conversationId: "conversation_seat" }, variants: [],
    questions: [
      { id: "when", text: "When do we deploy?", options: [{ label: "Now", recommended: true }, { label: "Tonight" }, { label: "Tomorrow" }] },
      { id: "what", text: "Which parts?", multiple: true, options: [{ label: "API", recommended: true }, { label: "Web" }, { label: "Docs" }] },
      { id: "why", text: "Anything else?", other: true, options: [{ label: "No", recommended: true }, { label: "Wait for CI" }] },
    ], ...extra };
}
function taskDecision(): OperatorDecisionView {
  return { id: TASK, title: "Update window", taskId: "task-1", taskTitle: "Self-update window", project: "project-a", createdAt: "2026-10-11T14:20:00.000Z", source: { conversationId: "conversation_lane" },
    variants: [{ number: 1, name: "List", description: "By project.", frames: [{ image: media("1", "/api/image?taskId=task-1&prototype=x&media=1"), caption: "" }], videos: [] },
      { number: 2, name: "Summary", description: "Short.", frames: [{ image: media("2", null), caption: "" }], videos: [] }],
    questions: [{ id: "variant", text: "Which variant?", options: [{ label: "1 — List", recommended: true }, { label: "2 — Summary" }, { label: "3 — Neither" }] }] };
}

let root: Root | null = null;
const realFetch = globalThis.fetch;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  globalThis.fetch = realFetch;
  resetDecisionSurfacesForTests();
  resetDecisionDraftsForTests();
  resetPrototypeReviewStoreForTests();
  dom.document.body.innerHTML = "";
});
async function render(node: React.ReactNode) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => root!.render(<><ForkKeysHost />{node}</>));
  return host as unknown as HTMLElement;
}
async function press(target: Element | null, init: ConstructorParameters<typeof dom.KeyboardEvent>[1]): Promise<KeyboardEvent> {
  expect(target).not.toBeNull();
  const event = new dom.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }) as unknown as KeyboardEvent;
  await act(async () => { target!.dispatchEvent(event as unknown as Event); });
  return event;
}
const option = (host: unknown, id: string) => (host as Element).querySelector<HTMLButtonElement>(`[data-prototype-option="${id}"]`)!;
const checked = (host: unknown, id: string) => option(host, id).getAttribute("aria-checked");
const active = () => dom.document.activeElement as unknown as HTMLElement;
const digit = (n: number) => ({ key: String(n), code: `Digit${n}` });
/* On a Mac, Option+2 types «™»: only the physical key says which digit it was. */
const optionDigit = (n: number, key = "™") => ({ key, code: `Digit${n}`, altKey: true });

test("a form with no variants: a digit chooses the answer of the focused question, moves the focus there and keeps one tab stop", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  const event = await press(option(host, "when:0"), digit(2));
  expect(event.defaultPrevented).toBe(true);
  expect(checked(host, "when:1")).toBe("true");
  expect(checked(host, "when:0")).toBe("false");
  expect(active()).toBe(option(host, "when:1"));
  expect(option(host, "when:1").tabIndex).toBe(0);
  expect(option(host, "when:0").tabIndex).toBe(-1);
  expect(option(host, "when:2").tabIndex).toBe(-1);
  /* The Ukrainian layout types the same digit. */
  await press(option(host, "when:1"), { key: "3", code: "Digit3" });
  expect(checked(host, "when:2")).toBe("true");
});

test("a digit past the last answer does nothing and is left to the page", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  const event = await press(option(host, "when:0"), digit(9));
  expect(event.defaultPrevented).toBe(false);
  expect(checked(host, "when:0")).toBe("true");
  expect(active()).toBe(option(host, "when:0"));
});

test("Option and a digit choose the answer too, whatever symbol the layout types", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  const event = await press(option(host, "when:0"), optionDigit(2));
  expect(event.defaultPrevented).toBe(true);
  expect(checked(host, "when:1")).toBe("true");
  await press(option(host, "when:1"), optionDigit(3, "£"));
  expect(checked(host, "when:2")).toBe("true");
  /* Option with a letter is not ours. */
  const other = await press(option(host, "when:2"), { key: "å", code: "KeyA", altKey: true });
  expect(other.defaultPrevented).toBe(false);
});

test("in a question with several answers a digit toggles the answer", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "what:0").focus();
  await press(option(host, "what:0"), digit(2));
  expect(checked(host, "what:1")).toBe("true");
  await press(option(host, "what:1"), digit(3));
  expect(checked(host, "what:2")).toBe("true");
  expect(checked(host, "what:1")).toBe("true");
  await press(option(host, "what:2"), digit(2));
  expect(checked(host, "what:1")).toBe("false");
});

test("the digit reaches the question the focus is in, not another", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "why:0").focus();
  await press(option(host, "why:0"), digit(2));
  expect(checked(host, "why:1")).toBe("true");
  expect(checked(host, "when:0")).toBe("true");
  expect(checked(host, "when:1")).toBe("false");
});

test("a round with thumbnails: a plain digit stays with the variants, Option and a digit choose the answer", async () => {
  const host = await render(<DecisionList project="project-a" initial={[taskDecision()]} />);
  option(host, "variant:0").focus();
  const plain = await press(option(host, "variant:0"), digit(2));
  expect(plain.defaultPrevented).toBe(false);
  expect(checked(host, "variant:0")).toBe("true");
  expect(checked(host, "variant:1")).toBe("false");
  const chosen = await press(option(host, "variant:0"), optionDigit(2));
  expect(chosen.defaultPrevented).toBe(true);
  expect(checked(host, "variant:1")).toBe("true");
  expect(active()).toBe(option(host, "variant:1"));
});

test("a comment field keeps its digits", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  const field = host.querySelector("textarea")!;
  field.focus();
  const event = await press(field, digit(2));
  expect(event.defaultPrevented).toBe(false);
  const withOption = await press(field, optionDigit(2));
  expect(withOption.defaultPrevented).toBe(false);
  expect(checked(host, "when:0")).toBe("true");
});

test("a digit does nothing with Ctrl, Meta or Shift, held down, or outside a question", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  for (const init of [{ ...digit(2), ctrlKey: true }, { ...digit(2), metaKey: true }, { ...digit(2), shiftKey: true }, { ...digit(2), repeat: true }]) {
    const event = await press(option(host, "when:0"), init);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(checked(host, "when:0")).toBe("true");
  const send = host.querySelector("[data-decision-send]")!;
  expect((await press(send, digit(2))).defaultPrevented).toBe(false);
});

test("another modal or the palette above the form keeps the digits", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  const palette = dom.document.createElement("div");
  palette.setAttribute("role", "dialog");
  palette.setAttribute("aria-modal", "true");
  dom.document.body.appendChild(palette);
  const event = await press(option(host, "when:0"), digit(2));
  expect(event.defaultPrevented).toBe(false);
  expect(checked(host, "when:1")).toBe("false");
});

test("a closed form, with its answers disabled, ignores the digit", async () => {
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  const button = option(host, "when:1");
  button.disabled = true;
  option(host, "when:0").focus();
  const event = await press(option(host, "when:0"), digit(2));
  expect(event.defaultPrevented).toBe(false);
  expect(checked(host, "when:1")).toBe("false");
});

test("Cmd+Enter in the comment sends exactly the answer a digit chose", async () => {
  const posts: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    posts.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ project: "project-a", decisions: [] }), { status: 200 });
  }) as typeof fetch;
  const host = await render(<DecisionList project="project-a" initial={[seatDecision()]} />);
  option(host, "when:0").focus();
  await press(option(host, "when:0"), digit(3));
  const field = host.querySelector("textarea")!;
  field.focus();
  await press(field, { key: "Enter", code: "Enter", metaKey: true });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ reviewId: SEAT, answers: expect.arrayContaining([{ questionId: "when", options: [2] }]) });
});

test("the review window: a digit still switches the prototype variant and leaves the answers; Option and a digit choose the answer", async () => {
  const variant = (number: number, name: string) => ({ number, name, description: `${name} layout.`, frames: [{ image: media(String(number), null), caption: "Board" }], videos: [] });
  const read = { taskId: "task-1", waitingReviewId: SEAT, rounds: [{
    id: SEAT, title: "Layout", taskId: "task-1", project: "project-a", createdAt: "2026-10-06T10:00:00.000Z", source: { conversationId: null },
    variants: [variant(1, "Compact"), variant(2, "Roomy")],
    questions: [{ id: "tone", text: "Which tone?", options: [{ label: "Calm" }, { label: "Loud" }, { label: "Quiet" }] }],
  }] };
  globalThis.fetch = (async () => new Response(JSON.stringify(read))) as unknown as typeof fetch;
  const host = await render(<PrototypeReview taskId="task-1" reviewId={null} taskTitle="Layout" onClose={() => {}} />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const dialog = dom.document.querySelector("[data-prototype-review]")!;
  expect(dialog.querySelector("[data-prototype-variants]")).not.toBeNull();
  option(dialog, "tone:0").focus();
  const variantOn = (n: number) => dialog.querySelector(`li[data-prototype-variant="${n}"]`)?.getAttribute("data-chosen");
  const before = variantOn(2);
  const plain = await press(option(dialog, "tone:0"), digit(2));
  expect(plain.defaultPrevented).toBe(true);
  expect(variantOn(2)).not.toBe(before);
  expect(checked(dialog, "tone:0")).toBe("false");
  expect(checked(dialog, "tone:1")).toBe("false");
  const withOption = await press(option(dialog, "tone:0"), optionDigit(2));
  expect(withOption.defaultPrevented).toBe(true);
  expect(checked(dialog, "tone:1")).toBe("true");
  expect(variantOn(2)).not.toBe(before);
  void host;
});

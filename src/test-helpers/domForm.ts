/* Typing and submitting in a happy-dom test: React listens for `input` and
   `submit` events, and sets a field through the prototype's own setter. Under
   happy-dom the `input` alone leaves React's state update pending and the
   keydown behind it flushes it (the way the board's own find-box test types). */
type DomLike = {
  HTMLInputElement: { prototype: object };
  HTMLTextAreaElement?: { prototype: object };
  Event: new (type: string, init?: object) => unknown;
  KeyboardEvent: new (type: string, init?: object) => unknown;
};

export function typeInto(dom: DomLike, element: unknown, value: string): void {
  const prototype = (element as { tagName: string }).tagName === "TEXTAREA" && dom.HTMLTextAreaElement ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
  (element as { focus?: () => void }).focus?.();
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  (element as EventTarget).dispatchEvent(new dom.Event("input", { bubbles: true }) as Event);
  (element as EventTarget).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "s", bubbles: true }) as Event);
}

export function submitForm(dom: { Event: new (type: string, init?: object) => unknown }, form: unknown): void {
  (form as EventTarget).dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as Event);
}

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const store = new Map<string, string>();
const original = { window: Object.getOwnPropertyDescriptor(globalThis, "window"), localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage") };

function restore(name: "window" | "localStorage") {
  const descriptor = original[name];
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete (globalThis as Record<string, unknown>)[name];
}

beforeEach(() => {
  store.clear();
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true, writable: true });
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    configurable: true,
  });
});

afterEach(() => {
  restore("window");
  restore("localStorage");
});

const { clearApiKey, onApiKeyChange, saveApiKey, API_KEY_EVENT } = await import("./client");

describe("API key change notification", () => {
  test("saving and clearing the key tell the listener", () => {
    let heard = 0;
    const off = onApiKeyChange(() => { heard++; });
    saveApiKey("rk_a");
    clearApiKey();
    expect(heard).toBe(2);
    off();
    saveApiKey("rk_b");
    expect(heard).toBe(2);
  });

  test("another tab's change to the key, or to all storage, tells the listener; its other keys do not", () => {
    let heard = 0;
    const off = onApiKeyChange(() => { heard++; });
    const storage = (key: string | null) => Object.assign(new Event("storage"), { key });
    (window as unknown as EventTarget).dispatchEvent(storage("unrelated"));
    expect(heard).toBe(0);
    (window as unknown as EventTarget).dispatchEvent(storage(null));
    expect(heard).toBe(1);
    saveApiKey("rk_d");
    expect(heard).toBe(2);
    const [storedName] = [...store.keys()];
    (window as unknown as EventTarget).dispatchEvent(storage(storedName!));
    expect(heard).toBe(3);
    off();
  });

  test("the event name is the one the listener hears", () => {
    let heard = 0;
    const off = onApiKeyChange(() => { heard++; });
    (window as unknown as EventTarget).dispatchEvent(new Event(API_KEY_EVENT));
    expect(heard).toBe(1);
    off();
  });

  test("without a window nothing is listened to and nothing throws", () => {
    delete (globalThis as Record<string, unknown>).window;
    const off = onApiKeyChange(() => { throw new Error("must not fire"); });
    expect(() => { saveApiKey("rk_c"); off(); }).not.toThrow();
  });
});

import { expect, test } from "bun:test";

test("two bundle instances share bounded metadata and preserve each other's entries", async () => {
  const first: typeof import("./caches") = await import(`${import.meta.dir}/caches.ts?bundle=first`);
  const second: typeof import("./caches") = await import(`${import.meta.dir}/caches.ts?bundle=second`);
  const a = first.globalCache<string>("title-v5");
  a.clear();
  try {
    a.set("fixed-first", "kept by both bundles");
    const b = second.globalCache<string>("title-v5");
    expect(b).toBe(a);
    expect(a.get("fixed-first")).toBe("kept by both bundles");
    b.set("fixed-second", "visible to the first bundle");
    expect(a.get("fixed-second")).toBe("visible to the first bundle");
    for (let n = 0; n < 2048; n++) b.set(`fixed-${n}`, `value-${n}`);
    expect(a.size).toBe(2048);
    expect(a.has("fixed-first")).toBe(false);
    expect(a.has("fixed-second")).toBe(false);
    expect(first.globalCache("title-v5")).toBe(b);
    expect(second.globalCache("title-v5").get("fixed-2047")).toBe("value-2047");
  } finally { a.clear(); }
});

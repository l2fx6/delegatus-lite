import { describe, expect, test, beforeEach } from "bun:test";
import { loadCustomTemplates, saveCustomTemplate, deleteCustomTemplate, generateTemplateId, stagesFromPipeline, exportCustomTemplatesJSON, importCustomTemplatesJSON, type CustomTemplate } from "./customTemplates";

// Minimal localStorage stub
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  },
  configurable: true,
});

beforeEach(() => store.clear());

function template(overrides: Partial<CustomTemplate> = {}): CustomTemplate {
  return {
    id: generateTemplateId(),
    name: "Test pipeline",
    stages: [
      { kind: "run", roleId: "builder", access: "read-write", prompt: "{{task}}" },
      { kind: "run", roleId: "reviewer", access: "read-only", prompt: "{{prev.output}}" },
    ],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("customTemplates", () => {
  test("loads empty when no data stored", () => {
    expect(loadCustomTemplates()).toEqual([]);
  });

  test("saves and loads a template", () => {
    const t = template({ name: "My pipeline" });
    saveCustomTemplate(t);
    const loaded = loadCustomTemplates();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.name).toBe("My pipeline");
  });

  test("updates an existing template by id", () => {
    const t = template({ name: "Original" });
    saveCustomTemplate(t);
    saveCustomTemplate({ ...t, name: "Updated" });
    const loaded = loadCustomTemplates();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.name).toBe("Updated");
  });

  test("deletes a template", () => {
    const t1 = template({ name: "Keep" });
    const t2 = template({ name: "Remove" });
    saveCustomTemplate(t1);
    saveCustomTemplate(t2);
    deleteCustomTemplate(t2.id);
    const loaded = loadCustomTemplates();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.name).toBe("Keep");
  });

  test("handles corrupt localStorage gracefully", () => {
    store.set("fork-custom-pipeline-templates", "not-json");
    expect(loadCustomTemplates()).toEqual([]);
  });

  test("generates unique ids", () => {
    const a = generateTemplateId();
    const b = generateTemplateId();
    expect(a).not.toBe(b);
  });

  test("exportCustomTemplatesJSON serializes all templates", () => {
    saveCustomTemplate(template({ name: "A" }));
    saveCustomTemplate(template({ name: "B" }));
    const json = exportCustomTemplatesJSON();
    const parsed = JSON.parse(json);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].name).toBe("A");
    expect(parsed[1].name).toBe("B");
  });

  test("importCustomTemplatesJSON merges templates by id", () => {
    const t = template({ name: "Existing" });
    saveCustomTemplate(t);
    const incoming = [
      { ...t, name: "Updated" },
      { id: "new-one", name: "New", stages: [{ kind: "run", roleId: "", access: "read-only", prompt: "p" }], createdAt: new Date().toISOString() },
    ];
    const count = importCustomTemplatesJSON(JSON.stringify(incoming));
    expect(count).toBe(2);
    const loaded = loadCustomTemplates();
    expect(loaded).toHaveLength(2);
    expect(loaded.find((x) => x.id === t.id)!.name).toBe("Updated");
    expect(loaded.find((x) => x.id === "new-one")!.name).toBe("New");
  });

  test("importCustomTemplatesJSON rejects non-array and empty", () => {
    expect(() => importCustomTemplatesJSON("{}")).toThrow("Expected an array");
    expect(() => importCustomTemplatesJSON('[{"bad": true}]')).toThrow("No valid templates");
  });

  test("stagesFromPipeline extracts template stages", () => {
    const stages = stagesFromPipeline([
      { kind: "run", role: { roleId: "builder" }, access: "read-write", prompt: "Build it" },
      { kind: "run", role: { roleId: "reviewer" }, access: "read-only", prompt: "Review it" },
      { kind: "run", role: null, prompt: "No role" },
    ]);
    expect(stages).toEqual([
      { kind: "run", roleId: "builder", access: "read-write", prompt: "Build it" },
      { kind: "run", roleId: "reviewer", access: "read-only", prompt: "Review it" },
      { kind: "run", roleId: "", access: "read-only", prompt: "No role" },
    ]);
  });
});

import { expect, test } from "bun:test";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { RuntimeEventInput } from "@/lib/runtime/contracts";
import { notifyPipelineWrite } from "./notifyPipelineWrite";

test("graph writes publish the existing monotonic files revision channel", async () => {
  let revision = 8;
  const events: RuntimeEventInput[] = [];
  const client = {
    filesRevision: async () => revision,
    append: async (event: RuntimeEventInput) => { events.push(event); revision = Number((event.payload as { filesRevision: number }).filesRevision); },
  } as unknown as RuntimeHostClient;
  await Promise.all([notifyPipelineWrite(() => client), notifyPipelineWrite(() => client)]);
  expect(events.map(event => [event.kind, event.scope, event.payload])).toEqual([
    ["files.revision", { type: "system", id: "files" }, { filesRevision: 9 }],
    ["files.revision", { type: "system", id: "files" }, { filesRevision: 10 }],
  ]);
});

test("notification failures never change an accepted write's outcome and do not poison the next notification", async () => {
  await notifyPipelineWrite(() => { throw new Error("client unavailable"); });
  const client = { filesRevision: async () => { throw new Error("disconnected"); } } as unknown as RuntimeHostClient;
  await notifyPipelineWrite(() => client);
  await notifyPipelineWrite(() => null);
  let sent = false;
  await notifyPipelineWrite(() => ({ filesRevision: async () => 10, append: async () => { sent = true; } }) as unknown as RuntimeHostClient);
  expect(sent).toBe(true);
});

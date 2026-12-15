import { expect, test } from "bun:test";
import { taskflowClient, TaskflowError, type FetchPort } from "./taskflowClient";

for (const kind of ["time", "ticket"] as const) for (const failure of ["transport", "body", "json", "500", "400", "429"] as const) test(`${kind}: ${failure} preserves safe classification without response secrets`, async () => {
  const fetchPort: FetchPort = async () => {
    if (failure === "transport") throw new Error("private-content");
    return { status: ["400", "429", "500"].includes(failure) ? Number(failure) : 200,
      text: async () => { if (failure === "body") throw new Error("private-content"); return "private-content"; } };
  };
  const client = taskflowClient("https://tracker.example.com", "synthetic", fetchPort);
  try {
    if (kind === "time") await client.logTime("TSK-1", { minutes: 15, date: "2026-12-10", description: "Work" });
    else await client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" });
    throw new Error("expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(TaskflowError);
    expect((error as TaskflowError).status).toBe(failure === "transport" || failure === "body" ? "unreachable" : failure === "json" ? 200 : Number(failure));
    expect((error as Error).message).not.toContain("private-content");
  }
});

test("valid create and log responses return the server's ids", async () => {
  const client = taskflowClient("https://tracker.example.com", "synthetic", async url => ({ status: 200,
    text: async () => JSON.stringify(url.endsWith("time-logs") ? { id: "log-1", loggedAt: "2026-12-10T12:00:00Z" } : { key: "TSK-100" }) }));
  expect(await client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" })).toBe("TSK-100");
  expect(await client.logTime("TSK-100", { minutes: 15, date: "2026-12-10", description: "Work" })).toEqual({ id: "log-1", loggedAt: "2026-12-10T12:00:00Z" });
});

test("a JSON success without a valid created key remains an ambiguous result", async () => {
  for (const answer of [{}, { key: "invalid" }]) {
    const client = taskflowClient("https://tracker.example.com", "synthetic", async () => ({ status: 200, text: async () => JSON.stringify(answer) }));
    await expect(client.createTicket({ projectSlug: "tsk", title: "Work", description: "Work" })).rejects.toMatchObject({ status: 200 });
  }
});


test("a lost error body preserves the known refusal status", async () => {
  for (const status of [400, 429, 500]) {
    const client = taskflowClient("https://tracker.example.com", "synthetic", async () => ({ status, text: async () => { throw new Error("private-content"); } }));
    await expect(client.logTime("TSK-1", { minutes: 15, date: "2026-12-10", description: "Work" })).rejects.toMatchObject({ status });
  }
});

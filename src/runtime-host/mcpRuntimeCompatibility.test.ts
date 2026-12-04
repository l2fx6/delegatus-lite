import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createViewerMcpHealthProbeServer, createViewerMcpServer, MCP_TOOL_NAMES } from "@/lib/mcp/server";

test("ordinary stdio clients cannot discover the deprecated update bridge", async () => {
  const server = createViewerMcpServer({ async callTool() { throw new Error("no tool call expected"); } });
  const client = new Client({ name: "ordinary-agent", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).not.toContain("suggest_replies");
    expect(MCP_TOOL_NAMES as readonly string[]).not.toContain("suggest_replies");
  } finally { await client.close(); await server.close(); }
});

test("deprecated update bridge: every call refuses with the decision-form route without entering the service", async () => {
  let calls = 0;
  const server = createViewerMcpHealthProbeServer({ async callTool() { calls++; throw new Error("bridge entered active service"); } });
  const client = new Client({ name: "bridge-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    expect(client.getServerCapabilities()?.experimental?.["delegatus/tool-catalog"]).toEqual({ version: 1, tools: [...MCP_TOOL_NAMES] });
    expect((await client.listTools()).tools.some(tool => tool.name === "suggest_replies")).toBe(true);
    expect(MCP_TOOL_NAMES as readonly string[]).not.toContain("suggest_replies");
    for (const args of [{}, { clientRequestId: "bridge-refusal", replies: ["Proceed"], decisionId: "forged-decision", confirm: true }]) {
      const answer = await client.callTool({ name: "suggest_replies", arguments: args });
      expect(answer.isError).toBe(true);
      expect(answer.structuredContent).toMatchObject({ ok: false, code: "tool_retired", retryable: false });
      const refusal = answer.structuredContent as Record<string, unknown>;
      expect(refusal.error).toContain("publish_prototype_review");
      expect(refusal.error).toContain("decision");
    }
    expect(calls).toBe(0);
  } finally { await client.close(); await server.close(); }
});

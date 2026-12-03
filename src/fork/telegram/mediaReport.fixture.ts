import fs from "node:fs";
import path from "node:path";

import { productionDomainDependencies, viewerMcpBindings } from "@/lib/mcp/bindings";
import { McpDispatchVerdictError } from "@/lib/mcp/server";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { setBridgeReports, setReportTelegram } from "@/lib/projects/settings";

const root = process.env.MEDIA_FIXTURE_ROOT!;
const mode = process.env.MEDIA_FIXTURE_MODE;
const project = "repo-" + "a".repeat(32);
persistProjectAliases([{ source: "media-fixture", target: project, displayName: "Delegatus-own" }]);
setReportTelegram(project, mode === "log-only" ? null : { chat: "team-reports", name: "Engineering" }, "operator", "2026-10-01T00:00:00Z");
if (mode === "disabled") setBridgeReports(project, false, "operator", "2026-10-01T00:00:00Z");
const bindings = viewerMcpBindings(undefined, {
  post: async (_pathname, body) => {
    fs.appendFileSync(path.join(root, "sends.jsonl"), JSON.stringify(body) + "\n");
    if (body.op === "send" && mode === "text-failure") throw new McpDispatchVerdictError("Telegram unavailable", { status: 503, code: "telegram_failed" });
    if (body.op === "send" && mode === "destination-change") setReportTelegram(project, null, "operator", "2026-10-01T00:00:00Z");
    if (body.op === "send_media") {
      const images = body.images as { path: string }[];
      fs.copyFileSync(images[0]!.path, path.join(root, "board.png"));
      if (mode === "media-failure") throw new McpDispatchVerdictError("Media refused", { status: 400, code: "photo_invalid" });
    }
    return { messageIds: [body.op === "send" ? 101 : 102], sentBy: { username: mode === "bot-mismatch" ? "other_fixture_bot" : "fixture_reports_bot" } };
  },
}, {
  ...productionDomainDependencies,
  callerAttribution: () => ({ kind: mode === "worker" ? "agent" : "manager", conversationId: "conversation_fixture", role: mode === "worker" ? "builder" : "orchestrator" }),
  callerProject: () => project,
  authorizedSeats: () => [{ project, path: null, conversationId: "conversation_fixture" }],
  operatorLocale: () => "en",
  operatorTimeZone: () => "UTC",
  publicDenyList: () => ({ accounts: [], people: [], local: [], projects: [] }),
});
const result = await bindings.bridge_report({ clientRequestId: "fixture-send", key: "fixture-report", class: "status", summary: "One task is running.", sections: { current: ["Implement board media"] } });
console.log(JSON.stringify(result));

/* Synthetic process probe: never imports productionRunPorts or live sources. */
import fs from "node:fs";
import path from "node:path";
import { mutateLedger, readLedger } from "./ledger";
import { runTimeTracking, type RunPorts } from "./run";
import { advanceClosedThrough, readTimeTrackingSettings } from "./settings";
import { taskflowClient } from "./taskflowClient";

const root = process.env.LLV_STATE_DIR!;
const kind = process.argv[2];
const client = taskflowClient(process.env.PROBE_ORIGIN!, "synthetic");
if (process.argv[3] === "crash") {
  if (kind === "log") {
    const send = client.logTime;
    client.logTime = async (...args) => { await send(...args); process.exit(71); };
  } else {
    const send = client.createTicket;
    client.createTicket = async (...args) => { await send(...args); process.exit(71); };
  }
}
const ports: RunPorts = {
  settings: () => ({ ...readTimeTrackingSettings(), enabled: true, baseUrl: process.env.PROBE_ORIGIN! }),
  apiKey: () => "synthetic", client: () => client,
  repositories: async () => [{ project: "game", defaultTicket: null, scan: {
    root: "/r/game", commonDir: "/r/game/.git", worktrees: new Map(), commits: [
      { sha: "commit-1", at: Date.parse("2026-12-10T09:00:00Z") / 1000, subject: kind === "log" ? "TSK-1 work" : "Work", branch: "main" },
    ],
  } }],
  sessions: async () => kind === "task" ? [{ taskId: "task-1", project: "game", cwd: "/r/game", commonDir: "/r/game/.git", startAt: 0, endAt: 2_000_000_000 }] : [],
  tasks: () => [{ id: "task-1", project: "game", text: "Settings screen" }],
  projectSlug: () => "tsk", historyKeys: async () => [], matcher: () => null,
  readLedger, mutateLedger, advanceClosedThrough,
  now: () => new Date("2026-12-10T20:00:00Z"), timeZone: () => "UTC",
};
try {
  const result = await runTimeTracking(ports);
  fs.writeFileSync(path.join(root, `result-${process.pid}.json`), JSON.stringify(result));
} catch { process.exitCode = 72; }

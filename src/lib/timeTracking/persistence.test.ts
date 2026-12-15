import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeLedger, mutateLedger, readLedger, type EntryStatus } from "./ledger";
import { advanceClosedThrough, logPersistenceFailure, readTimeTrackingSettings, writeTimeTrackingSettings } from "./settings";
import { dueWorkdays, localDate } from "./schedule";

for (const zone of ["UTC", "Europe/Kyiv", "Pacific/Kiritimati", "America/Los_Angeles"]) test(`${zone}: every re-enable skips the disabled interval and never moves a later cursor back`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-settings-"));
  const file = path.join(root, "settings.json");
  const now = new Date("2026-12-15T23:30:00Z");
  const today = localDate(now, zone);
  try {
    await writeTimeTrackingSettings({ enabled: true }, new Date("2026-11-02T12:00:00Z"), "2026-11-02", file);
    await advanceClosedThrough("2026-11-03", file);
    await writeTimeTrackingSettings({ enabled: false }, new Date("2026-11-04T12:00:00Z"), "2026-11-04", file);
    await writeTimeTrackingSettings({ enabled: true }, now, today, file);
    const settings = readTimeTrackingSettings(file);
    expect(dueWorkdays(now, settings.closedThrough!, { workdays: [1, 2, 3, 4, 5], runAt: "19:00", timeZone: zone }).every(date => date >= today)).toBe(true);
    await writeTimeTrackingSettings({ enabled: false, closedThrough: "2026-12-30" }, now, today, file);
    await writeTimeTrackingSettings({ enabled: true, closedThrough: "2026-01-01" }, now, today, file);
    expect(readTimeTrackingSettings(file).closedThrough).toBe("2026-12-30");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("real ledger writer output roundtrips every entry and ticket-write state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ledger-"));
  const file = path.join(root, "ledger.json");
  try {
    await mutateLedger(ledger => {
      ledger.days["2026-12-10"] = { plannedAt: "2026-12-10T20:00:00Z", commits: 5, untracked: 0,
        entries: (["pending", "sending", "unknown", "logged", "failed"] as EntryStatus[]).map(status => ({ ticket: "TSK-1", minutes: 15, description: "Work", project: "game", via: "commit", status, logId: null })) };
      for (const status of ["sending", "unknown", "created", "failed"] as const) ledger.ticketWrites[status] = { status, date: "2026-12-10", title: "Work", project: "game", ...(status === "created" ? { ticket: "TSK-100" } : {}) };
    }, file);
    expect(decodeLedger(fs.readFileSync(file, "utf8"))).toEqual(readLedger(file));
    expect(readLedger(file).days["2026-12-10"].entries.map(entry => entry.status)).toEqual(["pending", "sending", "unknown", "logged", "failed"]);
    expect(Object.values(readLedger(file).ticketWrites).map(write => write.status)).toEqual(["sending", "unknown", "created", "failed"]);
    fs.writeFileSync(file, "broken");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try { expect(() => readLedger(file)).toThrow("ledger unavailable"); expect(log).toHaveBeenCalled(); }
    finally { log.mockRestore(); }
    await expect(mutateLedger(() => {}, file)).rejects.toThrow("ledger unavailable");
    expect(fs.readFileSync(file, "utf8")).toBe("broken");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("failed settings persistence reports a safe error code and keeps the reason private", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-error-"));
  const blocker = path.join(root, "not-a-folder");
  fs.writeFileSync(blocker, "private-content");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await writeTimeTrackingSettings({ enabled: true }, new Date("2026-12-10T12:00:00Z"), "2026-12-10", path.join(blocker, "settings.json"))).toBe(false);
    expect(JSON.stringify(log.mock.calls)).toContain("ENOTDIR");
    logPersistenceFailure("settings-write", Object.assign(new Error("private-content"), { code: "ENOSPC" }));
    expect(JSON.stringify(log.mock.calls)).toContain("ENOSPC");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-content");
    expect(JSON.stringify(log.mock.calls)).not.toContain(root);
  } finally { log.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});

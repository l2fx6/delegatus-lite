import { spawnSync } from "node:child_process";
import { cpuOwnerIdentity } from "./signalSandboxContext";

let bootSession: string | undefined;

/** Completion deadlines use uptime, so their epoch must survive wall-clock
 * corrections. macOS kern.boottime is a wall-clock estimate, not a boot ID.
 * Keep this separate from the existing persisted process-ownership protocol. */
export function gateCompletionBootEpoch(): string | null {
  if (process.platform !== "darwin") return cpuOwnerIdentity(process.pid).bootEpoch ?? null;
  if (bootSession) return bootSession;
  // eslint-disable-next-line no-restricted-syntax -- One bounded kernel boot-session probe; cache only a successful identity.
  const result = spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 2_000 });
  const value = result.status === 0 ? result.stdout?.trim() : undefined;
  if (!value || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) return null;
  bootSession = `darwin:bootsession:${value.toLowerCase()}`;
  return bootSession;
}

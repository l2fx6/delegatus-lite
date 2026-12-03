import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { translate, type Locale } from "@/lib/i18n/core";
import type { BridgeReportClass } from "@/lib/bridge/types";

const exec = promisify(execFile);
export const REPORT_TOPICS: Readonly<Record<string, number>> = {
  "delegatus-own": 2,
  "rings-sand-puzzle": 4,
  "rings-sand-editor-tool": 6,
};

export function reportTopic(projectName: string): number | undefined {
  const key = projectName.toLowerCase();
  return Object.hasOwn(REPORT_TOPICS, key) ? REPORT_TOPICS[key] : undefined;
}

export interface MediaReportContext {
  project: string;
  projectName: string;
  reportId: string;
  reportClass: BridgeReportClass;
  sections: readonly { heading: string; items: readonly string[] }[];
  chat: string;
  topicId?: number;
  messageIds: readonly number[];
  bot?: string;
  locale: Locale;
}

export interface MediaSend {
  chat: string;
  topicId: number;
  clientRequestId: string;
  images: { path: string; caption: string }[];
  replyToMessageId?: number;
  format: "plain";
  silent: true;
}

export interface CaptureRequest {
  project: string;
  output: string;
  scratch: string;
  locale: Locale;
  /** Command captures expose only these already privacy-checked task labels. */
  safeTitles?: readonly string[];
}

export interface MediaReportDependencies {
  expectedBot?: string;
  capture(input: CaptureRequest): Promise<void>;
  telegram_bot_send_media(input: MediaSend): Promise<unknown>;
  handoffDirectory?: string;
  maySend?(): boolean;
}

export type MediaReportResult =
  | { state: "sent" }
  | { state: "skipped"; reason: "project_unmapped" | "topic_mismatch" | "bot_mismatch" | "destination_changed" }
  | { state: "failed"; code: string };

/** Text is already durably sent. This optional attachment never re-sends it.
 * The bot service owns allowlisting, file-root checks, attribution and durable
 * send receipts. Its key is stable across text retries and process restarts. */
export async function sendMediaReport(context: MediaReportContext, dependencies: MediaReportDependencies): Promise<MediaReportResult> {
  const topicId = reportTopic(context.projectName);
  if (!topicId) return { state: "skipped", reason: "project_unmapped" };
  if (context.topicId !== topicId) return { state: "skipped", reason: "topic_mismatch" };
  // The existing tools select the chat's assigned bot. They cannot pin a bot
  // per call, so attach only to text delivered by the privately configured bot.
  const expectedBot = dependencies.expectedBot?.trim().toLowerCase().replace(/^@/, "");
  if (!expectedBot || context.bot?.toLowerCase().replace(/^@/, "") !== expectedBot) return { state: "skipped", reason: "bot_mismatch" };
  if (dependencies.maySend?.() === false) return { state: "skipped", reason: "destination_changed" };

  let directory: string | undefined;
  let scratch: string | undefined;
  try {
    const handoff = dependencies.handoffDirectory ?? path.join(os.homedir(), "handoff");
    await fs.mkdir(handoff, { recursive: true, mode: 0o700 });
    directory = await fs.mkdtemp(path.join(handoff, "board-report-"));
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "board-report-"));
    const output = path.join(directory, "board.png");
    await dependencies.capture({ project: context.project, output, scratch, locale: context.locale });
    const file = await fs.open(output, "r");
    try {
      const signature = Buffer.alloc(8);
      await file.read(signature, 0, 8, 0);
      if (!signature.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || (await file.stat()).size > 10 * 1024 * 1024) {
        return { state: "failed", code: "photo_invalid" };
      }
    } finally { await file.close(); }
    if (dependencies.maySend?.() === false) return { state: "skipped", reason: "destination_changed" };
    const result = await dependencies.telegram_bot_send_media({
      chat: context.chat,
      topicId,
      clientRequestId: `bridge-media:${createHash("sha256").update(context.reportId).digest("hex")}`,
      images: [{ path: output, caption: translate(context.locale, "fork.telegram.boardScreenshot") }],
      ...(context.messageIds[0] ? { replyToMessageId: context.messageIds[0] } : {}),
      format: "plain",
      silent: true,
    });
    if (result && typeof result === "object" && "ok" in result && result.ok === false) {
      return { state: "failed", code: "code" in result && typeof result.code === "string" ? result.code : "telegram_failed" };
    }
    if (!result || typeof result !== "object" || !("messageIds" in result) || !Array.isArray(result.messageIds)
      || !result.messageIds.length || !result.messageIds.every(id => Number.isSafeInteger(id) && id > 0)) {
      return { state: "failed", code: "send_uncertain" };
    }
    return { state: "sent" };
  } catch (error) {
    // Keep a service refusal's code, but never copy paths or credentials from
    // browser/subprocess diagnostics into a public report.
    const details = error && typeof error === "object" && "details" in error ? error.details : null;
    return { state: "failed", code: details && typeof details === "object" && "code" in details && typeof details.code === "string" ? details.code : "media_failed" };
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    if (scratch) await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/** Invoke the existing board driver in its report case, with private browser
 * state. Never give the capture process the MCP's state-owner capability. */
export async function captureReportBoard(input: CaptureRequest, options: { origin: string; headers: Record<string, string>; repoRoot?: string }): Promise<void> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const home = path.join(input.scratch, "home");
  const tmp = path.join(input.scratch, "tmp");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(tmp, { recursive: true });
  const shippedCapture = path.join(repoRoot, "dist/telegram/capture-board.mjs");
  const captureEntry = await fs.access(shippedCapture).then(() => shippedCapture, () => path.join(repoRoot, "scripts/capture-board-geometry.ts"));
  await exec(process.execPath, [captureEntry], {
    cwd: repoRoot,
    timeout: 20_000,
    maxBuffer: 64 * 1024,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      TMPDIR: tmp,
      LLV_STATE_DIR: path.join(input.scratch, "state"),
      LLV_STATE_OWNER: "",
      BOARD_CAPTURE_CASE: "telegram-report",
      BOARD_REPORT_ORIGIN: options.origin,
      BOARD_REPORT_PROJECT: input.project,
      BOARD_REPORT_OUTPUT: input.output,
      BOARD_REPORT_LOCALE: input.locale,
      BOARD_REPORT_HEADERS: JSON.stringify(options.headers),
      BOARD_REPORT_SAFE_TITLES: input.safeTitles ? JSON.stringify(input.safeTitles) : "",
    },
  });
}

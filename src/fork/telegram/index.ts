import { existingInternalServiceHeaders } from "@/lib/agent/callerClaims";
import { findBridgeReport } from "@/lib/bridge/store";
import { isBridgeReportClass } from "@/lib/bridge/types";
import { projectDisplayName } from "@/lib/displayNames";
import { translate } from "@/lib/i18n/core";
import { viewerControlOrigin, viewerControlToken } from "@/lib/mcp/controlEndpoint";
import { operatorLocale } from "@/lib/operator/settings";
import { projectAliasSnapshot } from "@/lib/projects/aliases";
import { bridgeReportsEnabled, effectiveReportTelegram, repositoryReportName, type EffectiveReportTelegram } from "@/lib/projects/settings";
import { captureReportBoard, reportTopic, sendMediaReport, type MediaReportDependencies } from "./mediaReport";

export { captureReportBoard, REPORT_TOPICS, sendMediaReport } from "./mediaReport";
export type { MediaReportContext, MediaReportDependencies, MediaReportResult } from "./mediaReport";

export function projectName(project: string): string {
  return repositoryReportName(project) ?? projectDisplayName(project, projectAliasSnapshot().displayNames[project]);
}

/** Run before recording the text copy so its persisted destination and replay
 * predicate use the same topic as the photo. Preserve Log only and unknown
 * projects exactly as the normal bridge flow resolves them. */
export function prepareDestination(project: string | null, destination: EffectiveReportTelegram | null): EffectiveReportTelegram | null {
  if (!project || !destination) return destination;
  const topicId = reportTopic(projectName(project));
  return topicId ? { ...destination, topicId } : destination;
}

/** Mount after the successful text receipt is stored. Already-sent replays
 * never enter this hook, including after an MCP process restart. */
export async function attachReportMedia(reportId: string, telegram_bot_send_media: MediaReportDependencies["telegram_bot_send_media"]): Promise<void> {
  const report = findBridgeReport(reportId);
  if (!report?.project || report.origin?.kind !== "manager" || report.telegram?.state !== "sent" || !isBridgeReportClass(report.class)) return;
  const project = report.project;
  const locale = operatorLocale() ?? "en";
  const origin = viewerControlOrigin();
  const token = viewerControlToken(process.env, origin);
  const headers = { ...existingInternalServiceHeaders("mcp"), ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const result = await sendMediaReport({
    project,
    projectName: projectName(project),
    reportId,
    reportClass: report.class,
    sections: report.complete?.sections ?? [],
    chat: report.telegram.chat,
    topicId: report.telegram.topicId,
    messageIds: report.telegram.messageIds ?? [],
    bot: report.telegram.bot,
    locale,
  }, {
    expectedBot: process.env.LLV_TELEGRAM_REPORT_BOT,
    capture: input => captureReportBoard(input, { origin, headers }),
    telegram_bot_send_media,
    maySend: () => {
      const destination = prepareDestination(project, effectiveReportTelegram(project));
      return bridgeReportsEnabled(project) && destination?.chat === report.telegram!.chat && destination?.topicId === report.telegram!.topicId;
    },
  });
  if (result.state === "failed") console.error(`${translate(locale, "fork.telegram.mediaFailed")} (${result.code})`);
}

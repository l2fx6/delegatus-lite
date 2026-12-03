import { prototypeDeliveryExhausted, prototypeDeliverySettled } from "./deliveryPolicy";
import { prototypeDeliveryPhase } from "./model";
import { canonicalProject } from "@/lib/projects/aliases";
import { linkedContext, runsElsewhere } from "@/lib/links/linked";
import type { BoardTask } from "@/lib/tasks/types";
import type { SeatTickSignalInput } from "@/lib/monitor/types";
import type { PrototypeReviewRound } from "./types";

/** Failure obligations join the seat's existing wake agenda as durable items.
    (Telegram post and poll obligations are removed in lite.) */
export function telegramPostSignals(project: string, tasks: readonly BoardTask[], seatRounds: readonly PrototypeReviewRound[]): SeatTickSignalInput[] {
  const context = linkedContext();
  const rounds = [...tasks.filter(t => !runsElsewhere(t, context)).flatMap(t => t.prototypeReviews ?? []), ...seatRounds]
    .filter(r => canonicalProject(r.project) === canonicalProject(project));
  return [...rounds.filter(round => round.decision && !prototypeDeliverySettled(round.decision.delivery) && (["failed", "uncertain", "no-orchestrator"].includes(round.decision.delivery.state)
      || (round.decision.delivery.failures ?? 0) > 0 || prototypeDeliveryExhausted(round.decision, Date.now())
      || prototypeDeliveryPhase(round.decision.delivery, Date.now()) === "attention"))
    .map(round => ({ id: `prototype-answer:${round.id}:${round.decision!.delivery.clientMessageId}`, actionable: true,
      label: `Saved operator answer needs delivery verification; reviewId ${round.id}${round.taskId ? `; taskId ${round.taskId}` : ""}. The operator already answered. Verify operation ${round.decision!.delivery.operationId ?? "not admitted"} before acting; never resend an uncertain execution. Read read_prototype_review${round.taskId ? ` with taskId ${round.taskId}` : " without taskId"} for the full record. Saved answer follows:\n${round.decision!.delivery.text}` }))];
}

import type { EphemeralAgentRun } from "@/lib/agent/ephemeral";
import { decidePrototype, prototypeDelivery, type PrototypeDelivery } from "@/lib/prototypeReview/decision";
import { deliverPrototypeDecision } from "@/lib/prototypeReview/deliveryWorker";
import { findPrototypeRound, withPrototypeState } from "@/lib/prototypeReview/store";
import { PrototypeError } from "@/lib/prototypeReview/input";
import type { PrototypeAnswerMatch } from "@/lib/prototypeReview/telegramAnswer";
import type { PrototypeDecision } from "@/lib/prototypeReview/types";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";

function englishReply(original: string): boolean {
  const words = original.replace(/#proto-[a-f0-9]{8}\b/gi, "");
  return /\b[a-z]{2,}\b/i.test(words) && !/[а-яіїєґ]/i.test(words);
}

function answerHint(match: PrototypeAnswerMatch, original: string, reason?: string): string {
  const ref = `#proto-${match.round.id.slice(3, 11)}`;
  return englishReply(original)
    ? `Could not record ${ref}. Reply to the form with 1b, 2a; recommended; or your own words.`
    : `Не записав: ${ref}${reason ? ` — ${reason}` : ""}. Дайте reply на форму: 1b, 2a; рекомендовані; або своїми словами.`;
}

function decisionSummary(decision: PrototypeDecision): string {
  const choices = decision.chosen.length ? `варіанти ${decision.chosen.join(", ")}` : "";
  const answers = decision.answers?.map((a, i) => `${i + 1}${a.options.map(n => String.fromCharCode(97 + n)).join("")}${a.other ? "+" : ""}`).join(" ");
  const recorded = decision.recommendedWithReservation ? "рекомендовані з застереженням" : decision.skipped ? "рекомендовані"
    : decision.answers?.some(a => a.other || a.customText) || (!decision.chosen.length && decision.originalReply) ? "власні відповіді" : "";
  return [recorded, choices, answers ? `відповіді ${answers}` : ""].filter(Boolean).join("; ");
}

/** A reply without a durable Telegram message identity cannot prove it is not
 * a late copy of an earlier answer, so it never amends a recorded decision. */
function alreadyDecidedReply(match: PrototypeAnswerMatch, original: string): string {
  const ref = `#proto-${match.round.id.slice(3, 11)}`;
  return englishReply(original)
    ? `${ref} already has a recorded decision; this reply did not change it. Change it in the Delegatus review page.`
    : `${ref} уже має записане рішення; ця відповідь його не змінила. Змінити рішення можна у вебрев’ю Delegatus.`;
}

/** An owner control with the runner's normal lease and cancellation lifetime. */
export function runPrototypeAnswer(match: PrototypeAnswerMatch, replyTo: string, authorize: () => void,
  ports: { world?: PrototypeWorld; delivery?: PrototypeDelivery; telegramUserId?: string;
    telegramReplyKey?: string; recordedReply?: () => string | undefined;
    recordReply?: (text: string, recorded?: boolean) => string | undefined; originalReply?: string;
    /** Whether the stored receipt confirms a recorded decision. */
    recordedOutcome?: () => boolean;
    /** Confirms a recorded decision with a reaction on the owner's message.
     * True means it is in place and no text is posted; false keeps the text. */
    acknowledge?: () => Promise<boolean>;
    /** Set when the reply carries no durable Telegram identity (no reply key). */
    firstDecisionOnly?: boolean } = {}): EphemeralAgentRun {
  let cancelled = false;
  const guard = () => { if (cancelled) throw new Error("cancelled"); authorize(); };
  const started = Date.now();
  const done = Promise.resolve().then(async () => {
    guard();
    const finish = async (text: string, confirmed: boolean) => {
      guard();
      const reacted = confirmed && !!ports.acknowledge && await ports.acknowledge().catch(() => false);
      guard();
      return { status: "done" as const, answer: reacted ? { action: "ignore", text: "", reply_to: null } : { action: "reply", text, reply_to: replyTo },
        durationMs: Date.now() - started, code: null, signal: null };
    };
    const recorded = ports.recordedReply?.();
    if (recorded !== undefined) return finish(recorded, ports.recordedOutcome?.() === true);
    const { round } = match;
    let text: string;
    let confirmed = false;
    if (match.error !== undefined) text = answerHint(match, ports.originalReply ?? "", match.error);
    else {
      try {
        let shouldDeliver = false;
        text = await withPrototypeState(() => {
          guard();
          // Recheck after acquiring the shared state lock. The receipt and the
          // decision effect stay in one serialized admission, including retries.
          const existing = ports.recordedReply?.();
          if (existing !== undefined) { confirmed = ports.recordedOutcome?.() === true; return existing; }
          if (ports.firstDecisionOnly && findPrototypeRound(round.taskId, round.id)?.decision)
            return alreadyDecidedReply(match, ports.originalReply ?? match.input.originalReply ?? "");
          if (decidePrototype({ kind: "operator-in-process", authorize: guard, telegramUserId: ports.telegramUserId }, round.taskId, match.input, ports.world, ports.telegramReplyKey)) {
            shouldDeliver = true;
          }
          const decision = findPrototypeRound(round.taskId, round.id)?.decision;
          if (!decision) throw new Error("decision unavailable");
          const note = decision.comment ? ` Слова збережено дослівно: «${decision.comment.slice(0, 500)}${decision.comment.length > 500 ? "…» (повний текст у Delegatus)" : "»"}.` : "";
          const answer = `✅ Записав рішення «${round.title}»: ${decisionSummary(decision)}.${note} ${decision.delivery.state === "no-orchestrator"
            ? "Оркестратора зараз немає; рішення збережено в Delegatus."
            : decision.delivery.state === "sent" ? "Оркестратор отримав його." : "Рішення збережено в Delegatus; стан доставки оркестратору — у вебрев’ю."}`;
          confirmed = true;
          return ports.recordReply?.(answer, true) ?? answer;
        });
        // Start network delivery after releasing the state lock. The decision
        // and Telegram receipt are already committed in their serialized turn.
        if (shouldDeliver) deliverPrototypeDecision(round.taskId, round.id, { world: ports.world ?? prototypeWorld,
          delivery: ports.delivery ?? prototypeDelivery, now: Date.now });
      } catch (error) {
        guard();
        confirmed = false;
        text = answerHint(match, ports.originalReply ?? match.input.originalReply ?? "", error instanceof PrototypeError ? error.message : "рішення зараз недоступне");
      }
    }
    guard();
    if (ports.recordReply && (ports.recordedReply?.() === undefined)) text = ports.recordReply(text) ?? text;
    return finish(text, confirmed);
  }).catch(() => ({ status: cancelled ? "cancelled" as const : "failed" as const,
    answer: null, durationMs: Date.now() - started, code: null, signal: null }));
  // Done settles like an agent run even when the lease or authority was revoked.
  return { pid: null, identity: null, done, cancel: () => { cancelled = true; } };
}

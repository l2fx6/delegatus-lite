/** The Telegram history publication part of the authenticated board exchange.
 * Telegram is removed in lite: the part's shape stays valid on the wire so an
 * older peer's message is not refused as malformed, but nothing is published,
 * advertised or acknowledged. */
import { z } from "zod";
import type { LinkedPeer } from "./linked";

const targetSchema = z.object({ relayId: z.string().min(1).max(128), apiBase: z.string().max(2048),
  targetId: z.string().min(1).max(64), ownerId: z.string().regex(/^[1-9]\d{0,15}$/) }).strict();
const destinationSchema = z.object({ botId: z.string().regex(/^[1-9]\d{0,15}$/), target: targetSchema,
  connectionId: z.string().min(1).max(128), proof: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const receiptSchema = z.object({ botId: z.string().regex(/^[1-9]\d{0,15}$/), chatId: z.string().regex(/^-?[1-9]\d{0,15}$/),
  messageId: z.number().int().min(1).max(2147483647), date: z.number().int().min(1).max(8640000000000),
  topicId: z.number().int().min(1).nullable(), text: z.string().min(1).max(24000) }).strict();
const itemSchema = z.object({ key: z.string().max(128), attempts: z.number().int().min(1).max(64),
  receipt: receiptSchema, destination: destinationSchema, proof: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const ackSchema = z.object({ key: z.string().max(128), attempts: z.number().int().min(1).max(64),
  state: z.enum(["published", "retry", "terminal"]), reason: z.string().regex(/^(?:published|unconfirmed|cooldown|expired|stale_message|invalid_receipt|[0-9]{3}:[a-z][a-z_]{0,39})$/),
  delayMs: z.number().int().min(0).max(86400000).optional() }).strict();
const partSchema = z.object({ v: z.literal(1), destination: destinationSchema.optional(),
  out: z.array(itemSchema).max(1).optional(), ack: z.array(ackSchema).max(1).optional() }).strict();
export type TelegramPublicationPart = z.infer<typeof partSchema>;

export const validTelegramPublicationPart = (value: unknown): value is TelegramPublicationPart => partSchema.safeParse(value).success;

/** No bot exists in lite, so a link never does publication work. */
export function telegramPublicationAvailable(_input?: unknown): boolean {
  return false;
}

/** Answers the empty part: no destination, no receipt, no acknowledgement. */
export async function exchangeTelegramPublications(_link: LinkedPeer | null, input?: unknown,
  _ports?: unknown, guard: () => void = () => {}): Promise<TelegramPublicationPart> {
  guard();
  if (input !== undefined && !validTelegramPublicationPart(input)) throw Error("malformed Telegram publication part");
  return { v: 1 };
}

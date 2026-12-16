import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const SIGNATURE_RE = /^t=(\d+),v1=([0-9a-f]+)$/i;

/**
 * Verifies wacrm `X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>`
 * where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`).
 */
export function verifyWacrmSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
): boolean {
  if (!signatureHeader || !secret) return false;
  const match = signatureHeader.trim().match(SIGNATURE_RE);
  if (!match) return false;
  const t = Number(match[1]);
  const v1 = match[2]!.toLowerCase();
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > maxSkewSec) return false;

  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const WacrmMessageReceivedDataSchema = z.object({
  conversation_id: z.string().min(1),
  contact_id: z.string().min(1),
  whatsapp_message_id: z.string().min(1),
  content_type: z.string().default('text'),
  text: z.string().nullable().optional(),
  media_url: z.string().nullable().optional(),
});

export const WacrmWebhookEnvelopeSchema = z.object({
  id: z.string().min(1),
  event: z.string().min(1),
  occurred_at: z.string().optional(),
  account_id: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
});

export type WacrmWebhookEnvelope = z.infer<typeof WacrmWebhookEnvelopeSchema>;
export type WacrmMessageReceivedData = z.infer<typeof WacrmMessageReceivedDataSchema>;

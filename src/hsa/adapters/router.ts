import type { OutgoingMessage, Platform, Sender } from '../../vsa/shared/types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Scheduler menghasilkan OutgoingMessage tanpa tahu platformnya. DM membawa `member.platform`;
 * channel wacrm berupa UUID conversation_id, nomor E.164 (+62...), atau prefix `wacrm:`;
 * ID Discord berupa angka (snowflake).
 */
export function platformOf(msg: OutgoingMessage): Platform {
  if (msg.to.kind === 'dm') return msg.to.member.platform;
  const id = msg.to.channelId;
  if (id.startsWith('+') || id.startsWith('wacrm:') || UUID_RE.test(id)) return 'whatsapp';
  return 'discord';
}

export function routeSender(senders: Partial<Record<Platform, Sender>>): Sender {
  return {
    async send(msg) {
      const p = platformOf(msg);
      const s = senders[p];
      if (!s) throw new Error(`Adapter ${p} tidak aktif — pesan tidak terkirim`);
      await s.send(msg);
    },
  };
}

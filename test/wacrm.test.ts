import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { platformOf } from '../src/hsa/adapters/router.ts';
import { WacrmClient } from '../src/hsa/adapters/wacrm/client.ts';
import { matchChoice, parseCommand, parseFormReply, renderBodyWa, renderFormWa, toWaMarkdown } from '../src/hsa/adapters/wacrm/format.ts';
import { createWacrmAdapter } from '../src/hsa/adapters/wacrm/index.ts';
import { verifyWacrmSignature } from '../src/hsa/adapters/wacrm/webhook.ts';
import { COMMANDS } from '../src/vsa/shared/commands.ts';
import type { Core } from '../src/vsa/index.ts';
import { channelRef, mention } from '../src/vsa/shared/types.ts';

const PHONE = '+6281111111111';
const CONV_UUID = '550e8400-e29b-41d4-a716-446655440000';

describe('wacrm webhook signature', () => {
  const secret = 'whsec_test_secret_123';
  const body = JSON.stringify({ id: 'evt_1', event: 'message.received', data: {} });

  function sign(raw: string, t: number, s = secret) {
    const v1 = createHmac('sha256', s).update(`${t}.${raw}`).digest('hex');
    return `t=${t},v1=${v1}`;
  }

  test('valid signature passes', () => {
    const now = 1_700_000_000;
    expect(verifyWacrmSignature(body, sign(body, now), secret, now)).toBe(true);
  });

  test('tampered body fails', () => {
    const now = 1_700_000_000;
    expect(verifyWacrmSignature(body + ' ', sign(body, now), secret, now)).toBe(false);
  });

  test('expired timestamp fails', () => {
    const now = 1_700_000_000;
    expect(verifyWacrmSignature(body, sign(body, now - 600), secret, now)).toBe(false);
  });

  test('missing or malformed header fails', () => {
    expect(verifyWacrmSignature(body, null, secret)).toBe(false);
    expect(verifyWacrmSignature(body, 'invalid', secret)).toBe(false);
  });
});

describe('wacrm client', () => {
  test('sendMessage sends Bearer auth and E.164 payload', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody = '';
    const client = new WacrmClient('https://crm.example.com/', 'wacrm_live_abc', async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      capturedBody = String(init?.body ?? '');
      return Response.json(
        { data: { message_id: 'm1', whatsapp_message_id: 'wamid.1', conversation_id: CONV_UUID, contact_id: 'c1', contact_created: false } },
        { status: 201 },
      );
    });

    const res = await client.sendMessage({ to: PHONE, type: 'text', text: 'Halo' });
    expect(capturedUrl).toBe('https://crm.example.com/api/v1/messages');
    expect(capturedAuth).toBe('Bearer wacrm_live_abc');
    expect(JSON.parse(capturedBody)).toEqual({ to: PHONE, type: 'text', text: 'Halo' });
    expect(res.whatsapp_message_id).toBe('wamid.1');
  });
});

describe('wacrm webhook handler', () => {
  test('rejects invalid signature with 401 and dedupes duplicate event ids', async () => {
    const secret = 'whsec_123';
    const fakeCore = {
      onMessage: async () => [],
      onAction: async () => ({}),
      onForm: async () => ({}),
      onCommand: async () => ({}),
      onJoin: async () => [],
      registerPlatform: () => undefined,
      tick: async () => [],
      pollSheetLinks: async () => [],
    } as unknown as Core;

    const adapter = createWacrmAdapter(fakeCore, {
      baseUrl: 'https://crm.example.com',
      apiKey: 'wacrm_live_abc',
      webhookSecret: secret,
      webhookPort: 3001,
      webhookPath: '/webhooks/wacrm',
    });

    const payload = JSON.stringify({ id: 'evt_dup_1', event: 'conversation.created', data: { conversation_id: CONV_UUID, contact_id: 'c1' } });
    const badRes = await adapter.handleWebhookRequest(
      new Request('http://localhost/webhooks/wacrm', { method: 'POST', body: payload, headers: { 'x-wacrm-signature': 't=1,v1=deadbeef' } }),
    );
    expect(badRes.status).toBe(401);

    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    const sig = `t=${t},v1=${v1}`;

    const first = await adapter.handleWebhookRequest(
      new Request('http://localhost/webhooks/wacrm', { method: 'POST', body: payload, headers: { 'x-wacrm-signature': sig } }),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });

    const dup = await adapter.handleWebhookRequest(
      new Request('http://localhost/webhooks/wacrm', { method: 'POST', body: payload, headers: { 'x-wacrm-signature': sig } }),
    );
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ ok: true, duplicate: true });
  });
});

describe('render ke WhatsApp (wacrm)', () => {
  test('markdown Discord → WhatsApp', () => {
    expect(toWaMarkdown('**XI RPL** dan __miring__')).toBe('*XI RPL* dan _miring_');
  });

  test('mention jadi +nomor dan channel jadi chat ini', () => {
    const r = renderBodyWa({ text: `jadi gak ${mention({ platformUserId: PHONE })}? kirim di ${channelRef(CONV_UUID)}` });
    expect(r).toBe(`jadi gak ${PHONE}? kirim di chat ini`);
  });

  test('kartu + tombol jadi teks bernomor', () => {
    const r = renderBodyWa({
      card: { title: 'Kas tercatat', description: 'Makasih', fields: [{ name: 'Nominal', value: 'Rp10.000' }], footer: 'catatan' },
      actions: [
        { id: 'p:ok:1', label: '✅ Jadi, catat!', kind: 'success' },
        { id: 'p:no:1', label: '❌ Ga jadi', kind: 'danger' },
      ],
    });
    expect(r).toContain('*Kas tercatat*');
    expect(r).toContain('• *Nominal:* Rp10.000');
    expect(r).toContain('1️⃣ ✅ Jadi, catat!');
    expect(r).toContain('2️⃣ ❌ Ga jadi');
  });
});

describe('balasan pilihan & form & command', () => {
  const actions = [{ label: '✅ Jadi, catat!' }, { label: '✏️ Ubah' }, { label: '❌ Ga jadi' }];
  test.each([
    ['1', 0],
    [' 2. ', 1],
    ['pilih 3', 2],
    ['3️⃣', 2],
    ['ga jadi', 2],
    ['4', null],
    ['0', null],
    ['aku yang bikin 2 slide', null],
  ])('%p → %p', (text, want) => {
    expect(matchChoice(text, actions)).toBe(want);
  });

  const fields = [
    { id: 'task', label: 'Tugas', required: true },
    { id: 'deadline', label: 'Deadline (mis. Jumat 20.00)' },
  ];

  test('template berisi nilai awal & parse form', () => {
    const t = renderFormWa({ id: 'pf:edit:1', title: 'Ubah janji', fields: [{ id: 'task', label: 'Tugas', value: 'bikin PPT' }] });
    expect(t).toContain('Tugas: bikin PPT');
    expect(parseFormReply('Tugas: bikin poster\ndeadline: senin 19.00', fields)).toEqual({ task: 'bikin poster', deadline: 'senin 19.00' });
    expect(parseFormReply('deadline: senin', fields)).toBeNull();
  });

  test('perintah teks & router', () => {
    expect(parseCommand('/janji list punyaku:ya', COMMANDS)).toEqual({ name: 'janji.list', options: { punyaku: true } });
    expect(parseCommand('/kas atur 10.000 bulanan', COMMANDS)).toEqual({ name: 'kas.atur', options: { nominal: 10000, periode: 'bulanan' } });
    expect(parseCommand('aku yang bikin PPT', COMMANDS)).toBeNull();
    expect(platformOf({ to: { kind: 'channel', channelId: CONV_UUID } })).toBe('whatsapp');
    expect(platformOf({ to: { kind: 'channel', channelId: PHONE } })).toBe('whatsapp');
    expect(platformOf({ to: { kind: 'channel', channelId: '1562960561786978374' } })).toBe('discord');
    expect(platformOf({ to: { kind: 'dm', member: { platform: 'whatsapp', platformUserId: PHONE, groupId: CONV_UUID, displayName: 'Ani' }, fallbackChannelId: CONV_UUID } })).toBe('whatsapp');
  });
});

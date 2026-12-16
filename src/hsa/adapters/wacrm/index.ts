import { COMMANDS } from '../../../vsa/shared/commands.ts';
import type { Core } from '../../../vsa/index.ts';
import {
  type Attachment,
  type Context,
  type IncomingMessage,
  type Member,
  type MessageBody,
  type OutgoingMessage,
  type Reply,
  type Sender,
} from '../../../vsa/shared/types.ts';
import type { WacrmOptions } from '../../config.ts';
import { MemberModel, WaPromptModel } from '../../db/models.ts';
import { sendAll } from '../sendAll.ts';
import { WacrmClient, type FetchLike } from './client.ts';
import { matchChoice, parseCommand, parseFormReply, renderBodyWa, renderFormWa } from './format.ts';
import { verifyWacrmSignature, WacrmMessageReceivedDataSchema, WacrmWebhookEnvelopeSchema } from './webhook.ts';

const PLATFORM = 'whatsapp' as const;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const LOOSE_CHOICE_MS = 15 * 60_000;
const SEND_GAP_MS = 500;
const ERROR_TEXT = 'Maaf, ada kendala di sisi bot. Coba lagi sebentar ya 🙏';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface WacrmAdapter {
  sender: Sender;
  start(): Promise<void>;
  stop(): Promise<void>;
  handleWebhookRequest(req: Request): Promise<Response>;
}

export interface WacrmAdapterDeps {
  fetchFn?: FetchLike;
}

export function createWacrmAdapter(core: Core, opts: WacrmOptions, deps?: WacrmAdapterDeps): WacrmAdapter {
  const client = new WacrmClient(opts.baseUrl, opts.apiKey, deps?.fetchFn);
  const convCache = new Map<string, { phone: string; name: string | null }>();
  const seenWebhooks = new Set<string>();
  let server: ReturnType<typeof Bun.serve> | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn);
    chain = run.catch(() => undefined).then(() => sleep(SEND_GAP_MS));
    return run;
  }

  function rememberWebhook(id: string): boolean {
    if (seenWebhooks.has(id)) return false;
    seenWebhooks.add(id);
    if (seenWebhooks.size > 1000) {
      const oldest = seenWebhooks.values().next().value;
      if (oldest) seenWebhooks.delete(oldest);
    }
    return true;
  }

  async function resolvePhone(targetId: string): Promise<{ phone: string; name: string | null }> {
    const clean = targetId.replace(/^wacrm:/, '');
    if (clean.startsWith('+')) return { phone: clean, name: null };
    const hit = convCache.get(clean);
    if (hit) return hit;
    const conv = await client.getConversation(clean);
    const info = { phone: conv.contact.phone, name: conv.contact.name };
    convCache.set(clean, info);
    return info;
  }

  async function sendBody(targetId: string, body: MessageBody, ctx: { groupId: string; quoteId?: string | null }) {
    const { phone } = await resolvePhone(targetId);
    const text = renderBodyWa(body) || '…';
    const out = await enqueue(() =>
      client.sendMessage({
        to: phone,
        type: 'text',
        text,
        ...(ctx.quoteId ? { reply_to_message_id: ctx.quoteId } : {}),
      }),
    );
    convCache.set(out.conversation_id, { phone, name: convCache.get(out.conversation_id)?.name ?? null });
    if (body.actions?.length) {
      await WaPromptModel.create({
        chatId: out.conversation_id,
        messageId: out.message_id,
        groupId: ctx.groupId,
        actions: body.actions.slice(0, 9).map((a) => ({ id: a.id, label: a.label })),
      });
    }
    return out;
  }

  const sender: Sender = {
    async send(msg: OutgoingMessage) {
      const to = msg.to;
      if (to.kind === 'channel') {
        await sendBody(to.channelId, msg, { groupId: to.channelId, quoteId: to.replyTo });
      } else if (to.kind === 'dm') {
        try {
          await sendBody(to.member.platformUserId, msg, { groupId: to.member.groupId });
        } catch (err) {
          console.warn('[wacrm] DM gagal, kirim ke fallback:', (err as Error).message);
          if (to.fallbackChannelId) {
            await sendBody(to.fallbackChannelId, to.fallbackText ? { text: to.fallbackText } : msg, { groupId: to.member.groupId });
          }
        }
      } else {
        await sendBody(to.channelId, { ...msg, text: `🧵 *${to.name}*\n${msg.text ?? ''}` }, { groupId: to.channelId, quoteId: to.anchorMessageId });
      }
    },
  };

  async function applyReply(r: Reply, ctx: Context & { chatId: string; replyTo?: string; promptId?: string }) {
    const groupId = ctx.groupId;
    if (r.form) {
      const out = await sendBody(ctx.chatId, { text: renderFormWa(r.form) }, { groupId, quoteId: ctx.replyTo });
      await WaPromptModel.create({
        chatId: ctx.chatId,
        messageId: out.message_id,
        groupId,
        form: {
          id: r.form.id,
          title: r.form.title,
          fields: r.form.fields.map((f) => ({ id: f.id, label: f.label, required: f.required ?? false })),
        },
      });
    }
    if (r.update) {
      if (ctx.promptId) await WaPromptModel.updateOne({ chatId: ctx.chatId, messageId: ctx.promptId }, { $set: { actions: [] } });
      if (r.update.text || r.update.card || r.update.actions?.length) {
        await sendBody(ctx.chatId, r.update, { groupId, quoteId: ctx.promptId });
      }
    }
    if (r.reply) {
      await sendBody(ctx.chatId, r.reply, { groupId, quoteId: ctx.replyTo });
    }
    await sendAll(sender, r.messages ?? [], PLATFORM);
  }

  async function handleInboundMessage(raw: unknown) {
    const parsed = WacrmMessageReceivedDataSchema.safeParse(raw);
    if (!parsed.success) return;
    const data = parsed.data;
    const convInfo = await resolvePhone(data.conversation_id);

    const member: Member = {
      platform: PLATFORM,
      platformUserId: convInfo.phone,
      groupId: data.conversation_id,
      displayName: convInfo.name || convInfo.phone,
    };

    const existingMember = await MemberModel.findOne({ platform: PLATFORM, platformUserId: convInfo.phone }).sort({ updatedAt: -1 }).lean();
    const groupId = existingMember?.groupId ?? data.conversation_id;

    const ctx: Context = {
      platform: PLATFORM,
      groupId,
      channelId: data.conversation_id,
      actor: member,
      isAdmin: false,
    };

    const text = (data.text ?? '').trim();
    const attachments: Attachment[] = [];
    if (data.content_type === 'image' && data.media_url) {
      const mediaUrl = data.media_url;
      attachments.push({
        name: 'gambar.jpg',
        contentType: 'image/jpeg',
        size: 0,
        getData: () => client.downloadMedia(mediaUrl, MAX_MEDIA_BYTES),
      });
    }

    if (text) {
      const latestPrompt = await WaPromptModel.findOne({ chatId: data.conversation_id, createdAt: { $gte: new Date(Date.now() - LOOSE_CHOICE_MS) } })
        .sort({ createdAt: -1 })
        .lean();

      if (latestPrompt?.form?.id && latestPrompt.form.fields?.length) {
        const fields = latestPrompt.form.fields.map((f) => ({
          id: f.id ?? '',
          label: f.label ?? '',
          required: f.required,
        }));
        const values = parseFormReply(text, fields);
        if (values) {
          const reply = await core.onForm({
            platform: PLATFORM,
            formId: latestPrompt.form.id,
            values,
            actor: member,
            groupId: latestPrompt.groupId,
            channelId: data.conversation_id,
            isAdmin: false,
          });
          await applyReply(reply, { ...ctx, groupId: latestPrompt.groupId, chatId: data.conversation_id, promptId: latestPrompt.messageId });
          return;
        }
      }

      if (latestPrompt?.actions?.length) {
        const idx = matchChoice(text, latestPrompt.actions);
        if (idx !== null) {
          const chosen = latestPrompt.actions[idx]!;
          if (chosen.id) {
            const reply = await core.onAction({
              platform: PLATFORM,
              actionId: chosen.id,
              actor: member,
              groupId: latestPrompt.groupId,
              channelId: data.conversation_id,
              messageId: latestPrompt.messageId,
              isAdmin: false,
            });
            await applyReply(reply, { ...ctx, groupId: latestPrompt.groupId, chatId: data.conversation_id, promptId: latestPrompt.messageId });
            return;
          }
        }
      }

      const cmd = parseCommand(text, COMMANDS);
      if (cmd) {
        if ('error' in cmd) {
          await sendBody(data.conversation_id, { text: cmd.error }, { groupId });
          return;
        }
        const reply = await core.onCommand({
          platform: PLATFORM,
          name: cmd.name,
          options: cmd.options,
          actor: member,
          groupId,
          channelId: data.conversation_id,
          isAdmin: false,
        });
        await applyReply(reply, { ...ctx, chatId: data.conversation_id });
        return;
      }
    }

    if (!text && !attachments.length) return;

    const incoming: IncomingMessage = {
      id: data.whatsapp_message_id,
      platform: PLATFORM,
      groupId,
      channelId: data.conversation_id,
      author: member,
      text,
      attachments,
      mentions: [],
      isDirect: true,
      timestamp: new Date(),
    };

    const outgoing = await core.onMessage(incoming);
    await sendAll(sender, outgoing, PLATFORM);
  }

  async function handleWebhookRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, adapter: 'wacrm' });
    }
    if (req.method !== 'POST' || url.pathname !== opts.webhookPath) {
      return new Response('Not Found', { status: 404 });
    }
    const rawBody = await req.text();
    if (opts.webhookSecret) {
      const sig = req.headers.get('x-wacrm-signature');
      if (!verifyWacrmSignature(rawBody, sig, opts.webhookSecret)) {
        return new Response('Invalid signature', { status: 401 });
      }
    }
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return new Response('Invalid JSON', { status: 400 });
    }
    const envParsed = WacrmWebhookEnvelopeSchema.safeParse(json);
    if (!envParsed.success) {
      return new Response('Invalid webhook payload', { status: 400 });
    }
    const envelope = envParsed.data;
    if (!rememberWebhook(envelope.id)) {
      return Response.json({ ok: true, duplicate: true });
    }

    if (envelope.event === 'message.received') {
      void handleInboundMessage(envelope.data).catch(async (err) => {
        console.error('[wacrm] gagal proses pesan masuk:', err);
        const convId = typeof envelope.data.conversation_id === 'string' ? envelope.data.conversation_id : null;
        if (convId) await sendBody(convId, { text: ERROR_TEXT }, { groupId: convId }).catch(() => undefined);
      });
    }

    return Response.json({ ok: true });
  }

  return {
    sender,
    handleWebhookRequest,
    async start() {
      const me = await client.verifyMe();
      console.log(`[wacrm] terhubung ke akun "${me.account.name}" (scopes: ${me.key.scopes.join(', ') || 'none'})`);
      server = Bun.serve({
        port: opts.webhookPort,
        fetch: handleWebhookRequest,
      });
      console.log(`[wacrm] webhook server listening on :${server.port}${opts.webhookPath}`);
    },
    async stop() {
      server?.stop(true);
      server = null;
    },
  };
}

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  type GroupMetadata,
  type WAMessage,
  type WASocket,
  type proto,
} from 'baileys';
import QRCode from 'qrcode';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { useMongoAuthState } from './auth.ts';
import { COMMANDS } from '../../../vsa/shared/commands.ts';
import { addMissingMembers } from '../../../vsa/shared/groups.ts';
import type { Core } from '../../../vsa/index.ts';
import { type Attachment, type Context, type IncomingMessage, type Member, type MessageBody, type OutgoingMessage, type Reply, type Sender } from '../../../vsa/shared/types.ts';
import { GroupModel, MemberModel, OnboardingModel, WaDmContextModel, WaPromptModel, type WaPromptDoc } from '../../db/models.ts';
import { sendAll } from '../sendAll.ts';
import { typingChannel, typingDelayMs } from '../typing.ts';
import { jidUser, matchActionIntent, matchChoice, matchCommunity, matchReaction, parseCommand, parseCommunityCommand, parseFormReply, renderBodyWa, renderFormWa } from './format.ts';

// Adapter WhatsApp lewat Baileys (WhatsApp Web multi-device, tidak resmi).
// Satu grup WhatsApp = satu kelas: groupId = channelId = JID grup. Chat pribadi ke bot dipetakan ke
// kelas tempat pengirim terdaftar (lihat IncomingMessage.isDirect).

type SocketConfig = Parameters<typeof makeWASocket>[0];
type Logger = NonNullable<SocketConfig['logger']>;

/** Log Baileys sangat ramai; tampilkan peringatan & error saja. */
function makeLogger(): Logger {
  const noop = () => undefined;
  const logger: Logger = {
    level: 'warn',
    child: () => logger,
    trace: noop,
    debug: noop,
    info: noop,
    warn: (obj, msg) => console.warn('[whatsapp]', msg ?? '', typeof obj === 'object' ? '' : obj),
    error: (obj, msg) => console.error('[whatsapp]', msg ?? '', obj instanceof Error ? obj.message : ''),
  };
  return logger;
}

const PLATFORM = 'whatsapp' as const;
const GROUP_CACHE_MS = 5 * 60_000;
/** Pesan yang tertunda saat bot offline lebih tua dari ini diabaikan (jangan memproses pilihan basi). */
const STALE_MS = 5 * 60_000;
const SEND_GAP_MS = 600;
/** Bukti transfer cukup kecil; tolak berkas besar sebelum diunduh (cegah memori habis). */
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** Kode pairing kedaluwarsa → minta baru, tapi dibatasi supaya nomor tidak dianggap spam oleh WhatsApp. */
const MAX_PAIRING_ATTEMPTS = 5;
const ERROR_TEXT = 'Maaf, ada kendala di sisi bot. Coba lagi sebentar ya 🙏';

export interface WhatsAppOptions {
  authDir: string;
  /** Nomor bot (hanya angka, dengan kode negara) — untuk pairing code saat pertama kali login. */
  phoneNumber?: string;
  /** Mode login: 'pairing' (default, kode 8 digit) atau 'qr' (tulis data/wa-qr.png + terminal). */
  authMode?: 'pairing' | 'qr';
  qrPath?: string;
}

export interface WhatsAppAdapter {
  sender: Sender;
  start(): Promise<void>;
  stop(): Promise<void>;
}

const textOf = (c: proto.IMessage | undefined) =>
  c?.conversation ?? c?.extendedTextMessage?.text ?? c?.imageMessage?.caption ?? c?.documentMessage?.caption ?? c?.videoMessage?.caption ?? '';

const contextInfoOf = (c: proto.IMessage | undefined) =>
  c?.extendedTextMessage?.contextInfo ?? c?.imageMessage?.contextInfo ?? c?.documentMessage?.contextInfo ?? c?.videoMessage?.contextInfo ?? undefined;

const statusCode = (err: unknown) => (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createWhatsAppAdapter(core: Core, opts: WhatsAppOptions): WhatsAppAdapter {
  let sock: WASocket | null = null;
  let stopped = false;
  let retries = 0;
  let pairingAttempts = 0;
  let markReady: () => void = () => undefined;
  let ready = new Promise<void>((r) => (markReady = r));

  const groupCache = new Map<string, { meta: GroupMetadata; at: number }>();
  /** Pesan terkirim terakhir: untuk retry Baileys & untuk me-reply pesan pilihan. */
  const sent = new Map<string, WAMessage>();
  /** Nama tampilan yang terlihat dari pesan masuk (pushName), per JID. */
  const names = new Map<string, string>();

  const botIds = () => [sock?.user?.id, sock?.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j!));
  const isBot = (jid: string | null | undefined) => Boolean(jid) && botIds().includes(jidNormalizedUser(jid!));

  const remember = (m: WAMessage | undefined) => {
    if (!m?.key.id) return;
    sent.set(m.key.id, m);
    if (sent.size > 500) sent.delete(sent.keys().next().value!);
  };

  async function meta(groupJid: string): Promise<GroupMetadata | null> {
    const hit = groupCache.get(groupJid);
    if (hit && Date.now() - hit.at < GROUP_CACHE_MS) return hit.meta;
    try {
      const m = await sock!.groupMetadata(groupJid);
      groupCache.set(groupJid, { meta: m, at: Date.now() });
      return m;
    } catch {
      return hit?.meta ?? null;
    }
  }

  const sameUser = (p: { id: string; lid?: string; phoneNumber?: string }, ids: string[]) =>
    [p.id, p.lid, p.phoneNumber].filter(Boolean).some((x) => ids.includes(jidNormalizedUser(x!)));

  async function communityKeys(chatId: string): Promise<string[]> {
    if (!isJidGroup(chatId)) return [chatId];
    const m = await meta(chatId);
    const parent = m?.linkedParent ?? (m?.isCommunity ? m.id : undefined);
    if (!parent) return [chatId];
    const out = new Set<string>([chatId, parent]);
    for (const [id, entry] of groupCache) {
      if (id === parent || entry.meta.linkedParent === parent) out.add(id);
    }
    return [...out];
  }

  async function isCommunityGroup(chatId: string): Promise<boolean> {
    if (!isJidGroup(chatId)) return false;
    const m = await meta(chatId);
    return Boolean(m?.linkedParent || m?.isCommunity);
  }

  async function resolveDmCommunities(ids: string[]): Promise<{ groupId: string; name: string }[]> {
    if (!ids.length) return [];
    const configured = await GroupModel.find({ platform: PLATFORM }, { groupId: 1, className: 1 }).lean();
    if (!configured.length) return [];
    const memberHits = await MemberModel.find(
      { platform: PLATFORM, groupId: { $in: configured.map((g) => g.groupId) }, platformUserId: { $in: ids }, active: { $ne: false } },
      { groupId: 1 },
    ).lean();
    const hitIds = new Set(memberHits.map((m) => m.groupId));
    const found: { groupId: string; name: string }[] = [];
    for (const g of configured) {
      const keys = await communityKeys(g.groupId);
      const isComm = (await isCommunityGroup(g.groupId)) || keys.length > 1;
      if (!isComm) continue;
      let isMember = hitIds.has(g.groupId);
      if (!isMember) {
        for (const jid of keys) {
          const m = await meta(jid);
          if (m?.participants.some((p) => sameUser(p, ids))) {
            isMember = true;
            break;
          }
        }
      }
      if (!isMember) continue;
      const subj = groupCache.get(g.groupId)?.meta.subject ?? (await meta(g.groupId))?.subject;
      found.push({ groupId: g.groupId, name: g.className || subj || g.groupId });
    }
    return found;
  }

  async function resolveDmGroupId(ids: string[], known?: { groupId: string; name: string }[]): Promise<string | null> {
    const communities = known ?? (await resolveDmCommunities(ids));
    if (!communities.length) return null;
    const pref = await WaDmContextModel.findOne({ userId: { $in: ids } }, { groupId: 1 }).lean();
    if (pref && communities.some((c) => c.groupId === pref.groupId)) return pref.groupId;
    return communities[0]!.groupId;
  }

  const formatCommunityList = (communities: { groupId: string; name: string }[], activeId: string) =>
    communities.map((c, i) => `${i + 1}. *${c.name}*${c.groupId === activeId ? ' ✅ (aktif)' : ''}`).join('\n');

  /** Satu WhatsApp Community = satu kelas (groupId bersama); grup biasa = JID grup itu sendiri. */
  async function resolveGroupId(chatId: string): Promise<string> {
    if (!isJidGroup(chatId)) return chatId;
    const keys = await communityKeys(chatId);
    if (keys.length <= 1) return chatId;
    const g = await GroupModel.findOne({ platform: PLATFORM, groupId: { $in: keys } }, { groupId: 1 }).lean();
    if (g) return g.groupId;
    const ob = await OnboardingModel.findOne({ platform: PLATFORM, groupId: { $in: keys } }, { groupId: 1 }).lean();
    if (ob) return ob.groupId;
    const m = await meta(chatId);
    return m?.linkedParent ?? chatId;
  }

  function resolveChannel(chatId: string, groupId: string, isGroup: boolean, token: string): string | undefined {
    const t = token.trim();
    if (!t) return undefined;
    if (/^(ini|sini|here)$/i.test(t)) return isGroup ? chatId : undefined;
    if (isJidGroup(t)) return t;
    const lower = t.toLowerCase();
    const parent =
      groupCache.get(chatId)?.meta.linkedParent ??
      groupCache.get(groupId)?.meta.linkedParent ??
      (groupCache.get(groupId)?.meta.isCommunity ? groupId : undefined);
    const candidates = [...groupCache.values()]
      .map((e) => e.meta)
      .filter((g) => g.id === chatId || g.id === groupId || Boolean(parent && (g.id === parent || g.linkedParent === parent)));
    return candidates.find((g) => g.subject.toLowerCase() === lower)?.id ?? candidates.find((g) => g.subject.toLowerCase().includes(lower))?.id;
  }

  async function isAdminIn(groupJid: string, ids: string[], chatId?: string): Promise<boolean> {
    for (const jid of new Set([chatId, groupJid].filter((x): x is string => Boolean(x && isJidGroup(x))))) {
      const m = await meta(jid);
      if (m?.participants.find((p) => sameUser(p, ids))?.admin) return true;
    }
    return false;
  }

  const toMember = (groupId: string, jid: string, name?: string | null): Member => ({
    platform: PLATFORM,
    platformUserId: jid,
    groupId,
    displayName: name || names.get(jid) || `+${jidUser(jid)}`,
  });

  // ---------- Kirim (antre satu per satu, jeda pendek — jangan membanjiri) ----------

  let chain: Promise<unknown> = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn);
    chain = run.catch(() => undefined).then(() => sleep(SEND_GAP_MS));
    return run;
  }

  async function connected(): Promise<WASocket> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('WhatsApp belum terhubung')), 60_000)));
    try {
      await Promise.race([ready, timeout]);
    } finally {
      clearTimeout(timer);
    }
    return sock!;
  }

  /** Kirim satu body ke chat; simpan pilihan/form supaya balasan angka bisa dikenali. */
  async function sendBody(chatId: string, body: MessageBody, ctx: { groupId: string; quoteId?: string | null }): Promise<WAMessage | undefined> {
    const s = await connected();
    const { text, mentions } = renderBodyWa(body, (id) => groupCache.get(id)?.meta.subject);
    const quoted = ctx.quoteId ? sent.get(ctx.quoteId) : undefined;
    const out = await enqueue(async () => {
      if (body.file) {
        return s.sendMessage(
          chatId,
          { document: Buffer.from(body.file!.content, 'utf8'), fileName: body.file!.name, mimetype: 'text/csv', caption: text || undefined, mentions },
          { quoted },
        );
      }
      return s.sendMessage(chatId, { text: text || '…', mentions }, { quoted });
    });
    remember(out);
    if (out?.key.id && body.actions?.length) {
      await WaPromptModel.create({ chatId, messageId: out.key.id, groupId: ctx.groupId, actions: body.actions.slice(0, 9).map((a) => ({ id: a.id, label: a.label })) });
    }
    return out;
  }

  const sender: Sender = {
    async send(msg: OutgoingMessage) {
      const to = msg.to;
      if (to.kind === 'channel') {
        await sendBody(to.channelId, msg, { groupId: await resolveGroupId(to.channelId), quoteId: to.replyTo });
      } else if (to.kind === 'dm') {
        try {
          await sendBody(to.member.platformUserId, msg, { groupId: to.member.groupId });
        } catch (err) {
          console.warn('[whatsapp] DM gagal, kirim ke grup:', (err as Error).message);
          const fallbackGroup = isJidGroup(to.fallbackChannelId) ? await resolveGroupId(to.fallbackChannelId) : to.member.groupId;
          await sendBody(to.fallbackChannelId, to.fallbackText ? { text: to.fallbackText } : msg, { groupId: fallbackGroup });
        }
      } else {
        // Tidak ada thread di WhatsApp → balas pesan jangkarnya di grup.
        await sendBody(to.channelId, { ...msg, text: `🧵 *${to.name}*\n${msg.text ?? ''}` }, { groupId: await resolveGroupId(to.channelId), quoteId: to.anchorMessageId });
      }
    },
  };

  /** Terapkan Reply dari core. `chatId` = chat tempat orang membalas; `promptId` = pesan pilihan yang dijawab. */
  async function applyReply(r: Reply, ctx: Context & { chatId: string; replyTo?: string; promptId?: string }) {
    const groupId = ctx.groupId;
    if (r.form) {
      const out = await sendBody(ctx.chatId, { text: renderFormWa(r.form) }, { groupId, quoteId: ctx.replyTo });
      if (out?.key.id) {
        await WaPromptModel.create({
          chatId: ctx.chatId,
          messageId: out.key.id,
          groupId,
          form: { id: r.form.id, title: r.form.title, fields: r.form.fields.map((f) => ({ id: f.id, label: f.label, required: f.required ?? false })) },
        });
      }
    }
    if (r.update) {
      // WhatsApp tidak bisa mengganti tombol → pilihan lama dinonaktifkan hanya jika alurnya selesai.
      if (ctx.promptId && !r.update.actions?.length) await WaPromptModel.updateOne({ chatId: ctx.chatId, messageId: ctx.promptId }, { $set: { actions: [] } });
      if (r.update.text || r.update.card || r.update.actions?.length) await sendBody(ctx.chatId, r.update, { groupId, quoteId: ctx.promptId });
    }
    if (r.reply) {
      await sendBody(ctx.chatId, r.reply, { groupId, quoteId: ctx.replyTo });
    }
    await sendAll(sender, r.messages ?? [], 'whatsapp');
  }

  // ---------- Pesan masuk ----------

  async function attachmentsOf(m: WAMessage, c: proto.IMessage | undefined): Promise<Attachment[]> {
    const sticker = c?.stickerMessage && !c.stickerMessage.isAnimated && c.stickerMessage.fileSha256 ? c.stickerMessage : null;
    const doc = c?.documentMessage && /^image\/(jpeg|png|webp)$/.test(c.documentMessage.mimetype ?? '') ? c.documentMessage : null;
    const media = c?.imageMessage ?? doc ?? sticker;
    if (!media) return [];
    const size = Number(media.fileLength ?? 0);
    if (size > (sticker ? 2 * 1024 * 1024 : MAX_MEDIA_BYTES)) return [];
    return [
      {
        name: sticker ? 'sticker.webp' : doc ? (doc.fileName ?? 'gambar') : 'gambar.jpg',
        contentType: media.mimetype ?? (sticker ? 'image/webp' : 'image/jpeg'),
        size,
        ...(sticker ? { stickerKey: Buffer.from(sticker.fileSha256!).toString('hex') } : {}),
        getData: async () => {
          // fileLength bisa dipalsukan pengirim → batasi juga saat mengunduh.
          const stream = await downloadMediaMessage(m, 'stream', {}, { logger: makeLogger(), reuploadRequest: sock!.updateMediaMessage });
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of stream as AsyncIterable<Buffer>) {
            total += chunk.length;
            if (total > MAX_MEDIA_BYTES) {
              stream.destroy();
              throw new Error('Gambar terlalu besar (maks 10 MB)');
            }
            chunks.push(chunk);
          }
          return new Uint8Array(Buffer.concat(chunks));
        },
      },
    ];
  }

  /** Cari pesan pilihan/form yang sedang dijawab: harus me-reply pesan bot agar angka di obrolan biasa tidak tertangkap. */
  async function findPrompt(chatId: string, quotedId: string | null | undefined): Promise<WaPromptDoc | null> {
    if (!quotedId) return null;
    return WaPromptModel.findOne({ chatId, messageId: quotedId }).lean<WaPromptDoc>();
  }

  async function handleMessage(m: WAMessage) {
    const chatId = m.key.remoteJid;
    if (!chatId || m.key.fromMe || chatId === 'status@broadcast' || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) return;
    const ts = Number(m.messageTimestamp ?? 0) * 1000;
    if (ts && Date.now() - ts > STALE_MS) return;

    const content = normalizeMessageContent(m.message);
    const text = textOf(content).trim();
    const info = contextInfoOf(content);
    const isGroup = Boolean(isJidGroup(chatId));
    // Abaikan grup mandiri (non-Community); DM dilayani jika pengirim anggota grup Community yang sudah diatur.
    if (isGroup && !(await isCommunityGroup(chatId))) return;
    const authorJid = jidNormalizedUser(isGroup ? (m.key.participant ?? '') : chatId);
    const altJid = jidNormalizedUser((isGroup ? m.key.participantAlt : (m.key as { remoteJidAlt?: string }).remoteJidAlt) ?? '');
    if (!authorJid) return;
    if (m.pushName) names.set(authorJid, m.pushName);

    const userIds = [authorJid, altJid].filter(Boolean);
    const dmCommunities = isGroup ? [] : await resolveDmCommunities(userIds);
    const groupId = isGroup ? await resolveGroupId(chatId) : await resolveDmGroupId(userIds, dmCommunities);
    if (!groupId) return;

    const commCmd = parseCommunityCommand(text);
    if (commCmd) {
      if (isGroup) {
        const g = await GroupModel.findOne({ platform: PLATFORM, groupId }, { className: 1 }).lean();
        const name = g?.className || groupCache.get(groupId)?.meta.subject || groupId;
        return void (await sendBody(chatId, { text: `Grup ini sudah terhubung ke komunitas *${name}*.\nPerintah \`/komunitas\` dipakai di chat pribadi (DM) untuk ganti komunitas aktif.` }, { groupId, quoteId: m.key.id }));
      }
      if (!commCmd.arg) {
        const hint = dmCommunities.length > 1 ? '\n\nGanti dengan: `/komunitas <nomor atau nama>`' : '';
        return void (await sendBody(chatId, { text: `Komunitas kamu:\n${formatCommunityList(dmCommunities, groupId)}${hint}` }, { groupId, quoteId: m.key.id }));
      }
      const picked = matchCommunity(commCmd.arg, dmCommunities);
      if (picked === 'ambiguous') {
        return void (await sendBody(chatId, { text: `⚠️ Nama "${commCmd.arg}" cocok ke lebih dari satu komunitas. Sebut nomornya:\n${formatCommunityList(dmCommunities, groupId)}` }, { groupId, quoteId: m.key.id }));
      }
      if (!picked) {
        return void (await sendBody(chatId, { text: `⚠️ Komunitas "${commCmd.arg}" tidak ditemukan. Pilihan kamu:\n${formatCommunityList(dmCommunities, groupId)}` }, { groupId, quoteId: m.key.id }));
      }
      await WaDmContextModel.updateOne({ userId: { $in: userIds } }, { $set: { userId: authorJid, groupId: picked.groupId } }, { upsert: true });
      return void (await sendBody(chatId, { text: `✅ Konteks DM sekarang: *${picked.name}*` }, { groupId: picked.groupId, quoteId: m.key.id }));
    }

    const storedMember = !isGroup
      ? await MemberModel.findOne({ platform: PLATFORM, groupId, platformUserId: { $in: userIds } }, { platformUserId: 1, displayName: 1 }).lean()
      : null;
    const actor = toMember(groupId, storedMember?.platformUserId ?? authorJid, m.pushName ?? storedMember?.displayName);
    const isAdmin = await isAdminIn(groupId, userIds, isGroup ? chatId : undefined);
    const base: Context = { platform: PLATFORM, groupId, channelId: chatId, actor, isAdmin };

    // 1) Jawaban untuk pilihan "balas angka" atau form (abaikan awalan @mention seperti "@Kawan 1").
    const choiceText = text.replace(/^(?:@\d+\s+)+/, '').trim();
    const prompt = await findPrompt(chatId, info?.stanzaId);
    if (prompt) {
      if (prompt.form && info?.stanzaId) {
        const values = parseFormReply(text, prompt.form.fields as { id: string; label: string; required?: boolean }[]);
        if (!values) return void (await sendBody(chatId, { text: 'Formatnya belum kebaca 🙏 Salin baris "Label: isi" dari pesan form lalu ganti isinya.' }, { groupId, quoteId: m.key.id }));
        const r = await core.onForm({ ...base, groupId: prompt.groupId, formId: prompt.form.id!, values, messageId: prompt.messageId });
        await WaPromptModel.deleteOne({ _id: prompt._id });
        return applyReply(r, { ...base, groupId: prompt.groupId, chatId, replyTo: m.key.id ?? undefined });
      }
      if (!prompt.actions.length && /^\s*(?:\d{1,2}\s*[.)]?|[1-9]️?⃣)\s*$/u.test(choiceText)) {
        return void (await sendBody(chatId, { text: 'Pilihan ini sudah selesai / dibatalkan 🙏' }, { groupId, quoteId: m.key.id }));
      }
      const i = matchChoice(choiceText, prompt.actions) ?? matchActionIntent(choiceText, prompt.actions);
      if (i !== null) {
        const ctx = { ...base, groupId: prompt.groupId, isAdmin: prompt.groupId === groupId ? isAdmin : await isAdminIn(prompt.groupId, [authorJid, altJid]) };
        const r = await core.onAction({ ...ctx, actionId: prompt.actions[i]!.id!, messageId: prompt.messageId });
        return applyReply(r, { ...ctx, chatId, replyTo: m.key.id ?? undefined, promptId: prompt.messageId });
      }
    }

    // 2) Perintah teks ("/janji list", "/bantuan").
    // "/help" & "/menu" = alias "/bantuan" (ditangani core seperti perintah lain).
    const commandText = text.replace(/^([/!])(help|menu)\b/i, '$1bantuan');
    if (isGroup && isAdmin && /^[/!]setup\b/i.test(commandText)) {
      const chRe = /\b(channel_(?:kas|lomba|tim|utama)):(?:"([^"]+)"|([^\s"]+))/gi;
      const missing: { key: string; name: string }[] = [];
      for (let match = chRe.exec(commandText); match; match = chRe.exec(commandText)) {
        const key = match[1]!.toLowerCase();
        const name = (match[2] ?? match[3] ?? '').trim();
        if (!name || /^(ini|sini|here)$/i.test(name) || isJidGroup(name)) continue;
        if (!resolveChannel(chatId, groupId, isGroup, name)) missing.push({ key, name });
      }
      if (missing.length) {
        const parent = await parentCommunityId(groupId, chatId);
        if (parent && (await botIsCommunityAdmin(parent))) {
          const existingGroup = await GroupModel.findOne({ platform: PLATFORM, groupId }, { kas: 1 }).lean();
          const teamIds = [
            authorJid,
            existingGroup?.kas?.treasurerId ?? '',
            ...(existingGroup?.kas?.reviewerIds ?? []),
          ].filter(Boolean);
          for (const item of missing) {
            const topic =
              item.key === 'channel_kas'
                ? 'Kirim foto bukti transfer kas di sini — Kawan yang nyatet 🧾'
                : item.key === 'channel_tim'
                  ? 'Channel pengurus kelas — bukti kas dicek di sini oleh bendahara. Dibuat Kawan 🔒'
                  : item.key === 'channel_lomba'
                    ? 'Info lomba & beasiswa yang cocok buat kelas ini 🏆'
                    : '';
            const members = item.key === 'channel_tim' ? teamIds : [];
            await createCommunitySubGroup(groupId, item.name, topic, chatId, members);
          }
        }
      }
    }
    const mentioned = (info?.mentionedJid ?? []).map((j) => jidNormalizedUser(j)).filter((j) => !isBot(j));
    const cmd = parseCommand(
      commandText,
      COMMANDS,
      (tok) => (tok.startsWith('@') ? mentioned.find((j) => jidUser(j) === tok.slice(1)) : undefined),
      (tok) => resolveChannel(chatId, groupId, isGroup, tok),
    );
    if (cmd) {
      if ('error' in cmd) return void (await sendBody(chatId, { text: `⚠️ ${cmd.error}` }, { groupId, quoteId: m.key.id }));
      const r = await core.onCommand({ ...base, name: cmd.name, options: cmd.options });
      return applyReply(r, { ...base, chatId, replyTo: m.key.id ?? undefined });
    }

    // 3) Obrolan biasa → core. "@62812…" diganti nama supaya core/LLM melihat nama, bukan nomor.
    const mentions = await Promise.all(mentioned.map(async (j) => toMember(groupId, j, names.get(j) ?? (await MemberModel.findOne({ platform: PLATFORM, groupId, platformUserId: j }).lean())?.displayName)));
    let shown = text;
    for (const mm of mentions) shown = shown.split(`@${jidUser(mm.platformUserId)}`).join(`@${mm.displayName}`);
    const incoming: IncomingMessage = {
      id: m.key.id ?? '',
      platform: PLATFORM,
      groupId,
      channelId: chatId,
      author: actor,
      text: shown,
      mentions,
      mentionsBot: (info?.mentionedJid ?? []).some(isBot) || isBot(info?.participant),
      authorIsAdmin: isAdmin,
      isDirect: !isGroup,
      timestamp: ts ? new Date(ts) : new Date(),
      attachments: await attachmentsOf(m, content),
    };
    if (!incoming.text && !incoming.attachments.length) return;
    // Di-tag / chat pribadi → hampir pasti dijawab: "mengetik…" selagi berpikir.
    const composing = (jid: string) => connected().then((c) => c.sendPresenceUpdate('composing', jid)).catch(() => undefined);
    const startedAt = Date.now();
    const thinking = incoming.mentionsBot || incoming.isDirect;
    if (thinking) void composing(chatId);
    const out = await core.onMessage(incoming);
    let typedMs = thinking ? Date.now() - startedAt : 0;
    await sendAll(sender, out, 'whatsapp', {
      beforeSend: async (mm) => {
        const jid = typingChannel(mm);
        if (!jid) return;
        await composing(jid);
        await sleep(typingDelayMs(mm.text, typedMs));
        typedMs = 0;
      },
    });
  }

  // ---------- Grup: sapa saat masuk, sinkron anggota ----------

  async function membersOf(groupId: string): Promise<Member[]> {
    const keys = await communityKeys(groupId);
    const idSet = new Set<string>();
    for (const k of keys) {
      const m = await meta(k);
      for (const p of m?.participants ?? []) {
        const j = jidNormalizedUser(p.id);
        if (!isBot(j)) idSet.add(j);
      }
    }
    const ids = [...idSet];
    if (!ids.length) return [];
    const known = await MemberModel.find({ platform: PLATFORM, groupId, platformUserId: { $in: ids } }).lean();
    const nameOf = new Map(known.map((k) => [k.platformUserId, k.displayName]));
    return ids.map((j) => toMember(groupId, j, nameOf.get(j)));
  }

  async function greet(chatId: string) {
    try {
      if (!(await isCommunityGroup(chatId))) return;
      const groupId = await resolveGroupId(chatId);
      await addMissingMembers(await membersOf(groupId));
      await sendAll(sender, await core.onJoin({ platform: PLATFORM, groupId, channelId: chatId }), 'whatsapp');
    } catch (err) {
      console.error('[whatsapp] gagal menyapa grup:', (err as Error).message);
    }
  }

  const normGroupName = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  const groupTitle = (name: string) =>
    name
      .replace(/[-_]+/g, ' ')
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase());

  async function parentCommunityId(groupId: string, nearChannelId?: string): Promise<string | null> {
    for (const jid of [nearChannelId, groupId]) {
      if (!jid || !isJidGroup(jid)) continue;
      const m = await meta(jid);
      if (m?.isCommunity) return m.id;
      if (m?.linkedParent) return m.linkedParent;
    }
    return null;
  }

  async function botIsCommunityAdmin(parentJid: string): Promise<boolean> {
    const s = sock;
    if (!s?.user) return false;
    const botIds = [s.user.id, (s.user as { lid?: string }).lid].filter(Boolean).map((x) => jidNormalizedUser(x!));
    if (!botIds.length) return false;
    const m = await meta(parentJid);
    return Boolean(m?.participants.find((p) => sameUser(p, botIds))?.admin);
  }

  async function findCommunityChannel(groupId: string, namesToFind: string[]): Promise<string | null> {
    const keys = await communityKeys(groupId);
    const wanted = new Set(namesToFind.map(normGroupName));
    for (const k of keys) {
      const m = await meta(k);
      if (!m || m.isCommunity) continue;
      if (wanted.has(normGroupName(m.subject))) return m.id;
    }
    return null;
  }

  async function createCommunitySubGroup(
    groupId: string,
    name: string,
    topic: string,
    nearChannelId: string,
    participants: string[],
  ): Promise<string | null> {
    const parent = await parentCommunityId(groupId, nearChannelId);
    if (!parent) return null;
    if (!(await botIsCommunityAdmin(parent))) {
      console.warn(`[whatsapp] bukan admin komunitas ${parent}, tidak bisa buat grup "${name}"`);
      return null;
    }
    const existing = await findCommunityChannel(parent, [name, groupTitle(name)]);
    if (existing) return existing;
    const s = await connected();
    const myIds = [s.user?.id, (s.user as { lid?: string } | undefined)?.lid].filter(Boolean).map((x) => jidNormalizedUser(x!));
    const parentMeta = await meta(parent);
    const parentAdmins = (parentMeta?.participants ?? []).filter((p) => Boolean(p.admin) && !sameUser(p, myIds));

    // Pasangkan kandidat JID utama + alternatif (phoneNumber vs lid) supaya satu format gagal tidak menghentikan lainnya.
    const candidates: { primary: string; alt?: string; isAdmin: boolean }[] = [];
    const seen = new Set<string>();
    const pushCandidate = (primary: string, alt: string | undefined, isAdmin: boolean) => {
      const pNorm = jidNormalizedUser(primary);
      if (!pNorm || myIds.includes(pNorm)) return;
      const aNorm = alt ? jidNormalizedUser(alt) : undefined;
      const existingIdx = candidates.findIndex((c) => c.primary === pNorm || (aNorm && c.primary === aNorm) || (c.alt && (c.alt === pNorm || (aNorm && c.alt === aNorm))));
      if (existingIdx >= 0) {
        if (isAdmin) candidates[existingIdx]!.isAdmin = true;
        if (!candidates[existingIdx]!.alt && aNorm && aNorm !== candidates[existingIdx]!.primary) candidates[existingIdx]!.alt = aNorm;
        return;
      }
      if (seen.has(pNorm)) return;
      seen.add(pNorm);
      candidates.push({ primary: pNorm, ...(aNorm && aNorm !== pNorm ? { alt: aNorm } : {}), isAdmin });
    };

    for (const p of parentAdmins) pushCandidate(p.phoneNumber ?? p.id, p.phoneNumber ? p.id : p.lid, true);
    for (const raw of participants) {
      const norm = jidNormalizedUser(raw);
      const match = parentMeta?.participants.find((p) => sameUser(p, [norm]));
      pushCandidate(match?.phoneNumber ?? norm, match?.id, Boolean(match?.admin));
    }

    try {
      const created = await s.communityCreateGroup(groupTitle(name), [], parent);
      if (!created) return null;
      groupCache.set(created.id, { meta: { ...created, linkedParent: created.linkedParent ?? parent }, at: Date.now() });
      if (topic) await s.groupUpdateDescription(created.id, topic).catch(() => undefined);
      await s.groupJoinApprovalMode(created.id, 'off').catch((err) => {
        console.warn(`[whatsapp] grup "${name}" dibuat, gagal matikan persetujuan gabung:`, (err as Error).message);
      });
      const addedAdmins: string[] = [];
      for (const c of candidates) {
        let addedAs: string | null = null;
        for (const jid of [c.primary, c.alt].filter(Boolean) as string[]) {
          try {
            const res = await s.groupParticipantsUpdate(created.id, [jid], 'add');
            const status = res?.[0]?.status;
            if (!status || status === '200' || status === '409') {
              addedAs = jidNormalizedUser(res?.[0]?.jid ?? jid);
              break;
            }
          } catch (err) {
            console.warn(`[whatsapp] gagal tambah ${jid} ke "${name}":`, (err as Error).message);
          }
        }
        if (addedAs && c.isAdmin) addedAdmins.push(addedAs);
      }
      if (addedAdmins.length) {
        await s.groupParticipantsUpdate(created.id, addedAdmins, 'promote').catch((err) => {
          console.warn(`[whatsapp] grup "${name}" dibuat, gagal jadikan admin:`, (err as Error).message);
        });
      }
      console.log(`[whatsapp] grup komunitas dibuat: "${created.subject}" (${created.id}) di ${parent}`);
      return created.id;
    } catch (err) {
      console.error(`[whatsapp] gagal buat grup komunitas "${name}":`, (err as Error).message);
      return null;
    }
  }

  core.registerPlatform(PLATFORM, {
    listMembers: (groupId) => membersOf(groupId),
    findChannel: (groupId, namesToFind) => findCommunityChannel(groupId, namesToFind),
    createChannel: (groupId, name, topic, nearChannelId) => createCommunitySubGroup(groupId, name, topic, nearChannelId, []),
    createPrivateChannel: (groupId, name, topic, nearChannelId, allowUserIds) =>
      createCommunitySubGroup(groupId, name, topic, nearChannelId, allowUserIds),
    allowUserInChannel: async (_groupId, channelId, userId) => {
      try {
        const s = await connected();
        await s.groupParticipantsUpdate(channelId, [jidNormalizedUser(userId)], 'add');
        return true;
      } catch (err) {
        console.warn(`[whatsapp] gagal tambah ${userId} ke ${channelId}:`, (err as Error).message);
        return false;
      }
    },
  });

  // ---------- Koneksi ----------

  async function connect() {
    const { state, saveCreds, clearAuth } = await useMongoAuthState();
    const { version } = await fetchLatestBaileysVersion();
    const logger = makeLogger();
    const s = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('Kawan'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key) => (key.id ? (sent.get(key.id)?.message ?? undefined) : undefined),
      cachedGroupMetadata: async (jid) => groupCache.get(jid)?.meta,
    });
    sock = s;
    s.ev.on('creds.update', saveCreds);

    let pairingRequested = false;
    s.ev.on('connection.update', async (u) => {
      if (u.qr && !state.creds.registered) {
        if (opts.authMode === 'qr') {
          const qrFile = opts.qrPath ?? './data/wa-qr.png';
          try {
            await mkdir(dirname(qrFile), { recursive: true });
            await QRCode.toFile(qrFile, u.qr, { width: 420, margin: 2 });
            const ascii = await QRCode.toString(u.qr, { type: 'terminal', small: true });
            console.log(`\n[whatsapp] Scan QR di ${qrFile}:\n${ascii}`);
          } catch (err) {
            console.error('[whatsapp] gagal membuat QR:', (err as Error).message);
          }
        } else if (!pairingRequested) {
          pairingRequested = true;
          if (!opts.phoneNumber) {
            console.error('[whatsapp] belum login. Isi WA_PHONE_NUMBER (nomor bot, mis. 6281234567890) di .env atau set WA_AUTH_MODE=qr lalu jalankan ulang.');
            return;
          }
          try {
            const code = await s.requestPairingCode(opts.phoneNumber);
            console.log(
              `\n[whatsapp] KODE PAIRING: ${code.slice(0, 4)}-${code.slice(4)}\n` +
                '           Di HP nomor bot: WhatsApp → ⋮ / Setelan → Perangkat tertaut → Tautkan perangkat →\n' +
                '           "Tautkan dengan nomor telepon saja" → masukkan kode di atas (berlaku beberapa menit).\n',
            );
          } catch (err) {
            console.error('[whatsapp] gagal minta kode pairing:', (err as Error).message);
          }
        }
      }
      if (u.connection === 'open') {
        retries = 0;
        pairingAttempts = 0;
        markReady();
        console.log(`[whatsapp] online sebagai ${jidUser(s.user?.id ?? '')}`);
        try {
          const groups = await s.groupFetchAllParticipating();
          for (const g of Object.values(groups)) groupCache.set(g.id, { meta: g, at: Date.now() });
          console.log(`[whatsapp] ada di ${Object.keys(groups).length} grup`);
          for (const id of Object.keys(groups)) await greet(id);
        } catch (err) {
          console.error('[whatsapp] gagal membaca daftar grup:', (err as Error).message);
        }
      }
      if (u.connection === 'close') {
        ready = new Promise<void>((r) => (markReady = r));
        const code = statusCode(u.lastDisconnect?.error);
        if (stopped) return;
        if (code === DisconnectReason.restartRequired) {
          console.log('[whatsapp] restart diminta server setelah scan, menyambung ulang...');
          setTimeout(() => void connect().catch((err) => console.error('[whatsapp] gagal menyambung:', err)), 500);
          return;
        }
        if (!state.creds.registered) {
          // Belum pernah login (kode pairing tidak dimasukkan tepat waktu) → sesi setengah jadi dibuang, minta kode baru.
          if (++pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
            console.error(`[whatsapp] kode pairing tidak dipakai ${MAX_PAIRING_ATTEMPTS}x. Jalankan ulang bot saat HP nomor bot sudah siap.`);
            return;
          }
          await clearAuth();
          console.warn(`[whatsapp] ${opts.authMode === 'qr' ? 'QR' : 'kode pairing'} kedaluwarsa, membuat baru (${pairingAttempts}/${MAX_PAIRING_ATTEMPTS - 1})...`);
          setTimeout(() => void connect().catch((err) => console.error('[whatsapp] gagal menyambung:', err)), 3_000);
          return;
        }
        if (code === DisconnectReason.loggedOut) {
          console.error(`[whatsapp] sesi dikeluarkan dari HP. Hapus folder ${opts.authDir} lalu jalankan ulang untuk pairing lagi.`);
          return;
        }
        const wait = Math.min(60_000, 2_000 * 2 ** retries++);
        console.warn(`[whatsapp] koneksi putus (kode ${code ?? '?'}), sambung lagi dalam ${wait / 1000} dtk`);
        setTimeout(() => void connect().catch((err) => console.error('[whatsapp] gagal menyambung:', err)), wait);
      }
    });

    s.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        void handleMessage(m).catch(async (err) => {
          console.error('[whatsapp] gagal memproses pesan:', err);
          if (m.key.remoteJid) await sendBody(m.key.remoteJid, { text: ERROR_TEXT }, { groupId: m.key.remoteJid, quoteId: null }).catch(() => undefined);
        });
      }
    });

    s.ev.on('messages.reaction', (reactions) => {
      for (const ev of reactions) {
        void (async () => {
          const chatId = ev.key.remoteJid;
          const targetMsgId = ev.key.id;
          const emoji = ev.reaction.text;
          if (!chatId || !targetMsgId || !emoji || ev.reaction.key?.fromMe) return;
          const prompt = await WaPromptModel.findOne({ chatId, messageId: targetMsgId }).lean<WaPromptDoc>();
          if (!prompt?.actions?.length) return;
          const i = matchReaction(emoji, prompt.actions);
          if (i === null) return;
          const isGroup = Boolean(isJidGroup(chatId));
          const authorJid = jidNormalizedUser(isGroup ? (ev.reaction.key?.participant ?? '') : chatId);
          const altJid = jidNormalizedUser((isGroup ? (ev.reaction.key as { participantAlt?: string } | undefined)?.participantAlt : undefined) ?? '');
          if (!authorJid) return;
          const userIds = [authorJid, altJid].filter(Boolean);
          const storedMember = await MemberModel.findOne({ platform: PLATFORM, groupId: prompt.groupId, platformUserId: { $in: userIds } }, { platformUserId: 1, displayName: 1 }).lean();
          const actor = toMember(prompt.groupId, storedMember?.platformUserId ?? authorJid, storedMember?.displayName);
          const isAdmin = await isAdminIn(prompt.groupId, userIds, isGroup ? chatId : undefined);
          const ctx: Context = { platform: PLATFORM, groupId: prompt.groupId, channelId: chatId, actor, isAdmin };
          const r = await core.onAction({ ...ctx, actionId: prompt.actions[i]!.id!, messageId: prompt.messageId });
          await applyReply(r, { ...ctx, chatId, replyTo: targetMsgId, promptId: prompt.messageId });
        })().catch((err) => {
          console.error('[whatsapp] gagal memproses reaksi:', err);
        });
      }
    });

    // Dimasukkan ke grup baru → sapa & mulai wawancara setup.
    s.ev.on('groups.upsert', (metas) => {
      for (const g of metas) {
        groupCache.set(g.id, { meta: g, at: Date.now() });
        void greet(g.id);
      }
    });

    s.ev.on('group-participants.update', async (ev) => {
      groupCache.delete(ev.id);
      const ids = ev.participants.map((p) => jidNormalizedUser(p.id));
      const groupId = await resolveGroupId(ev.id);
      if (ev.action === 'remove') {
        // Keluar/dikeluarkan → tidak lagi ditagih kas & tidak bisa memakai chat pribadi untuk kelas ini.
        void MemberModel.updateMany({ platform: PLATFORM, groupId, platformUserId: { $in: ids } }, { $set: { active: false } }).catch(() => undefined);
        return;
      }
      if (ev.action !== 'add') return;
      if (ids.some(isBot)) void greet(ev.id);
      else void addMissingMembers(ids.map((j) => toMember(groupId, j))).catch(() => undefined);
    });
  }

  return {
    sender,
    start: async () => {
      if (opts.phoneNumber && !/^\d{8,15}$/.test(opts.phoneNumber)) throw new Error('WA_PHONE_NUMBER harus angka saja dengan kode negara, mis. 6281234567890');
      await connect();
    },
    stop: async () => {
      stopped = true;
      sock?.end(undefined);
    },
  };
}

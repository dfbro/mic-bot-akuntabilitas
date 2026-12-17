import { isValidObjectId } from 'mongoose';
import { GroupModel, ReminderModel, type GroupDoc, type ReminderDoc } from '../../hsa/db/models.ts';
import { PRIVATE_FALLBACK } from '../billing/templates.ts';
import { getGroup, NOT_SETUP_TEXT } from '../shared/groups.ts';
import { parseRelativeDate } from '../promises/dateParser.ts';
import { formatWIB, now } from '../shared/time.ts';
import { mention, type Action, type ActionEvent, type CommandInvocation, type IncomingMessage, type Member, type OutgoingMessage, type Platform, type Reply, type SpeechLevel } from '../shared/types.ts';
import { detectReminderOffer, looksLikeReminderRequest, parseReminderRequest, reminderTime } from './parse.ts';

// Bot sebagai teman yang bisa dititipi pengingat: "@Kawan ingetin aku besok jam 7 bawa proyektor".

const MAX_ACTIVE_PER_MEMBER = 10;
const MAX_AHEAD_MS = 60 * 86400_000;
// Satu tawaran per kelas per jeda ini, supaya obrolan ramai "jangan lupa…" tidak dibanjiri tawaran.
const OFFER_COOLDOWN_MS = 5 * 60_000;

const cancelId = (id: string) => `r:no:${id}`;
const acceptId = (id: string) => `r:ok:${id}`;
const joinId = (id: string) => `r:me:${id}`;
// Batas yang ikut "🙋 Ingetin aku juga" per pengingat (pengingat pribadi → satu DM per orang).
export const MAX_SUBSCRIBERS = 25;
const ACTIVE = { sentAt: null, cancelled: false, offered: { $ne: true } };

const CONFIRM: Record<SpeechLevel, (when: string, what: string, group: boolean) => string> = {
  santai: (when, what, group) => `siap, ${when} ku ingetin ${group ? 'semuanya' : 'kamu'}: _${what}_ ✍️`,
  sopan: (when, what, group) => `Baik, ${when} saya ingatkan ${group ? 'kelas' : 'Anda'}: _${what}_ 🙂`,
  krama: (when, what, group) => `Sendika, ${when} kula engetaken ${group ? 'sedaya kanca' : 'panjenengan'}: _${what}_ 🙏`,
};
// Jam diajukan dari hari acaranya → jelaskan, supaya "Rabu 19.00" tidak dikira jam acaranya.
const LEAD_NOTE: Record<SpeechLevel, Record<'eve' | 'morning', string>> = {
  santai: { eve: ' (malam sebelumnya, biar sempat siap-siap)', morning: ' (pagi sebelum berangkat)' },
  sopan: { eve: ' (malam sebelumnya)', morning: ' (pagi sebelum berangkat)' },
  krama: { eve: ' (dalu sakderengipun)', morning: ' (enjing sakderengipun tindak)' },
};
const whenText = (at: Date, level: SpeechLevel, lead?: 'eve' | 'morning') => formatWIB(at) + (lead ? LEAD_NOTE[level][lead] : '');
const ASK_WHEN: Record<SpeechLevel, string> = {
  santai: 'boleh, kapan ku ingetin? tulis lagi pakai waktunya ya, misal _"ingetin aku besok jam 7 bawa proyektor"_',
  sopan: 'Baik, kapan perlu saya ingatkan? Mohon tulis ulang dengan waktunya, misalnya _"ingatkan saya besok jam 7 bawa proyektor"_.',
  krama: 'Inggih, kapan kula engetaken? Mangga dipunserat malih kaliyan wekdalipun, upaminipun _"ingetin aku sesuk jam 7 bawa proyektor"_.',
};
const OFFER: Record<SpeechLevel, (when: string, what: string, group: boolean) => string> = {
  santai: (when, what, group) => `mau ku ingetin ${group ? 'semuanya' : 'kamu'} ${when}? _${what}_ 🙌`,
  sopan: (when, what, group) => `Perlu saya ingatkan ${group ? 'kelas' : 'Anda'} pada ${when}? _${what}_ 🙂`,
  krama: (when, what, group) => `Menapa kula engetaken ${group ? 'sedaya kanca' : 'panjenengan'} ${when}? _${what}_ 🙏`,
};
const OFFER_LABELS: Record<SpeechLevel, [string, string]> = {
  santai: ['⏰ Iya, ingetin', 'Nggak usah'],
  sopan: ['⏰ Ya, ingatkan', 'Tidak perlu'],
  krama: ['⏰ Inggih', 'Mboten'],
};
const JOIN_LABEL: Record<SpeechLevel, string> = { santai: '🙋 Ingetin aku juga', sopan: '🙋 Ingatkan saya juga', krama: '🙋 Kula ugi' };
const JOINED_NOTE: Record<SpeechLevel, (n: number) => string> = {
  santai: (n) => `🙋 ${n} orang ikut diingetin`,
  sopan: (n) => `🙋 ${n} orang ikut diingatkan`,
  krama: (n) => `🙋 ${n} tiyang tumut dipunengetaken`,
};
const JOINED_DELIVER: Record<SpeechLevel, (who: string, what: string) => string> = {
  santai: (who, what) => `⏰ ${who}, kamu minta ikut diingetin: **${what}**`,
  sopan: (who, what) => `⏰ ${who}, sesuai permintaan Anda untuk ikut diingatkan: **${what}**`,
  krama: (who, what) => `⏰ Nuwun sewu ${who}, panjenengan nyuwun tumut dipunengetaken: **${what}**`,
};

/** Tombol pengingat aktif. Di channel ada "🙋 Ingetin aku juga"; balasan privat cukup "Batal". */
function liveActions(id: string, level: SpeechLevel, inChannel: boolean): Action[] {
  const cancel: Action = { id: cancelId(id), label: 'Batal', kind: 'secondary' };
  return inChannel ? [{ id: joinId(id), label: JOIN_LABEL[level], kind: 'primary' }, cancel] : [cancel];
}
const liveText = (r: Pick<ReminderDoc, 'at' | 'what' | 'target' | 'lead' | 'subscribers'>, level: SpeechLevel) =>
  CONFIRM[level](whenText(r.at, level, r.lead ?? undefined), r.what, r.target === 'group') + (r.subscribers?.length ? `\n${JOINED_NOTE[level](r.subscribers.length)}` : '');

const DELIVER: Record<SpeechLevel, (who: string, what: string, group: boolean) => string> = {
  santai: (who, what, group) => (group ? `📢 Pengingat dari ${who} buat semuanya: **${what}**` : `⏰ ${who}, kamu minta diingetin: **${what}**`),
  sopan: (who, what, group) => (group ? `📢 Pengingat dari ${who} untuk kelas: **${what}**` : `⏰ ${who}, sesuai permintaan Anda: **${what}**`),
  krama: (who, what, group) => (group ? `📢 Pangengetan saking ${who} kangge sedaya: **${what}**` : `⏰ Nuwun sewu ${who}, panjenengan nyuwun dipunengetaken: **${what}**`),
};

async function checkLimits(groupId: string, userId: string, at: Date): Promise<string | null> {
  const active = await ReminderModel.countDocuments({ groupId, 'member.platformUserId': userId, ...ACTIVE });
  if (active >= MAX_ACTIVE_PER_MEMBER) return `Pengingatmu yang aktif sudah ${MAX_ACTIVE_PER_MEMBER}, tunggu ada yang lewat dulu ya 🙏`;
  if (at.getTime() - now().getTime() > MAX_AHEAD_MS) return 'Maksimal 60 hari ke depan ya 🙏';
  return null;
}

async function create(input: { platform: Platform; groupId: string; channelId: string; member: Member; target: 'self' | 'group'; what: string; at: Date; lead?: 'eve' | 'morning' }, level: SpeechLevel) {
  const limit = await checkLimits(input.groupId, input.member.platformUserId, input.at);
  if (limit) return { error: limit };
  const doc = await ReminderModel.create({ ...input, member: { platformUserId: input.member.platformUserId, displayName: input.member.displayName } });
  return { text: CONFIRM[level](whenText(input.at, level, input.lead), input.what, input.target === 'group'), id: String(doc._id) };
}

/** "@Kawan ingetin aku …" — hanya kalau bot di-tag/dibalas atau lewat chat pribadi. null = bukan permintaan pengingat. */
export async function handleReminderRequest(msg: IncomingMessage, group: GroupDoc): Promise<OutgoingMessage[] | null> {
  if (!(msg.mentionsBot || msg.isDirect) || !looksLikeReminderRequest(msg.text)) return null;
  const req = parseReminderRequest(msg.text.replace(/@\S+/g, ' '), now());
  if (!req) return null;
  const level = group.speechLevel as SpeechLevel;
  const to = { kind: 'channel' as const, channelId: msg.channelId, replyTo: msg.id };
  if (!req.at) return [{ to, text: ASK_WHEN[level] }];
  // Dari chat pribadi tidak bisa mengumumkan ke grup.
  const target = msg.isDirect ? 'self' : req.target;
  const r = await create({ platform: msg.platform, groupId: msg.groupId, channelId: msg.isDirect ? (group.mainChannelId ?? msg.channelId) : msg.channelId, member: msg.author, target, what: req.what, at: req.at, lead: req.lead }, level);
  if ('error' in r) return [{ to, text: r.error! }];
  return [{ to, text: r.text, actions: liveActions(r.id, level, !msg.isDirect) }];
}

/**
 * Obrolan biasa tanpa tag ("jangan lupa besok bawa…", "ingetin aku ya besok…") → bot menawarkan diri.
 * Pengingat baru aktif setelah pemiliknya menekan tombol; diabaikan = tidak pernah dikirim.
 */
export async function offerReminder(msg: IncomingMessage, group: GroupDoc): Promise<OutgoingMessage[] | null> {
  if (msg.mentionsBot || msg.isDirect || msg.replyToOther) return null;
  const clean = msg.text.replace(/@\S+/g, ' ');
  const req = detectReminderOffer(clean, now());
  if (!req?.at || req.at.getTime() - now().getTime() > MAX_AHEAD_MS) return null;
  const level = group.speechLevel as SpeechLevel;
  const to = { kind: 'channel' as const, channelId: msg.channelId, replyTo: msg.id };
  // Permintaan eksplisit ("ingetin aku jam 8:30 …") dengan waktu jelas → langsung buat tanpa tanya ulang.
  if (looksLikeReminderRequest(clean)) {
    const r = await create({ platform: msg.platform, groupId: msg.groupId, channelId: msg.channelId, member: msg.author, target: req.target, what: req.what, at: req.at, lead: req.lead }, level);
    if ('error' in r) return [{ to, text: r.error! }];
    return [{ to, text: r.text, actions: liveActions(r.id, level, true) }];
  }
  const recent = await ReminderModel.exists({ groupId: msg.groupId, offered: true, createdAt: { $gt: new Date(now().getTime() - OFFER_COOLDOWN_MS) } });
  if (recent) return null;
  const doc = await ReminderModel.create({
    platform: msg.platform,
    groupId: msg.groupId,
    channelId: msg.channelId,
    member: { platformUserId: msg.author.platformUserId, displayName: msg.author.displayName },
    target: req.target,
    what: req.what,
    at: req.at,
    lead: req.lead ?? null,
    offered: true,
  });
  const [yes, no] = OFFER_LABELS[level];
  const id = String(doc._id);
  return [
    {
      to,
      text: OFFER[level](whenText(req.at, level, req.lead), req.what, req.target === 'group'),
      actions: [
        { id: acceptId(id), label: yes, kind: 'primary' },
        { id: cancelId(id), label: no, kind: 'secondary' },
      ],
    },
  ];
}

export async function ingetinCommand(cmd: CommandInvocation): Promise<Reply> {
  const group = await getGroup(cmd.platform, cmd.groupId);
  if (!group) return { reply: { text: NOT_SETUP_TEXT, private: true } };
  const what = String(cmd.options.apa ?? '').trim().slice(0, 200);
  const parsed = parseRelativeDate(String(cmd.options.kapan ?? ''), now());
  const when = parsed && reminderTime(parsed, now());
  if (!what) return { reply: { text: 'Isi dulu mau diingetin soal apa.', private: true } };
  if (!when) return { reply: { text: `Aku belum paham waktunya "${cmd.options.kapan}". Coba "besok jam 7" atau "jumat sore".`, private: true } };
  const target = cmd.options.untuk === 'kelas' ? 'group' : 'self';
  const r = await create({ platform: cmd.platform, groupId: cmd.groupId, channelId: cmd.channelId, member: cmd.actor, target, what, at: when.at, lead: when.lead }, group.speechLevel as SpeechLevel);
  if ('error' in r) return { reply: { text: r.error!, private: true } };
  return { reply: { text: r.text, private: target === 'self', actions: liveActions(r.id, group.speechLevel as SpeechLevel, target !== 'self') } };
}

export async function handleReminderAction(ev: ActionEvent): Promise<Reply> {
  const [, verb, id] = ev.actionId.split(':');
  if (!['no', 'ok', 'me'].includes(verb ?? '') || !id || !isValidObjectId(id)) return { reply: { text: 'Pengingat tidak ditemukan.', private: true } };
  const r = await ReminderModel.findById(id).lean<ReminderDoc>();
  if (!r) return { reply: { text: 'Pengingat tidak ditemukan.', private: true } };
  const own = r.member.platformUserId === ev.actor.platformUserId;
  if (verb === 'ok') return acceptOffer(ev, r, own);
  if (verb === 'me') return toggleJoin(ev, r, own);
  if (!own && !ev.isAdmin) return { reply: { text: 'Hanya yang minta yang bisa membatalkan.', private: true } };
  if (r.offered) {
    const declined = await ReminderModel.findOneAndUpdate({ _id: id, offered: true, cancelled: false }, { $set: { cancelled: true } });
    return declined ? { update: { text: 'oke, nggak jadi 👌', actions: [] } } : { reply: { text: 'Tawaran ini sudah dijawab.', private: true } };
  }
  const done = await ReminderModel.findOneAndUpdate({ _id: id, sentAt: null, cancelled: false }, { $set: { cancelled: true } });
  return done
    ? { update: { text: `~~${r.what}~~ — pengingat dibatalkan 👌`, actions: [{ id: joinId(id), label: '🙋 Aktifkan lagi', kind: 'primary' }] } }
    : { reply: { text: 'Pengingat ini sudah lewat / dibatalkan.', private: true } };
}

async function acceptOffer(ev: ActionEvent, r: ReminderDoc, own: boolean): Promise<Reply> {
  // Pengingat pribadi hanya untuk yang menulis; pengingat kelas boleh diiyakan penulis atau admin.
  if (!own && !(r.target === 'group' && ev.isAdmin)) return { reply: { text: 'Tawaran ini untuk yang menulis pesannya 🙏', private: true } };
  if (r.at <= now()) return { update: { text: `~~${r.what}~~ — waktunya sudah lewat.`, actions: [] } };
  const limit = await checkLimits(r.groupId, r.member.platformUserId, r.at);
  if (limit) return { reply: { text: limit, private: true } };
  const ok = await ReminderModel.findOneAndUpdate({ _id: r._id, offered: true, cancelled: false }, { $set: { offered: false } });
  if (!ok) return { reply: { text: 'Tawaran ini sudah dijawab.', private: true } };
  const group = await getGroup(r.platform as Platform, r.groupId);
  const level = (group?.speechLevel ?? 'santai') as SpeechLevel;
  return { update: { text: liveText(r, level), actions: liveActions(String(r._id), level, true) } };
}

/** "🙋 Ingetin aku juga" — ditekan lagi = keluar. Pesannya hanya menampilkan jumlah, bukan nama. */
async function toggleJoin(ev: ActionEvent, r: ReminderDoc, own: boolean): Promise<Reply> {
  if (r.cancelled && !r.offered && !r.sentAt && r.at > now() && own) {
    const restored = await ReminderModel.findOneAndUpdate({ _id: r._id, cancelled: true, sentAt: null }, { $set: { cancelled: false } }, { returnDocument: 'after' }).lean<ReminderDoc>();
    if (!restored) return { reply: { text: 'Pengingat ini sudah lewat / tidak aktif.', private: true } };
    const group = await getGroup(r.platform as Platform, r.groupId);
    const level = (group?.speechLevel ?? 'santai') as SpeechLevel;
    return {
      update: { text: liveText(restored, level), actions: liveActions(String(r._id), level, true) },
      reply: { text: 'Pengingat diaktifkan lagi, ku ingetin sesuai jadwal 👍', private: true },
    };
  }
  if (own) return { reply: { text: 'Kamu yang minta — sudah masuk daftar, pasti ku ingetin 👍', private: true } };
  if (r.offered || r.cancelled || r.sentAt || r.at <= now()) return { reply: { text: 'Pengingat ini sudah lewat / tidak aktif.', private: true } };
  if (ev.groupId && ev.groupId !== r.groupId) return { reply: { text: 'Pengingat tidak ditemukan.', private: true } };
  const uid = ev.actor.platformUserId;
  const live = { _id: r._id, ...ACTIVE };
  const joined = r.subscribers?.some((m) => m.platformUserId === uid);
  const updated = joined
    ? await ReminderModel.findOneAndUpdate(live, { $pull: { subscribers: { platformUserId: uid } } }, { returnDocument: 'after' }).lean<ReminderDoc>()
    : await ReminderModel.findOneAndUpdate(
        { ...live, 'subscribers.platformUserId': { $ne: uid }, [`subscribers.${MAX_SUBSCRIBERS - 1}`]: { $exists: false } },
        { $push: { subscribers: { platformUserId: uid, displayName: ev.actor.displayName } } },
        { returnDocument: 'after' },
      ).lean<ReminderDoc>();
  if (!updated) return { reply: { text: joined ? 'Pengingat ini sudah tidak aktif.' : `Yang ikut sudah penuh (${MAX_SUBSCRIBERS} orang) atau pengingatnya sudah lewat 🙏`, private: true } };
  const group = await getGroup(r.platform as Platform, r.groupId);
  const level = (group?.speechLevel ?? 'santai') as SpeechLevel;
  return {
    update: { text: liveText(updated, level), actions: liveActions(String(r._id), level, true) },
    reply: { text: joined ? 'Oke, kamu nggak ikut diingetin lagi 👌' : `Siap, ${whenText(r.at, level, r.lead ?? undefined)} kamu ikut ku ingetin 🙋`, private: true },
  };
}

/** Pesan saat pengingat jatuh tempo: pemilik + yang ikut ("🙋 Ingetin aku juga"). */
type Who = { platformUserId: string; displayName: string };
export function deliveryMessages(
  r: Pick<ReminderDoc, 'platform' | 'groupId' | 'channelId' | 'target' | 'what'> & { member: Who; subscribers?: readonly Who[] },
  level: SpeechLevel,
): OutgoingMessage[] {
  const asMember = (m: Who): Member => ({ platform: r.platform as Platform, platformUserId: m.platformUserId, groupId: r.groupId, displayName: m.displayName });
  const dm = (member: Member, text: string): OutgoingMessage => ({ to: { kind: 'dm', member, fallbackChannelId: r.channelId, fallbackText: PRIVATE_FALLBACK[level](mention(member)) }, text });
  const owner = asMember(r.member);
  const subs = (r.subscribers ?? []).filter((m) => m.platformUserId !== owner.platformUserId).map(asMember);
  const text = DELIVER[level](mention(owner), r.what, r.target === 'group');
  // Pengingat kelas: satu pesan di channel, yang ikut di-mention supaya dapat notifikasi.
  if (r.target === 'group') return [{ to: { kind: 'channel', channelId: r.channelId }, text: subs.length ? `${text}\n🙋 ${subs.map(mention).join(' ')}` : text }];
  return [dm(owner, text), ...subs.map((m) => dm(m, JOINED_DELIVER[level](mention(m), r.what)))];
}

/** Scheduler: kirim pengingat yang sudah waktunya (diklaim atomik → tidak dobel). */
export async function collectReminders(at: Date): Promise<OutgoingMessage[]> {
  const due = await ReminderModel.find({ ...ACTIVE, at: { $lte: at } }).limit(100).lean<ReminderDoc[]>();
  if (!due.length) return [];
  const groups = await GroupModel.find({ groupId: { $in: [...new Set(due.map((d) => d.groupId))] } }).lean<GroupDoc[]>();
  const byId = new Map(groups.map((g) => [`${g.platform}:${g.groupId}`, g]));
  const out: OutgoingMessage[] = [];
  for (const r of due) {
    const g = byId.get(`${r.platform}:${r.groupId}`);
    if (!g || g.pilotMode === 'jeda') continue; // dijeda: tunggu sampai jeda dibuka
    const claimed = await ReminderModel.findOneAndUpdate({ _id: r._id, ...ACTIVE }, { $set: { sentAt: at } });
    if (!claimed) continue;
    out.push(...deliveryMessages(r, g.speechLevel as SpeechLevel));
  }
  return out;
}

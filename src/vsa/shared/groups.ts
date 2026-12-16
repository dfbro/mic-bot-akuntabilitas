import { GroupModel, MemberModel, type GroupDoc } from '../../hsa/db/models.ts';
import type { Context, Member, Platform, SpeechLevel } from './types.ts';

export async function getGroup(platform: Platform, groupId: string): Promise<GroupDoc | null> {
  return GroupModel.findOne({ platform, groupId }).lean<GroupDoc>();
}

export interface SetupInput {
  className?: string;
  /** undefined = tidak diubah (kelas baru: UMUM). */
  major?: string;
  speechLevel?: SpeechLevel;
  mainChannelId?: string;
  /** undefined = tidak diubah; null = dikosongkan. */
  kasChannelId?: string | null;
  oppsChannelId?: string | null;
  reviewChannelId?: string | null;
}

/** Simpan profil kelas. Hanya field yang diberikan yang berubah — "/setup tutur:krama" tidak menghapus channel kas. */
export async function setupGroup(ctx: Pick<Context, 'platform' | 'groupId'>, input: SetupInput): Promise<GroupDoc> {
  const set: Record<string, unknown> = {};
  const onInsert: Record<string, unknown> = {};
  if (input.className !== undefined) set.className = input.className;
  if (input.major !== undefined) set.major = input.major.toUpperCase();
  else onInsert.major = 'UMUM';
  if (input.speechLevel !== undefined) set.speechLevel = input.speechLevel;
  if (input.mainChannelId !== undefined) set.mainChannelId = input.mainChannelId;
  if (input.kasChannelId !== undefined) set.kasChannelId = input.kasChannelId;
  if (input.oppsChannelId !== undefined) set.oppsChannelId = input.oppsChannelId;
  if (input.reviewChannelId !== undefined) {
    set['kas.reviewChannelId'] = input.reviewChannelId;
    set['kas.reviewChannelPrivate'] = false;
  }
  const doc = await GroupModel.findOneAndUpdate(
    { platform: ctx.platform, groupId: ctx.groupId },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(onInsert).length ? { $setOnInsert: onInsert } : {}) },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean<GroupDoc>();
  return doc!;
}

export async function upsertMember(m: Member): Promise<void> {
  await MemberModel.updateOne(
    { platform: m.platform, groupId: m.groupId, platformUserId: m.platformUserId },
    { $set: { displayName: m.displayName, active: true } },
    { upsert: true },
  );
}

export async function upsertMembers(members: Member[]): Promise<void> {
  if (!members.length) return;
  await MemberModel.bulkWrite(
    members.map((m) => ({
      updateOne: {
        filter: { platform: m.platform, groupId: m.groupId, platformUserId: m.platformUserId },
        update: { $set: { displayName: m.displayName, active: true } },
        upsert: true,
      },
    })),
  );
}

/** Tambah anggota yang belum tercatat tanpa menimpa nama yang sudah dikenal (WhatsApp: daftar peserta grup hanya berisi nomor). */
export async function addMissingMembers(members: Member[]): Promise<void> {
  if (!members.length) return;
  await MemberModel.bulkWrite(
    members.map((m) => ({
      updateOne: {
        filter: { platform: m.platform, groupId: m.groupId, platformUserId: m.platformUserId },
        update: { $setOnInsert: { displayName: m.displayName, active: true } },
        upsert: true,
      },
    })),
  );
}

export async function listMembers(platform: Platform, groupId: string): Promise<Member[]> {
  const rows = await MemberModel.find({ platform, groupId, active: true }).sort({ displayName: 1 }).lean();
  return rows.map((r) => ({
    platform: r.platform as Platform,
    groupId: r.groupId,
    platformUserId: r.platformUserId,
    displayName: r.displayName,
  }));
}

/** Kelas (yang sudah diatur) tempat salah satu ID ini terdaftar sebagai anggota. */
export async function groupsOfMember(platform: Platform, userIds: string[]): Promise<string[]> {
  const ids = userIds.filter(Boolean);
  if (!ids.length) return [];
  const groupIds = await MemberModel.distinct('groupId', { platform, platformUserId: { $in: ids }, active: true });
  const configured = await GroupModel.find({ platform, groupId: { $in: groupIds } }, { groupId: 1 }).lean();
  return configured.map((g) => g.groupId);
}

export async function findMemberByName(platform: Platform, groupId: string, name: string): Promise<Member | null> {
  const clean = name.replace(/^@/, '').trim();
  if (!clean) return null;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const r = await MemberModel.findOne({ platform, groupId, displayName: new RegExp(`^${escaped}`, 'i') }).lean();
  return r ? { platform, groupId, platformUserId: r.platformUserId, displayName: r.displayName } : null;
}

export const NOT_SETUP_TEXT = 'Kelas ini belum diatur. Minta pengurus kelas menjalankan `/setup` dulu ya 🙏';

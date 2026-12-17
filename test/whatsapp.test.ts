import { describe, expect, test } from 'bun:test';
import { platformOf } from '../src/hsa/adapters/router.ts';
import { isJoinIntent, matchActionIntent, matchChoice, matchCommunity, matchReaction, parseCommand, parseCommunityCommand, parseFormReply, renderBodyWa, renderFormWa, toWaMarkdown } from '../src/hsa/adapters/whatsapp/format.ts';
import { COMMANDS } from '../src/vsa/shared/commands.ts';
import { channelRef, mention } from '../src/vsa/shared/types.ts';

const ANI = '6281111111111@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';

describe('render ke WhatsApp', () => {
  test('markdown Discord → WhatsApp', () => {
    expect(toWaMarkdown('**XI RPL** dan __miring__')).toBe('*XI RPL* dan _miring_');
  });

  test('mention jadi @nomor + daftar JID untuk tag sungguhan', () => {
    const r = renderBodyWa({ text: `jadi gak ${mention({ platformUserId: ANI })}? kirim di ${channelRef(GROUP)}` });
    expect(r.text).toBe('jadi gak @6281111111111? kirim di grup ini');
    expect(r.mentions).toEqual([ANI]);
  });

  test('kartu + tombol jadi teks bernomor', () => {
    const r = renderBodyWa({
      card: { title: 'Kas tercatat', description: 'Makasih', fields: [{ name: 'Nominal', value: 'Rp10.000' }], footer: 'catatan' },
      actions: [
        { id: 'p:ok:1', label: '✅ Jadi, catat!', kind: 'success' },
        { id: 'p:no:1', label: '❌ Ga jadi', kind: 'danger' },
      ],
    });
    expect(r.text).toContain('*Kas tercatat*');
    expect(r.text).toContain('• *Nominal:* Rp10.000');
    expect(r.text).toContain('1️⃣ ✅ Jadi, catat!');
    expect(r.text).toContain('2️⃣ ❌ Ga jadi');
  });

  test('tidak pernah menghasilkan mention massal', () => {
    const r = renderBodyWa({ text: '@everyone halo' });
    expect(r.mentions).toEqual([]);
  });

  test('referensi channel memakai nama grup jika tersedia', () => {
    const r = renderBodyWa({ text: `kirim di ${channelRef(GROUP)}` }, (id) => (id === GROUP ? 'Kas' : undefined));
    expect(r.text).toBe('kirim di Kas');
  });
});

describe('balasan pilihan', () => {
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
});

describe('form lewat balasan', () => {
  const fields = [
    { id: 'task', label: 'Tugas', required: true },
    { id: 'deadline', label: 'Deadline (mis. Jumat 20.00)' },
  ];
  test('template berisi nilai awal', () => {
    const t = renderFormWa({ id: 'pf:edit:1', title: 'Ubah janji', fields: [{ id: 'task', label: 'Tugas', value: 'bikin PPT' }] });
    expect(t).toContain('Tugas: bikin PPT');
  });
  test('baca "Label: isi", label boleh disingkat', () => {
    expect(parseFormReply('Tugas: bikin poster\ndeadline: senin 19.00', fields)).toEqual({ task: 'bikin poster', deadline: 'senin 19.00' });
  });
  test('field wajib kosong → null', () => {
    expect(parseFormReply('deadline: senin', fields)).toBeNull();
  });
  test('form satu field boleh dibalas isinya saja', () => {
    expect(parseFormReply('25000', [{ id: 'nominal', label: 'Nominal', required: true }])).toEqual({ nominal: '25000' });
  });
});

describe('perintah teks', () => {
  test('subcommand + opsi boolean', () => {
    expect(parseCommand('/janji list punyaku:ya', COMMANDS)).toEqual({ name: 'janji.list', options: { punyaku: true } });
  });
  test('argumen posisi', () => {
    expect(parseCommand('/kas atur 10.000 bulanan', COMMANDS)).toEqual({ name: 'kas.atur', options: { nominal: 10000, periode: 'bulanan' } });
    expect(parseCommand('/rangkum 3', COMMANDS)).toEqual({ name: 'rangkum', options: { jam: 3 } });
  });
  test('opsi user dari mention', () => {
    const r = parseCommand('/kas atur 5000 mingguan bendahara:@6281111111111', COMMANDS, (t) => (t === '@6281111111111' ? ANI : undefined));
    expect(r).toEqual({ name: 'kas.atur', options: { nominal: 5000, periode: 'mingguan', bendahara: ANI } });
  });
  test('kutip untuk teks berspasi', () => {
    expect(parseCommand('/setup kelas:"XI RPL 2" jurusan:RPL', COMMANDS)).toEqual({ name: 'setup', options: { kelas: 'XI RPL 2', jurusan: 'RPL' } });
  });
  test('kesalahan dijelaskan', () => {
    expect(parseCommand('/kas atur', COMMANDS)).toMatchObject({ error: expect.stringContaining('nominal') });
    expect(parseCommand('/kas atur 5000 harian', COMMANDS)).toMatchObject({ error: expect.stringContaining('mingguan') });
    expect(parseCommand('/kas', COMMANDS)).toMatchObject({ error: expect.stringContaining('/kas rekap') });
    expect(parseCommand('/setup channel_utama', COMMANDS)).toMatchObject({ error: expect.stringContaining('channel_utama:ini') });
  });
  test('bukan perintah → null (diperlakukan obrolan)', () => {
    expect(parseCommand('aku yang bikin PPT', COMMANDS)).toBeNull();
    expect(parseCommand('/apaini', COMMANDS)).toBeNull();
    expect(parseCommand('dan/atau', COMMANDS)).toBeNull();
  });
  test('/help dan /menu jadi alias /bantuan', () => {
    expect(parseCommand('/bantuan', COMMANDS)).toEqual({ name: 'bantuan', options: {} });
    expect(parseCommand('/bantuan /setup', COMMANDS)).toEqual({ name: 'bantuan', options: { perintah: '/setup' } });
    expect(parseCommand('/bantuan kas atur', COMMANDS)).toEqual({ name: 'bantuan', options: { perintah: 'kas atur' } });
  });
});

describe('router pengirim', () => {
  test('channel WhatsApp vs Discord, DM ikut platform anggota', () => {
    expect(platformOf({ to: { kind: 'channel', channelId: GROUP } })).toBe('whatsapp');
    expect(platformOf({ to: { kind: 'channel', channelId: '1562960561786978374' } })).toBe('discord');
    expect(platformOf({ to: { kind: 'dm', member: { platform: 'whatsapp', platformUserId: ANI, groupId: GROUP, displayName: 'Ani' }, fallbackChannelId: GROUP } })).toBe('whatsapp');
  });
});

describe('multi-komunitas DM', () => {
  const items = [
    { groupId: 'g1@g.us', name: 'XI RPL 1' },
    { groupId: 'g2@g.us', name: 'XI RPL 2' },
    { groupId: 'g3@g.us', name: 'OSIS Moklet' },
  ];

  test('parseCommunityCommand mengenali alias dan argumen', () => {
    expect(parseCommunityCommand('/komunitas')).toEqual({ arg: '' });
    expect(parseCommunityCommand('/komunitas 2')).toEqual({ arg: '2' });
    expect(parseCommunityCommand('!community OSIS Moklet')).toEqual({ arg: 'OSIS Moklet' });
    expect(parseCommunityCommand('/ganti-komunitas 1')).toEqual({ arg: '1' });
    expect(parseCommunityCommand('/komunitaslain')).toBeNull();
  });

  test('matchCommunity cocokkan nomor, nama eksak, substring unik, dan ambiguitas', () => {
    expect(matchCommunity('2', items)).toEqual(items[1]!);
    expect(matchCommunity('osis moklet', items)).toEqual(items[2]!);
    expect(matchCommunity('osis', items)).toEqual(items[2]!);
    expect(matchCommunity('rpl', items)).toBe('ambiguous');
    expect(matchCommunity('9', items)).toBeNull();
    expect(matchCommunity('tkj', items)).toBeNull();
  });
});

describe('isJoinIntent & matchActionIntent', () => {
  const liveReminder = [
    { id: 'r:me:1', label: '🙋 Ingetin aku juga' },
    { id: 'r:no:1', label: 'Batal' },
  ];
  const offerReminder = [
    { id: 'r:ok:1', label: '⏰ Iya, ingetin' },
    { id: 'r:no:1', label: 'Nggak usah' },
  ];
  const cancelledReminder = [{ id: 'r:me:1', label: '🙋 Aktifkan lagi' }];

  test('mengenali balasan alami ikut pengingat (ID/EN/slang)', () => {
    for (const s of [
      'Me too gng',
      'me too',
      'me 2',
      'same',
      'same here',
      'count me in',
      'add me',
      'join',
      "i'm in",
      'aku juga',
      'aku juga mau dong',
      'aku mau juga',
      'mau juga',
      'mau ikut bro',
      'gw jg',
      'ikut dong',
      'ikutan ya',
      'melu',
      'ingetin aku juga',
      'remind me too bro!',
    ]) {
      expect(isJoinIntent(s)).toBe(true);
      expect(matchActionIntent(s, liveReminder)).toBe(0);
    }
  });

  test('mencocokkan setuju & batal pada prompt tawaran/konfirmasi lain', () => {
    for (const s of ['iya', 'iya boleh', 'oke siap', 'gas', 'yes', 'ok dong', 'mau dong', 'inggih']) {
      expect(matchActionIntent(s, offerReminder)).toBe(0);
    }
    for (const s of ['batal', 'ga jadi', 'nggak usah', 'tidak perlu', 'cancel aja', 'skip', 'nah', 'mboten']) {
      expect(matchActionIntent(s, offerReminder)).toBe(1);
      expect(matchActionIntent(s, liveReminder)).toBe(1);
    }
    // Di pengingat dibatalkan, "me too" tidak mengaktifkan ulang; "iya"/"aktifkan" boleh.
    expect(matchActionIntent('me too gng', cancelledReminder)).toBeNull();
    expect(matchActionIntent('iya', cancelledReminder)).toBe(0);
  });

  test('menolak pesan yang bukan niat tombol', () => {
    for (const s of ['bikin PPT', 'me too much work', 'aku juga udah ngerjain', 'besok jam 8', '1']) {
      expect(isJoinIntent(s)).toBe(false);
      expect(matchActionIntent(s, liveReminder)).toBeNull();
      expect(matchActionIntent(s, offerReminder)).toBeNull();
    }
    // "iya" di pengingat aktif tidak salah memicu "Ingetin aku juga".
    expect(matchActionIntent('iya', liveReminder)).toBeNull();
  });

  test('matchReaction memetakan reaksi emoji ke tombol prompt', () => {
    expect(matchReaction('1️⃣', liveReminder)).toBe(0);
    expect(matchReaction('2️⃣', liveReminder)).toBe(1);
    expect(matchReaction('3️⃣', liveReminder)).toBeNull();
    expect(matchReaction('🙋', liveReminder)).toBe(0);
    expect(matchReaction('👍', liveReminder)).toBe(0);
    expect(matchReaction('❤️', liveReminder)).toBe(0);
    expect(matchReaction('👍', offerReminder)).toBe(0);
    expect(matchReaction('✅', offerReminder)).toBe(0);
    expect(matchReaction('❌', offerReminder)).toBe(1);
    expect(matchReaction('👎', liveReminder)).toBe(1);
    expect(matchReaction('', liveReminder)).toBeNull();
    expect(matchReaction('😂', liveReminder)).toBeNull();
  });
});

import { describe, expect, test } from 'bun:test';
import { commandHelp, HELP_WORDS, helpText } from '../src/vsa/shared/help.ts';

describe('panduan /bantuan', () => {
  test('anggota: fitur utama lewat obrolan, tanpa bagian pengurus', () => {
    const t = helpText({ isAdmin: false, kasChannelId: 'k1' });
    for (const w of ['Janji', 'ingetin', 'Bayar kas', 'Info lomba', '/janji list', '/data hapus-saya']) expect(t).toContain(w);
    expect(t).not.toContain('Khusus pengurus');
  });
  test('pengurus melihat perintah pengaturan', () => {
    const t = helpText({ isAdmin: true });
    expect(t).toContain('Khusus pengurus');
    expect(t).toContain('cek_bukti');
  });
  test.each(['@MIC bisa apa aja?', '@MIC help', 'cara pakai botnya gimana', '@MIC bantuan dong'])('%p dikenali', (s) => {
    expect(HELP_WORDS.test(s)).toBe(true);
  });
  test('/bantuan /setup menjelaskan opsi dan contoh /setup', () => {
    const t = commandHelp('/setup', true);
    for (const w of ['**/setup**', '`kelas`', '`jurusan`', '`tutur`', '`channel_kas`', 'channel_kas:ini']) expect(t).toContain(w);
  });
  test('/bantuan kas atur dan /bantuan perintah tidak dikenal', () => {
    expect(commandHelp('kas atur')).toContain('**/kas atur**');
    expect(commandHelp('kas')).toContain('`/kas rekap`');
    expect(commandHelp('ngasal')).toContain('nggak ketemu');
  });
});

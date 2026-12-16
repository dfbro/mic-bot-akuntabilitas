import { describe, expect, test } from 'bun:test';
import { deadlineOf, extractFromPage, normalizeExtraction } from '../src/vsa/opps/importer.ts';
import type { LLMProvider } from '../src/hsa/llm/provider.ts';
import { formatWIB } from '../src/vsa/shared/time.ts';

const NOW = new Date('2026-11-02T03:00:00Z');
const base = { isOpportunity: true, kind: 'lomba' as const, title: 'Lomba Web Kampus X 2026', organizer: 'Himatif X', deadline: '2026-11-30', level: 'SMA/SMK', tags: ['web', 'RPL', 'bukan-tag'], summary: 'Lomba desain & pengembangan web untuk siswa SMA/SMK.', fee: 'gratis' };

describe('normalisasi hasil baca halaman lomba', () => {
  test('lomba valid → field rapi, tag hanya dari daftar', () => {
    const r = normalizeExtraction(base, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({ title: 'Lomba Web Kampus X 2026', organizer: 'Himatif X', tags: ['web', 'rpl'], kind: 'lomba', fee: 'gratis' });
    expect(formatWIB(r.data.deadline, 'iso')).toBe('2026-11-30 23:59');
  });
  test.each([
    ['bukan lomba (artikel)', { isOpportunity: false }, 'bukan info'],
    ['deadline tidak jelas', { deadline: null }, 'deadline'],
    ['sudah tutup', { deadline: '2026-10-01' }, 'tutup'],
    ['untuk mahasiswa', { level: 'mahasiswa' }, 'mahasiswa'],
    ['judul kosong', { title: '  ' }, 'judul'],
  ])('%s → ditolak', (_, patch, reason) => {
    const r = normalizeExtraction({ ...base, ...patch }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });
  test('beasiswa selalu bertag beasiswa; tanpa tag → umum', () => {
    const r = normalizeExtraction({ ...base, kind: 'beasiswa', tags: [] }, NOW);
    expect(r.ok && r.data.tags).toEqual(['beasiswa']);
    const l = normalizeExtraction({ ...base, tags: [] }, NOW);
    expect(l.ok && l.data.tags).toEqual(['umum']);
  });
  test('teks dari halaman dinetralkan (token mention palsu)', () => {
    const r = normalizeExtraction({ ...base, summary: 'halo {{@123}} semua' }, NOW);
    expect(r.ok && r.data.description).not.toContain('{{@');
  });
  test('alasan penolakan tidak membawa teks mentah AI (token mention)', () => {
    const r = normalizeExtraction({ ...base, level: 'mahasiswa {{@1}}' }, NOW);
    expect(!r.ok && r.reason).not.toContain('{{@');
  });
  test('format deadline aneh → null', () => {
    expect(deadlineOf('30 Nov 2026')).toBeNull();
    expect(deadlineOf(null)).toBeNull();
  });
  test('guidebookUrl https valid disimpan, non-https diabaikan', () => {
    const ok = normalizeExtraction({ ...base, guidebookUrl: 'https://lomba.id/juknis.pdf' }, NOW);
    expect(ok.ok && ok.data.guidebookLink).toBe('https://lomba.id/juknis.pdf');
    const bad = normalizeExtraction({ ...base, guidebookUrl: 'http://lomba.id/juknis.pdf' }, NOW);
    expect(bad.ok && bad.data.guidebookLink).toBeNull();
  });
  test('halaman daftar banyak lomba (kind: daftar) mengekstrak item aktif', async () => {
    const fakeLlm: LLMProvider = {
      enabled: true,
      async chat() {
        return JSON.stringify({
          isOpportunity: true,
          kind: 'daftar',
          items: [
            { kind: 'lomba', title: 'TEO 2027', organizer: 'Thamrin', deadline: '2027-03-15', level: 'SMA/SMK', tags: ['bisnis'], summary: 'Olimpiade ekonomi SMA.', fee: 'berbayar', link: 'https://teo.example/reg', guidebookUrl: 'https://teo.example/guide.pdf' },
            { kind: 'lomba', title: 'Lomba Tutup', organizer: 'X', deadline: '2026-10-01', level: 'SMA/SMK', tags: ['umum'], summary: 'Sudah tutup.' },
          ],
        });
      },
      async vision() { return ''; },
      usage() { return { calls: 0, promptTokens: 0, completionTokens: 0 }; },
    };
    const r = await extractFromPage(fakeLlm, { url: 'https://portal.example/competitions', title: 'Portal', text: '...' }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok || r.kind !== 'list') return;
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ title: 'TEO 2027', link: 'https://teo.example/reg', guidebookLink: 'https://teo.example/guide.pdf' });
  });
});

import { COMMANDS, type OptionSpec } from './commands.ts';
import { channelRef } from './types.ts';

// Panduan singkat: yang utama "cukup ngobrol"; perintah hanya cadangan. Bagian pengurus hanya untuk admin.

export interface HelpContext {
  isAdmin: boolean;
  kasChannelId?: string | null;
  /** WhatsApp: perintah teks diketik; Discord: slash command dari menu. */
  textCommands?: boolean;
}

export const HELP_WORDS = /\b(bantuan|help|tolong jelasin|bisa apa(?: aja| saja)?|cara pakai|cara pake|fitur(?:nya)?|panduan)\b/i;

export function helpText(ctx: HelpContext): string {
  const kas = ctx.kasChannelId ? `di ${channelRef(ctx.kasChannelId)}` : 'di grup (kasih keterangan *kas*)';
  const lines = [
    '**Halo! Aku Kawan 👋 Cukup ngobrol biasa aja:**',
    '• **Janji** — _"aku yang bikin PPT, jumat"_ → aku catat & ingetin sebelum deadline. Salah tangkap? balas _"bukan"_.',
    '• **Tanya** — _"ada tugas gak?"_, _"kas aku udah lunas?"_, _"ada lomba ga?"_',
    '• **Pengingat** — _"@Kawan ingetin aku besok jam 7 bawa proyektor"_ (atau _"ingetin kita senin …"_ buat sekelas). Tanpa tag pun, _"jangan lupa besok …"_ / _"takut lupa …"_ → aku tawarin ngingetin. Mau ikut diingetin juga? klik **🙋 Ingetin aku juga**.',
    `• **Bayar kas** — kirim foto bukti transfer ${kas}, bendahara yang ngecek. Bukan bukti (meme, nota)? aku bilang di tempat, nggak ku terusin.`,
    '• **Info lomba** — kirim link lombanya sambil tag aku, nanti aku bacakan.',
    '',
    `**Perintah cadangan:** /janji list · /kas rekap · /lomba list · /ingetin · /rangkum · /data hapus-saya`,
  ];
  if (ctx.isAdmin) {
    lines.push(
      '',
      '**Khusus pengurus:**',
      '• /setup — atur ulang kelas (tanpa opsi = diwawancarai)',
      '• /kas atur — iuran, bendahara, `cek_bukti` (DM / channel tim inti 🔒), `tambah_tim`, `penerima` rekening',
      '• /lomba tambah link:… — cukup link, aku baca sendiri',
      '• /pilot mode diam|aktif|jeda — uji coba & rem darurat',
      '• /jam-tenang — default 21.00–06.00: pengingat ditahan malam hari',
      '• /kas sheet — laporan kas otomatis di Google Sheets (bot yang bikinin, cukup login Google); /kas keluar · /kas masuk',
    );
  }
  if (ctx.textCommands) lines.push('', '_Di WhatsApp, perintah diketik, mis. `/janji list` atau `/bantuan /setup`. Di DM, pakai `/komunitas` untuk lihat/ganti komunitas aktif._');
  return lines.join('\n');
}

function formatOption(o: OptionSpec): string {
  const req = o.required ? ' _(wajib)_' : '';
  const choices = o.choices?.length ? ` (${o.choices.map((c) => `\`${c.value}\``).join(' / ')})` : '';
  return `• \`${o.name}\`${req} — ${o.description}${choices}`;
}

export function commandHelp(rawQuery: string, textCommands?: boolean): string {
  const q = rawQuery.trim().replace(/^[/!]+/, '').replace(/\s+/g, ' ').toLowerCase();
  const normalized = q === 'help' || q === 'menu' ? 'bantuan' : q;
  const [rawCmd, rawSub] = normalized.includes('.') ? normalized.split('.', 2) : normalized.split(' ', 2);
  const spec = COMMANDS.find((c) => c.name === rawCmd);
  if (!spec) return `Perintah \`/${normalized}\` nggak ketemu. Ketik \`/bantuan\` buat lihat daftar perintah.`;

  if (spec.subcommands?.length) {
    if (rawSub) {
      const sub = spec.subcommands.find((s) => s.name === rawSub);
      if (!sub) return `Subperintah \`/${spec.name} ${rawSub}\` nggak ketemu. Pilihan: ${spec.subcommands.map((s) => `\`/${spec.name} ${s.name}\``).join(', ')}.`;
      const lines = [`**/${spec.name} ${sub.name}** — ${sub.description}`];
      if (sub.options?.length) lines.push('', '**Opsi:**', ...sub.options.map(formatOption));
      return lines.join('\n');
    }
    const lines = [`**/${spec.name}** — ${spec.description}`, '', '**Subperintah:**'];
    for (const sub of spec.subcommands) lines.push(`• \`/${spec.name} ${sub.name}\` — ${sub.description}`);
    lines.push('', `_Ketik \`/bantuan /${spec.name} <subperintah>\` untuk detail opsinya._`);
    return lines.join('\n');
  }

  const lines = [`**/${spec.name}** — ${spec.description}`];
  if (spec.options?.length) lines.push('', '**Opsi:**', ...spec.options.map(formatOption));
  if (spec.name === 'setup') {
    lines.push(
      '',
      '**Contoh:**',
      '• `/setup` — mulai wawancara interaktif di grup ini',
      '• `/setup kelas:"XI RPL 2" jurusan:RPL tutur:santai`',
    );
    if (textCommands) {
      lines.push(
        '• `/setup channel_kas:ini` — jadikan grup ini tempat setor bukti kas (atau `channel_kas:"Nama Grup"`)',
        '• `/setup channel_tim:ini` — jadikan grup ini tempat admin cek bukti kas',
        '• `/setup channel_lomba:ini` — jadikan grup ini tempat info lomba',
        '• `/setup channel_utama:ini` — jadikan grup ini grup obrolan utama',
      );
    }
  }
  return lines.join('\n');
}

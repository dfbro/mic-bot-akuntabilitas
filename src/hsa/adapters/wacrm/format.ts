import type { CommandSpec, OptionSpec } from '../../../vsa/shared/commands.ts';
import { renderTokens, type Action, type Form, type MessageBody, type OptionValue } from '../../../vsa/shared/types.ts';

export function toWaMarkdown(s: string): string {
  return s
    .replace(/\*\*(.+?)\*\*/gs, '*$1*')
    .replace(/__(.+?)__/gs, '_$1_')
    .replace(/^#{1,3}\s+(.+)$/gm, '*$1*');
}

export function renderTextWa(text: string): string {
  const out = renderTokens(text, {
    user: (id) => (id.startsWith('+') ? id : `+${id.replace(/\D/g, '') || id}`),
    channel: () => 'chat ini',
  });
  return toWaMarkdown(out);
}

export const NUMBER_EMOJI = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];

export function renderActions(actions: Action[]): string {
  if (!actions.length) return '';
  const lines = actions.slice(0, 9).map((a, i) => `${NUMBER_EMOJI[i]} ${a.label}`);
  return `${lines.join('\n')}\n_Balas pesan ini dengan angkanya._`;
}

export function renderBodyWa(body: MessageBody): string {
  const parts: string[] = [];
  if (body.text) parts.push(body.text);
  if (body.card) {
    const c = body.card;
    const card: string[] = [`*${c.title}*`];
    if (c.description) card.push(c.description);
    for (const f of c.fields ?? []) card.push(`• *${f.name}:* ${f.value || '—'}`);
    if (c.footer) card.push(`_${c.footer}_`);
    parts.push(card.join('\n'));
  }
  if (body.actions?.length) parts.push(renderActions(body.actions));
  if (body.file) {
    parts.push(`📎 *${body.file.name}*\n\`\`\`\n${body.file.content.slice(0, 3000)}\n\`\`\``);
  }
  return renderTextWa(parts.join('\n\n'));
}

export function renderFormWa(form: Form): string {
  const lines = form.fields.map((f) => `${f.label}: ${f.value ?? ''}`);
  return (
    `📝 *${form.title}*\n` +
    'Balas pesan ini, salin baris di bawah lalu ganti isinya:\n\n' +
    `${lines.join('\n')}`
  );
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function parseFormReply(text: string, fields: { id: string; label: string; required?: boolean | null }[]): Record<string, string> | null {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([^:]{1,60}):\s*(.*)$/);
    if (!m) continue;
    const key = norm(m[1]!);
    const field = fields.find((f) => norm(f.label) === key) ?? fields.find((f) => key.length >= 3 && norm(f.label).startsWith(key));
    if (field) values[field.id] = m[2]!.trim();
  }
  if (!Object.keys(values).length && fields.length === 1 && text.trim()) values[fields[0]!.id] = text.trim();
  if (fields.some((f) => f.required && !values[f.id])) return null;
  return Object.keys(values).length ? values : null;
}

export function matchChoice(text: string, actions: { label?: string | null }[]): number | null {
  const t = text.trim();
  const emoji = NUMBER_EMOJI.findIndex((e) => t.startsWith(e));
  if (emoji >= 0 && emoji < actions.length) return emoji;
  const m = t.match(/^(?:pilih|nomor|no\.?)?\s*(\d{1,2})\s*[.)]?$/i);
  if (m) {
    const i = Number(m[1]) - 1;
    return i >= 0 && i < actions.length ? i : null;
  }
  const n = norm(t);
  if (!n) return null;
  const exact = actions.findIndex((a) => norm(a.label ?? '') === n);
  return exact >= 0 ? exact : null;
}

function tokenize(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

const OPTION_TRUE = /^(ya|iya|yes|true|1|ok)$/i;
const OPTION_FALSE = /^(tidak|nggak|gak|no|false|0)$/i;

function parseOptionValue(raw: string, spec: OptionSpec, resolveUser?: (token: string) => string | undefined): OptionValue | undefined {
  if (spec.type === 'boolean') {
    if (OPTION_TRUE.test(raw)) return true;
    if (OPTION_FALSE.test(raw)) return false;
    return undefined;
  }
  if (spec.type === 'integer') {
    const n = Number(raw.replace(/[._]/g, ''));
    return Number.isInteger(n) ? n : undefined;
  }
  if (spec.type === 'user') {
    return resolveUser?.(raw) ?? (raw.startsWith('+') ? raw : undefined);
  }
  if (spec.choices?.length) {
    const found = spec.choices.find((c) => c.value.toLowerCase() === raw.toLowerCase() || c.name.toLowerCase() === raw.toLowerCase());
    return found?.value;
  }
  return raw;
}

export function parseCommand(
  text: string,
  specs: CommandSpec[],
  resolveUser?: (token: string) => string | undefined,
): { name: string; options: Record<string, OptionValue> } | { error: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const tokens = tokenize(trimmed.slice(1));
  if (!tokens.length) return null;

  const cmdName = tokens[0]!.toLowerCase();
  const root = specs.find((s) => s.name === cmdName || (cmdName === 'help' || cmdName === 'menu' ? s.name === 'bantuan' : false));
  if (!root) return null;

  let rest = tokens.slice(1);
  let fullName = root.name;
  let optSpecs = root.options ?? [];

  if (root.subcommands?.length) {
    const subToken = rest[0]?.toLowerCase();
    const sub = root.subcommands.find((s) => s.name === subToken);
    if (!sub) {
      const list = root.subcommands.map((s) => `/${root.name} ${s.name}`).join(', ');
      return { error: `Pilih subcommand: ${list}` };
    }
    fullName = `${root.name}.${sub.name}`;
    optSpecs = sub.options ?? [];
    rest = rest.slice(1);
  }

  const options: Record<string, OptionValue> = {};
  let posIndex = 0;

  for (const tok of rest) {
    const kv = tok.match(/^([a-zA-Z0-9_-]+):(.*)$/);
    if (kv) {
      const key = kv[1]!.toLowerCase();
      const valRaw = kv[2]!;
      const spec = optSpecs.find((o) => o.name === key);
      if (!spec) return { error: `Opsi \`${key}\` tidak dikenal untuk /${fullName.replace('.', ' ')}.` };
      const parsed = parseOptionValue(valRaw, spec, resolveUser);
      if (parsed === undefined) {
        const hint = spec.choices?.length ? ` (${spec.choices.map((c) => c.value).join('/')})` : '';
        return { error: `Nilai \`${key}\` tidak valid${hint}.` };
      }
      options[spec.name] = parsed;
    } else {
      while (posIndex < optSpecs.length && options[optSpecs[posIndex]!.name] !== undefined) posIndex++;
      const spec = optSpecs[posIndex];
      if (!spec) continue;
      const parsed = parseOptionValue(tok, spec, resolveUser);
      if (parsed === undefined) {
        const hint = spec.choices?.length ? ` (${spec.choices.map((c) => c.value).join('/')})` : '';
        return { error: `Nilai \`${spec.name}\` tidak valid${hint}.` };
      }
      options[spec.name] = parsed;
      posIndex++;
    }
  }

  for (const spec of optSpecs) {
    if (spec.required && options[spec.name] === undefined) {
      return { error: `Opsi wajib \`${spec.name}\` belum diisi.` };
    }
  }

  return { name: fullName, options };
}

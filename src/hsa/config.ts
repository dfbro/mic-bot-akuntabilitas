import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());

const EnvSchema = z.object({
  DISCORD_TOKEN: optionalString,
  DISCORD_CLIENT_ID: optionalString,
  DISCORD_GUILD_ID: optionalString,
  // ID Discord orang yang menjalankan bot: menerima DM kalau bot sempat mati / scheduler macet.
  OPERATOR_DISCORD_ID: optionalString,

  // WhatsApp via wacrm (official WhatsApp Business API CRM: https://github.com/ArnasDon/wacrm).
  WACRM_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  WACRM_API_KEY: optionalString,
  WACRM_WEBHOOK_SECRET: optionalString,
  WACRM_WEBHOOK_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(3001)),
  WACRM_WEBHOOK_PATH: z.preprocess(emptyToUndefined, z.string().default('/webhooks/wacrm')),

  MONGODB_URI: z.preprocess(emptyToUndefined, z.string().default('mongodb://localhost:27017/mic')),

  LLM_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().default('https://openrouter.ai/api/v1')),
  LLM_API_KEY: optionalString,
  OPENROUTER_API_KEY: optionalString,
  // Dipakai otomatis kalau key utama ditolak / habis kuota / rate limit.
  BACKUP_OPENROUTER_API_KEY: optionalString,
  LLM_TEXT_MODEL: z.preprocess(emptyToUndefined, z.string().default('z-ai/glm-5.3-flash')),
  LLM_VISION_MODEL: z.preprocess(emptyToUndefined, z.string().default('z-ai/glm-5.3-flash')),
  LLM_VISION_BASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  LLM_VISION_API_KEY: optionalString,
  // Hermes Agent API server tidak selalu mendukung response_format; matikan kalau perlu.
  LLM_JSON_MODE: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('true')),
  // OpenRouter: pilih penyedia model tercepat.
  LLM_PROVIDER_SORT: z.preprocess(emptyToUndefined, z.enum(['latency', 'throughput', 'price', 'default']).default('latency')),
  // OpenRouter: 'deny' = hanya provider yang tidak menyimpan/melatih dari prompt (data siswa). Default deny.
  LLM_DATA_COLLECTION: z.preprocess(emptyToUndefined, z.enum(['allow', 'deny']).default('deny')),
  LLM_TIMEOUT_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(60_000)),

  // Google Sheets laporan kas: path file JSON kunci akun layanan (rahasia — taruh di data/, sudah di .gitignore).
  GOOGLE_SERVICE_ACCOUNT_FILE: optionalString,
  // Login Google pengurus (OAuth client tipe "TVs and Limited Input devices") → bot membuat sheet sendiri.
  GOOGLE_OAUTH_CLIENT_ID: optionalString,
  GOOGLE_OAUTH_CLIENT_SECRET: optionalString,
  // Kunci penyegel token Google di database (acak, ≥ 32 karakter; mis. `openssl rand -base64 48`).
  SECRET_KEY: z.preprocess(emptyToUndefined, z.string().min(32, 'minimal 32 karakter acak').optional()),
  // Feed RSS/Atom info lomba & beasiswa (dipisah koma, https). "off" = tidak mengambil otomatis.
  LOMBA_FEEDS: z.preprocess(emptyToUndefined, z.string().default('https://www.lombasma.com/feed,https://www.indbeasiswa.com/feed')),
  TZ: z.preprocess(emptyToUndefined, z.string().default('Asia/Jakarta')),
  DEMO_TIME_SCALE: z.preprocess(emptyToUndefined, z.coerce.number().positive().default(1)),
});

export interface LLMEndpoint {
  baseUrl: string;
  apiKey: string | undefined;
  backupApiKey?: string;
  model: string;
}

export interface WacrmConfig {
  baseUrl?: string;
  apiKey?: string;
  webhookSecret?: string;
  webhookPort: number;
  webhookPath: string;
}

export interface Config {
  discord: { token?: string; clientId?: string; guildId?: string; operatorId?: string };
  wacrm: WacrmConfig;
  mongoUri: string;
  llm: {
    text: LLMEndpoint;
    vision: LLMEndpoint;
    jsonMode: boolean;
    timeoutMs: number;
    providerSort?: 'latency' | 'throughput' | 'price';
    dataCollection: 'allow' | 'deny';
  };
  demoTimeScale: number;
  lombaFeeds: string[];
  googleServiceAccountFile?: string;
  googleOAuth?: { clientId: string; clientSecret: string; secretKey: string };
}

function googleOAuthOf(e: z.infer<typeof EnvSchema>): Config['googleOAuth'] {
  if (!e.GOOGLE_OAUTH_CLIENT_ID && !e.GOOGLE_OAUTH_CLIENT_SECRET) return undefined;
  if (!e.GOOGLE_OAUTH_CLIENT_ID || !e.GOOGLE_OAUTH_CLIENT_SECRET) throw new Error('Konfigurasi env tidak valid:\n  - GOOGLE_OAUTH_CLIENT_ID dan GOOGLE_OAUTH_CLIENT_SECRET harus diisi berdua');
  if (!e.SECRET_KEY) throw new Error('Konfigurasi env tidak valid:\n  - SECRET_KEY wajib diisi (≥ 32 karakter acak) untuk menyimpan login Google dengan aman');
  return { clientId: e.GOOGLE_OAUTH_CLIENT_ID, clientSecret: e.GOOGLE_OAUTH_CLIENT_SECRET, secretKey: e.SECRET_KEY };
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Konfigurasi env tidak valid:\n${issues}`);
  }
  const e = parsed.data;
  const textKey = e.LLM_API_KEY ?? e.OPENROUTER_API_KEY;
  const visionBase = e.LLM_VISION_BASE_URL ?? e.LLM_BASE_URL;
  const backupFor = (baseUrl: string) => (new URL(baseUrl).hostname.endsWith('openrouter.ai') ? e.BACKUP_OPENROUTER_API_KEY : undefined);
  return {
    discord: { token: e.DISCORD_TOKEN, clientId: e.DISCORD_CLIENT_ID, guildId: e.DISCORD_GUILD_ID, operatorId: e.OPERATOR_DISCORD_ID },
    wacrm: {
      baseUrl: e.WACRM_BASE_URL?.replace(/\/+$/, ''),
      apiKey: e.WACRM_API_KEY,
      webhookSecret: e.WACRM_WEBHOOK_SECRET,
      webhookPort: e.WACRM_WEBHOOK_PORT,
      webhookPath: e.WACRM_WEBHOOK_PATH.startsWith('/') ? e.WACRM_WEBHOOK_PATH : `/${e.WACRM_WEBHOOK_PATH}`,
    },
    mongoUri: e.MONGODB_URI,
    llm: {
      text: { baseUrl: e.LLM_BASE_URL, apiKey: textKey ?? e.BACKUP_OPENROUTER_API_KEY, backupApiKey: backupFor(e.LLM_BASE_URL), model: e.LLM_TEXT_MODEL },
      vision: {
        baseUrl: visionBase,
        apiKey: (e.LLM_VISION_API_KEY ?? (e.LLM_VISION_BASE_URL ? e.OPENROUTER_API_KEY : textKey)) ?? backupFor(visionBase),
        backupApiKey: backupFor(visionBase),
        model: e.LLM_VISION_MODEL,
      },
      jsonMode: e.LLM_JSON_MODE === 'true',
      timeoutMs: e.LLM_TIMEOUT_MS,
      providerSort: e.LLM_PROVIDER_SORT === 'default' ? undefined : e.LLM_PROVIDER_SORT,
      dataCollection: e.LLM_DATA_COLLECTION,
    },
    demoTimeScale: e.DEMO_TIME_SCALE,
    googleServiceAccountFile: e.GOOGLE_SERVICE_ACCOUNT_FILE,
    googleOAuth: googleOAuthOf(e),
    lombaFeeds: e.LOMBA_FEEDS === 'off' ? [] : e.LOMBA_FEEDS.split(',').map((u) => u.trim()).filter((u) => /^https:\/\/.+/.test(u)),
  };
}

/** Token Discord kalau ada; null = adapter Discord tidak dijalankan. */
export function discordOptions(config: Config): { token: string; guildId?: string } | null {
  const { token, guildId } = config.discord;
  return token ? { token, guildId } : null;
}

export interface WacrmOptions {
  baseUrl: string;
  apiKey: string;
  webhookSecret?: string;
  webhookPort: number;
  webhookPath: string;
}

/** Opsi wacrm kalau WACRM_BASE_URL & WACRM_API_KEY terisi; null = adapter WhatsApp tidak dijalankan. */
export function wacrmOptions(config: Config): WacrmOptions | null {
  const { baseUrl, apiKey, webhookSecret, webhookPort, webhookPath } = config.wacrm;
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey, webhookSecret, webhookPort, webhookPath };
}

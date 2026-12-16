export interface WacrmSendMessagePayload {
  to: string;
  type?: 'text' | 'image' | 'document' | 'video' | 'audio';
  text?: string;
  media_url?: string;
  filename?: string;
  reply_to_message_id?: string;
}

export interface WacrmSendMessageResult {
  message_id: string;
  whatsapp_message_id: string;
  conversation_id: string;
  contact_id: string;
  contact_created: boolean;
}

export interface WacrmConversation {
  id: string;
  status: string;
  contact: {
    id: string;
    phone: string;
    name: string | null;
  };
}

export class WacrmApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(`wacrm HTTP ${status} (${code}): ${message}`);
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class WacrmClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: FetchLike;

  constructor(baseUrl: string, apiKey: string, fetchFn: FetchLike = fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetchFn = fetchFn;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    };
    let res = await this.fetchFn(url, { ...init, headers });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after') ?? '1');
      await sleep(Math.min(Math.max(retryAfter, 1), 10) * 1000);
      res = await this.fetchFn(url, { ...init, headers });
    }
    const json = (await res.json().catch(() => null)) as { data?: T; error?: { code?: string; message?: string } } | null;
    if (!res.ok) {
      throw new WacrmApiError(res.status, json?.error?.code ?? 'unknown', json?.error?.message ?? res.statusText);
    }
    if (!json || json.data === undefined) {
      throw new WacrmApiError(res.status, 'invalid_response', 'Missing data envelope from wacrm');
    }
    return json.data;
  }

  async verifyMe(): Promise<{ account: { id: string; name: string }; key: { id: string; scopes: string[] } }> {
    return this.request('/api/v1/me');
  }

  async sendMessage(payload: WacrmSendMessagePayload): Promise<WacrmSendMessageResult> {
    return this.request('/api/v1/messages', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getConversation(conversationId: string): Promise<WacrmConversation> {
    return this.request(`/api/v1/conversations/${encodeURIComponent(conversationId)}`);
  }

  async downloadMedia(mediaUrl: string, maxBytes: number): Promise<Buffer> {
    const target = mediaUrl.startsWith('http://') || mediaUrl.startsWith('https://') ? mediaUrl : `${this.baseUrl}${mediaUrl.startsWith('/') ? '' : '/'}${mediaUrl}`;
    const res = await this.fetchFn(target, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) {
      throw new WacrmApiError(res.status, 'media_download_failed', `Failed to fetch media (${res.status})`);
    }
    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (contentLength > maxBytes) {
      throw new Error(`Media terlalu besar (maks ${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Media terlalu besar (maks ${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
    return buf;
  }
}

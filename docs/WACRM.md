# Konfigurasi & Perilaku Adapter `wacrm`

Adapter WhatsApp memakai [wacrm](https://github.com/ArnasDon/wacrm) (CRM WhatsApp Business API resmi berbasis Next.js + Supabase).

## 1. Setup di sisi `wacrm`

1. Jalankan `wacrm` (Supabase + migrations, pastikan `supabase/migrations/028_webhook_endpoints.sql` sudah diterapkan untuk outbound webhooks).
2. Hubungkan nomor WhatsApp Business API di dashboard `wacrm` (**Settings → WhatsApp**).
3. Buat API key di **Settings → API keys → New API key** dengan scope minimal:
   - `messages:send`
   - `conversations:read`
   - `messages:read`
   - `webhooks:manage` (opsional, jika ingin daftar webhook lewat API)
4. Daftarkan webhook ke endpoint bot (`https://<public-host-bot>/webhooks/wacrm`) untuk event `message.received`:
   ```bash
   curl -X POST https://your-crm.example.com/api/v1/webhooks \
     -H "Authorization: Bearer wacrm_live_..." \
     -H "Content-Type: application/json" \
     -d '{ "url": "https://bot.example.com/webhooks/wacrm", "events": ["message.received"] }'
   ```
   Simpan `secret` (`whsec_...`) dari respons ke `WACRM_WEBHOOK_SECRET`.
   > Catatan SSRF `wacrm`: URL webhook wajib `https://` dan mengarah ke alamat publik (bukan `localhost` / IP privat). Untuk dev lokal, expose port `3001` lewat Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:3001`).

## 2. Env di `mic-bot-akuntabilitas` (`.env`)

```env
WACRM_BASE_URL=https://your-crm.example.com
WACRM_API_KEY=wacrm_live_...
WACRM_WEBHOOK_SECRET=whsec_...
WACRM_WEBHOOK_PORT=3001
WACRM_WEBHOOK_PATH=/webhooks/wacrm
```

## 3. Perilaku saat terhubung

- **Startup**: memanggil `GET /api/v1/me` dengan `Authorization: Bearer <WACRM_API_KEY>`, mencetak `[wacrm] terhubung ke akun "<nama>" (scopes: ...)`, lalu menyalakan `Bun.serve` di `:3001` (`POST /webhooks/wacrm` dan `GET /health`).
- **Inbound (`message.received`)**:
  - Memverifikasi header `X-Wacrm-Signature` (`t=<unix>,v1=<hex>` HMAC-SHA256, batas skew 300 detik).
  - Deduplikasi berdasarkan `envelope.id` (maks 1000 ID di memori).
  - Mengambil nomor E.164 & nama kontak via `GET /api/v1/conversations/{conversation_id}` (di-cache).
  - Memetakan balasan angka (`1`, `1️⃣`), balasan form (`Label: isi`), perintah teks (`/janji list`, `/kas rekap`, `/bantuan`), dan gambar (`/api/media/...`, maks 10 MB) ke `src/vsa`.
- **Outbound (`sender.send`)**: mengirim pesan via `POST /api/v1/messages` dengan nomor E.164 (`+62...`), jeda antrean `500ms`, dan retry otomatis sekali saat HTTP `429`.

# ☁️ Cloudflare Worker Relay & Antrean Anti-Cooldown (`notif-countMONEY`)

Worker ringan ini menjadi **gerbang depan 24/7** untuk webhook MacroDroid agar notifikasi SeaBank **tidak pernah hilang saat VPS InstaBox sedang `machine_cooldown` (8-hour max-run)** atau restart.

## Cara Kerja
1. MacroDroid mengirim notifikasi ke URL Cloudflare Worker ini (`https://<worker-kamu>.workers.dev/webhook/macrodroid`).
2. Worker langsung meneruskan request ke VPS bot (`TARGET_BASE_URL`).
   - Jika VPS **sehat**, bot langsung mencatat transaksi real-time seperti biasa.
   - Jika VPS sedang **cooldown / timeout / HTTP 5xx**, Worker menyimpan notifikasi ke **Cloudflare KV (`WEBHOOK_QUEUE`)** dan tetap membalas `HTTP 200 {"ok": true, "queued": true}` ke MacroDroid.
3. Setiap **2 menit** (Cron Trigger), Worker mengecek `/health` VPS. Begitu VPS bangun lagi, semua notifikasi di antrean dikirim otomatis secara berurutan (FIFO) dengan header `X-Relay-Id` & `X-Relay-Received-At` sehingga **waktu transaksi tetap sesuai kejadian asli** dan **anti-duplikat**.

---

## Cara Pasang Lewat Cloudflare Dashboard (Tanpa Install CLI)

### 1. Buat KV Namespace
1. Buka **Cloudflare Dashboard** → **Storage & Databases** → **Workers KV**.
2. Klik **Create a namespace**, beri nama: `NOTIF_WEBHOOK_QUEUE`.

### 2. Buat Worker
1. Masuk ke **Workers & Pages** → **Create** → **Start with Hello World!**
2. Beri nama misalnya `notif-countmoney-relay` → klik **Deploy**.
3. Klik **Edit code**, hapus seluruh isi default, lalu **copy-paste** seluruh isi file [`worker.js`](./worker.js) → klik **Deploy**.

### 3. Pasang Binding KV & Environment Variables
Masuk ke tab **Settings** pada Worker kamu:
1. **Bindings → Add binding → KV Namespace**:
   - Variable name: `WEBHOOK_QUEUE` *(wajib persis)*
   - KV namespace: pilih `NOTIF_WEBHOOK_QUEUE`
2. **Variables and Secrets → Add**:
   - `TARGET_BASE_URL` (Text) = URL publik VPS InstaBox kamu (contoh: `https://3000-xxxx.instabox.tech`, tanpa `/` di ujung)
   - `WEBHOOK_SECRET` *(opsional, Secret)* = isi **sama persis** dengan `WEBHOOK_SECRET` di `.env` bot jika kamu mengaktifkannya.

### 4. Pasang Cron Trigger
Masuk ke tab **Settings → Trigger Events → Cron Triggers → Add Cron Trigger**:
- Masukkan: `*/2 * * * *` *(jalan setiap 2 menit)* → **Add Trigger**.

### 5. Ganti URL di MacroDroid
Di aplikasi **MacroDroid** (HP Android), cukup ganti **URL HTTP Request** menjadi:
```text
https://notif-countmoney-relay.<subdomain-kamu>.workers.dev/webhook/macrodroid
```
*(Parameter Query Params / JSON body dan `secret` tetap sama seperti sebelumnya.)*

---

## Endpoint Diagnostik Worker
- `GET /health` — Cek status Worker, koneksi ke VPS, dan jumlah antrean saat ini.
- `GET /queue` — Lihat daftar notifikasi yang sedang mengantre di KV *(tambahkan `?secret=...` jika memakai `WEBHOOK_SECRET`)*.
- `POST /flush` — Paksa kirim antrean sekarang tanpa menunggu cron *(tambahkan `?secret=...` jika memakai `WEBHOOK_SECRET`)*.

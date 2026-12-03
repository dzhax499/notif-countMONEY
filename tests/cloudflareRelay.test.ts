import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// Import ES module worker secara dinamis (tanpa perlu deklarasi .d.ts)
// @ts-expect-error cloudflare-worker/worker.js is plain ESM JavaScript for Cloudflare Workers
import worker, { flushQueue } from '../cloudflare-worker/worker.js';

function createMemoryKV() {
  const store = new Map<string, string>();
  return {
    store,
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number }) {
      const prefix = opts?.prefix ?? '';
      const limit = opts?.limit ?? 1000;
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .slice(0, limit)
        .map((name) => ({ name }));
      return { keys };
    },
  };
}

describe('Cloudflare Worker MacroDroid Relay', () => {
  it('queues webhook during InstaBox cooldown and flushes once VPS recovers', async () => {
    const kv = createMemoryKV();
    const env = {
      TARGET_BASE_URL: 'https://bot.example.test',
      WEBHOOK_SECRET: 'rahasia123',
      WEBHOOK_QUEUE: kv,
    };

    const originalFetch = globalThis.fetch;
    let vpsMode: 'cooldown' | 'healthy' = 'cooldown';
    const receivedByVps: Array<{ url: string; headers: Headers; body: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (vpsMode === 'cooldown') {
        return new Response('machine is in cooldown, please retry later', {
          status: 503,
          headers: { 'content-type': 'text/plain' },
        });
      }

      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', service: 'notif-countMONEY' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      receivedByVps.push({
        url,
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return new Response(JSON.stringify({ ok: true, recorded: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const ctx = { waitUntil: (_p: Promise<unknown>) => {} };

      // 1. Secret salah ditolak langsung di edge (401)
      const unauthReq = new Request('https://relay.workers.dev/webhook/macrodroid?secret=salah', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'SeaBank', text: 'Test' }),
      });
      const unauthRes = await worker.fetch(unauthReq, env, ctx);
      assert.equal(unauthRes.status, 401);
      assert.equal(kv.store.size, 0);

      // 2. Saat VPS cooldown -> Worker simpan ke KV & balas HTTP 200 queued:true ke MacroDroid
      const macroReq = new Request('https://relay.workers.dev/webhook/macrodroid?secret=rahasia123', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Pembayaran QRIS Berhasil',
          text: 'Pembayaran QRIS sebesar 25.000 berhasil.',
        }),
      });
      const queuedRes = await worker.fetch(macroReq, env, ctx);
      assert.equal(queuedRes.status, 200);
      const queuedJson = (await queuedRes.json()) as { ok: boolean; queued: boolean; relayId: string };
      assert.equal(queuedJson.ok, true);
      assert.equal(queuedJson.queued, true);
      assert.ok(queuedJson.relayId.startsWith('cf-'));
      assert.equal(kv.store.size, 1);

      // 3. Cron flush saat VPS masih cooldown -> antrean tetap aman
      const flushStillDown = await flushQueue(env);
      assert.equal(flushStillDown.flushed, 0);
      assert.equal(flushStillDown.remaining, 1);
      assert.equal(kv.store.size, 1);

      // 4. VPS bangun lagi -> flush mengirim ulang beserta header X-Relay-Id & X-Relay-Received-At, lalu hapus dari KV
      vpsMode = 'healthy';
      const flushRecovered = await flushQueue(env);
      assert.equal(flushRecovered.flushed, 1);
      assert.equal(flushRecovered.remaining, 0);
      assert.equal(kv.store.size, 0);
      assert.equal(receivedByVps.length, 1);
      assert.equal(receivedByVps[0].headers.get('x-relay-id'), queuedJson.relayId);
      assert.ok(receivedByVps[0].headers.get('x-relay-received-at'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/**
 * Cloudflare Worker Relay + Antrean KV untuk Webhook MacroDroid -> notif-countMONEY.
 *
 * Tujuan:
 * - MacroDroid selalu mengirim ke URL Cloudflare Worker ini (online 24/7, tanpa cooldown).
 * - Worker langsung meneruskan request ke VPS bot (TARGET_BASE_URL).
 * - Jika VPS sedang cooldown (mis. InstaBox 8-hour machine_cooldown), tidur, atau timeout,
 *   Worker menyimpan notifikasi ke Cloudflare KV (binding: WEBHOOK_QUEUE) lalu mengembalikan
 *   HTTP 200 { ok: true, queued: true } ke MacroDroid.
 * - Cron Trigger (mis. tiap 2 menit) otomatis mengecek /health VPS dan mengirim ulang seluruh
 *   antrean secara berurutan (FIFO) lengkap dengan header X-Relay-Id & X-Relay-Received-At
 *   agar waktu transaksi tetap akurat dan anti-duplikat.
 */

const QUEUE_PREFIX = 'q:';
const QUEUE_TTL_SECONDS = 60 * 60 * 24 * 3; // 3 hari
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_FLUSH_PER_RUN = 20;

const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 423, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const COOLDOWN_BODY_PATTERN =
  /cooldown|paused|suspended|sleeping|warming|starting|unavailable|bad gateway|gateway time|machine.*not.*running/i;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function getTargetBaseUrl(env) {
  return String(env.TARGET_BASE_URL || '').trim().replace(/\/+$/, '');
}

function getTimeoutMs(env) {
  const n = Number.parseInt(String(env.UPSTREAM_TIMEOUT_MS || ''), 10);
  return Number.isFinite(n) && n >= 2000 && n <= 25_000 ? n : DEFAULT_TIMEOUT_MS;
}

function extractIncomingSecret(request, urlObj, rawBody) {
  const headerSecret =
    request.headers.get('x-webhook-secret') ||
    (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (headerSecret && headerSecret.trim()) return headerSecret.trim();

  for (const key of ['secret', 'token', 'key']) {
    const val = urlObj.searchParams.get(key);
    if (val && val.trim()) return val.trim();
  }

  if (rawBody) {
    const match = rawBody.match(/"(?:secret|token|key)"\s*:\s*"([^"]+)"/);
    if (match?.[1]) return match[1].trim();
  }

  return '';
}

function isAuthorized(request, urlObj, rawBody, env) {
  const expected = String(env.WEBHOOK_SECRET || '').trim();
  if (!expected) return true;
  const provided = extractIncomingSecret(request, urlObj, rawBody);
  return provided === expected;
}

function isRetryableUpstreamResponse(status, contentType, responseText) {
  if (RETRYABLE_HTTP_STATUSES.has(status) || status >= 500) {
    return true;
  }

  const isJson = contentType.toLowerCase().includes('application/json');
  if (!isJson && COOLDOWN_BODY_PATTERN.test(responseText)) {
    return true;
  }

  // Beberapa proxy mengembalikan JSON error cooldown di status non-2xx
  if (status >= 400 && COOLDOWN_BODY_PATTERN.test(responseText)) {
    return true;
  }

  // Bot notif-countMONEY selalu membalas JSON; jika status non-2xx bukan JSON (mis. halaman HTML proxy), anggap retryable
  if (status >= 400 && !isJson) {
    return true;
  }

  return false;
}

async function forwardToBot(env, item) {
  const targetBase = getTargetBaseUrl(env);
  if (!targetBase) {
    return {
      delivered: false,
      retryable: false,
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'TARGET_BASE_URL belum diatur di Cloudflare Worker.' }),
      reason: 'TARGET_BASE_URL not configured',
    };
  }

  const targetUrl = `${targetBase}${item.pathAndQuery}`;
  const headers = new Headers();
  if (item.contentType) {
    headers.set('content-type', item.contentType);
  }
  if (item.secretHeader) {
    headers.set('x-webhook-secret', item.secretHeader);
  }
  if (item.authHeader) {
    headers.set('authorization', item.authHeader);
  }
  headers.set('x-relay-id', item.id);
  headers.set('x-relay-received-at', item.receivedAt);

  const method = item.method === 'GET' ? 'GET' : 'POST';
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(getTimeoutMs(env)),
  };
  if (method !== 'GET' && item.body) {
    init.body = item.body;
  }

  try {
    const resp = await fetch(targetUrl, init);
    const contentType = resp.headers.get('content-type') || 'text/plain';
    const text = await resp.text();
    const retryable = isRetryableUpstreamResponse(resp.status, contentType, text);

    return {
      delivered: !retryable,
      retryable,
      status: resp.status,
      contentType,
      body: text,
      reason: retryable ? `Upstream HTTP ${resp.status}: ${text.replace(/\s+/g, ' ').slice(0, 140)}` : undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      delivered: false,
      retryable: true,
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: message }),
      reason: `Network/timeout error: ${message}`,
    };
  }
}

async function checkUpstreamHealthy(env) {
  const targetBase = getTargetBaseUrl(env);
  if (!targetBase) return { healthy: false, reason: 'TARGET_BASE_URL kosong' };

  try {
    const resp = await fetch(`${targetBase}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(8_000),
    });
    const contentType = resp.headers.get('content-type') || '';
    const text = await resp.text();
    if (resp.status === 200 && contentType.includes('application/json') && text.includes('"ok"')) {
      return { healthy: true };
    }
    return {
      healthy: false,
      reason: `Health HTTP ${resp.status}: ${text.replace(/\s+/g, ' ').slice(0, 120)}`,
    };
  } catch (err) {
    return {
      healthy: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function enqueueItem(env, item) {
  if (!env.WEBHOOK_QUEUE) {
    return { saved: false, reason: 'Binding KV WEBHOOK_QUEUE belum dipasang di Worker.' };
  }
  const timestampKey = String(Date.now()).padStart(15, '0');
  const key = `${QUEUE_PREFIX}${timestampKey}:${item.id}`;
  await env.WEBHOOK_QUEUE.put(key, JSON.stringify(item), {
    expirationTtl: QUEUE_TTL_SECONDS,
  });
  return { saved: true, key };
}

export async function flushQueue(env, limit = MAX_FLUSH_PER_RUN) {
  if (!env.WEBHOOK_QUEUE) {
    return { ok: false, reason: 'Binding KV WEBHOOK_QUEUE belum dipasang.', flushed: 0, remaining: 0 };
  }

  const list = await env.WEBHOOK_QUEUE.list({ prefix: QUEUE_PREFIX, limit });
  if (list.keys.length === 0) {
    return { ok: true, flushed: 0, remaining: 0, skipped: false };
  }

  const health = await checkUpstreamHealthy(env);
  if (!health.healthy) {
    return {
      ok: true,
      flushed: 0,
      remaining: list.keys.length,
      skipped: true,
      upstreamReason: health.reason,
    };
  }

  let flushed = 0;
  let stoppedEarly = false;
  let lastError = null;

  for (const keyInfo of list.keys) {
    const raw = await env.WEBHOOK_QUEUE.get(keyInfo.name);
    if (!raw) {
      await env.WEBHOOK_QUEUE.delete(keyInfo.name);
      continue;
    }

    let item;
    try {
      item = JSON.parse(raw);
    } catch {
      await env.WEBHOOK_QUEUE.delete(keyInfo.name);
      continue;
    }

    const result = await forwardToBot(env, item);
    if (result.delivered) {
      await env.WEBHOOK_QUEUE.delete(keyInfo.name);
      flushed++;
    } else {
      stoppedEarly = true;
      lastError = result.reason || `HTTP ${result.status}`;
      break;
    }
  }

  return {
    ok: true,
    flushed,
    remaining: Math.max(0, list.keys.length - flushed),
    stoppedEarly,
    lastError,
  };
}

export default {
  async fetch(request, env, ctx) {
    const urlObj = new URL(request.url);
    const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

    if (pathname === '/' || pathname === '/health') {
      const targetConfigured = Boolean(getTargetBaseUrl(env));
      const kvBound = Boolean(env.WEBHOOK_QUEUE);
      let queuedCount = null;
      if (kvBound) {
        const list = await env.WEBHOOK_QUEUE.list({ prefix: QUEUE_PREFIX, limit: 100 });
        queuedCount = list.keys.length;
      }
      const health = targetConfigured ? await checkUpstreamHealthy(env) : { healthy: false, reason: 'not set' };

      return jsonResponse({
        ok: true,
        service: 'notif-countMONEY-cloudflare-relay',
        targetConfigured,
        kvBound,
        queuedCount,
        upstreamHealthy: health.healthy,
        upstreamNote: health.healthy ? 'online' : health.reason,
      });
    }

    if (pathname === '/queue') {
      if (!isAuthorized(request, urlObj, '', env)) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      if (!env.WEBHOOK_QUEUE) {
        return jsonResponse({ ok: false, error: 'KV binding WEBHOOK_QUEUE belum dipasang.' }, 500);
      }
      const list = await env.WEBHOOK_QUEUE.list({ prefix: QUEUE_PREFIX, limit: 50 });
      const items = [];
      for (const k of list.keys) {
        const raw = await env.WEBHOOK_QUEUE.get(k.name);
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          items.push({
            key: k.name,
            id: parsed.id,
            receivedAt: parsed.receivedAt,
            method: parsed.method,
            lastError: parsed.lastError,
          });
        } catch {
          items.push({ key: k.name, corrupted: true });
        }
      }
      return jsonResponse({ ok: true, count: items.length, items });
    }

    if (pathname === '/flush') {
      if (!isAuthorized(request, urlObj, '', env)) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      const summary = await flushQueue(env);
      return jsonResponse(summary);
    }

    if (
      pathname === '/webhook/macrodroid' ||
      pathname === '/webhook/notif' ||
      pathname === '/macrodroid'
    ) {
      const rawBody = request.method === 'GET' ? '' : await request.text();
      if (!isAuthorized(request, urlObj, rawBody, env)) {
        return jsonResponse({ ok: false, reason: 'WEBHOOK_SECRET tidak cocok.' }, 401);
      }

      const relayId = `cf-${crypto.randomUUID()}`;
      const receivedAt = new Date().toISOString();
      const item = {
        id: relayId,
        receivedAt,
        method: request.method === 'GET' ? 'GET' : 'POST',
        pathAndQuery: `${pathname}${urlObj.search}`,
        contentType: request.headers.get('content-type') || '',
        secretHeader: request.headers.get('x-webhook-secret') || '',
        authHeader: request.headers.get('authorization') || '',
        body: rawBody,
        lastError: null,
      };

      const result = await forwardToBot(env, item);

      if (result.delivered) {
        // VPS sedang sehat — sekalian kuras antrean lama di background jika masih ada
        if (env.WEBHOOK_QUEUE) {
          ctx.waitUntil(flushQueue(env, 10));
        }
        return new Response(result.body, {
          status: result.status,
          headers: {
            'content-type': result.contentType,
            'x-relay-mode': 'direct',
            'x-relay-id': relayId,
          },
        });
      }

      // VPS sedang cooldown / unreachable -> simpan ke antrean KV agar dikirim ulang saat bangun
      item.lastError = result.reason || `HTTP ${result.status}`;
      const queued = await enqueueItem(env, item);
      if (!queued.saved) {
        return jsonResponse(
          {
            ok: false,
            queued: false,
            error: queued.reason,
            upstreamReason: item.lastError,
          },
          503
        );
      }

      // Jika pengirim adalah Message487 (mengirim event_id), sertakan ACK {"status":"accepted","event_id":"..."}
      let message487EventId = null;
      if (rawBody) {
        const evMatch = rawBody.match(/"event_id"\s*:\s*"([^"]+)"/);
        if (evMatch?.[1]) message487EventId = evMatch[1];
      }

      // Balas HTTP 200 agar MacroDroid / Message487 tidak retry sia-sia saat VPS sedang cooldown
      return jsonResponse(
        {
          ok: true,
          ...(message487EventId ? { status: 'accepted', event_id: message487EventId } : {}),
          queued: true,
          relayId,
          receivedAt,
          message: 'VPS sedang cooldown/tidak terjangkau. Notifikasi diamankan di antrean Cloudflare KV dan akan dikirim otomatis saat VPS bangun.',
          upstreamReason: item.lastError,
        },
        200
      );
    }

    return jsonResponse({ ok: false, error: 'Not Found' }, 404);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(flushQueue(env));
  },
};

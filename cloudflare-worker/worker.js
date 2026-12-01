/**
 * Hurup AI Proxy — Cloudflare Worker
 *
 * Forwards chat completions to BharatRouter using the Worker's production secret.
 *
 * SETUP:
 *   1. Create a Cloudflare Worker (e.g. "hurup-ai-proxy")
 *   2. Paste this code into the worker editor
 *   3. Add a production secret (Settings → Variables and Secrets):
 *        BHARATROUTER_API_KEY = <your-BharatRouter-key>
 *   4. Deploy
 *
 * HOW IT WORKS:
 *   - Client POSTs to this worker with the same body it would send to Krutrim.
 *   - An optional X-User-Api-Key header overrides the Worker secret. Browsers
 *     preflight requests with this header.
 *   - The worker forwards to Krutrim, streams the response back, and adds
 *     Access-Control-Allow-Origin: * so any origin can call it.
 */

const AI_ENDPOINT = 'https://api.bharatrouter.com/v1/chat/completions';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-User-Api-Key, Authorization',
  'Access-Control-Expose-Headers': 'Retry-After',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed. Use POST.' });
    }

    const userKey = (request.headers.get('X-User-Api-Key') || '').trim();
    const apiKey = userKey || (env.BHARATROUTER_API_KEY || '').trim();

    if (!apiKey) {
      return jsonResponse(503, {
        error: 'Quiz generation is unavailable because the site owner has not configured the Worker secret.'
      });
    }

    let body;
    try {
      body = await request.text();
      const payload = JSON.parse(body);
      if (!Array.isArray(payload?.messages) || payload.messages.length === 0) {
        return jsonResponse(400, { error: 'A chat request must contain messages.' });
      }
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body.' });
    }

    // Forward to Krutrim
    try {
      const upstream = await fetch(AI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body,
        signal: request.signal,
      });

      const responseHeaders = new Headers(CORS_HEADERS);
      const retryAfter = upstream.headers.get('Retry-After');
      if (retryAfter) responseHeaders.set('Retry-After', retryAfter);
      const contentType = upstream.headers.get('Content-Type') || '';
      responseHeaders.set('Cache-Control', 'no-store');

      // Gateway failures sometimes contain HTML. Return a readable error while
      // preserving the status code for clients deciding whether to retry.
      if (!upstream.ok && !contentType.toLowerCase().includes('json')) {
        upstream.body?.cancel().catch(() => {});
        responseHeaders.set('Content-Type', 'application/json');
        const error = upstream.status === 524
          ? 'The AI provider took too long to respond (HTTP 524).'
          : `The AI provider returned HTTP ${upstream.status}.`;
        return new Response(JSON.stringify({ error }), { status: upstream.status, headers: responseHeaders });
      }

      // Forward chunks as they arrive, including Server-Sent Events when the
      // client requests a streaming completion.
      responseHeaders.set('Content-Type', contentType || 'application/json');
      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch {
      return jsonResponse(502, { error: 'The quiz service could not connect to the AI provider.' });
    }
  },
};

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

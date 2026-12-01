/**
 * Hurup AI Proxy — Cloudflare Worker
 *
 * Forwards bounded chat completions to Gemini using the Worker's production secret.
 *
 * SETUP:
 *   1. Create a Cloudflare Worker (e.g. "hurup-ai-proxy")
 *   2. Paste this code into the worker editor
 *   3. Add a production secret (Settings → Variables and Secrets):
 *        GEMINI_API_KEY = <your-Google-AI-Studio-API-key>
 *   4. Deploy
 *
 * HOW IT WORKS:
 *   - Client POSTs an OpenAI-compatible chat completion request.
 *   - The worker forwards to Gemini, streams the response back, and adds
 *     CORS headers for the site's approved origins.
 *   - Configure a Cloudflare rate limit rule for this public endpoint.
 */

const VERSION = '2026-12-01-2';
const MODEL = 'gemini-3.8-flash';
const AI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_OUTPUT_TOKENS = 2048;
const ALLOWED_ORIGINS = new Set([
  'https://kineblox.com', 'https://www.kineblox.com',
  'https://hurup.in', 'https://www.hurup.in',
  'null', // Local file:// testing; any opaque-origin page can also send Origin: null.
]);

function responseHeaders(origin) {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Retry-After, X-Proxy-Version',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
    'X-Proxy-Version': VERSION,
  });
  if (ALLOWED_ORIGINS.has(origin)) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const path = new URL(request.url).pathname;
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse(403, { error: 'Origin is not allowed.' }, origin);
    }
    if (path !== '/' && path !== '/health') {
      return jsonResponse(404, { error: 'Unknown proxy path.' }, origin);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: responseHeaders(origin) });
    }
    if (request.method === 'GET') {
      return jsonResponse(200, { status: 'ok', version: VERSION, provider: 'Gemini', model: MODEL }, origin);
    }

    if (request.method !== 'POST' || path !== '/') {
      return jsonResponse(405, { error: 'Use POST / for quiz requests.' }, origin);
    }

    const apiKey = (env.GEMINI_API_KEY || '').trim();

    if (!apiKey) {
      return jsonResponse(503, {
        error: 'Quiz generation is unavailable because the site owner has not configured the Worker secret.'
      }, origin);
    }

    let raw;
    try {
      raw = await readBoundedBody(request);
    } catch {
      return jsonResponse(400, { error: 'Could not read the request body.' }, origin);
    }
    if (raw === null) {
      return jsonResponse(413, { error: 'Quiz request is too large (limit 256 KiB).' }, origin);
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body.' }, origin);
    }
    if (!payload || (payload.model && payload.model !== MODEL) || !Array.isArray(payload.messages) ||
        payload.messages.length < 1 || payload.messages.length > 8 ||
        !payload.messages.every(message => message && ['system', 'user'].includes(message.role) &&
          typeof message.content === 'string' && message.content.trim())) {
      return jsonResponse(400, { error: `Request must use ${MODEL} with valid messages.` }, origin);
    }
    const maxTokens = payload.max_tokens === undefined ? 1024 : Number(payload.max_tokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_OUTPUT_TOKENS) {
      return jsonResponse(400, { error: `max_tokens must be between 1 and ${MAX_OUTPUT_TOKENS}.` }, origin);
    }
    const temperature = payload.temperature === undefined ? 0.25 : Number(payload.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
      return jsonResponse(400, { error: 'temperature must be between 0 and 1.' }, origin);
    }
    // Gemini counts its internal thinking against max_tokens. Reserve room for
    // low-effort thinking so the page's requested visible answer is not empty.
    const geminiTokenLimit = Math.min(maxTokens + 1024, 4096);
    const body = JSON.stringify({
      model: MODEL, messages: payload.messages, stream: payload.stream === true,
      max_tokens: geminiTokenLimit, temperature, reasoning_effort: 'low'
    });

    // The binding is configured in wrangler.toml. It is approximate and keyed
    // by Cloudflare's client IP because this public page has no user accounts.
    if (env.QUIZ_RATE_LIMITER) {
      try {
        const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
        const { success } = await env.QUIZ_RATE_LIMITER.limit({ key: clientIp });
        if (!success) return jsonResponse(429, { error: 'Too many quiz requests. Please wait one minute.' }, origin, '60');
      } catch {
        return jsonResponse(503, { error: 'Quiz rate limiting is temporarily unavailable.' }, origin);
      }
    }

    // Forward to Gemini's OpenAI-compatible endpoint.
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

      const headers = responseHeaders(origin);
      const retryAfter = upstream.headers.get('Retry-After');
      if (retryAfter) headers.set('Retry-After', retryAfter);
      if (!upstream.ok) {
        const errorBody = await upstream.text();
        return jsonResponse(upstream.status, {
          error: upstreamErrorMessage(upstream.status, errorBody),
          provider: 'Gemini', upstream_status: upstream.status
        }, origin, retryAfter);
      }

      // Forward chunks as they arrive, including Server-Sent Events when the
      // client requests a streaming completion.
      headers.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch {
      return jsonResponse(502, { error: 'The quiz service could not connect to Gemini.' }, origin);
    }
  },
};

function jsonResponse(status, data, origin, retryAfter) {
  const headers = responseHeaders(origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (retryAfter) headers.set('Retry-After', retryAfter);
  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

async function readBoundedBody(request) {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let result = '';
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      result += decoder.decode(value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function upstreamErrorMessage(status, body) {
  let message = '';
  try {
    const data = JSON.parse(body);
    const error = data.error;
    message = typeof error === 'string' ? error : error?.message || data.message || data.detail || '';
  } catch { /* Cloudflare may return an HTML error page. */ }
  if (typeof message !== 'string' || !message.trim()) {
    message = status === 524 ? 'Gemini took too long to respond.' : `Gemini returned HTTP ${status}.`;
  }
  return message.replace(/\s+/g, ' ').slice(0, 240);
}

// Murano Sync Worker
// R2-backed replacement for the Supabase Storage sync used by the app.
// No npm dependencies: plain fetch/Request/Response + the SAVES_BUCKET R2 binding.

const AUTH_TOKEN_KEY = '_system/auth-token.json';
const MAX_OBJECT_BYTES = 25 * 1024 * 1024; // 25 MiB guard
const MAX_LIST_LIMIT = 100;
const R2_PAGE_SIZE = 1000;
const MAX_LIST_PAGES = 20;
const DEFAULT_ALLOWED_ORIGINS = 'https://j29zhnm96x-hub.github.io,http://localhost:8080,http://127.0.0.1:8080';

const KEY_PATTERNS = [
  /^backups\/save_[A-Za-z0-9_.-]+\.json$/,
  /^_system\/[A-Za-z0-9_.-]+$/,
  /^save\.json$/,
];

function isAllowedKey(key) {
  if (typeof key !== 'string' || !key) return false;
  return KEY_PATTERNS.some((re) => re.test(key));
}

function allowedOrigins(env) {
  const raw = (env && env.ALLOWED_ORIGINS) || DEFAULT_ALLOWED_ORIGINS;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function corsHeaders(request, env) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Murano-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  const origin = request.headers.get('Origin') || '';
  if (origin && allowedOrigins(env).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(cors || {}) },
  });
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time comparison for equal-length hex strings.
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

function requestKey(request) {
  return request.headers.get('x-murano-key') || bearerToken(request) || '';
}

async function readAuthToken(env) {
  const obj = await env.SAVES_BUCKET.get(AUTH_TOKEN_KEY);
  if (!obj) return null;
  try {
    const data = JSON.parse(await obj.text());
    return data && typeof data.hash === 'string' ? data : null;
  } catch {
    return null;
  }
}

async function isAuthorized(request, env) {
  const key = requestKey(request);
  if (!key) return false;
  const stored = await readAuthToken(env);
  if (!stored) return false;
  return timingSafeEqualHex(await sha256Hex(key), stored.hash);
}

async function listAllObjects(env, prefix) {
  const objects = [];
  let cursor;
  let pages = 0;
  do {
    const page = await env.SAVES_BUCKET.list({ prefix, cursor, limit: R2_PAGE_SIZE });
    objects.push(...(page.objects || []));
    cursor = page.truncated ? page.cursor : undefined;
    pages++;
  } while (cursor && pages < MAX_LIST_PAGES);
  return objects;
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

async function handleList(request, env, cors) {
  const body = await readJsonBody(request);
  if (!body) return json({ error: 'invalid JSON body' }, 400, cors);

  const prefix = typeof body.prefix === 'string' ? body.prefix : '';
  const limit = clampInt(body.limit, MAX_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  const offset = clampInt(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  const objects = await listAllObjects(env, prefix);
  objects.sort((a, b) => {
    const au = a.uploaded ? new Date(a.uploaded).getTime() : 0;
    const bu = b.uploaded ? new Date(b.uploaded).getTime() : 0;
    if (au !== bu) return bu - au;
    return String(b.key || '').localeCompare(String(a.key || ''));
  });

  const page = objects.slice(offset, offset + limit).map((obj) => ({
    name: String(obj.key || '').slice(prefix.length),
    updated_at: obj.uploaded ? new Date(obj.uploaded).toISOString() : new Date(0).toISOString(),
    metadata: { size: typeof obj.size === 'number' ? obj.size : 0 },
  }));

  return json(page, 200, cors);
}

async function handleObject(request, env, url, cors) {
  const name = url.searchParams.get('name') || '';
  if (!isAllowedKey(name)) return json({ error: 'invalid object key' }, 400, cors);

  if (request.method === 'GET') {
    const obj = await env.SAVES_BUCKET.get(name);
    if (!obj) return json({ error: 'not found' }, 404, cors);
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...cors,
      },
    });
  }

  if (request.method === 'PUT') {
    const declaredLength = Number.parseInt(request.headers.get('content-length') || '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_OBJECT_BYTES) {
      return json({ error: 'object too large' }, 413, cors);
    }
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > MAX_OBJECT_BYTES) {
      return json({ error: 'object too large' }, 413, cors);
    }
    await env.SAVES_BUCKET.put(name, bytes, {
      httpMetadata: { contentType: 'application/json' },
    });
    return json({ ok: true, name }, 200, cors);
  }

  if (request.method === 'DELETE') {
    await env.SAVES_BUCKET.delete(name);
    return json({ ok: true, name }, 200, cors);
  }

  return json({ error: 'method not allowed' }, 405, cors);
}

async function handleAuthInit(request, env, cors) {
  const body = await readJsonBody(request);
  if (!body || typeof body.key !== 'string' || !body.key) {
    return json({ error: 'key required' }, 400, cors);
  }

  const existing = await readAuthToken(env);
  if (existing) return json({ error: 'already initialized' }, 409, cors);

  const record = {
    hash: await sha256Hex(body.key),
    createdAt: new Date().toISOString(),
  };
  await env.SAVES_BUCKET.put(AUTH_TOKEN_KEY, JSON.stringify(record), {
    httpMetadata: { contentType: 'application/json' },
  });
  return json({ ok: true, initialized: true }, 200, cors);
}

async function handleAuthKey(request, env, cors) {
  const body = await readJsonBody(request);
  if (!body || typeof body.newKey !== 'string' || !body.newKey) {
    return json({ error: 'newKey required' }, 400, cors);
  }

  const record = {
    hash: await sha256Hex(body.newKey),
    createdAt: new Date().toISOString(),
  };
  await env.SAVES_BUCKET.put(AUTH_TOKEN_KEY, JSON.stringify(record), {
    httpMetadata: { contentType: 'application/json' },
  });
  return json({ ok: true }, 200, cors);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }

      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = request.method;

      if (path === '/' && method === 'GET') {
        return json({ ok: true }, 200, cors);
      }

      if (path === '/auth/status' && method === 'GET') {
        const token = await readAuthToken(env);
        return json({ initialized: Boolean(token) }, 200, cors);
      }

      if (path === '/auth/init' && method === 'POST') {
        return await handleAuthInit(request, env, cors);
      }

      if (path === '/auth/key' && method === 'PUT') {
        if (!(await isAuthorized(request, env))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return await handleAuthKey(request, env, cors);
      }

      if (path === '/list' && method === 'POST') {
        if (!(await isAuthorized(request, env))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return await handleList(request, env, cors);
      }

      if (path === '/object' && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
        if (!(await isAuthorized(request, env))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return await handleObject(request, env, url, cors);
      }

      return json({ error: 'not found' }, 404, cors);
    } catch (err) {
      return json({ error: 'internal error', detail: String((err && err.message) || err) }, 500, cors);
    }
  },
};

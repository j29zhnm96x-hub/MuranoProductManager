// Murano Sync Worker
// Durable Object + SQLite replacement for the Supabase Storage sync used by the app.
// The public HTTP contract is unchanged from the previous R2 implementation.
// No npm dependencies: plain fetch/Request/Response + Durable Object SQLite storage.

const AUTH_TOKEN_KEY = '_system/auth-token.json';
const MAX_OBJECT_BYTES = 25 * 1024 * 1024; // 25 MiB guard
const CHUNK_SIZE = 1500000; // bytes per BLOB; below the 2 MiB local SQLite value cap and Cloudflare's 8 MB row cap
const MAX_LIST_LIMIT = 100;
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

async function readJsonBody(bytes) {
  if (!bytes) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes));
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

function toBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  return new Uint8Array(0);
}

function decodeBlob(value) {
  return new TextDecoder().decode(toBytes(value));
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export class SyncStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        size INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        key TEXT NOT NULL,
        idx INTEGER NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY (key, idx)
      )
    `);
  }

  // Writes a body as one or more chunk rows. Caller supplies the transaction.
  writeChunks(key, bytes) {
    this.sql.exec('DELETE FROM chunks WHERE key = ?', key);
    const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE));
    for (let i = 0; i < chunkCount; i++) {
      const start = i * CHUNK_SIZE;
      const slice = bytes.subarray(start, Math.min(start + CHUNK_SIZE, bytes.byteLength));
      this.sql.exec('INSERT INTO chunks (key, idx, body) VALUES (?, ?, ?)', key, i, slice);
    }
    return chunkCount;
  }

  readAuthToken() {
    const row = this.sql.exec('SELECT body FROM chunks WHERE key = ? ORDER BY idx LIMIT 1', AUTH_TOKEN_KEY).toArray()[0];
    if (!row) return null;
    try {
      const data = JSON.parse(decodeBlob(row.body));
      return data && typeof data.hash === 'string' ? data : null;
    } catch {
      return null;
    }
  }

  writeAuthToken(record) {
    const bytes = new TextEncoder().encode(JSON.stringify(record));
    this.ctx.storage.transactionSync(() => {
      const chunkCount = this.writeChunks(AUTH_TOKEN_KEY, bytes);
      this.sql.exec(
        'INSERT OR REPLACE INTO objects (key, updated_at, size, chunk_count) VALUES (?, ?, ?, ?)',
        AUTH_TOKEN_KEY,
        Date.now(),
        bytes.byteLength,
        chunkCount
      );
    });
  }

  async isAuthorized(request) {
    const key = requestKey(request);
    if (!key) return false;
    const stored = this.readAuthToken();
    if (!stored) return false;
    return timingSafeEqualHex(await sha256Hex(key), stored.hash);
  }

  async handleAuthInit(rawBody, cors) {
    const body = await readJsonBody(rawBody);
    if (!body || typeof body.key !== 'string' || !body.key) {
      return json({ error: 'key required' }, 400, cors);
    }
    if (this.readAuthToken()) return json({ error: 'already initialized' }, 409, cors);

    this.writeAuthToken({
      hash: await sha256Hex(body.key),
      createdAt: new Date().toISOString(),
    });
    return json({ ok: true, initialized: true }, 200, cors);
  }

  async handleAuthKey(rawBody, cors) {
    const body = await readJsonBody(rawBody);
    if (!body || typeof body.newKey !== 'string' || !body.newKey) {
      return json({ error: 'newKey required' }, 400, cors);
    }

    this.writeAuthToken({
      hash: await sha256Hex(body.newKey),
      createdAt: new Date().toISOString(),
    });
    return json({ ok: true }, 200, cors);
  }

  handleList(body, cors) {
    if (!body) return json({ error: 'invalid JSON body' }, 400, cors);

    const prefix = typeof body.prefix === 'string' ? body.prefix : '';
    const limit = clampInt(body.limit, MAX_LIST_LIMIT, 1, MAX_LIST_LIMIT);
    const offset = clampInt(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);

    const rows = this.sql.exec(
      'SELECT key, updated_at, size FROM objects WHERE substr(key, 1, ?) = ? ORDER BY updated_at DESC, key DESC LIMIT ? OFFSET ?',
      prefix.length,
      prefix,
      limit,
      offset
    ).toArray();

    return json(rows.map((row) => ({
      name: String(row.key || '').slice(prefix.length),
      updated_at: new Date(Number(row.updated_at) || 0).toISOString(),
      metadata: { size: Number(row.size) || 0 },
    })), 200, cors);
  }

  handleObject(request, url, cors) {
    const name = url.searchParams.get('name') || '';
    if (!isAllowedKey(name)) return json({ error: 'invalid object key' }, 400, cors);

    if (request.method === 'GET') {
      const row = this.sql.exec('SELECT size FROM objects WHERE key = ?', name).toArray()[0];
      if (!row) return json({ error: 'not found' }, 404, cors);

      const out = new Uint8Array(Number(row.size) || 0);
      let offset = 0;
      const chunks = this.sql.exec('SELECT body FROM chunks WHERE key = ? ORDER BY idx', name).toArray();
      for (const chunk of chunks) {
        const bytes = toBytes(chunk.body);
        const take = Math.min(bytes.byteLength, out.byteLength - offset);
        if (take <= 0) break;
        out.set(bytes.subarray(0, take), offset);
        offset += take;
      }

      return new Response(out, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...cors,
        },
      });
    }

    if (request.method === 'DELETE') {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM chunks WHERE key = ?', name);
        this.sql.exec('DELETE FROM objects WHERE key = ?', name);
      });
      return json({ ok: true, name }, 200, cors);
    }

    return json({ error: 'method not allowed' }, 405, cors);
  }

  handleObjectPut(bytes, url, cors) {
    const name = url.searchParams.get('name') || '';
    if (!isAllowedKey(name)) return json({ error: 'invalid object key' }, 400, cors);
    if (!bytes) return json({ error: 'invalid body' }, 400, cors);
    if (bytes.byteLength > MAX_OBJECT_BYTES) {
      return json({ error: 'object too large' }, 413, cors);
    }

    this.ctx.storage.transactionSync(() => {
      const chunkCount = this.writeChunks(name, bytes);
      this.sql.exec(
        'INSERT OR REPLACE INTO objects (key, updated_at, size, chunk_count) VALUES (?, ?, ?, ?)',
        name,
        Date.now(),
        bytes.byteLength,
        chunkCount
      );
    });
    return json({ ok: true, name }, 200, cors);
  }

  async fetch(request) {
    const cors = corsHeaders(request, this.env);
    try {
      // Read the body once here: the dev/runtime middleware requires every
      // forwarded request body to be consumed, including unauthorized requests.
      const method = request.method;
      const rawBody = (method === 'POST' || method === 'PUT')
        ? new Uint8Array(await request.arrayBuffer())
        : null;

      if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }

      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      if (path === '/' && method === 'GET') {
        return json({ ok: true }, 200, cors);
      }

      if (path === '/auth/status' && method === 'GET') {
        return json({ initialized: Boolean(this.readAuthToken()) }, 200, cors);
      }

      if (path === '/auth/init' && method === 'POST') {
        return await this.handleAuthInit(rawBody, cors);
      }

      if (path === '/auth/key' && method === 'PUT') {
        if (!(await this.isAuthorized(request))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return await this.handleAuthKey(rawBody, cors);
      }

      if (path === '/list' && method === 'POST') {
        if (!(await this.isAuthorized(request))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return this.handleList(await readJsonBody(rawBody), cors);
      }

      if (path === '/object' && method === 'PUT') {
        if (!(await this.isAuthorized(request))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return this.handleObjectPut(rawBody, url, cors);
      }

      if (path === '/object' && (method === 'GET' || method === 'DELETE')) {
        if (!(await this.isAuthorized(request))) {
          return json({ error: 'unauthorized' }, 401, cors);
        }
        return this.handleObject(request, url, cors);
      }

      return json({ error: 'not found' }, 404, cors);
    } catch (err) {
      return json({ error: 'internal error', detail: String((err && err.message) || err) }, 500, cors);
    }
  }
}

export default {
  async fetch(request, env) {
    const id = env.SYNC.idFromName('main');
    // Clone so the original request body remains available to the runtime's
    // dev/logging middleware after the Durable Object consumes the clone.
    return env.SYNC.get(id).fetch(request.clone());
  },
};

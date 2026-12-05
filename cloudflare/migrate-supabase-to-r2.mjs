#!/usr/bin/env node
// Migrates Murano backups from Supabase Storage to the Cloudflare sync Worker (R2).
//
// Dry-run by default. Pass --apply to actually upload.
// The Supabase anon key is NOT stored in this file: pass it via env.
//
//   SUPABASE_URL=https://<project>.supabase.co \
//   SUPABASE_ANON_KEY=<anon key from git history: git show HEAD~:app.js> \
//   CLOUD_API_URL=https://<worker>.<subdomain>.workers.dev \
//   CLOUD_KEY=<hex key> \
//   node cloudflare/migrate-supabase-to-r2.mjs
//
// Generate CLOUD_KEY from the app password (same derivation the app uses):
//   node cloudflare/migrate-supabase-to-r2.mjs --derive "your password"
//
// Then run with --apply. Hitting a 401 means CLOUD_KEY does not match the
// Worker's stored token hash.

import crypto from 'node:crypto';
import process from 'node:process';

const SUPABASE_BUCKET = 'saves';
const BACKUP_PREFIX = 'backups/';
const LEGACY_FILE = 'save.json';
const PBKDF2_SALT = 'murano-sync-v1';
const PBKDF2_ITERATIONS = 150000;

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const deriveIdx = argv.indexOf('--derive');

function deriveCloudKey(password) {
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from(PBKDF2_SALT, 'utf8'), PBKDF2_ITERATIONS, 32, 'sha256').toString('hex');
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

function env(name, alias) {
  return process.env[name] || (alias ? process.env[alias] : '') || '';
}

function supabaseHeaders(key) {
  return { apikey: key, Authorization: `Bearer ${key}` };
}

async function supabaseList(url, key) {
  const res = await fetch(`${url}/storage/v1/object/list/${SUPABASE_BUCKET}`, {
    method: 'POST',
    headers: { ...supabaseHeaders(key), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: BACKUP_PREFIX, limit: 100, offset: 0, sortBy: { column: 'updated_at', order: 'desc' } }),
  });
  if (!res.ok) fail(`Supabase list failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  const data = await res.json();
  if (!Array.isArray(data)) fail('Supabase list returned an unexpected payload');
  return data;
}

async function supabaseDownload(url, key, objectPath) {
  const res = await fetch(`${url}/storage/v1/object/${SUPABASE_BUCKET}/${objectPath}`, {
    headers: supabaseHeaders(key),
  });
  if (!res.ok) return null;
  return await res.text();
}

async function workerStatus(cloudUrl) {
  const res = await fetch(`${cloudUrl}/auth/status`);
  if (!res.ok) fail(`Worker /auth/status failed: HTTP ${res.status}`);
  const data = await res.json();
  return Boolean(data && data.initialized);
}

async function workerInit(cloudUrl, cloudKey) {
  const res = await fetch(`${cloudUrl}/auth/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: cloudKey }),
  });
  if (res.status === 409) return 'already-initialized';
  if (!res.ok) fail(`Worker /auth/init failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  return 'initialized';
}

async function workerListCount(cloudUrl, cloudKey) {
  const res = await fetch(`${cloudUrl}/list`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-murano-key': cloudKey },
    body: JSON.stringify({ prefix: BACKUP_PREFIX, limit: 100, offset: 0 }),
  });
  if (res.status === 401) fail('Worker rejected CLOUD_KEY (401). Re-derive it from the app password with --derive.');
  if (!res.ok) fail(`Worker /list failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  const data = await res.json();
  return Array.isArray(data) ? data.length : 0;
}

async function workerPut(cloudUrl, cloudKey, key, bodyText) {
  const res = await fetch(`${cloudUrl}/object?name=${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-murano-key': cloudKey },
    body: bodyText,
  });
  const text = await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, text };
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function printTable(rows) {
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(5, ...rows.map((r) => String(r[i] ?? '').length)));
  const line = (cells) => cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ');
  console.log(line(['NAME', 'UPDATED', 'SIZE', 'TARGET KEY', 'STATUS']));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const row of rows) console.log(line(row));
}

async function main() {
  if (deriveIdx >= 0) {
    const password = argv[deriveIdx + 1];
    if (!password) fail('--derive needs a password argument');
    console.log(deriveCloudKey(password));
    return;
  }

  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node cloudflare/migrate-supabase-to-r2.mjs [--apply] [--derive <password>]');
    console.log('Env: SUPABASE_URL, SUPABASE_ANON_KEY (or SUPABASE_KEY), CLOUD_API_URL, CLOUD_KEY');
    return;
  }

  const supabaseUrl = env('SUPABASE_URL').replace(/\/+$/, '');
  const supabaseKey = env('SUPABASE_ANON_KEY', 'SUPABASE_KEY');
  const cloudUrl = env('CLOUD_API_URL').replace(/\/+$/, '');
  const cloudKey = env('CLOUD_KEY');

  if (!supabaseUrl) fail('SUPABASE_URL is required');
  if (!supabaseKey) fail('SUPABASE_ANON_KEY (or SUPABASE_KEY) is required; it is not stored in source. Get it from git history: git show HEAD~:app.js');
  if (!cloudUrl) fail('CLOUD_API_URL is required (deployed Worker URL)');
  if (!cloudKey) fail('CLOUD_KEY is required; derive it from the app password with: node cloudflare/migrate-supabase-to-r2.mjs --derive "password"');

  console.log(`Mode: ${apply ? 'APPLY (uploads to Worker)' : 'DRY RUN (no writes)'}`);
  console.log(`Supabase: ${supabaseUrl}  ->  Worker: ${cloudUrl}`);

  const initialized = await workerStatus(cloudUrl);
  if (!initialized) {
    if (apply) {
      const result = await workerInit(cloudUrl, cloudKey);
      console.log(`Worker auth: ${result}`);
    } else {
      console.log('Worker auth: uninitialized (--apply would initialize it with CLOUD_KEY)');
    }
  } else {
    console.log('Worker auth: initialized');
  }

  const listed = await supabaseList(supabaseUrl, supabaseKey);
  const backups = listed
    .filter((item) => item && typeof item.name === 'string' && item.name.toLowerCase().endsWith('.json'))
    .sort((a, b) => new Date(a.updated_at || 0) - new Date(b.updated_at || 0));

  const rows = [];
  let uploaded = 0;
  let failed = 0;
  let alreadyThere = 0;

  if (apply && initialized) alreadyThere = await workerListCount(cloudUrl, cloudKey);

  // Backups oldest-first, then the legacy single object.
  const sources = backups.map((item) => ({
    name: item.name,
    updated: item.updated_at || '',
    target: BACKUP_PREFIX + item.name,
    sourcePath: BACKUP_PREFIX + encodeURIComponent(item.name),
  }));

  const legacyBody = await supabaseDownload(supabaseUrl, supabaseKey, LEGACY_FILE);
  if (legacyBody !== null) {
    sources.push({ name: LEGACY_FILE, updated: '', target: LEGACY_FILE, legacy: true, body: legacyBody });
  } else {
    console.log(`Legacy ${LEGACY_FILE}: not present`);
  }

  if (!sources.length) {
    console.log('No backups found in Supabase. Nothing to migrate.');
    return;
  }

  for (const source of sources) {
    let body = source.body;
    if (body === undefined) {
      body = await supabaseDownload(supabaseUrl, supabaseKey, source.sourcePath);
      if (body === null) {
        rows.push([source.name, source.updated, '', source.target, 'DOWNLOAD FAILED']);
        failed++;
        continue;
      }
    }
    const size = formatSize(Buffer.byteLength(body, 'utf8'));

    if (!apply) {
      rows.push([source.name, source.updated, size, source.target, 'dry-run']);
      continue;
    }

    try {
      const result = await workerPut(cloudUrl, cloudKey, source.target, body);
      if (result.ok) {
        rows.push([source.name, source.updated, size, source.target, `uploaded (${result.status})`]);
        uploaded++;
      } else {
        rows.push([source.name, source.updated, size, source.target, `FAILED (${result.status}) ${result.text}`.trim()]);
        failed++;
      }
    } catch (err) {
      rows.push([source.name, source.updated, size, source.target, `FAILED ${err.message || err}`]);
      failed++;
    }
  }

  printTable(rows);

  if (apply) {
    console.log(`\nSummary: ${uploaded} uploaded, ${failed} failed, ${sources.length} source objects (Worker had ${alreadyThere} backups before this run).`);
  } else {
    console.log(`\nSummary: ${sources.length} objects would be uploaded. Re-run with --apply to write them.`);
  }

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

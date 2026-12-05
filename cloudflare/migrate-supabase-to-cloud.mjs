#!/usr/bin/env node
// Migrates Murano backups from Supabase Storage to the Cloudflare sync Worker
// (Durable Object + SQLite backend).
//
// Dry-run by default. Pass --apply to actually upload.
//
// The cloud key is NOT entered by hand: it is read from the newest downloaded
// backup's settings.passwordHash (the app's SHA-256 password hash) and used to
// initialize the Worker when it is still uninitialized.
//
// The Supabase anon key is NOT stored in this file: pass it via env.
//
//   SUPABASE_URL=https://<project>.supabase.co \
//   SUPABASE_ANON_KEY=<anon key from git history: git show HEAD~:app.js> \
//   CLOUD_API_URL=https://<worker>.<subdomain>.workers.dev \
//   node cloudflare/migrate-supabase-to-cloud.mjs
//
// A 401 during uploads means the Worker was initialized with a different
// password hash (for example after a password change on another device).

import process from 'node:process';

const SUPABASE_BUCKET = 'saves';
const BACKUP_PREFIX = 'backups/';
const LEGACY_FILE = 'save.json';

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');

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

function extractPasswordHash(bodyText, sourceName) {
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    fail(`${sourceName} is not valid JSON`);
  }
  const hash = data && data.settings && data.settings.passwordHash;
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
    fail(`${sourceName} has no valid settings.passwordHash (expected a 64-char SHA-256 hex string)`);
  }
  return hash.toLowerCase();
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
  if (res.status === 401) fail('Worker rejected the password hash from the newest backup (401). It may have been initialized with a newer password.');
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
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node cloudflare/migrate-supabase-to-cloud.mjs [--apply]');
    console.log('Env: SUPABASE_URL, SUPABASE_ANON_KEY (or SUPABASE_KEY), CLOUD_API_URL');
    console.log('The cloud key is read from the newest backup\'s settings.passwordHash.');
    return;
  }

  const supabaseUrl = env('SUPABASE_URL').replace(/\/+$/, '');
  const supabaseKey = env('SUPABASE_ANON_KEY', 'SUPABASE_KEY');
  const cloudUrl = env('CLOUD_API_URL').replace(/\/+$/, '');

  if (!supabaseUrl) fail('SUPABASE_URL is required');
  if (!supabaseKey) fail('SUPABASE_ANON_KEY (or SUPABASE_KEY) is required; it is not stored in source. Get it from git history: git show HEAD~:app.js');
  if (!cloudUrl) fail('CLOUD_API_URL is required (deployed Worker URL)');

  console.log(`Mode: ${apply ? 'APPLY (uploads to Worker)' : 'DRY RUN (no writes)'}`);
  console.log(`Supabase: ${supabaseUrl}  ->  Worker: ${cloudUrl}`);

  const listed = await supabaseList(supabaseUrl, supabaseKey);
  const backups = listed
    .filter((item) => item && typeof item.name === 'string' && item.name.toLowerCase().endsWith('.json'))
    .sort((a, b) => new Date(a.updated_at || 0) - new Date(b.updated_at || 0));

  const legacyBody = await supabaseDownload(supabaseUrl, supabaseKey, LEGACY_FILE);

  if (!backups.length && legacyBody === null) {
    console.log('No backups found in Supabase. Nothing to migrate.');
    return;
  }

  // The newest state carries the authoritative password hash used as the cloud key.
  const newest = backups.length ? backups[backups.length - 1] : null;
  let keySourceName;
  let newestBody;
  if (newest) {
    keySourceName = newest.name;
    newestBody = await supabaseDownload(supabaseUrl, supabaseKey, BACKUP_PREFIX + encodeURIComponent(newest.name));
    if (newestBody === null) fail(`Could not download newest backup ${newest.name}`);
  } else {
    keySourceName = LEGACY_FILE;
    newestBody = legacyBody;
  }
  const cloudKey = extractPasswordHash(newestBody, keySourceName);
  console.log(`Cloud key: SHA-256 password hash from ${keySourceName}`);

  const initialized = await workerStatus(cloudUrl);
  let alreadyThere = 0;
  if (!initialized) {
    if (apply) {
      const result = await workerInit(cloudUrl, cloudKey);
      console.log(`Worker auth: ${result}`);
      alreadyThere = await workerListCount(cloudUrl, cloudKey);
    } else {
      console.log('Worker auth: uninitialized (--apply would initialize it with the password hash)');
    }
  } else {
    alreadyThere = await workerListCount(cloudUrl, cloudKey);
    console.log(`Worker auth: initialized (${alreadyThere} backups)`);
  }

  const rows = [];
  let uploaded = 0;
  let failed = 0;

  // Backups oldest-first, then the legacy single object.
  const sources = backups.map((item) => ({
    name: item.name,
    updated: item.updated_at || '',
    target: BACKUP_PREFIX + item.name,
    sourcePath: BACKUP_PREFIX + encodeURIComponent(item.name),
    body: newest && item.name === newest.name ? newestBody : undefined,
  }));

  if (legacyBody !== null) {
    sources.push({ name: LEGACY_FILE, updated: '', target: LEGACY_FILE, legacy: true, body: legacyBody });
  } else {
    console.log(`Legacy ${LEGACY_FILE}: not present`);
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

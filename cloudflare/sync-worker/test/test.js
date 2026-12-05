// Local end-to-end test for the Murano sync Worker.
// Plain Node (>=18), no dependencies. Starts `wrangler dev` with local Durable
// Object storage unless --url is given, runs the full auth/object matrix, prints
// PASS/FAIL per case and exits non-zero on failure.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, '..');

const argv = process.argv.slice(2);
const urlFlag = argv.indexOf('--url');
const externalUrl = urlFlag >= 0 ? argv[urlFlag + 1] : null;
const port = Number(process.env.MURANO_TEST_PORT || 8977);
const base = (externalUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
const persistDir = process.env.MURANO_TEST_PERSIST
  || path.join(os.homedir(), '.config', 'opencode', 'notes', 'temp', 'cloudflare-sync', 'do');

let passed = 0;
let failed = 0;

function check(name, condition, details) {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${details ? ` -- ${details}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, options);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { res, status: res.status, text, json, headers: res.headers };
}

const auth = (key) => ({ 'x-murano-key': key });
const jsonAuth = (key) => ({ 'x-murano-key': key, 'Content-Type': 'application/json' });

async function waitForServer(child, logs) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`wrangler dev exited early (code ${child.exitCode})\n${logs.slice(-40).join('\n')}`);
    }
    try {
      const res = await fetch(`${base}/`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error(`server did not become ready at ${base}\n${logs.slice(-40).join('\n')}`);
}

function startWrangler() {
  fs.rmSync(persistDir, { recursive: true, force: true });
  fs.mkdirSync(persistDir, { recursive: true });

  const logs = [];
  const collect = (chunk) => {
    const text = chunk.toString();
    logs.push(text);
    if (logs.length > 400) logs.splice(0, logs.length - 400);
  };

  let child;
  if (process.platform === 'win32') {
    child = spawn(
      `wrangler dev --local --port ${port} --persist-to "${persistDir}"`,
      { cwd: workerDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: true },
    );
  } else {
    child = spawn(
      'wrangler',
      ['dev', '--local', '--port', String(port), '--persist-to', persistDir],
      { cwd: workerDir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  return { child, logs };
}

function stopWrangler(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}

async function run() {
  const key1 = `test-key-${Date.now()}-one`;
  const key2 = `${key1}-rotated`;
  const prefix = 'backups/';
  const names = [
    'save_2026-12-05_10-00-00_test.json',
    'save_2026-12-05_10-00-01_test.json',
    'save_2026-12-05_10-00-02_test.json',
  ];
  const bodies = names.map((_, i) => JSON.stringify({ backup: i, marker: `body-${i}` }));

  // 1. Fresh Worker: auth not initialized
  let r = await request('/');
  check('GET / returns ok:true', r.status === 200 && r.json?.ok === true, `status=${r.status} body=${r.text}`);

  r = await request('/auth/status');
  check('GET /auth/status -> initialized:false (fresh storage)', r.status === 200 && r.json?.initialized === false, `status=${r.status} body=${r.text}`);

  // 2. Init with key1
  r = await request('/auth/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: key1 }) });
  check('POST /auth/init with key -> 200', r.status === 200, `status=${r.status} body=${r.text}`);

  r = await request('/auth/status');
  check('GET /auth/status -> initialized:true', r.status === 200 && r.json?.initialized === true, `status=${r.status} body=${r.text}`);

  r = await request('/auth/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: key1 }) });
  check('POST /auth/init second time -> 409', r.status === 409, `status=${r.status} body=${r.text}`);

  // 3. Empty list
  r = await request('/list', { method: 'POST', headers: jsonAuth(key1), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('POST /list on empty bucket -> []', r.status === 200 && Array.isArray(r.json) && r.json.length === 0, `status=${r.status} body=${r.text}`);

  // 4. Upload three backups
  for (let i = 0; i < names.length; i++) {
    const put = await request(`/object?name=${encodeURIComponent(prefix + names[i])}`, {
      method: 'PUT',
      headers: { ...auth(key1), 'Content-Type': 'application/json' },
      body: bodies[i],
    });
    check(`PUT backup ${names[i]} -> 200`, put.status === 200, `status=${put.status} body=${put.text}`);
    await sleep(60);
  }

  // 5. List: newest first, relative names, metadata
  r = await request('/list', { method: 'POST', headers: jsonAuth(key1), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  const listed = Array.isArray(r.json) ? r.json : [];
  const listedNames = listed.map((x) => x.name);
  check('POST /list returns 3 objects', r.status === 200 && listed.length === 3, `status=${r.status} body=${r.text}`);
  check('POST /list is sorted updated_at DESC', listed.length === 3 && listedNames.join(',') === [names[2], names[1], names[0]].join(','), `names=${listedNames.join(',')}`);
  const times = listed.map((x) => new Date(x.updated_at).getTime());
  check('updated_at values are ordered newest->oldest', times.length === 3 && times[0] >= times[1] && times[1] >= times[2] && times.every(Number.isFinite), `times=${times.join(',')}`);
  check('list entries carry metadata.size', listed.every((x) => x.metadata && typeof x.metadata.size === 'number' && x.metadata.size > 0), JSON.stringify(listed));

  // 6. Paging: limit 1 offset 1 -> middle backup
  r = await request('/list', { method: 'POST', headers: jsonAuth(key1), body: JSON.stringify({ prefix, limit: 1, offset: 1 }) });
  check('POST /list offset=1 returns second-newest', r.status === 200 && Array.isArray(r.json) && r.json.length === 1 && r.json[0].name === names[1], `status=${r.status} body=${r.text}`);

  // 7. Download matches uploaded body
  r = await request(`/object?name=${encodeURIComponent(prefix + names[1])}`, { headers: auth(key1) });
  check('GET /object returns stored body', r.status === 200 && r.text === bodies[1], `status=${r.status} body=${r.text}`);
  check('GET /object sends Content-Type application/json', (r.headers.get('content-type') || '').includes('application/json'), r.headers.get('content-type') || '');

  r = await request(`/object?name=${encodeURIComponent(prefix + 'save_1999-01-01_00-00-00_missing.json')}`, { headers: auth(key1) });
  check('GET missing object -> 404', r.status === 404, `status=${r.status} body=${r.text}`);

  // 8. Legacy save.json key is allowed
  const legacyBody = JSON.stringify({ legacy: true });
  r = await request('/object?name=save.json', { method: 'PUT', headers: { ...auth(key1), 'Content-Type': 'application/json' }, body: legacyBody });
  check('PUT legacy save.json -> 200', r.status === 200, `status=${r.status} body=${r.text}`);
  r = await request('/object?name=save.json', { headers: auth(key1) });
  check('GET legacy save.json matches', r.status === 200 && r.text === legacyBody, `status=${r.status} body=${r.text}`);

  // 9. Delete one object
  r = await request(`/object?name=${encodeURIComponent(prefix + names[1])}`, { method: 'DELETE', headers: auth(key1) });
  check('DELETE existing object -> 200', r.status === 200, `status=${r.status} body=${r.text}`);
  r = await request(`/object?name=${encodeURIComponent(prefix + names[1])}`, { method: 'DELETE', headers: auth(key1) });
  check('DELETE missing object -> 200', r.status === 200, `status=${r.status} body=${r.text}`);

  r = await request('/list', { method: 'POST', headers: jsonAuth(key1), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('POST /list after delete returns 2', r.status === 200 && Array.isArray(r.json) && r.json.length === 2 && r.json.map((x) => x.name).join(',') === [names[2], names[0]].join(','), `status=${r.status} body=${r.text}`);

  // 10. Wrong key
  r = await request('/list', { method: 'POST', headers: jsonAuth('definitely-wrong-key'), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('POST /list with wrong key -> 401', r.status === 401, `status=${r.status} body=${r.text}`);

  // 11. Key rotation: old key authorizes the change, then stops working
  r = await request('/auth/key', { method: 'PUT', headers: jsonAuth(key1), body: JSON.stringify({ newKey: key2 }) });
  check('PUT /auth/key with old key -> 200', r.status === 200, `status=${r.status} body=${r.text}`);

  r = await request('/list', { method: 'POST', headers: jsonAuth(key1), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('old key rejected after rotation -> 401', r.status === 401, `status=${r.status} body=${r.text}`);

  r = await request('/list', { method: 'POST', headers: jsonAuth(key2), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('new key accepted after rotation -> 200', r.status === 200 && Array.isArray(r.json) && r.json.length === 2, `status=${r.status} body=${r.text}`);

  // 12. CORS preflight
  const origin = 'https://j29zhnm96x-hub.github.io';
  r = await request('/list', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type, x-murano-key',
    },
  });
  const allowHeaders = (r.headers.get('access-control-allow-headers') || '').toLowerCase();
  check('OPTIONS preflight -> 204', r.status === 204, `status=${r.status}`);
  check('preflight allows app origin', r.headers.get('access-control-allow-origin') === origin, r.headers.get('access-control-allow-origin') || 'missing');
  check('preflight allows x-murano-key header', allowHeaders.includes('x-murano-key'), allowHeaders || 'missing');

  r = await request('/list', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  check('preflight from disallowed origin gets no allow-origin', !r.headers.get('access-control-allow-origin'), r.headers.get('access-control-allow-origin') || 'missing');

  // 13. Key pattern guard
  r = await request(`/object?name=${encodeURIComponent('notes.txt')}`, { method: 'PUT', headers: { ...auth(key2), 'Content-Type': 'application/json' }, body: '{}' });
  check('disallowed key pattern rejected -> 400', r.status === 400, `status=${r.status} body=${r.text}`);

  r = await request(`/object?name=${encodeURIComponent('../escape.json')}`, { method: 'PUT', headers: { ...auth(key2), 'Content-Type': 'application/json' }, body: '{}' });
  check('path traversal key rejected -> 400', r.status === 400, `status=${r.status} body=${r.text}`);

  r = await request(`/object?name=${encodeURIComponent('backups/evil.json')}`, { method: 'PUT', headers: { ...auth(key2), 'Content-Type': 'application/json' }, body: '{}' });
  check('backups key without save_ prefix rejected -> 400', r.status === 400, `status=${r.status} body=${r.text}`);

  // 15. Bearer auth is accepted too
  r = await request('/list', { method: 'POST', headers: { Authorization: `Bearer ${key2}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
  check('Authorization: Bearer key works -> 200', r.status === 200, `status=${r.status} body=${r.text}`);

  // 16. 5 MiB body round-trip (chunked SQLite storage)
  const bigBytes = 5 * 1024 * 1024;
  const bigName = 'save_2026-12-05_12-00-00_big.json';
  let bigBody = 'x'.repeat(bigBytes);
  r = await request(`/object?name=${encodeURIComponent(prefix + bigName)}`, {
    method: 'PUT',
    headers: { ...auth(key2), 'Content-Type': 'application/json' },
    body: bigBody,
  });
  check('PUT 5 MiB object -> 200', r.status === 200, `status=${r.status} body=${r.text}`);
  bigBody = null;

  r = await request(`/object?name=${encodeURIComponent(prefix + bigName)}`, { headers: auth(key2) });
  check('GET 5 MiB object round-trips byte length', r.status === 200 && r.text.length === bigBytes, `status=${r.status} length=${r.text.length}`);
  r = null;

  // 17. Overwrite of the same key bumps updated_at
  const overwriteName = 'save_2026-12-05_12-05-00_overwrite.json';
  const updatedAtOf = async (relativeName) => {
    const res = await request('/list', { method: 'POST', headers: jsonAuth(key2), body: JSON.stringify({ prefix, limit: 100, offset: 0 }) });
    const arr = Array.isArray(res.json) ? res.json : [];
    const hit = arr.find((x) => x.name === relativeName);
    return hit ? new Date(hit.updated_at).getTime() : NaN;
  };

  r = await request(`/object?name=${encodeURIComponent(prefix + overwriteName)}`, { method: 'PUT', headers: { ...auth(key2), 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 1 }) });
  const overwriteBefore = await updatedAtOf(overwriteName);
  await sleep(40);
  r = await request(`/object?name=${encodeURIComponent(prefix + overwriteName)}`, { method: 'PUT', headers: { ...auth(key2), 'Content-Type': 'application/json' }, body: JSON.stringify({ v: 2 }) });
  const overwriteAfter = await updatedAtOf(overwriteName);
  check('overwrite bumps updated_at to a newer value', r.status === 200 && Number.isFinite(overwriteBefore) && Number.isFinite(overwriteAfter) && overwriteAfter > overwriteBefore, `status=${r.status} before=${overwriteBefore} after=${overwriteAfter}`);

  // 18. Offset beyond the object count
  r = await request('/list', { method: 'POST', headers: jsonAuth(key2), body: JSON.stringify({ prefix, limit: 100, offset: 9999 }) });
  check('POST /list offset beyond count -> []', r.status === 200 && Array.isArray(r.json) && r.json.length === 0, `status=${r.status} body=${r.text}`);
}

let runtime = null;
try {
  if (!externalUrl) {
    console.log(`Starting wrangler dev (local Durable Object storage, persist: ${persistDir}) ...`);
    runtime = startWrangler();
    await waitForServer(runtime.child, runtime.logs);
    console.log(`Worker ready at ${base}`);
  } else {
    console.log(`Using external Worker at ${base}`);
  }
  await run();
} catch (err) {
  failed++;
  console.error(`FATAL ${err && err.stack ? err.stack : err}`);
} finally {
  if (runtime) {
    stopWrangler(runtime.child);
    await sleep(500);
  }
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

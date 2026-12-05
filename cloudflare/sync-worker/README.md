# Murano Sync Worker

Cloudflare Worker + Durable Object (SQLite) replacement for the app's Supabase
Storage sync. Plain JS modules, no npm dependencies. All requests are forwarded
to a single Durable Object instance (`SYNC.idFromName('main')`) that stores
objects in SQLite under the `murano-saves` logical dataset.

## API

All routes are same-origin JSON except object bodies. Authenticated routes accept
`x-murano-key: <cloud key>` or `Authorization: Bearer <cloud key>`.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/` | no | health check -> `{"ok":true}` |
| GET | `/auth/status` | no | `{"initialized":true\|false}` |
| POST | `/auth/init` | no (only while uninitialized) | body `{"key"}`; 409 if a token already exists |
| PUT | `/auth/key` | yes | body `{"newKey"}`; rotates the stored token hash |
| POST | `/list` | yes | body `{prefix,limit,offset,sortBy}` -> `[{name,updated_at,metadata:{size}}]`, newest first, max 100 |
| GET | `/object?name=` | yes | raw stored body (`application/json`), 404 if missing |
| PUT | `/object?name=` | yes | store body, overwrite, 25 MiB HTTP guard |
| DELETE | `/object?name=` | yes | delete; 200 even if the object was missing |

The token record `_system/auth-token.json` is a small JSON object containing the
SHA-256 hex of the key (`{"hash":"...","createdAt":"..."}`), never the key itself.

Allowed object keys:

- `backups/save_[A-Za-z0-9_.-]+.json`
- `_system/[A-Za-z0-9_.-]+`
- `save.json` (legacy single-object path)

CORS origins come from `ALLOWED_ORIGINS` (comma-separated) in `wrangler.toml`.

## Storage

`SyncStore` creates two tables:

```sql
CREATE TABLE IF NOT EXISTS objects (
  key TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  size INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  key TEXT NOT NULL,
  idx INTEGER NOT NULL,
  body BLOB NOT NULL,
  PRIMARY KEY (key, idx)
);
```

Object bodies are split into 1,500,000-byte chunks, one row each, so no single
row ever approaches SQLite's per-value limit (Cloudflare documents 8 MB; older
local `workerd` builds cap values at 2 MiB). A PUT deletes the old chunks,
inserts the new ones and upserts the `objects` row in one transaction; a GET
concatenates the chunks in `idx` order. The app's ~5 MB state document becomes
four rows. The 25 MiB HTTP guard remains the maximum object size.

## Local development (Durable Object storage on disk)

Run from this folder:

```powershell
wrangler dev --local --port 8787 --persist-to C:\Users\Korisnik\.config\opencode\notes\temp\cloudflare-sync\do
```

Point `CLOUD_API_URL` in `app.js` at `http://127.0.0.1:8787` while testing.
Local state lives under `--persist-to`; delete that folder for a clean slate.
Never commit `.dev.vars` or `.wrangler/`.

## Tests

```powershell
node test/test.js
```

The test starts its own `wrangler dev` (port 8977, clean persist dir under
`~/.config/opencode/notes/temp/cloudflare-sync/do`), runs the auth, list, object,
CORS, key-guard and 5 MiB round-trip matrix, and exits non-zero on failure. Pass
`--url http://host:port` to test an already running Worker instead of spawning one.

## Deploy (later)

```powershell
wrangler deploy
```

The `v1` migration in `wrangler.toml` creates the SQLite-backed `SyncStore`
class on first deploy; no R2 bucket is involved. Then replace the
`CLOUD_API_URL` placeholder in `app.js` with the deployed `*.workers.dev` URL.
Migrate existing Supabase data first with
`cloudflare/migrate-supabase-to-cloud.mjs` (see its header comment); it reads the
cloud key from the newest backup and initializes the Worker, because the app
still blocks boot when no cloud backup exists.

# Murano Sync Worker

Cloudflare Worker + R2 replacement for the app's Supabase Storage sync.
Plain JS modules, no npm dependencies. `SAVES_BUCKET` binds to the R2 bucket
`murano-saves` (declared in `wrangler.toml`).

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
| PUT | `/object?name=` | yes | store body, overwrite, 25 MiB cap |
| DELETE | `/object?name=` | yes | delete; 200 even if the object was missing |

The token file `_system/auth-token.json` is a small JSON record containing the
SHA-256 hex of the key (`{"hash":"...","createdAt":"..."}`), never the key itself.

Allowed object keys:

- `backups/save_[A-Za-z0-9_.-]+.json`
- `_system/[A-Za-z0-9_.-]+`
- `save.json` (legacy single-object path)

CORS origins come from `ALLOWED_ORIGINS` (comma-separated) in `wrangler.toml`.

## Local development (R2 simulated on disk)

Run from this folder:

```powershell
wrangler dev --local --port 8787 --persist-to C:\Users\Korisnik\.config\opencode\notes\temp\cloudflare-sync\r2
```

Point `CLOUD_API_URL` in `app.js` at `http://127.0.0.1:8787` while testing.
Local state lives under `--persist-to`; delete that folder for a clean slate.
Never commit `.dev.vars` or `.wrangler/`.

## Tests

```powershell
node test/test.js
```

The test starts its own `wrangler dev` (port 8977, clean persist dir under
`~/.config/opencode/notes/temp/cloudflare-sync/r2`), runs the auth, list, object,
CORS and key-guard matrix, and exits non-zero on failure. Pass
`--url http://host:port` to test an already running Worker instead of spawning one.

## Deploy (later, after R2 is enabled on the account)

```powershell
wrangler r2 bucket create murano-saves
wrangler deploy
```

Then replace the `CLOUD_API_URL` placeholder in `app.js` with the deployed
`*.workers.dev` URL. Migrate existing Supabase data first with
`cloudflare/migrate-supabase-to-r2.mjs` (see its header comment), because the app
still blocks boot when no cloud backup exists.

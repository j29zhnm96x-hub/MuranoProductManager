# Changes

## 2026-12-06 - Season close works: returns update the shop, the report knows what was sold

- Return from shop now rebuilds the last shop document (items, total and a "Povrat u skladište" history entry) and no longer attempts the dead warehouse-increment rule. Availability is derived as produced minus shop stock, so returned quantities automatically become available again.
- "Raspoloživo" everywhere (transfer picker, folder rows, single-product rows) now subtracts current shop stock net of returns instead of raw transfers; pending transfers stay excluded.
- Season report is rebuilt per category (transfers and returns store category names, not product IDs, so the old product-level report always showed 0): produced before/during, transferred, on-site production, returned, sold = transferred + on-site - returned, current warehouse quantity. Rows are date-filtered to the season, with product-level fallback rows for products outside priced categories (independent folders excluded).
- End-season screen lists on-site production and warns when goods are still in the shop, so unsold stock is not counted as sold.
- Season archiving uses the closing year and a season-start key (closing in December no longer blocks the next archive); empty seasons are not archived.
- Cache-busting bumped: app.js?v=20261206b, service worker app-cache-v37.

## 2026-12-06 - Removing document items deletes the goods everywhere

- The document editor (Uredi stavke in saved documents) now subtracts a removed item from every shop source: all confirmed transfer entries (matched by category name, including names resolved from the product parent folder) and then on-site production entries, instead of only the first linked transfer item. Shop inventory drops for every removed piece, not only for transfer-sourced goods.
- Warehouse quantity still decreases, and the shop view re-renders immediately after a removal.
- The variation picker is now shown inline inside the editor (no nested modal), no longer hides products whose warehouse quantity is 0, and the editor stays open after each removal.
- Cache-busting bumped: app.js?v=20261206a, service worker app-cache-v36.

## 2026-12-05 - Canonical application reference

- Replaced the stale function catalog in `docs/APPLICATION_REFERENCE.md` with a verified 12-section knowledge base (architecture, state, sync, auth, PWA, features, business rules, deployment, quirks, docs map, version).
- Documented current behavior: derived warehouse availability, on-site/return quantity effects, document snapshot semantics, boot order, backup retention, auth flow, and legal-document values. No runtime code changed.

## 2026-12-05 - PWA installability fix

- Removed the `app.js` cache/service-worker self-destruct IIFE so the service worker can persist between loads.
- Added `manifest.json` (standalone display, 180px icon) plus the iOS Home Screen meta tags.
- Service worker now registers with a relative scope and relative assets, ignores cross-origin requests, and uses `app-cache-v35`; works on both `https://muranoproductmanager.pages.dev/` and the GitHub Pages subpath.
- Remote backup polling stays at 30s; the app now also runs the poll tick immediately when it returns to the foreground (iOS suspends background timers).

## 2026-12-05 - Documentation reflects Cloudflare sync migration

Updated `AGENTS.md`, `docs/03_DATA_SYNC.md` and `docs/04_SETTINGS_AUTH.md` for the live setup: static app on GitHub Pages; cloud sync through the Cloudflare Worker at https://murano-sync.j29zhnm96x.workers.dev backed by a SQLite Durable Object; unchanged backup naming, 3-backup retention, remote-first boot and 30s polling. The password gate is enforced by the Worker using the app's SHA-256 password hash as the cloud key (Supabase anon key and public bucket removed), and password changes call `PUT /auth/key`. No code changes.

## 2026-12-05 - Cloudflare Sync Replacement (branch `cloudflare-sync`)

### What
Moved the cloud sync backend off Supabase Storage onto a Cloudflare Worker with a Durable Object (SQLite) store. All work is isolated on the `cloudflare-sync` branch; `main` and the live site are untouched.

- `cloudflare/sync-worker/` - Worker API (auth init/key rotation, list, object GET/PUT/DELETE, CORS allowlist, key-pattern guard, 25 MiB cap), backed by one `SyncStore` Durable Object using SQLite (object bodies split into 1.5 MB chunk rows). Local dev simulates Durable Object storage via `wrangler dev`.
- `cloudflare/migrate-supabase-to-cloud.mjs` - dry-run-by-default migration of existing backups + legacy `save.json`. Reads the cloud key from the newest backup's `settings.passwordHash`.
- `app.js` - same 4 storage operations, now against the Worker. The cloud key is the SHA-256 password hash the app already stores as `settings.passwordHash` (sessionStorage `murano_cloud_key`), so no plaintext password or extra derivation is involved. Boot still authenticates before loading a backup because the Worker requires the key.
- Deliberate fix: `uploadBackupToCloud()` now throws while offline so the save queue retries instead of marking an offline edit as synced.

### Verification
- `cloudflare/sync-worker` local test: 37/37 checks pass against `wrangler dev` with local Durable Object storage (includes a 5 MiB round-trip).
- `app.js` passes `node --check`.

### Deploy note
`CLOUD_API_URL` in `app.js` still holds a placeholder; replace it with the deployed workers.dev URL before merging to `main`. Migration must run before switching the live site so the store is not empty at first boot.

## 2026-07-03 - Transfer History Now Shows All Shop Events

### Problem
`openTransferHistory()` (Pregled transfera) only displayed entries from `transferLog` (warehouse-to-shop transfers). On-site production entries and return-from-shop entries were invisible in the transfer overview, even though they affect shop inventory levels.

### Change
Rewrote `openTransferHistory()` in `app.js` to aggregate entries from all three sources:
- **`transferLog`** — labeled "Transfer iz skladišta" (blue badge)
- **`onSiteProduction`** — labeled "Proizvodnja na licu mjesta" (green badge)
- **`returnLog`** — labeled "Povrat iz prodaje" (amber badge)

All entries are normalized to a common format, sorted by date descending (newest first), and displayed with a colored type badge for quick visual identification.

### Safety
- `clearShopAll()` already clears all three collections — no change needed.
- Syntax verified with `new Function()` — no errors.
- Only `addedToShop: true` on-site productions are included.

## 2026-07-03 — Fixed Scroll Cut-Off on Overlay Pages

### Problem
On the shop page (`#shop-page`), on-site production page (`#onsite-page`), and history page (`#history-page`), the last items in the list were difficult to see when scrolling to the bottom — they appeared cut off or required pressing/holding to view. This happened on both desktop and Safari.

### Cause
The content containers had insufficient `padding-bottom`:
- `.shop-content`: `calc(24px + env(safe-area-inset-bottom))` 
- `.onsite-content`: `calc(24px + env(safe-area-inset-bottom))`
- `.history-content`: `calc(16px + env(safe-area-inset-bottom))`
- `.doc-preview-body`: no `padding-bottom` at all

### Change
Increased `padding-bottom` on all four containers in `styles.css`:
- `.shop-content`: 24px → **80px**
- `.onsite-content`: 24px → **80px**
- `.history-content`: 16px → **80px**
- `.doc-preview-body`: 0 → **40px**

The `env(safe-area-inset-bottom)` is preserved on all for iPhone notch/home indicator clearance.

## 2026-07-03 — Fixed iOS Safari Bottom Cut-Off (Take 2)

### Problem
After increasing `padding-bottom`, PC rendered correctly but iPhone still cut off the last row. This was a viewport height issue, not a padding issue.

### Root Cause
All overlay pages (`#shop-page`, `#onsite-page`, `#history-page`, `#product-page`, `#doc-preview`) had both `position: fixed; inset: 0;` AND `height: 100dvh; height: 100vh;`. On iOS Safari when the address bar is visible, `height: 100vh` is **larger** than the actual visible viewport. Since an explicit `height` **overrides** `bottom: 0` from `inset: 0`, the element extended below the visible area, hiding content at the bottom regardless of padding.

### Fix
Removed `height: 100dvh; height: 100vh;` from all five overlay rules. With `position: fixed; inset: 0;`, the element naturally fills exactly the visible viewport on all devices — no explicit height needed. `inset: 0` sets `top: 0; right: 0; bottom: 0; left: 0;`, which works correctly across Desktop and iOS Safari.

## 2026-07-03 — Simplified Document Preview Actions Menu

### Problem
When viewing a generated document (`showDocumentPreview`), the "Akcije" menu showed "Novi dokument" and "Ažuriraj zadnji" buttons that are irrelevant for document viewing. These caused clutter and potential confusion.

### Fix
Simplified the actions menu in `showDocumentPreview()` (app.js) to only show:
- **Ispiši / Podijeli** (Print/Share)
- **Zatvori** (Close)

This matches the pattern already used in other document generators (Blagajnički maksimum, Blagajnički minimum, etc.).

## 2026-07-03 — Added Spacer Rows Below Shop Total

### Problem
On iPhone Safari, the "Ukupno" (total) row at the bottom of the shop inventory was still partially hidden behind the Safari bottom toolbar, even after multiple CSS fixes (padding, viewport height). CSS-only solutions proved unreliable on mobile Safari.

### Fix
In `renderShopInventory()` (app.js), added two invisible spacer rows directly after the total row. These rows match the height of normal inventory rows, pushing the total row up by approximately two rows of empty space. This guarantees the total is fully visible above any browser toolbar.

The spacer rows use `visibility: hidden` so they occupy layout space without being visually rendered.

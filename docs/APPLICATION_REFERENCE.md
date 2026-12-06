# Murano Product Manager — Application Reference

Canonical, code-verified reference for the current app. When this file and older docs disagree, the code wins. Verified 2026-12-05 against `app.js` (10,057 lines), `index.html`, `service-worker.js`, `manifest.json`, and `cloudflare/sync-worker/`.

## 1. What the app is / who uses it

- Static single-page PWA for a small family glass business: warehouse/production tracking, shop stock, transfers, season planning, and legally required documents.
- Daily operational use on desktop and phone; Croatian UI by default with an EN toggle (`app.js:391-410`); currency is EUR.
- Yearly rhythm: produce before the season, transfer stock to the shop, add on-site production during fairs, record returns of unsold goods, close and archive the season (`app.js:8470-8590`, `8660-8688`).
- No traditional application server: app logic runs entirely in the browser. The only backend is the Cloudflare sync Worker, which stores JSON backups in Durable Object SQLite.

## 2. Runtime architecture

- `app.js` — all state, rendering, events, persistence, sync, and document generation. Single global runtime, no framework or bundler.
- `index.html` — app shell, overlays (product page, history, shop, on-site, document preview), modal/toast hosts, service-worker registration (`index.html:295-327`).
- `styles.css` — all styling and responsive behavior (672 lines).
- `service-worker.js` — offline shell and update flow (57 lines).
- `manifest.json` — installable PWA metadata.
- `cloudflare/sync-worker/` — Worker + Durable Object sync backend.
- Version wiring: `APP_VERSION = 'V1.02'` (`app.js:2`), script URL `./app.js?v=20261205b` (`index.html:17`), SW cache `app-cache-v35` (`service-worker.js:2`). Bump all three on release.
- Hosting: static files on GitHub Pages; the same repo is mirrored on Cloudflare Pages. The Worker is deployed separately.

## 3. State and persistence model

- One in-memory `appState` object is the source of truth. Fields: `folders`, `products`, `productionLog`, `dailyProgress`, `settings`, `companyInfo`, `shopCategories`, `pendingTransfers`, `transferLog`, `onSiteProduction`, `documents`, `returnLog`, `pendingOnSite`, `savedSeasons` (`app.js:1130-1165`, `4583-4594`).
- Folders are ID-keyed; `root` is the top folder. Each folder has `parentId`, `subfolders`, `products`, `order`, and optional `isIndependent` (`app.js:4587-4589`).
- Products are ID-keyed: `name`, `price`, `quantity`, `targetQuantity`, `priority`, `warnThreshold`, `imageUrl` (base64 data URL), `note`, `shopCategory`, `isDynamic`, `dynamicLinks` (`app.js:5236`, `2159-2161`, `2369-2410`).
- Persistence is IndexedDB `productSaveDB` v2: store `data` holds `appState` under key `appState`; store `snapshots` holds records with an auto-incremented `id` plus `ts` and `state` (`app.js:604-607`, `4522-4535`, `1950-1975`).
- Every mutation calls `saveStateDebounced()`: marks `modified`, sets sync status, waits 500 ms, writes IndexedDB, then enqueues the cloud upload (`app.js:4560-4580`).
- Save queue is single-flight with unlimited retries: delay `min(1000 × 1.5^attempt, 10000)` ms; after 2 s of failures a blocking modal explains the pending save (`app.js:1504-1592`, `1521-1522`).
- A snapshot is written on every save-queue attempt, before the cloud upload; there is no snapshot pruning or retention (no delete path exists; `app.js:1542`, `1950-1975`).
- Import merges by ID (folders/products), de-duplicates history by signature, writes local state, and does not trigger a cloud upload (`app.js:5674-5757`).
- `beforeunload` warns when `modified` is true (`app.js:9659-9666`).

## 4. Cloud sync (Cloudflare Worker + Durable Object)

- Base URL `https://murano-sync.j29zhnm96x.workers.dev`; cloud sync enabled (`app.js:597-599`).
- Endpoints: `GET /` health; `GET /auth/status`; `POST /auth/init`; `PUT /auth/key`; `POST /list`; `GET|PUT|DELETE /object?name=` (`cloudflare/sync-worker/src/index.js:295-333`).
- Accepted keys: `backups/save_<safe>.json`, `_system/<safe>`, legacy `save.json` (`index.js:12-21`).
- Durable Object `SyncStore` uses SQLite tables `objects` and `chunks`; bodies are split into 1.5 MB chunks, max object 25 MiB (`index.js:7-8`, `100-133`).
- The client sends the password hash in `x-murano-key` (`app.js:679-684`). The Worker stores `sha256(key)` and compares constant-time, so the stored value is a hash of the hash (`index.js:59-71`, `160-166`, `175-179`).
- Backup filename: `save_YYYY-MM-DD_HH-mm-ss_<CLIENT_ID>.json`; `CLIENT_ID` is persisted in `localStorage` (`app.js:619-626`, `1800-1802`).
- Upload is `PUT /object?name=backups/...`, then retention deletes all but the newest 3 `.json` backups globally (`app.js:1794-1823`, `1915-1930`).
- Boot is remote-first: read `/auth/status`, authenticate, download the newest backup, and only then render. If the Worker is unreachable or no backup exists, a blocking modal stops startup (`app.js:9427-9448`).
- The remote watcher polls every 30 s and immediately on `visibilitychange → visible` (`app.js:1858-1905`).
- The watcher skips while offline, while local changes are unsaved (`modified`), during autosave, with any modal open, or while product/history/shop/on-site pages are open; it also ignores backups containing this client's ID (`app.js:1864-1894`).
- Newest `updated_at` wins. Applying a backup replaces `appState`, writes IndexedDB, clears `modified`, closes transient UI, and re-renders (`app.js:1769-1792`, `1834-1856`).
- Offline upload throws on purpose so the save queue retries instead of reporting a false sync (`app.js:1794-1797`).

## 5. Authentication

- The password is never stored in plaintext: only its SHA-256 hex. Minimum 8 characters; 5 failed attempts trigger a 60 s lockout (`app.js:646-656`).
- First run (`/auth/status` says uninitialized): POST `/auth/init` with the password hash. A 409 means another device already initialized the cloud, so the UI switches to login (`app.js:1023-1045`).
- Login verifies the hash by probing `POST /list`; 401 means a wrong password (`app.js:693-702`, `1058-1091`).
- Session state: `sessionStorage.murano_auth_ok` and `murano_cloud_key`; the hash is mirrored in `settings.passwordHash` and `localStorage.murano_auth_hash` (`app.js:648-649`, `667-729`).
- The Worker is authoritative. Session keys are revalidated on load, so a password change on another device logs this session out (`app.js:1096-1105`).
- Password change requires the old password and network: verify, then `PUT /auth/key` with the new hash (`app.js:3047-3062`). The cloud key is global — one password for all devices.

## 6. PWA / offline shell

- `manifest.json`: standalone, relative `start_url`/`scope`, 180×180 icon, theme `#0ea5e9`.
- iOS: apple-touch-icon, `apple-mobile-web-app-capable`, status bar, title (`index.html:7-13`).
- Service worker: `app-cache-v35`; precaches `./`, `index.html`, `styles.css`, `app.js`, the sample save, the icon, and the manifest (`service-worker.js:2-11`).
- Fetch strategy: network-first for documents, HTML, JS, CSS; cache-first for other same-origin GETs; cross-origin requests bypass the SW (`service-worker.js:29-56`).
- Registration uses `./service-worker.js` with `scope: './'`; a new worker is told to `skipWaiting`, and `controllerchange` reloads the page (`index.html:306-327`).
- Cache-busting pattern: bump `app.js?v=YYYYMMDDx` and the SW cache name together; otherwise devices can run mixed versions.

## 7. Feature walkthrough

### Navigation and hierarchy
- Breadcrumbs follow the current folder; folders and products are mixed in a user-controlled order; move/reorder actions change both hierarchy and order (`app.js:4639+`).
- Search is a header input with a results dropdown (`index.html:29-31`).

### Products
- Product page and editor: quantity add/remove with confirmation, price, target, image upload, notes, and a low-stock warning icon (`app.js:5273-5443`, `9944-10057`, `4886-4898`).
- Priority products use `priority: true` and need `targetQuantity > 0`; the graph shows progress, can exceed 100%, and is hidden inside independent folders (`app.js:524-588`).
- The warning threshold is `warnThreshold`; the icon appears when quantity is below it (`app.js:4886-4898`).
- Dynamic components live in independent folders. When a linked product or folder quantity increases, each link deducts `delta × units` from the component, clamped at zero, and logs `dynamic_deduction` (`app.js:2089-2150`).

### Stats and daily planning
- Stats use `computeStats('root')`, which excludes independent folders and independent subfolders (`app.js:4609-4636`).
- Settings define `plannedValue`, season start (`endDate`), season end (`seasonEndDate`), document date, and the blagajnički minimum (`app.js:2905-2944`).
- The daily goal is pinned at the first load of the day: `remaining planned value / days left`; it is not recalculated later that day. If total value drops below the day's start value, the start value is reset (`app.js:1168-1206`).
- The stats bar shows daily goal, remaining/extra today, days left, total quantity, and total value (`app.js:4680-4730`).

### Production history
- Event types: `manual_add`, `manual_remove`, `editor_adjustment`, `dynamic_deduction`, `transfer_to_shop`, `onsite_production`, `return_from_shop`, `product_deleted`, `folder_deleted`, `reset_quantity`, `product_duplicated`, `import_state`, `legacy_system_change` (`app.js:3734-3806`, `6684-6693`, `7722-7729`, `7931-7939`).
- The history page supports day/week/month periods, date navigation, compact rows, and expandable details (`app.js:3590-3733`, `3853-4396`).
- Deleting a history entry also removes linked dynamic deductions where applicable (`app.js:3556`).

### Transfers (warehouse → shop)
- Categories come from non-independent folders: a folder whose name contains a price is one category over all descendants; otherwise direct products are grouped by base name (`app.js:6097-6129`).
- Availability for the selected category = direct products in its folder − confirmed transfers for that category − pending transfers (`app.js:6623-6644`).
- Adding a pending transfer records a `transfer_to_shop` history event but does not change `product.quantity` (`app.js:6665-6699`).
- Master confirm asks for a document date and offers `Novi dokument` or `Ažuriraj zadnji` (`app.js:6725-6761`).
- `Novi dokument`: creates a transfer log entry and a new document containing ALL current shop inventory, not just this transfer (`app.js:6832-6845`).
- `Ažuriraj zadnji`: merges only the pending transfer items into the last document, keeps that document's original date, and appends a history note (`app.js:6798-6817`).
- Transfer log entries carry `masterConfirmDate` and `documentId`; only confirmed entries count as shop stock (`app.js:6782-6789`, `5947-5951`).

### Shop page
- Shop inventory = confirmed transfers + on-site production marked `addedToShop` − returns (`app.js:5918-5974`).
- Categories resolve to the stored category name, or to the product's parent folder when the stored value looks like an ID (contains a hyphen); quantities ≤ 0 are dropped (`app.js:5925-5931`, `5965-5972`).
- The page groups stock by category, shows pending transfers with checkboxes, and provides transfer/return/on-site/clear-shop actions (`app.js:5977-6077`, `7823-7847`).
- Return flow: pick quantities per category, append `returnLog`, log `return_from_shop`, rebuild the last document from the reduced shop stock, and append a document history note `Povrat u skladiste`. Warehouse availability updates implicitly (produced minus shop stock) (`app.js:7840-7925`).

### On-site production
- The on-site page builds items through a two-level picker (group/category, then product/price) and merges repeated products (`app.js:7208-7682`).
- Confirming: each item increments the warehouse product quantity (creating a category product if needed), appends an `onSiteProduction` batch with `addedToShop: true`, logs `onsite_production`, and updates the last document while keeping its original date (`app.js:7702-7797`).
- If no document exists, a new one is created with the current shop contents (`app.js:7775-7788`).

### Documents
- Documents are snapshots of shop stock grouped by category/price and sorted by name; `buildDocumentItems()` with no arguments rebuilds from current shop inventory (`app.js:6863-6893`).
- Preview renders one A4 page with company header, date, item table, and total; only Print/Share and Close are offered (`app.js:7956-8019`).
- The document list supports open preview, edit date (also updates the linked transfer log date), edit items, and delete (`app.js:8023-8224`).
- Editing items removes pieces from the document, the warehouse and every shop source (confirmed transfers first, then on-site production); it logs `manual_remove` with note `poklon/razbijeno` and re-renders the shop view (`app.js:8258-8427`).
- Deleting a document restores quantities for all transfer log entries linked to it, then removes those entries and the document (`app.js:8133-8149`).
- Document history is expandable in the list only; it is not printed (`app.js:8158-8211`).

### Legal documents
- Menu: print all, Blagajnički maksimum, Blagajnički minimum, Interni akt, Evidencija prigovora potrošača, Popis robe (`app.js:8765-8801`).
- Blagajnički maksimum: fixed `2000 €`, legal citation, signature line (`app.js:8845-8919`, value at `8886`).
- Blagajnički minimum: amount from `settings.blagajnickiMin`, default `100.00` (`app.js:8921-8973`, default at `8930`).
- Interni akt: articles I–VII, hardcoded issuers Emina Miani (EM, OIB 14638217565), Alen Miani (AM, OIB 13264858727), Nila Miani (NM, OIB 81376377171), Narayan Miani (NAM, OIB 81567471376), Marcelina Justyna Miani (MJM, OIB 62788632978) (`app.js:8975-9060`, `9030`).
- Evidencija prigovora: table with 7 blank rows plus legal clauses (`app.js:9062+`, rows at `9075-9080`).
- Popis robe: 40-row table built from pending and archived on-site production; it uses a hardcoded company header, unlike the other documents (`app.js:9299-9369`, header at `9353-9357`).
- "Print all" generates the five legal documents sequentially into one preview (`app.js:8803-8843`).

### Season
- Report rows are category-level (transfers and returns store category names, not product IDs): produced before season, produced during season, transferred to shop, on-site production added to shop, returned, sold = transferred + on-site - returned, current warehouse quantity (`app.js:8470-8590`).
- Production before/during counts only `manual_add` and `onsite_production` events (`app.js:8487-8501`).
- Transfers, returns and on-site rows are date-filtered to the season; products outside priced categories get product-level fallback rows, independent folders are excluded (`app.js:8555-8589`).
- Archiving stores a snapshot in `savedSeasons` under the closing year, keyed by the season start date so a repeated close is skipped; empty seasons are not archived; `autoArchiveIfNeeded()` runs after a return when the shop becomes empty (`app.js:8660-8688`, `8752`, `7926`).
- Season reports can be reopened from settings (`app.js:8584+`).

### Settings
- Planned amount, season start/end, document date, blagajnički minimum, company info, shop categories, season report, legal documents, test-data deletion, password change, undo toggle, language, and app version (`app.js:2959-3132`, `2621`).
- Company info: name, owner, address, OIB, phone, email (`app.js:2993-2998`).
- Shop categories editor: groups with name/items/prices, used by the shop and transfer pickers (`app.js:2621-2892`).

## 8. Business rules and invariants

- `product.quantity` is the lifetime produced count, not shelf stock. Transfers and on-site production do not decrement it; availability is derived (`app.js:6623-6644`, `7712-7719`).
- Transfers and on-site production move goods into the shop; returns move them back by reducing shop stock, not by incrementing `product.quantity` (`app.js:5954-5990`).
- Removing an item from a document also decrements warehouse quantity, because the piece is treated as sold/gifted/broken (`app.js:8361-8400`).
- Independent folders are excluded from totals and priority; they are the only place dynamic components can live (`app.js:4609-4636`, `2103-2106`).
- Documents and transfer log entries are linked by `documentId`; deleting a document reverses its transfers. Editing a document date propagates to the first linked transfer entry (`app.js:8090-8099`, `8133-8149`).
- Cloud concurrency is newest-backup-wins, with a 3-backup global retention window (`app.js:1775-1786`, `1915-1930`).
- One global password/cloud key per installation; changing it invalidates other sessions (`app.js:3047-3062`, `1096-1105`).
- A season is archived at most once per identified season (start date), under the year in which it is closed; an empty season is not archived (`app.js:8660-8688`).

## 9. Deployment and verification

- Frontend: push to `main`; GitHub Pages serves the repo. Cloudflare Pages mirrors the same static files.
- Worker: `cd cloudflare/sync-worker && wrangler deploy`; binding `SYNC` → `SyncStore`, SQLite migration `v1` (`cloudflare/sync-worker/wrangler.toml:1-13`).
- Worker tests: `node test/test.js` inside `cloudflare/sync-worker`.
- Health check: `curl https://murano-sync.j29zhnm96x.workers.dev/auth/status` → `{ "initialized": true|false }`.
- Syntax checks: `node --check app.js`, `node --check service-worker.js`; JSON-parse `manifest.json`.
- CORS: `ALLOWED_ORIGINS` must contain every origin that opens the app; the current list covers GitHub Pages, localhost:8080, 127.0.0.1:8080, and the Pages mirror (`wrangler.toml:15`, `index.js:23-40`).

## 10. Known quirks and gotchas

- Startup blocks when the Worker is unreachable OR when the cloud has zero backups; there is no local-only boot path (`app.js:9430-9448`).
- A fresh cloud account with no backup therefore cannot render until a backup exists; the normal path assumes an existing backup.
- Imported data stays local until the next edit triggers the save queue; the import itself only writes IndexedDB (`app.js:5746-5749`).
- Snapshots accumulate forever; no pruning code exists (`app.js:1950-1975`).
- `save.json` is accepted by the Worker for legacy compatibility, but the app only writes under `backups/` (`app.js:600-601`, `index.js:15`).
- The SW cache name and the `app.js?v=` query must be bumped together, or clients may keep stale JS (`service-worker.js:2`, `index.html:17`).
- Password change requires network access and the old password (`app.js:3047-3062`).
- `warning-system.js` is a duplicate/legacy warning implementation; the active warning path is in `app.js` (`AGENTS.md`).
- `Popis robe` uses a hardcoded company header (VETRO MIANI...) instead of `companyInfo` (`app.js:9353-9357`).
- `FILE_PATH`/`save.json` constants remain in the client but are not used by the backup flow (`app.js:600`).
- The legacy editor's `+ Field` custom-field rows are not persisted by `saveEditorForm` (it saves only name/price/quantity/target/priority/shopCategory); notes are edited on the product page (`app.js:5311-5318`, `5405-5443`, `3141-3146`).
- `executeConfirm` writes IndexedDB directly and sets status `synced` instead of calling `saveStateDebounced`, so the cloud copy of a confirmed/new document can lag until the next normal save (`app.js:6822`, `6851`).
- The legacy `initialCloudSync()` still offers overwrite/load/merge conflict choices, but it runs only when no backup was loaded, so the normal boot path never reaches it (`app.js:5846-5871`, `9653-9657`).

## 11. Documentation map

- `AGENTS.md` — orientation and safe-edit map for agents.
- `docs/01_CORE_FEATURES.md` — feature overview.
- `docs/02_DYNAMIC_LINKING.md` — independent folders, component links, warnings.
- `docs/03_DATA_SYNC.md` — intended persistence/sync model; verify against code, this file is canonical.
- `docs/04_SETTINGS_AUTH.md` — settings, auth, deployment notes.
- `docs/05_UI_INTERACTIONS.md` — screen-level workflows.
- `docs/APPLICATION_REFERENCE.md` — this canonical reference.
- `docs/changes.md` — delivery/change log.

## 12. Current version

- App version: `V1.02` (`app.js:2`).
- Script cache-buster: `20261205b` (`index.html:17`).
- Service worker cache: `app-cache-v35` (`service-worker.js:2`).

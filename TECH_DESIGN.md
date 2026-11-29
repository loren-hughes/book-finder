# Technical Design Document (TDD): Book Finder

**Status:** Live (`library` v35, `main` @ `ef5a263`)  
**Stack:** Static HTML/CSS/JS Frontend + Supabase Edge Functions (Deno/TypeScript) + Supabase Postgres  

---

## 1. System Architecture

Book Finder uses a **static frontend + serverless Edge Function backend** split. The frontend is a single self-contained [`index.html`](index.html) file (hostable on Ample Computer, GitHub Pages, Cloudflare Pages, or Netlify), while all authenticated, scraped, AI, and database operations run inside 9 Supabase Edge Functions.

```mermaid
flowchart LR
    U["Browser / iOS Home Screen\n(index.html)"] -->|x-app-key| GW["Supabase Edge Functions\n(Deno Runtime, verify_jwt=false)"]
    U -->|Cover & Desc fallback| OL["OpenLibrary / OverDrive Covers"]

    subgraph EdgeFunctions["Supabase Edge Functions"]
        S["search"]
        L["library"]
        LB["libby"]
        A["ask"]
        SC["scan"]
        R["recs"]
        P["prices"]
        G["goodreads"]
        SP["spotify"]
    end

    GW --> EdgeFunctions
    EdgeFunctions -->|Service Role| DB[("Supabase Postgres\nsaved_items, source_results, hold_log")]

    S --> OD["OverDrive Thunder API"]
    S --> BC["Multnomah BiblioCommons"]
    S --> SPAPI["Spotify Web API"]
    S --> OLAPI["OpenLibrary API"]

    L -->|Form Login + Gateway v2| BC
    L -->|Wait days| OD

    LB -->|Chip Pair & Tag Sync| LSV["Libby Sentry & Vandal APIs"]
    LB -->|Bulk Media & Availability| OD

    A & SC --> GEM["Google Gemini Interactions API"]
    R --> OLAPI & OD & BC
    P --> ABE["AbeBooks / Amazon / eBay API"]
    G --> GRSS["Goodreads RSS"]
    SP -->|OAuth 2.0| SPAPI
```

---

## 2. Frontend Design ([`index.html`](index.html))

- **Zero-build single file:** Vanilla ES5-compatible JS + CSS custom properties (`light`, `dark`, and `prefers-color-scheme` auto mode), zero external npm/bundler dependencies.
- **Appearance Controls (`Aa` menu):** Top-bar menu toggling **Auto (System)**, **Light**, and **Dark** themes (`bf_theme` applied synchronously before first paint to prevent flash of unstyled theme) and scaling `rem`-based typography across 5 steps (`Small` to `XXL`, `bf_fs` root font-size scaling while keeping text inputs `≥16px` to prevent iOS Safari focus auto-zoom).
- **Auto-Erase Search on Re-Focus:** Tracks submitted query state on both the main search input (`#q`) and Ask Book Assistant (`#askq`); clicking or tapping back into either input after conducting a search automatically clears the previous query while leaving unsubmitted drafts intact.
- **Views (`setView`):** Five client-side views toggled via `#view` dropdown and URL hash (`#main`, `#later`, `#tags`, `#wtr`, `#read`):
  1. `v-main`: Search bar + Screenshot Scanner (`📷`, paste, drag-drop), Ask Book Assistant, Recommendations, and My Library.
  2. `v-later`: Multnomah *For Later* shelf with text + *Available now* filters and inline *Formats* expansion.
  3. `v-tags`: **Libby Tags** view with one-time 8-digit setup code pairing (*Menu → Copy To Another Device*), custom and smart tags (`🔔 Notify Me`, `🧾 Borrowed`, `🍰 Sampled`), search/sort + *Available now only* filters, inline full library/used *Formats* expansion, custom tag create/rename/edit/delete, and book removal from tags.
  4. `v-wtr`: Want to Read list with sort (`added`, `title`, `author`) and inline *Check* expansion.
  5. `v-read`: Read list with search filter and `×` remove.
- **Cross-View Inline Libby Tagging:** Book cards across Search, Recommendations, Ask Assistant, For Later, Want to Read, and Screenshot Scanner render inline Libby tag badges and a one-tap `🏷️` tag picker to add/remove tags on any book.
- **Client-side Caching (`localStorage`):**
  - `bf_key`: Access key.
  - `bf_theme` (`auto` | `light` | `dark`) & `bf_fs` (5-step font scale `Small`–`XXL`): Persisted appearance preferences.
  - `bf_pickup`: Preferred pickup branch code (auto-inferred from existing holds if unset; defaults to `GRG`).
  - `bf_lib` (10 min TTL), `bf_later` (10 min TTL), `bf_gr` / `bf_cr` / `bf_wtr` (30 min TTL), `bf_recs` (6 hr TTL), Libby tags client cache, `bf_sp_saved`, `bf_excl_co`.
- **Sequential Library Sync on Boot:** `boot()` awaits `libLoad(false)` before triggering `laterLoad(false)` and guards `laterLoad` with `laterBusy` so cold starts do not trigger concurrent BiblioCommons logins.

---

## 3. Data Model ([`supabase/schema.sql`](supabase/schema.sql))

Row Level Security (RLS) is enabled on all tables with no public policies; Edge Functions read/write using `SUPABASE_SERVICE_ROLE_KEY`.

| Table | Primary Key / Unique | Purpose |
| --- | --- | --- |
| `public.saved_items` | `id` (uuid PK), `query_norm` (unique) | Persists searched queries (`query`, `status`, `best` jsonb, timestamps). |
| `public.source_results` | `(query_norm, source)` composite PK | General-purpose JSONB cache & state store: search caches (`en2:<q>`), price caches (`p:<title author>`), recommendation caches (`recs:...`), Goodreads shelves (`goodreads` + shelf name), Spotify OAuth (`spotify_oauth` / `spotify_oauth_state`), and Libby linked device credentials (`libby_oauth`) + 5-minute tag index cache (`libby_tags_cache`). |
| `public.hold_log` | `id` (bigint identity PK) | Audit trail for BiblioCommons `placehold`, `cancelhold`, and `suspendhold` requests/responses (with `accountId` redacted). |

---

## 4. Edge Functions & API Contracts

All 9 functions in [`supabase/config.toml`](supabase/config.toml) set `verify_jwt = false` and enforce shared-key authentication via `x-app-key` header (or `?k=` query param / JSON body `k`) against comma-separated `APP_ACCESS_KEY`.

### 4.1 `search` ([`supabase/functions/search/index.ts`](supabase/functions/search/index.ts))
- **Query (`?q=...`):** Checks `libby`, `spotify`, `mcl_BK`, `mcl_AB` in parallel (15 min cache in `source_results`).
- **Typo Recovery:** If no strong match and `exact` is unset, runs `thunderFuzz(q)`, `resolve(q)` (OpenLibrary titles), and `resolveAuthor(q)` (OpenLibrary authors with Levenshtein distance) in parallel and retries `gather()`.
- **Grouping & Ranking:** Merges formats by `norm(title)|surname(author)`, demotes companion/study guides, excludes Goodreads `read` items (unless `includeRead=1`), attaches OpenLibrary cover/year metadata, and falls back to `usedLinks()` if not borrowable.
- **Saved Searches:** Supports `?saved=1`, `?action=update`, and `?action=delete` on `saved_items`.

### 4.2 `library` ([`supabase/functions/library/index.ts`](supabase/functions/library/index.ts))
Maintains an in-memory cookie/token `Session` per request: logs into `multcolib.bibliocommons.com/user/login` (CSRF token + form POST), loads `/v2/holds` or `/v2/checkedout` to extract `data-iso-key` state (`authToken`, `sessionId`, `accountId` via `entities.accounts[0].id`), and calls `gateway.bibliocommons.com/v2` with `locale=en-US`.

```mermaid
sequenceDiagram
    participant C as Client (index.html)
    participant F as Edge Function (library)
    participant BC as BiblioCommons Web/GW
    participant OD as OverDrive Thunder

    C->>F: GET ?action=account&pages=4 (x-app-key)
    F->>BC: GET /user/login -> POST /user/login
    F->>BC: GET /v2/checkedout & /v2/holds
    F->>OD: GET /media?query=... (digital hold waitDays)
    F-->>C: { checkedOut, holds }
```

| `action` | Method / Upstream | Notes |
| --- | --- | --- |
| `account` | Scrape `/v2/checkedout` & `/v2/holds` (up to 4 pages) + OverDrive wait lookup | Returns normalized checkouts (`checkoutId`, `actions`, `kind`) and holds (`waitDays`, `actions`, `pickupBy`). |
| `placehold` | `POST /libraries/multcolib/holds` | Requires `confirm=1`, `id` (`S\d+C\d+`), and `pickup` branch code (`materialType: "PHYSICAL"`, `expiryDate: null`). Logs to `hold_log`. |
| `cancelhold` | `DELETE /libraries/multcolib/holds` | Requires `confirm=1`, `id`, `holdsId`. Logs to `hold_log`. |
| `suspendhold` | `PATCH /libraries/multcolib/holds` | Requires `confirm=1`, `id`, `holdsId`, `suspend=1\|0`, `days` (1–365). Logs to `hold_log`. |
| `renew` | `PATCH /libraries/multcolib/checkouts` | Requires `confirm=1`, `checkoutId`. |
| `checkin` | `DELETE /libraries/multcolib/checkouts/{checkoutId}` | Requires `confirm=1`, `id`, `checkoutId`. Used for early digital return (`checkIn` action). |
| `forlater` | `POST /libraries/multcolib/shelves/` | Adds `metadataIds: [id]` to `for_later` (resolves `id` from catalog search if only `q` is given). |
| `forlater_list` | `GET /libraries/multcolib/shelves/for_later` | Paginates `limit=50` up to 10 pages (500 items), returning availability & copy/hold counts. |
| `forlater_remove` | `DELETE /libraries/multcolib/shelves/for_later` | Removes by `metadataIds` / `shelfItemIds`. |

### 4.3 `ask` & `scan` ([`ask/index.ts`](supabase/functions/ask/index.ts), [`scan/index.ts`](supabase/functions/scan/index.ts))
- Both call Google Gemini Interactions API (`v1beta/interactions`) with structured JSON output and automatic model fallback (`gemini-3.5-flash-lite` → `3.8-flash` → `3.7-flash` → `3.6-flash`) on `429`/`503`/`404`/timeout.
- `scan` accepts up to 6 base64 images (JPEG/PNG/WebP/GIF, ≤5 MB each) from client-side canvas downscaling (`max 1400px`, JPEG 0.82) or iOS Shortcut redirect (`redirect=1`).
- `ask` filters out `exclude` + Goodreads `read`, then checks Libby and Multnomah print availability in parallel.

### 4.4 `recs`, `prices`, `goodreads`, `spotify`
- **`recs` ([`recs/index.ts`](supabase/functions/recs/index.ts)):** Extracts subjects & authors from weighted seeds via OpenLibrary, filters out children's/generic subjects and excluded books, caches 6h in `source_results`, and checks Libby + Multnomah print.
- **`prices` ([`prices/index.ts`](supabase/functions/prices/index.ts)):** Queries Amazon (HTML + CAPTCHA detection), AbeBooks (HTML), and eBay Browse API (OAuth client credentials) in parallel; caches 6h in `source_results`.
- **`goodreads` ([`goodreads/index.ts`](supabase/functions/goodreads/index.ts)):** `GET` reads/refreshes RSS (`read`, `currently-reading`, `to-read`, `did-not-finish`, 30 min TTL); `POST` handles CSV imports and `mark_read`, `unmark_read`, `add_wtr`, `remove_wtr` mutations.
- **`spotify` ([`spotify/index.ts`](supabase/functions/spotify/index.ts)):** Implements Spotify OAuth 2.0 Authorization Code flow with single-use state nonce (`spotify_oauth_state`, 10 min TTL) and token refresh (`spotify_oauth`), plus `check` (`me/library/contains`) and `save` (`PUT me/library`, supporting both `audiobook` and `show` URIs).

### 4.5 `libby` ([`supabase/functions/libby/index.ts`](supabase/functions/libby/index.ts))
Integrates with Libby's device identity and tag sync APIs plus OverDrive Thunder to expose full read/write tag management:
- **Device Pairing (`sentry.libbyapp.com`):** Supports one-time 8-digit setup code pairing (`pair_start` / `pair_poll` via Libby *Menu → Copy To Another Device*, plus `link_code` fallback and optional `LIBBY_IDENTITY_TOKEN` secret), persisting linked bearer credentials in `source_results` (`libby_oauth`).
- **Tag Sync & Mutations (`vandal.libbyapp.com`):** Reads all custom tags and Libby smart tags (`🔔 Notify Me`, `🧾 Borrowed`, `🍰 Sampled`), and executes mutations to create tags, rename/edit custom tags, delete custom tags, and add/remove books on tags.
- **Metadata & Availability Hydration (`OverDrive Thunder`):** Resolves tagged OverDrive title IDs in batches via `media/bulk` and `show=all` queries to attach covers, formats, copy/hold counts, wait estimates, and live borrow status. Caches the hydrated tag index for 5 minutes in `source_results` (`libby_tags_cache`) and invalidates/updates on write actions.

---

## 5. Security, Reliability & Known Constraints

- **Credential Isolation:** Library PIN/card, Gemini, Spotify, eBay, Goodreads RSS, and optional `LIBBY_IDENTITY_TOKEN` secrets live in Supabase Edge Function secrets, while linked OAuth/Libby chip credentials (`spotify_oauth`, `libby_oauth`) stay in RLS-protected `source_results`. `hold_log` redacts `accountId`.
- **Single-Host Coupling:** BiblioCommons HTML/state (`data-iso-key`), OverDrive Thunder (`x-client-id=dewey`), and Libby Sentry/Vandal (`sentry.libbyapp.com`, `vandal.libbyapp.com`) are third-party integrations; upstream markup or API changes can affect scraping/parsing.
- **Static Hosting:** Because the frontend is static (`index.html`), it can be hosted on any static provider (Ample, GitHub Pages, Cloudflare Pages, Netlify) as long as `APP_URL` in Supabase matches the active frontend origin.
- **Known UX Tradeoff:** Destructive hold/checkout actions (`Cancel`, `Return`) execute in one tap without confirmation dialogs to optimize mobile speed.

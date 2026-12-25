# Technical Design Document (TDD): Book Finder

**Status:** Live (`library` v35, `main` @ `ef5a263`)  
**Stack:** Static HTML/CSS/JS Frontend + Supabase Edge Functions (Deno/TypeScript) + Supabase Postgres  

---

## 1. System Architecture

Book Finder uses a **static frontend + serverless Edge Function backend** split. The frontend is a single self-contained [`index.html`](index.html) file (hostable on Ample Computer, GitHub Pages, Cloudflare Pages, or Netlify), while all authenticated, scraped, AI, and database operations run inside 8 Supabase Edge Functions.

```mermaid
flowchart LR
    U["Browser / iOS Home Screen\n(index.html)"] -->|x-app-key| GW["Supabase Edge Functions\n(Deno Runtime, verify_jwt=false)"]
    U -->|Cover & Desc fallback| OL["OpenLibrary / OverDrive Covers"]

    subgraph EdgeFunctions["Supabase Edge Functions"]
        S["search"]
        L["library"]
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
- **Views (`setView`):** Four client-side views toggled via `#view` dropdown and URL hash (`#main`, `#later`, `#wtr`, `#read`):
  1. `v-main`: Search bar + Screenshot Scanner (`📷`, paste, drag-drop), Ask Book Assistant, Recommendations, and My Library.
  2. `v-later`: Multnomah *For Later* shelf with text + *Available now* filters and inline *Formats* expansion.
  3. `v-wtr`: Want to Read list with sort (`added`, `title`, `author`) and inline *Check* expansion.
  4. `v-read`: Read list with search filter and `×` remove.
- **Client-side Caching (`localStorage`):**
  - `bf_key`: Access key.
  - `bf_theme` (`auto` | `light` | `dark`) & `bf_fs` (5-step font scale `Small`–`XXL`): Persisted appearance preferences.
  - `bf_pickup`: Preferred pickup branch code (auto-inferred from existing holds if unset; defaults to `GRG`).
  - `bf_lib` (10 min TTL), `bf_later` (10 min TTL), `bf_gr` / `bf_cr` / `bf_wtr` (30 min TTL), `bf_recs` (6 hr TTL), `bf_sp_saved`, `bf_excl_co`.
- **Sequential Library Sync on Boot:** `boot()` awaits `libLoad(false)` before triggering `laterLoad(false)` and guards `laterLoad` with `laterBusy` so cold starts do not trigger concurrent BiblioCommons logins.

---

## 3. Data Model ([`supabase/schema.sql`](supabase/schema.sql))

Row Level Security (RLS) is enabled on all tables with no public policies; Edge Functions read/write using `SUPABASE_SERVICE_ROLE_KEY`.

| Table | Primary Key / Unique | Purpose |
| --- | --- | --- |
| `public.saved_items` | `id` (uuid PK), `query_norm` (unique) | Persists searched queries (`query`, `status`, `best` jsonb, timestamps). |
| `public.source_results` | `(query_norm, source)` composite PK | General-purpose JSONB cache & state store: search caches (`en2:<q>`), price caches (`p:<title author>`), recommendation caches (`recs:...`), Goodreads shelves (`goodreads` + shelf name), and Spotify OAuth (`spotify_oauth` / `spotify_oauth_state`). |
| `public.hold_log` | `id` (bigint identity PK) | Audit trail for BiblioCommons `placehold`, `cancelhold`, and `suspendhold` requests/responses (with `accountId` redacted). |

---

## 4. Edge Functions & API Contracts

All 8 functions in [`supabase/config.toml`](supabase/config.toml) set `verify_jwt = false` and enforce shared-key authentication via `x-app-key` header (or `?k=` query param / JSON body `k`) against comma-separated `APP_ACCESS_KEY`.

### 4.1 `search` ([`supabase/functions/search/index.ts`](supabase/functions/search/index.ts))
- **Query (`?q=...`):** Checks `libby`, `spotify`, `mcl_BK`, `mcl_AB`, `apple`, `gr_search`, and `ol_search` (OpenLibrary print catalog for used/out-of-print editions not owned by Multnomah) in parallel (15 min cache under `en4:<q>` in `source_results`), preserving full up-to-4,000-character descriptions and extracting BiblioCommons `entities.bibs[].briefInfo` covers, descriptions, years, ISBNs, and subject headings.
- **Typo Recovery:** If no strong match across library or OpenLibrary results and `exact` is unset, runs `thunderFuzz(q)`, `resolve(q)` (OpenLibrary titles), and `resolveAuthor(q)` (OpenLibrary authors with Levenshtein distance) in parallel and retries `gather()`, skipping no-op self-corrections (`norm(to) === norm(q)`).
- **Grouping, Noise Filtering & Ranking:** Drops unrelated full-text library matches that lack query anchor tokens in title, subtitle, author, series, or subject headings; merges formats by `norm(title)|surname(author)`; enriches ISBN-backed works with Syndetics `SUMMARY.XML` subtitles and publisher descriptions; scores relevance (`< 4` direct vs. `>= 4` related), excludes Goodreads `read` items (unless `includeRead=1`), and falls back to `usedLinks()` if not borrowable.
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
| `history` | Scrape `/v2/recently_returned` + `GET /libraries/multcolib/shelves/completed` | Returns previously borrowed/completed items (`Borrowed before` badge on Search and *For Later* rows, cached 30 min in `bf_hist`). |

### 4.3 `ask` & `scan` ([`ask/index.ts`](supabase/functions/ask/index.ts), [`scan/index.ts`](supabase/functions/scan/index.ts))
- Both call Google Gemini Interactions API (`v1/interactions`, `Api-Revision: 2026-05-20`) with `thinking_level: "low"`, structured JSON output (`response_format: { type: "text", mime_type: "application/json", schema }`), and automatic model fallback (`gemini-4-hydrogen` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-4-neon` → `gemini-3.6-flash` → `gemini-3.8-flash`) on demand spikes or timeouts.
- `scan` accepts up to 6 base64 images (JPEG/PNG/WebP/GIF, ≤5 MB each) from client-side canvas downscaling (`max 1400px`, JPEG 0.82) or iOS Shortcut redirect (`redirect=1`).
- `ask` grounds Gemini with real catalog candidates, filters out `exclude` + Goodreads `read`, strictly verifies every Gemini recommendation against Libby, Multnomah BiblioCommons, Apple Books, and OpenLibrary (discarding unverified/hallucinated titles), and enriches verified items with real cover art and publisher descriptions (including BiblioCommons `briefInfo` and Syndetics `SUMMARY.XML`).

### 4.4 `recs`, `prices`, `goodreads`, `spotify`
- **`recs` ([`recs/index.ts`](supabase/functions/recs/index.ts)):** Extracts subjects & authors from weighted seeds via OpenLibrary, filters out children's/generic subjects and excluded books, caches 6h in `source_results`, and checks Libby + Multnomah print.
- **`prices` ([`prices/index.ts`](supabase/functions/prices/index.ts)):** Queries Amazon (HTML + CAPTCHA detection), AbeBooks (HTML), and eBay Browse API (OAuth client credentials) in parallel; caches 6h in `source_results`.
- **`goodreads` ([`goodreads/index.ts`](supabase/functions/goodreads/index.ts)):** `GET` reads/refreshes RSS (`read`, `currently-reading`, `to-read`, `did-not-finish`, 30 min TTL); `POST` handles CSV imports and `mark_read`, `unmark_read`, `add_wtr`, `remove_wtr` mutations.
- **`spotify` ([`spotify/index.ts`](supabase/functions/spotify/index.ts)):** Implements Spotify OAuth 2.0 Authorization Code flow with single-use state nonce (`spotify_oauth_state`, 10 min TTL) and token refresh (`spotify_oauth`), plus `check` (`me/library/contains`) and `save` (`PUT me/library`, supporting both `audiobook` and `show` URIs).

---

## 5. Security, Reliability & Known Constraints

- **Credential Isolation:** Library PIN/card, Gemini, Spotify, eBay, and Goodreads RSS secrets live in Supabase Edge Function secrets, while linked OAuth tokens (`spotify_oauth`) stay in RLS-protected `source_results`. `hold_log` redacts `accountId`.
- **Single-Host Coupling:** BiblioCommons HTML/state (`data-iso-key`) and OverDrive Thunder (`x-client-id=dewey`) are third-party integrations; upstream markup or API changes can affect scraping/parsing.
- **Static Hosting:** Because the frontend is static (`index.html`), it can be hosted on any static provider (Ample, GitHub Pages, Cloudflare Pages, Netlify) as long as `APP_URL` in Supabase matches the active frontend origin.
- **Known UX Tradeoff:** Destructive hold/checkout actions (`Cancel`, `Return`) execute in one tap without confirmation dialogs to optimize mobile speed.

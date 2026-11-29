# Product Requirements Document (PRD): Book Finder

**Status:** Live (v1)  
**Target Library:** Multnomah County Library (`multcolib` — BiblioCommons + OverDrive/Libby)  
**Repository:** `loren-hughes/book-finder`  

---

## 1. Problem & Vision

Finding and borrowing a book today requires checking multiple disconnected apps and websites—Libby for ebooks/audiobooks, the library catalog for print/CDs, Spotify for included audiobooks, Goodreads for reading history, and used-book marketplaces when nothing is borrowable.

**Book Finder** is a **library-first** personal book discovery, availability, and hold-management web app. It checks borrowable library formats first, manages holds and checkouts directly from one mobile-friendly interface, and surfaces used/purchase options only when a book cannot be borrowed immediately.

---

## 2. Target User & Goals

- **Primary User:** An avid reader with a Multnomah County Library card (and optionally Goodreads & Spotify accounts) using Book Finder on mobile (iOS Home Screen web app) and desktop.
- **Core Goals:**
  1. **Single-search clarity:** Answer *"Can I borrow this right now, and in what format?"* in one search.
  2. **Frictionless hold & checkout management:** Place, suspend/resume, and cancel holds, renew checkouts, and return ebooks early without navigating the full library website.
  3. **Shelf, tag & list integration:** Turn *For Later*, Libby tags, *Want to Read*, screenshots, and plain-English prompts into actionable borrow/hold decisions.
  4. **Zero-clutter buying fallback:** Show live used prices and purchase links only when no format is immediately borrowable.

---

## 3. Functional Requirements

### 3.1 Authentication & Access Control
- **FR-1 (Access Gate):** On first load, prompt the user for an access key (`APP_ACCESS_KEY`) and store it in `localStorage` (`bf_key`). Validate against the backend before unlocking the app; clear and re-prompt on `401`.
- **FR-2 (Library Credentials):** Store library card number and PIN (`LIBRARY_CARD_NUMBER`, `LIBRARY_PIN`) exclusively in server-side secrets—never in the browser.

### 3.2 Unified Library-First Search (`Search & Library` view)
- **FR-3 (Multi-Source Search):** Search by title, author, or ISBN across:
  - OverDrive / Libby (Ebook, Audiobook, Magazine)
  - Multnomah County Library BiblioCommons (`BK` print, `AB` audiobook)
  - Spotify Audiobooks (when configured)
- **FR-4 (Typo Tolerance):** Automatically recover from title or author typos via fuzzy OverDrive matching and OpenLibrary title/author resolution, while offering a *"Search exactly what I typed"* escape hatch.
- **FR-5 (Noise Filtering):** Exclude non-English editions and already-read books (from Goodreads `read` list), with a *"Show anyway"* option when read books are hidden.
- **FR-6 (Library-First Ranking & Badges):** Group results by work and format (`Print`, `Ebook`, `Audiobook`, `Magazine`, `Video`) ranked by `Borrow now` → `Hold` → `Spotify` → `Not owned`, displaying wait days, hold counts, and inline status marks (`Read ★`, `On hold #N`, `Ready for pickup`, `In transit`, `Checked out`).
- **FR-7 (Used & Purchase Fallback):** When no format is borrowable (`borrow_now`), display live used prices (AbeBooks, eBay, Amazon) and quick links (Kindle, Powell's, ThriftBooks, Better World Books, Biblio).
- **FR-8 (In-Card Actions):** Allow users to expand full descriptions (`ⓘ Info`), toggle **Want to Read** (`🔖 Save`), mark **Read** (`✓ Read`), save to Multnomah **For Later**, view/edit **Libby Tags** (`🏷️`), **Place hold** (print), or **+ Save** to Spotify.

### 3.3 Screenshot Scanner & AI Book Assistant
- **FR-9 (Screenshot Scanner):** Support uploading, pasting (`Cmd+V`), or drag-and-dropping up to 6 screenshots to extract book titles & authors via Gemini Vision and check availability for each detected book.
- **FR-10 (AI Book Assistant):** Accept plain-English requests (e.g., *"mixed media mosaic tile making"*) and return 8–10 real published English books ranked by live Libby + Multnomah print availability, excluding already-read/held/checked-out books.

### 3.4 Personalized Recommendations
- **FR-11 (Taste-Based Recommendations):** Generate recommendations seeded from 4–5★ Goodreads books, active holds, saved searches, and (optionally) checkouts, with an **Exclude checkouts** toggle to prevent children's books from skewing picks.
- **FR-12 (Live Availability Check):** Check every recommended book against Libby and Multnomah print, showing direct borrow/hold badges and links.

### 3.5 My Library (Holds & Checkouts)
- **FR-13 (Account Sync):** Sync active holds (grouped into *Ready for pickup*, *In transit*, and *On hold*) and checkouts, including an optional toggle for magazine issues.
- **FR-14 (Format & Wait Clarity):** Label holds and checkouts consistently as `Book`, `Ebook`, or `Audiobook`, and show estimated hold wait times (`~X days` / `~X wks`) and pickup deadlines.
- **FR-15 (Hold Management):** Support **Place hold** (with a persisted **Pickup branch** selector), **Suspend** (with configurable day count) / **Resume**, and **Cancel** for both print and digital holds.
- **FR-16 (Checkout Management):** Support **Renew** on checked-out items and early **Return** (`checkIn`) on digital checkouts.
- **FR-17 (Fast One-Tap Actions):** Execute hold/checkout/list action buttons immediately without extra `confirm()` pop-up dialogs (except **Suspend**, which prompts for number of days).

### 3.6 Library & Reading Lists
- **FR-18 (For Later — Library):** Sync the user's full Multnomah *For Later* shelf (paginated beyond 50 items) with live availability badges (`Available` / `Hold`) and copy/hold counts, filtering by text or *Available now only*, one-tap **Place hold** (for physical items), **Formats** lookup, **ⓘ** descriptions, and **×** remove.
- **FR-19 (Want to Read):** Sync Goodreads `to-read` (plus in-app additions), support sorting/filtering, inline availability checks (`Check`), `✓` mark as read, and `×` remove.
- **FR-20 (Read List):** Display Goodreads `read` + in-app marked-read books with ratings/dates, search filter, and `×` remove.

### 3.7 Libby Tags Integration
- **FR-21 (Device Pairing):** Link the user's Libby account via a one-time 8-digit device setup code flow (*Libby Menu → Copy To Another Device*, with `link_code` fallback and optional `LIBBY_IDENTITY_TOKEN` secret), storing credentials server-side.
- **FR-22 (Libby Tags View):** Provide a dedicated **Libby Tags** view (`#tags`) displaying all custom tags and smart tags (`🔔 Notify Me`, `🧾 Borrowed`, `🍰 Sampled`), with search/sort controls, an *Available now only* toggle, and inline **Formats** lookup (full library + used-book pricing).
- **FR-23 (Tag & Book Management):** Allow creating new custom tags, renaming/editing custom tags, deleting custom tags, and removing individual books from tags directly within the **Libby Tags** view.
- **FR-24 (Inline Tag Badges & Picker):** Display existing Libby tag badges and a one-tap `🏷️` tag picker on book cards across Search, Recommendations, Ask Book Assistant, For Later, Want to Read, and Screenshot Scanner so users can view, add, or remove tags on any book in context.

### 3.8 Appearance & Input Ergonomics
- **FR-25 (Appearance Controls):** Provide a top-bar `Aa` appearance menu allowing users to choose **Auto (System)**, **Light**, or **Dark** mode (`bf_theme` in `localStorage`) and scale typography across 5 steps (`Small` to `XXL`, `bf_fs` in `localStorage`) without flash of unstyled theme on load or iOS Safari input auto-zoom.
- **FR-26 (Auto-Erase Search on Re-Focus):** Automatically clear the input field when the user clicks or taps back into the main search bar (`#q`) or Ask Book Assistant (`#askq`) after submitting a search, while preserving unsubmitted draft text.

---

## 4. Non-Functional Requirements

- **NFR-1 (Mobile-First UX & Accessibility):** Single-column responsive layout (`max-width: 560px`), iOS safe-area padding, configurable **Auto / Light / Dark** themes (`bf_theme`), 5-step `rem`-based text scaling (`bf_fs`, keeping form inputs `≥16px` to prevent iOS focus zoom), and wrapped action buttons for narrow screens.
- **NFR-2 (Perceived Speed):** Cache `library` (10 min), `forlater_list` (10 min), `recs` (6 hr), and `goodreads` shelves (30 min) in `localStorage` for instant render on open; cache external API results and the 5-minute Libby tag index (`libby_tags_cache`) in Postgres (`source_results`).
- **NFR-3 (BiblioCommons Session Safety):** Serialize cold-start `account` and `forlater_list` syncs in the browser to avoid concurrent BiblioCommons logins and card-lockout risk.
- **NFR-4 (Privacy & Forkability):** Keep all credentials and linked OAuth/device tokens in Supabase secrets or RLS-protected server tables, and ignore personal exports (`goodreads_library_export.csv`, `Book Finder Handoff.md`) in `.gitignore`.

---

## 5. Out of Scope (Current Version)

- Multi-user accounts or per-user Postgres rows (single-household shared key model).
- Direct digital hold placement on OverDrive/Libby from the *For Later* or search rows (currently links out to OverDrive/BiblioCommons or uses BiblioCommons physical holds).
- Multi-library switching in the UI without editing `multcolib` / `BRANCHES`.

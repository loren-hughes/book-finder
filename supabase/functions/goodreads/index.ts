import { createClient } from "npm:@supabase/supabase-js@2";

const authOk = (k: string | null) => {
  const raw = Deno.env.get("APP_ACCESS_KEY") ?? "";
  const keys = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return !!k && keys.includes(k);
};
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const TTL = 30 * 60 * 1000;
const SHELVES = ["read", "currently-reading", "to-read", "did-not-finish"] as const;
type Shelf = (typeof SHELVES)[number];
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });
const dec = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
const tag = (item: string, name: string) => { const m = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? dec(m[1]) : ""; };

// --- Smart cross-format normalization & matching ---

const cleanIsbn = (raw?: string): string => {
  const s = String(raw ?? "").replace(/^="?|"$/g, "").replace(/[^0-9Xx]/g, "").toUpperCase();
  if (s.length === 13 && (s.startsWith("978") || s.startsWith("979"))) return s;
  if (s.length === 10) {
    // Convert ISBN-10 to ISBN-13 for cross-edition matching
    const core = "978" + s.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
    const check = (10 - (sum % 10)) % 10;
    return core + String(check);
  }
  return "";
};

const norm = (s?: string) =>
  (s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const FORMAT_NOISE = /\s*[\(\[]\s*(?:kindle(?:\s+edition)?|ebook|e-book|epub|audiobook|audio\s+cd|audible(?:\s+audio)?|unabridged|abridged|paperback|hardcover|board\s+book|large\s+print|mass\s+market(?:\s+paperback)?|special\s+edition|deluxe\s+edition|anniversary\s+edition|collector'?s?\s+edition|illustrated(?:\s+edition)?|revised(?:\s+edition)?|expanded(?:\s+edition)?|reprint|international\s+edition|us\s+edition|uk\s+edition|movie\s+tie[- ]in|tv\s+tie[- ]in|[^)\]]*#\d+[^)\]]*)\s*[\)\]]\s*$/gi;

const stripTitleNoise = (raw?: string): string => {
  let t = String(raw ?? "").trim();
  for (let i = 0; i < 4; i++) {
    const next = t.replace(FORMAT_NOISE, "").trim();
    if (next === t) break;
    t = next;
  }
  return t;
};

const PART_SUBTITLE_RE = /\b(?:vol(?:ume)?|book|bk|part|pt|issue|no|number|ch(?:apter)?|tome|omnibus|box\s*set)\b|^\s*(?:#?\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\s*$/i;

const tkey = (s?: string) => norm(stripTitleNoise(s)).replace(/^(the|a|an) /, "");
const tkeyMain = (s?: string) => {
  const clean = stripTitleNoise(s);
  const sepMatch = clean.match(/^(.+?)(?:\s*:\s*|\s+[-—–]\s+)(.+)$/);
  if (sepMatch) {
    const head = sepMatch[1].trim();
    const sub = sepMatch[2].trim();
    if (head && !PART_SUBTITLE_RE.test(sub)) {
      return norm(head).replace(/^(the|a|an) /, "") || tkey(s);
    }
  }
  return tkey(s);
};

const NUM_WORD_MAP: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  ii: "2", iii: "3", iv: "4", vi: "6", vii: "7", viii: "8", ix: "9",
};

const extractTitleNumbers = (normTitle: string): string[] => {
  const nums: string[] = [];
  for (const tok of normTitle.split(" ")) {
    if (/^\d+$/.test(tok)) nums.push(tok);
    else if (NUM_WORD_MAP[tok]) nums.push(NUM_WORD_MAP[tok]);
  }
  return nums;
};

const surname = (a?: string) => {
  if (!a) return "";
  const firstAuthor = String(a).split(/\s*(?:;|\/|\band\b)\s*/i)[0].trim();
  const s = firstAuthor.includes(",") ? firstAuthor.split(",")[0] : firstAuthor.split(/\s+/).pop()!;
  return norm(s);
};

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  if (Math.abs(a.length - b.length) > 4) return 99;
  const dp = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : Math.min(prev, dp[j], dp[j - 1]) + 1;
      prev = tmp;
    }
  }
  return dp[b.length];
};

const tokenOverlap = (a: string, b: string): number => {
  const ta = new Set(a.split(" ").filter((w) => w.length > 1));
  const tb = new Set(b.split(" ").filter((w) => w.length > 1));
  if (ta.size < 2 || tb.size < 2) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit++;
  return hit / Math.max(ta.size, tb.size);
};

type BookRec = {
  id?: string;
  title?: string;
  author?: string;
  additionalAuthors?: string;
  isbn?: string;
  isbn13?: string;
  rating?: number;
  review?: string;
  privateNotes?: string;
  spoiler?: boolean;
  readAt?: string;
  added?: string;
  shelves?: string | string[];
  formats?: string[];
  format?: string;
  readCount?: number;
  series?: string;
  year?: string | number;
  pages?: number;
  avg?: number;
  cover?: string;
  url?: string;
  source?: string;
  sources?: string[];
  grBookId?: string;
};

const parseShelves = (raw?: string | string[]): string[] => {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,;]/);
  const outSet = new Set<string>();
  for (const x of arr) {
    const clean = x.trim().toLowerCase().replace(/\s*\(#\d+\)\s*$/, "");
    if (clean) outSet.add(clean);
  }
  return [...outSet];
};

const normalizeFormat = (raw?: string): string => {
  const s = norm(raw);
  if (!s) return "";
  if (/audio|audible|cd|mp3|narrat/.test(s)) return "audiobook";
  if (/kindle|ebook|digital|epub|nook|kobo|pdf/.test(s)) return "ebook";
  if (/hardcover|hardback|hc/.test(s)) return "hardcover";
  if (/paperback|softcover|trade|mass market|pb/.test(s)) return "paperback";
  if (/print/.test(s)) return "print";
  return s;
};

const isbnSet = (b: BookRec): string[] => {
  const out: string[] = [];
  const i1 = cleanIsbn(b.isbn);
  const i2 = cleanIsbn(b.isbn13);
  if (i1) out.push(i1);
  if (i2 && !out.includes(i2)) out.push(i2);
  return out;
};

const sameBook = (a: BookRec, b: BookRec): boolean => {
  // 1. Exact ISBN-13 match (including ISBN-10 converted to ISBN-13)
  const ia = isbnSet(a);
  const ib = isbnSet(b);
  if (ia.length && ib.length && ia.some((x) => ib.includes(x))) return true;

  // 2. Normalized title + author surname
  const xFull = tkey(a.title), yFull = tkey(b.title);
  const xMain = tkeyMain(a.title), yMain = tkeyMain(b.title);
  if (!xFull || !yFull) return false;

  const s1 = surname(a.author), s2 = surname(b.author);
  const authorOk = !s1 || !s2 || s1 === s2;
  if (!authorOk) return false;

  if (xFull === yFull || xMain === yMain) return true;

  // Never fuzzy-merge titles with conflicting volume/part numbers (e.g. Volume 1 vs Volume 2, 2001 vs 2010)
  const numsA = extractTitleNumbers(xFull);
  const numsB = extractTitleNumbers(yFull);
  if ((numsA.length || numsB.length) && numsA.join(",") !== numsB.join(",")) return false;

  // 3. Fuzzy title fallback (only when both have a matching author surname)
  if (s1 && s2 && s1 === s2) {
    const minLen = Math.min(xMain.length, yMain.length);
    const maxLen = Math.max(xMain.length, yMain.length);
    if (minLen >= 6 && levenshtein(xMain, yMain) <= 2) return true;
    if (maxLen >= 8 && tokenOverlap(xMain, yMain) >= 0.85) return true;
  }
  return false;
};

const pickLaterDate = (a?: string, b?: string): string | undefined => {
  const normDate = (d?: string) => {
    if (!d) return "";
    const s = String(d).trim().replace(/\//g, "-");
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString().slice(0, 10);
  };
  const na = normDate(a), nb = normDate(b);
  if (!na) return b || undefined;
  if (!nb) return a || undefined;
  return nb > na ? nb : na;
};

const pickEarlierDate = (a?: string, b?: string): string | undefined => {
  const normDate = (d?: string) => {
    if (!d) return "";
    const s = String(d).trim().replace(/\//g, "-");
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString().slice(0, 10);
  };
  const na = normDate(a), nb = normDate(b);
  if (!na) return b || undefined;
  if (!nb) return a || undefined;
  return nb < na ? nb : na;
};

const cleanIncoming = (raw: any, defaultSource?: string): BookRec => {
  const title = stripTitleNoise(String(raw?.title ?? "").trim());
  const grBookId = raw?.grBookId ? String(raw.grBookId).trim() : (typeof raw?.id === "string" && /^\d+$/.test(raw.id) ? raw.id : undefined);
  const fmtList = new Set<string>();
  if (Array.isArray(raw?.formats)) for (const f of raw.formats) { const nf = normalizeFormat(f); if (nf) fmtList.add(nf); }
  const nf = normalizeFormat(raw?.format);
  if (nf) fmtList.add(nf);

  const srcList = new Set<string>();
  if (Array.isArray(raw?.sources)) for (const s of raw.sources) if (s) srcList.add(String(s));
  if (raw?.source) srcList.add(String(raw.source));
  if (defaultSource) srcList.add(defaultSource);

  const shelves = parseShelves(raw?.shelves);
  const isbn = cleanIsbn(raw?.isbn) || (raw?.isbn ? String(raw.isbn).replace(/^="?|"$/g, "").trim() : undefined);
  const isbn13 = cleanIsbn(raw?.isbn13) || undefined;

  return {
    id: raw?.id ? String(raw.id) : (grBookId || `app_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    grBookId,
    title,
    author: String(raw?.author ?? "").trim() || undefined,
    additionalAuthors: raw?.additionalAuthors ? String(raw.additionalAuthors).trim() : undefined,
    isbn: isbn || undefined,
    isbn13: isbn13 || undefined,
    rating: Number(raw?.rating) || 0,
    review: raw?.review ? String(raw.review).trim() : undefined,
    privateNotes: raw?.privateNotes ? String(raw.privateNotes).trim() : undefined,
    spoiler: raw?.spoiler ? true : undefined,
    readAt: raw?.readAt ? String(raw.readAt).trim().replace(/\//g, "-") : undefined,
    added: raw?.added ? String(raw.added).trim().replace(/\//g, "-") : undefined,
    shelves: shelves.length ? shelves.join(", ") : undefined,
    formats: fmtList.size ? [...fmtList] : undefined,
    readCount: Number(raw?.readCount) || undefined,
    series: raw?.series ? String(raw.series).trim() : undefined,
    year: raw?.year || undefined,
    pages: Number(raw?.pages) || undefined,
    avg: Number(raw?.avg) || undefined,
    cover: raw?.cover ? String(raw.cover).trim() : undefined,
    url: raw?.url ? String(raw.url).trim() : undefined,
    sources: srcList.size ? [...srcList] : undefined,
  };
};

// Non-destructive merge of an incoming book record into an existing one.
const mergeBookRecord = (existing: BookRec, incoming: BookRec): { merged: BookRec; changed: boolean } => {
  const m: BookRec = { ...existing };
  let changed = false;

  const setIfEmpty = <K extends keyof BookRec>(k: K, val: BookRec[K]) => {
    if (val !== undefined && val !== null && val !== "" && (!m[k] || m[k] === "")) {
      m[k] = val;
      changed = true;
    }
  };

  setIfEmpty("grBookId", incoming.grBookId);
  setIfEmpty("author", incoming.author);
  setIfEmpty("additionalAuthors", incoming.additionalAuthors);
  setIfEmpty("isbn", incoming.isbn);
  setIfEmpty("isbn13", incoming.isbn13);
  setIfEmpty("series", incoming.series);
  setIfEmpty("year", incoming.year);
  setIfEmpty("pages", incoming.pages);
  setIfEmpty("avg", incoming.avg);
  setIfEmpty("cover", incoming.cover);
  setIfEmpty("url", incoming.url);

  // Keep non-empty Goodreads numeric ID if existing is synthetic app_ id
  if ((!m.id || m.id.startsWith("app_")) && incoming.grBookId) {
    m.id = incoming.grBookId;
    changed = true;
  }

  // Keep highest rating if existing is 0 (don't overwrite user rating with 0)
  if ((incoming.rating ?? 0) > 0 && !(m.rating ?? 0)) {
    m.rating = incoming.rating;
    changed = true;
  }

  // Keep richest review / private notes (don't wipe existing text with empty string)
  if (incoming.review && (!m.review || incoming.review.length > m.review.length)) {
    m.review = incoming.review;
    changed = true;
  }
  if (incoming.privateNotes && (!m.privateNotes || incoming.privateNotes.length > m.privateNotes.length)) {
    m.privateNotes = incoming.privateNotes;
    changed = true;
  }
  if (incoming.spoiler && !m.spoiler) {
    m.spoiler = true;
    changed = true;
  }

  // Dates: keep latest readAt, earliest added
  const nextReadAt = pickLaterDate(m.readAt, incoming.readAt);
  if (nextReadAt && nextReadAt !== m.readAt) {
    m.readAt = nextReadAt;
    changed = true;
  }
  const nextAdded = pickEarlierDate(m.added, incoming.added);
  if (nextAdded && nextAdded !== m.added) {
    m.added = nextAdded;
    changed = true;
  }

  // Max readCount
  if ((incoming.readCount ?? 0) > (m.readCount ?? 0)) {
    m.readCount = incoming.readCount;
    changed = true;
  }

  // Union shelves
  const shSet = new Set([...parseShelves(m.shelves), ...parseShelves(incoming.shelves)]);
  const nextShelves = shSet.size ? [...shSet].join(", ") : undefined;
  if (nextShelves !== m.shelves) {
    m.shelves = nextShelves;
    changed = true;
  }

  // Union formats (keeps print + epub + audiobook unified on one record!)
  const fSet = new Set<string>([
    ...(Array.isArray(m.formats) ? m.formats : []),
    ...(m.format ? [normalizeFormat(m.format)] : []),
    ...(Array.isArray(incoming.formats) ? incoming.formats : []),
    ...(incoming.format ? [normalizeFormat(incoming.format)] : []),
  ].filter(Boolean));
  if (fSet.size) {
    const prevLen = Array.isArray(m.formats) ? m.formats.length : 0;
    const nextFormats = [...fSet];
    if (nextFormats.length !== prevLen || !m.formats) {
      m.formats = nextFormats;
      changed = true;
    }
    delete m.format;
  }

  // Union sources (e.g. ["goodreads", "storygraph", "app"])
  const srcSet = new Set<string>([
    ...(Array.isArray(m.sources) ? m.sources : []),
    ...(m.source ? [m.source] : []),
    ...(Array.isArray(incoming.sources) ? incoming.sources : []),
    ...(incoming.source ? [incoming.source] : []),
  ].filter(Boolean));
  if (srcSet.size) {
    const prevLen = Array.isArray(m.sources) ? m.sources.length : 0;
    const nextSrc = [...srcSet];
    if (nextSrc.length !== prevLen || !m.sources) {
      m.sources = nextSrc;
      changed = true;
    }
    delete m.source;
  }

  return { merged: m, changed };
};

const mergeShelfList = (existingList: BookRec[], incomingList: BookRec[], defaultSource?: string) => {
  const result = existingList.map((b) => ({ ...b }));
  let added = 0;
  let merged = 0;
  let unchanged = 0;

  for (const raw of incomingList) {
    const inc = cleanIncoming(raw, defaultSource);
    if (!inc.title) continue;
    const idx = result.findIndex((b) => sameBook(b, inc));
    if (idx >= 0) {
      const { merged: m, changed } = mergeBookRecord(result[idx], inc);
      result[idx] = m;
      if (changed) merged++;
      else unchanged++;
    } else {
      result.unshift(inc);
      added++;
    }
  }
  return { items: result, added, merged, unchanged, total: result.length };
};

// --- Goodreads RSS fetch ---

async function fetchShelf(base: string, shelf: string) {
  const items: BookRec[] = [];
  for (let page = 1; page <= 10; page++) {
    const u = new URL(base);
    u.searchParams.set("shelf", shelf);
    u.searchParams.set("per_page", "200");
    u.searchParams.set("page", String(page));
    u.searchParams.set("sort", "date_read");
    const res = await fetch(u.toString(), { headers: { "User-Agent": "Mozilla/5.0 (compatible; BookFinder/1.0)" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`goodreads ${res.status}`);
    const xml = await res.text();
    const parts = xml.split("<item>").slice(1);
    for (const p of parts) {
      const raw = tag(p, "title");
      const series = raw.match(/\(([^)]*#\d+[^)]*)\)\s*$/)?.[1];
      const bookId = tag(p, "book_id");
      items.push({
        id: bookId,
        grBookId: bookId || undefined,
        title: stripTitleNoise(raw),
        series,
        author: tag(p, "author_name"),
        isbn: tag(p, "isbn") || undefined,
        rating: Number(tag(p, "user_rating")) || 0,
        readAt: tag(p, "user_read_at") || undefined,
        added: tag(p, "user_date_created") || undefined,
        shelves: tag(p, "user_shelves") || undefined,
        avg: Number(tag(p, "average_rating")) || undefined,
        pages: Number(tag(p, "num_pages")) || undefined,
        cover: tag(p, "book_medium_image_url") || tag(p, "book_image_url") || undefined,
        url: tag(p, "link") || undefined,
        sources: ["goodreads_rss"],
      });
    }
    if (parts.length < 200) break;
  }
  return items;
}

async function getStored(shelf: string): Promise<BookRec[]> {
  const { data } = await sb.from("source_results").select("data").eq("query_norm", "goodreads").eq("source", shelf).maybeSingle();
  return Array.isArray(data?.data) ? data.data : [];
}

// --- Best-effort Goodreads session-cookie sync-back (no CAPTCHA bypass) ---

type SyncConfig = { cookie?: string; updatedAt?: string; lastStatus?: string; lastMessage?: string };

async function getSyncConfig(): Promise<SyncConfig> {
  const envCookie = Deno.env.get("GOODREADS_COOKIE")?.trim();
  const { data } = await sb.from("source_results").select("data").eq("query_norm", "goodreads_sync").eq("source", "config").maybeSingle();
  const stored = (data?.data ?? {}) as SyncConfig;
  return {
    cookie: stored.cookie || envCookie || undefined,
    updatedAt: stored.updatedAt,
    lastStatus: stored.lastStatus,
    lastMessage: stored.lastMessage,
  };
}

async function updateSyncStatus(status: string, message: string) {
  const cfg = await getSyncConfig();
  await sb.from("source_results").upsert({
    query_norm: "goodreads_sync",
    source: "config",
    data: { ...cfg, lastStatus: status, lastMessage: message },
    fetched_at: new Date().toISOString(),
  });
}

function isCaptchaOrLoginWall(status: number, location: string, html: string): "captcha" | "auth_required" | null {
  if (location.includes("/user/sign_in") || location.includes("ap/signin") || status === 401) return "auth_required";
  if (/captcha|validateCaptcha|Enter the characters you see below|robot check/i.test(html)) return "captcha";
  if (/id="sign_in"|action="\/user\/sign_in"/i.test(html) && !/data-user-id=|headerPersonalNav/i.test(html)) return "auth_required";
  return null;
}

function extractCsrf(html: string): string {
  const m = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/name=["']authenticity_token["'][^>]+value=["']([^"']+)["']/i);
  return m ? m[1] : "";
}

async function verifyGoodreadsSession(cookie: string): Promise<{ ok: boolean; status: string; message: string; csrf?: string }> {
  try {
    const res = await fetch("https://www.goodreads.com/review/list", {
      headers: {
        Cookie: cookie,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
    const loc = res.headers.get("location") ?? "";
    const html = await res.text();
    const block = isCaptchaOrLoginWall(res.status, loc, html);
    if (block === "captcha") {
      return { ok: false, status: "blocked", message: "Goodreads returned a CAPTCHA / robot check. Automated sync-back cannot proceed." };
    }
    if (block === "auth_required" || (res.status >= 300 && res.status < 400 && !loc.includes("/review/list/"))) {
      return { ok: false, status: "auth_required", message: "Goodreads session cookie is expired or invalid. Please update it." };
    }
    if (res.status >= 300 && res.status < 400 && loc.includes("/review/list/")) {
      const r2 = await fetch(loc.startsWith("http") ? loc : `https://www.goodreads.com${loc}`, {
        headers: {
          Cookie: cookie,
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
        signal: AbortSignal.timeout(12000),
      });
      const h2 = await r2.text();
      const b2 = isCaptchaOrLoginWall(r2.status, "", h2);
      if (b2 === "captcha") return { ok: false, status: "blocked", message: "Goodreads returned a CAPTCHA check." };
      if (b2 === "auth_required") return { ok: false, status: "auth_required", message: "Goodreads session cookie is expired or invalid." };
      const csrf = extractCsrf(h2);
      return { ok: true, status: "connected", message: "Goodreads session verified.", csrf };
    }
    if (!res.ok) return { ok: false, status: "error", message: `Goodreads returned HTTP ${res.status}.` };
    const csrf = extractCsrf(html);
    return { ok: true, status: "connected", message: "Goodreads session verified.", csrf };
  } catch (e) {
    return { ok: false, status: "error", message: String((e as Error).message) };
  }
}

async function resolveGoodreadsBookId(cookie: string, book: BookRec): Promise<string | null> {
  if (book.grBookId && /^\d+$/.test(book.grBookId)) return book.grBookId;
  if (book.id && /^\d+$/.test(book.id)) return book.id;
  // Try looking up in stored shelves first
  for (const sh of SHELVES) {
    const list = await getStored(sh);
    const hit = list.find((x) => sameBook(x, book) && ((x.grBookId && /^\d+$/.test(x.grBookId)) || (x.id && /^\d+$/.test(x.id))));
    if (hit) return (hit.grBookId && /^\d+$/.test(hit.grBookId)) ? hit.grBookId : hit.id!;
  }
  // Fallback: Goodreads autocomplete JSON endpoint
  const q = `${book.title ?? ""} ${book.author ?? ""}`.trim();
  if (!q) return null;
  try {
    const u = `https://www.goodreads.com/book/auto_complete?format=json&q=${encodeURIComponent(q)}`;
    const res = await fetch(u, {
      headers: { Cookie: cookie, "User-Agent": "Mozilla/5.0 (compatible; BookFinder/1.0)" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const arr = await res.json();
    if (Array.isArray(arr) && arr.length) {
      const match = arr.find((x: any) => sameBook({ title: x.title, author: x.author?.name }, book)) ?? arr[0];
      if (match?.bookId && /^\d+$/.test(String(match.bookId))) return String(match.bookId);
    }
  } catch {
    // ignore
  }
  return null;
}

async function syncShelfToGoodreads(
  op: "add" | "remove",
  shelfName: "read" | "to-read" | "currently-reading" | "did-not-finish",
  book: BookRec,
): Promise<{ status: string; ok: boolean; message: string; bookId?: string }> {
  const cfg = await getSyncConfig();
  if (!cfg.cookie) {
    return { status: "unconfigured", ok: false, message: "Goodreads sync-back is not configured (no session cookie)." };
  }
  const sess = await verifyGoodreadsSession(cfg.cookie);
  if (!sess.ok || !sess.csrf) {
    await updateSyncStatus(sess.status, sess.message);
    return { status: sess.status, ok: false, message: sess.message };
  }
  const bookId = await resolveGoodreadsBookId(cfg.cookie, book);
  if (!bookId) {
    return { status: "not_found", ok: false, message: `Could not find a Goodreads book ID for "${book.title}".` };
  }

  try {
    const form = new URLSearchParams();
    form.set("book_id", bookId);
    form.set("name", shelfName);
    if (op === "remove") form.set("a", "remove");
    const res = await fetch("https://www.goodreads.com/shelf/add_to_shelf.json", {
      method: "POST",
      headers: {
        Cookie: cfg.cookie,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-CSRF-Token": sess.csrf,
        "X-Requested-With": "XMLHttpRequest",
        Referer: `https://www.goodreads.com/book/show/${bookId}`,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(12000),
    });
    const text = await res.text();
    const block = isCaptchaOrLoginWall(res.status, res.headers.get("location") ?? "", text);
    if (block) {
      const msg = block === "captcha" ? "Goodreads blocked the request with a CAPTCHA." : "Goodreads session expired.";
      await updateSyncStatus(block, msg);
      return { status: block, ok: false, message: msg, bookId };
    }
    if (!res.ok) {
      const msg = `Goodreads returned HTTP ${res.status} updating shelf "${shelfName}".`;
      await updateSyncStatus("error", msg);
      return { status: "error", ok: false, message: msg, bookId };
    }
    const msg = op === "add" ? `Synced to Goodreads "${shelfName}" shelf.` : `Removed from Goodreads "${shelfName}" shelf.`;
    await updateSyncStatus("connected", msg);
    return { status: "synced", ok: true, message: msg, bookId };
  } catch (e) {
    const msg = String((e as Error).message);
    await updateSyncStatus("error", msg);
    return { status: "error", ok: false, message: msg, bookId };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const url = new URL(req.url);
  if (!authOk(req.headers.get("x-app-key") ?? url.searchParams.get("k"))) return out({ error: "unauthorized" }, 401);

  const action = String(url.searchParams.get("action") ?? "");

  if (req.method === "GET" && action === "sync_status") {
    const cfg = await getSyncConfig();
    return out({
      configured: !!cfg.cookie,
      updatedAt: cfg.updatedAt ?? null,
      lastStatus: cfg.lastStatus ?? (cfg.cookie ? "unverified" : "unconfigured"),
      lastMessage: cfg.lastMessage ?? null,
    });
  }

  if (req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const act = String(url.searchParams.get("action") ?? body.action ?? "import");
    const now = new Date().toISOString();

    if (act === "sync_config") {
      const cookie = String(body.cookie ?? "").trim();
      if (!cookie) return out({ error: "cookie required" }, 400);
      const test = await verifyGoodreadsSession(cookie);
      await sb.from("source_results").upsert({
        query_norm: "goodreads_sync",
        source: "config",
        data: { cookie, updatedAt: now, lastStatus: test.status, lastMessage: test.message },
        fetched_at: now,
      });
      return out({ ok: test.ok, configured: true, status: test.status, message: test.message });
    }

    if (act === "sync_test") {
      const cfg = await getSyncConfig();
      if (!cfg.cookie) return out({ ok: false, configured: false, status: "unconfigured", message: "No Goodreads session cookie configured." });
      const test = await verifyGoodreadsSession(cfg.cookie);
      await updateSyncStatus(test.status, test.message);
      return out({ ok: test.ok, configured: true, status: test.status, message: test.message });
    }

    if (act === "sync_clear") {
      await sb.from("source_results").delete().eq("query_norm", "goodreads_sync").eq("source", "config");
      return out({ ok: true, configured: false, status: "unconfigured" });
    }

    if (act === "mark_read") {
      const title = String(body.title ?? "").trim();
      const author = String(body.author ?? "").trim();
      if (!title) return out({ error: "title required" }, 400);
      const incoming = cleanIncoming({
        title,
        author,
        rating: body.rating,
        review: body.review,
        privateNotes: body.privateNotes,
        isbn: body.isbn,
        isbn13: body.isbn13,
        format: body.format,
        shelves: body.shelves,
        readAt: body.readAt || now.slice(0, 10),
        grBookId: body.grBookId,
      }, "app");

      const readList = await getStored("read");
      const { items: nextRead } = mergeShelfList(readList, [incoming], "app");
      await sb.from("source_results").upsert({ query_norm: "goodreads", source: "read", data: nextRead, fetched_at: now });

      for (const sh of ["to-read", "currently-reading", "did-not-finish"]) {
        const list = await getStored(sh);
        const next = list.filter((b) => !sameBook(b, incoming));
        if (next.length !== list.length) {
          await sb.from("source_results").upsert({ query_norm: "goodreads", source: sh, data: next, fetched_at: now });
        }
      }
      const syncBack = body.skipSync ? { status: "skipped", ok: false } : await syncShelfToGoodreads("add", "read", incoming);
      return out({ ok: true, count: nextRead.length, syncBack });
    }

    if (act === "unmark_read") {
      const title = String(body.title ?? "").trim();
      const author = String(body.author ?? "").trim();
      if (!title) return out({ error: "title required" }, 400);
      const readList = await getStored("read");
      const target = readList.find((b) => sameBook(b, { title, author, isbn: body.isbn, isbn13: body.isbn13 })) ?? { title, author };
      const next = readList.filter((b) => !sameBook(b, { title, author, isbn: body.isbn, isbn13: body.isbn13 }));
      await sb.from("source_results").upsert({ query_norm: "goodreads", source: "read", data: next, fetched_at: now });
      const syncBack = body.skipSync ? { status: "skipped", ok: false } : await syncShelfToGoodreads("remove", "read", target);
      return out({ ok: true, count: next.length, syncBack });
    }

    if (act === "add_wtr") {
      const title = String(body.title ?? "").trim();
      const author = String(body.author ?? "").trim();
      if (!title) return out({ error: "title required" }, 400);
      const incoming = cleanIncoming({
        title,
        author,
        year: body.year,
        series: body.series,
        cover: body.cover,
        isbn: body.isbn,
        isbn13: body.isbn13,
        format: body.format,
        shelves: body.shelves,
        grBookId: body.grBookId,
        added: now.slice(0, 10),
      }, "app");
      const wtrList = await getStored("to-read");
      const { items: nextWtr } = mergeShelfList(wtrList, [incoming], "app");
      await sb.from("source_results").upsert({ query_norm: "goodreads", source: "to-read", data: nextWtr, fetched_at: now });
      const syncBack = body.skipSync ? { status: "skipped", ok: false } : await syncShelfToGoodreads("add", "to-read", incoming);
      return out({ ok: true, count: nextWtr.length, syncBack });
    }

    if (act === "remove_wtr") {
      const title = String(body.title ?? "").trim();
      const author = String(body.author ?? "").trim();
      if (!title) return out({ error: "title required" }, 400);
      const wtrList = await getStored("to-read");
      const target = wtrList.find((b) => sameBook(b, { title, author, isbn: body.isbn, isbn13: body.isbn13 })) ?? { title, author };
      const next = wtrList.filter((b) => !sameBook(b, { title, author, isbn: body.isbn, isbn13: body.isbn13 }));
      await sb.from("source_results").upsert({ query_norm: "goodreads", source: "to-read", data: next, fetched_at: now });
      const syncBack = body.skipSync ? { status: "skipped", ok: false } : await syncShelfToGoodreads("remove", "to-read", target);
      return out({ ok: true, count: next.length, syncBack });
    }

    if (act === "sync_book") {
      const title = String(body.title ?? "").trim();
      const shelfName = String(body.shelf ?? "read") as Shelf;
      if (!title || !SHELVES.includes(shelfName)) return out({ error: "title and valid shelf required" }, 400);
      const syncBack = await syncShelfToGoodreads(body.op === "remove" ? "remove" : "add", shelfName, cleanIncoming(body, "app"));
      return out({ ok: syncBack.ok, syncBack });
    }

    // Multi-shelf non-destructive smart merge (used by Goodreads & StoryGraph CSV importer)
    if (act === "merge_import") {
      const source = String(body.source ?? "csv").toLowerCase();
      const incomingShelves = body.shelves && typeof body.shelves === "object" ? body.shelves : {};
      const stats: Record<string, { added: number; merged: number; unchanged: number; total: number }> = {};
      const shelfData: Record<string, BookRec[]> = {};

      for (const sh of SHELVES) {
        shelfData[sh] = await getStored(sh);
      }

      // Process shelves in priority order: read -> currently-reading -> did-not-finish -> to-read
      const order: Shelf[] = ["read", "currently-reading", "did-not-finish", "to-read"];
      let crossShelfMoved = 0;

      for (const sh of order) {
        const arr = Array.isArray(incomingShelves[sh]) ? incomingShelves[sh].slice(0, 5000) : null;
        if (!arr || !arr.length) continue;
        const mergedRes = mergeShelfList(shelfData[sh], arr, source);
        shelfData[sh] = mergedRes.items;
        stats[sh] = {
          added: mergedRes.added,
          merged: mergedRes.merged,
          unchanged: mergedRes.unchanged,
          total: mergedRes.total,
        };
      }

      // Cross-shelf unification: a book marked read shouldn't remain duplicated on to-read/currently-reading/did-not-finish
      for (const lower of ["currently-reading", "did-not-finish", "to-read"] as Shelf[]) {
        const before = shelfData[lower].length;
        shelfData[lower] = shelfData[lower].filter((b) => {
          const readMatch = shelfData["read"].find((r) => sameBook(r, b));
          if (!readMatch) return true;
          // Preserve any extra metadata from the lower shelf into the read record before removing duplicate
          const { merged: m } = mergeBookRecord(readMatch, b);
          Object.assign(readMatch, m);
          return false;
        });
        crossShelfMoved += before - shelfData[lower].length;
      }

      // Also deduplicate to-read against currently-reading / did-not-finish
      for (const active of ["currently-reading", "did-not-finish"] as Shelf[]) {
        const before = shelfData["to-read"].length;
        shelfData["to-read"] = shelfData["to-read"].filter((b) => {
          const match = shelfData[active].find((a) => sameBook(a, b));
          if (!match) return true;
          const { merged: m } = mergeBookRecord(match, b);
          Object.assign(match, m);
          return false;
        });
        crossShelfMoved += before - shelfData["to-read"].length;
      }

      for (const sh of SHELVES) {
        if (incomingShelves[sh] || (stats[sh] && (stats[sh].added || stats[sh].merged)) || crossShelfMoved > 0) {
          await sb.from("source_results").upsert({ query_norm: "goodreads", source: sh, data: shelfData[sh], fetched_at: now });
        }
      }

      return out({ ok: true, source, stats, crossShelfMoved, fetchedAt: now });
    }

    // Legacy single-shelf POST (now non-destructive merge by default unless replace=true)
    const shelf = String(body.shelf ?? url.searchParams.get("shelf") ?? "");
    if (!SHELVES.includes(shelf as Shelf)) return out({ error: "bad shelf" }, 400);
    if (!Array.isArray(body.items)) return out({ error: "items array required" }, 400);
    const incoming = body.items.slice(0, 5000);
    if (body.replace === true) {
      const cleaned = incoming.map((x: any) => cleanIncoming(x, body.source));
      const { error } = await sb.from("source_results").upsert({ query_norm: "goodreads", source: shelf, data: cleaned, fetched_at: now });
      if (error) return out({ error: error.message }, 500);
      return out({ ok: true, shelf, count: cleaned.length, replaced: true, fetchedAt: now });
    }
    const existing = await getStored(shelf);
    const mergedRes = mergeShelfList(existing, incoming, body.source);
    const { error } = await sb.from("source_results").upsert({ query_norm: "goodreads", source: shelf, data: mergedRes.items, fetched_at: now });
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true, shelf, count: mergedRes.total, added: mergedRes.added, merged: mergedRes.merged, unchanged: mergedRes.unchanged, fetchedAt: now });
  }

  const shelf = url.searchParams.get("shelf") ?? "read";
  if (!SHELVES.includes(shelf as Shelf)) return out({ error: "bad shelf" }, 400);
  const refresh = url.searchParams.get("refresh");
  const base = Deno.env.get("GOODREADS_RSS_URL");

  const { data } = await sb.from("source_results").select("data,fetched_at").eq("query_norm", "goodreads").eq("source", shelf).maybeSingle();
  if (!base) {
    if (data) return out({ shelf, cached: true, imported: true, fetchedAt: data.fetched_at, count: data.data.length, items: data.data });
    return out({ error: "GOODREADS_RSS_URL secret is not set and no CSV import found" }, 503);
  }
  if (data && !refresh && Date.now() - new Date(data.fetched_at).getTime() < TTL) return out({ shelf, cached: true, fetchedAt: data.fetched_at, count: data.data.length, items: data.data });
  try {
    const rssItems = await fetchShelf(base, shelf);
    const now = new Date().toISOString();
    // Non-destructively merge RSS refreshes into existing stored shelf (preserves reviews, formats, StoryGraph data)
    const existing = Array.isArray(data?.data) ? data.data : [];
    const mergedRes = mergeShelfList(existing, rssItems, "goodreads_rss");
    await sb.from("source_results").upsert({ query_norm: "goodreads", source: shelf, data: mergedRes.items, fetched_at: now });
    return out({ shelf, cached: false, fetchedAt: now, count: mergedRes.total, items: mergedRes.items, added: mergedRes.added, merged: mergedRes.merged });
  } catch (e) {
    const safeMsg = String((e as Error).message).replace(/https?:\/\/\S+/gi, "[url]");
    if (data) return out({ shelf, cached: true, stale: true, fetchedAt: data.fetched_at, count: data.data.length, items: data.data, warning: safeMsg });
    return out({ error: safeMsg }, 502);
  }
});

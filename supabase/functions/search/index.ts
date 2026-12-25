import { createClient } from "npm:@supabase/supabase-js@2";

const authOk = (k: string | null) => {
  const raw = Deno.env.get("APP_ACCESS_KEY") ?? "";
  const keys = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return !!k && keys.includes(k);
};

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const TTL = 15 * 60 * 1000;
const UA = "Mozilla/5.0 (compatible; BookFinder/1.0)";
const E = encodeURIComponent;

type R = { source: string; id?: string; title: string; subtitle?: string; author?: string; format?: string; available?: boolean; owned?: boolean; holds?: number; waitDays?: number; url: string; note?: string; rank?: string; cover?: string; description?: string; year?: number; series?: string; isbn?: string; subjects?: string[] };

const out = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: H });

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&mdash;|&#8212;|&#x2014;/gi, "—")
    .replace(/&ndash;|&#8211;|&#x2013;/gi, "–")
    .replace(/&bull;|&#8226;/gi, "•")
    .replace(/&hellip;|&#8230;/gi, "…")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ""; })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const c = parseInt(h, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ""; });

const clean = (s?: string, max = 500) =>
  s ? decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, max) : undefined;

const cleanDesc = (s?: string, max = 4000) => {
  if (!s) return undefined;
  const txt = decodeEntities(
    s
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!txt) return undefined;
  if (txt.length <= max) return txt;
  const cut = txt.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max - 60 ? cut.slice(0, sp) : cut).trim() + "…";
};

async function libby(q: string): Promise<R[]> {
  const u = `https://thunder.api.overdrive.com/v2/libraries/multcolib/media?query=${E(q)}&perPage=16&page=1&x-client-id=dewey`;
  const res = await fetch(u, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`libby ${res.status}`);
  const j = await res.json();
  return (j.items ?? [])
    .filter((i: any) => !i.languages?.length || i.languages.some((l: any) => String(l.id ?? "").toLowerCase() === "en" || /english/i.test(String(l.name ?? ""))))
    .map((i: any) => {
      const ds = i.detailedSeries;
      const series = ds?.seriesName ? (ds.readingOrder ? `${ds.seriesName} #${ds.readingOrder}` : ds.seriesName) : (i.series || undefined);
      const yr = i.publishDate ? Number(String(i.publishDate).slice(0, 4)) : 0;
      return {
        source: "libby", title: i.title, author: i.firstCreatorName, format: i.type?.name,
        owned: !!i.isOwned, available: !!i.isAvailable, holds: i.holdsCount,
        waitDays: i.isAvailable ? undefined : i.estimatedWaitDays,
        url: `https://multcolib.overdrive.com/media/${i.id}`,
        cover: i.covers?.cover150Wide?.href ?? i.covers?.cover300Wide?.href,
        description: cleanDesc(i.fullDescription ?? i.description),
        year: yr > 1000 ? yr : undefined,
        series,
      };
    });
}

const mclUrl = (q: string, f: string) =>
  `https://multcolib.bibliocommons.com/v2/search?query=${E(q)}&searchType=smart&locale=en-US&f_FORMAT=${f}`;

async function mcl(q: string, f: string): Promise<R[]> {
  const res = await fetch(mclUrl(q, f), { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`mcl ${res.status}`);
  const html = await res.text();
  const pos = new Map<string, number>();
  const ids: string[] = [];
  const re = /\/v2\/record\/(S\d+C\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) if (!pos.has(m[1])) { pos.set(m[1], m.index); ids.push(m[1]); }
  let bibs: Record<string, any> = {};
  const isoRe = /<script[^>]*data-iso-key="[^"]*"[^>]*>([\s\S]*?)<\/script>/gi;
  let im: RegExpExecArray | null;
  while ((im = isoRe.exec(html))) { try { const j = JSON.parse(im[1]); if (j?.entities?.bibs) bibs = j.entities.bibs; } catch (_) {} }
  const items: R[] = [];
  for (let n = 0; n < Math.min(ids.length, 10); n++) {
    const start = pos.get(ids[n])!;
    const end = n + 1 < ids.length ? pos.get(ids[n + 1])! : html.length;
    const raw = html.slice(start, end);
    const text = raw.replace(/<[^>]+>/g, "");
    const pick = (r: RegExp) => text.match(r) ?? raw.match(r);
    const a = pick(/availability for (.+?), ([^,]+?), (Available|All copies in use|Unavailable|Not available|Coming soon|On order|In transit|Held for you)/);
    if (!a || /[\u0400-\u04FF\u0600-\u06FF\u4E00-\u9FFF]/.test(a[1])) continue;
    const bib = bibs[ids[n]];
    const bi = bib?.briefInfo;
    const lang = bi?.primaryLanguage;
    if (lang && lang !== "eng") continue;
    const title = clean(a[1]) ?? a[1];
    const au = raw.match(/searchType=author[^>]*>\s*([^<]+?)\s*</);
    const author = clean(au?.[1] ?? bi?.authors?.[0]);
    const h = text.match(/Holds:\s*(\d+)\s*on\s*(\d+)\s*cop(?:y|ies)/i);
    const av = bib?.availability;
    const available = a[3] === "Available";
    const holds = h ? Number(h[1]) : (typeof av?.heldCopies === "number" ? av.heldCopies : undefined);
    const copies = h ? Number(h[2]) : (typeof av?.totalCopies === "number" ? av.totalCopies : 0);
    const waitDays = !available && copies > 0 && holds != null ? Math.max(7, Math.ceil(((holds + 1) / copies) * 21)) : undefined;
    const cover = bi?.jacket?.large || bi?.jacket?.medium || bi?.jacket?.small || undefined;
    const description = cleanDesc(bi?.description);
    const pubYr = bi?.publicationDate ? Number(String(bi.publicationDate).match(/\d{4}/)?.[0] ?? 0) : 0;
    const year = pubYr > 1000 ? pubYr : undefined;
    const isbn = Array.isArray(bi?.isbns) && bi.isbns.length ? String(bi.isbns[0]) : undefined;
    const subjects = [...(bi?.subjectHeadings ?? []), ...(bi?.compositeSubjectHeadings ?? [])].map((x: any) => String(x)).filter(Boolean);
    const subtitle = clean(bi?.subtitle);
    items.push({
      source: "mcl", title, subtitle, author, format: a[2],
      owned: true, available, holds, waitDays,
      cover, description, year, isbn,
      subjects: subjects.length ? subjects : undefined,
      url: `https://multcolib.bibliocommons.com/v2/record/${ids[n]}`,
    });
  }
  return items;
}

async function spotify(q: string): Promise<R[]> {
  const id = Deno.env.get("SPOTIFY_CLIENT_ID") ?? Deno.env.get("CLIENT_ID");
  const sec = Deno.env.get("SPOTIFY_CLIENT_SECRET") ?? Deno.env.get("CLIENT_SECRET");
  if (!id || !sec) return [];
  const tr = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${id}:${sec}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials", signal: AbortSignal.timeout(5000),
  });
  if (!tr.ok) throw new Error(`spotify token ${tr.status}`);
  const t = await tr.json();
  const res = await fetch(`https://api.spotify.com/v1/search?type=audiobook&market=US&limit=10&q=${E(q)}`, {
    headers: { Authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`spotify ${res.status}`);
  const j = await res.json();
  return (j.audiobooks?.items ?? [])
    .filter((i: any) => i && (!i.languages?.length || i.languages.some((l: string) => /^en\b/i.test(String(l)))))
    .map((i: any) => ({
      source: "spotify", id: i.id, title: i.name, author: i.authors?.[0]?.name, format: "Audiobook",
      url: i.external_urls?.spotify, note: "Premium inclusion not verified", cover: i.images?.[1]?.url ?? i.images?.[0]?.url,
      description: cleanDesc(i.description ?? i.html_description),
    }));
}

function isLikelyNonEnglish(title?: string, description?: string): boolean {
  const t = clean(title) ?? "";
  const d = clean(description) ?? "";
  const both = `${t} ${d}`;
  if (/[\u0400-\u04FF\u0600-\u06FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0E00-\u0E7F\u0370-\u03FF\u0590-\u05FF]/.test(both)) return true;
  if (/[¿¡ãõçőűäößøåæœłžščřďťňěėįųūāēīō]/i.test(t)) return true;
  if (/[áéíóúüñàèìòùâêîôû]/i.test(t) && /\b(el|la|los|las|del|una|para|il|lo|gli|le|della|les|des|une|dans|avec|pour|der|die|das|ein|eine|und|mit|für|não|uma|het|een|van|voor|og|och|ja|és|egy)\b/i.test(t)) return true;
  if (d.length >= 30) {
    const dl = d.toLowerCase();
    const enMatches = (dl.match(/\b(the|and|of|in|to|is|that|with|for|as|was|his|her|it|from|by|this|are|be|at|an|on|not|but|have|has|had|which|their|they|she|he|you|who|will|would|into|about|more|when|one|all|out|can|there)\b/g) || []).length;
    const fxMatches = (dl.match(/\b(el|los|las|del|una|uno|unos|unas|para|por|como|más|pero|entre|sobre|hasta|sin|sus|novela|historia|edición|le|les|des|du|une|dans|avec|pour|sur|qui|est|son|ses|cette|aux|roman|auteur|édition|il|lo|gli|della|dei|delle|nel|nella|che|suo|sua|sono|più|romanzo|storia|der|die|das|den|dem|des|ein|eine|einer|eines|und|mit|für|auf|von|aus|ist|sind|sich|nicht|als|auch|noch|geschichte|ausgabe|os|dos|das|um|uma|com|em|não|seu|sua|mais|história|het|een|van|en|op|met|voor|door|zijn|haar|uit|niet|ook|maar|verhaal|og|det|som|til|med|av|på|fra|ett|och|att|är|har|inte|ikke|för|forfatter|författare|ja|ei|että|se|hän|kun|niin|mutta|joka|olla|myös|sekä|romaani|suomeksi|és|egy|hogy|nem|az|aki|már|még|vagy|mint|regény|się|nie|jest|że|jak|ale|przez|dla|oraz)\b/g) || []).length;
    if (fxMatches >= 3 && fxMatches > enMatches) return true;
  }
  const nt = t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/\b(guia|para|del|las|los|una|como|edicion|espanol|traduction|ausgabe|signor|signora|senor|senora)\b/i.test(nt)) return true;
  return false;
}

async function appleBooks(q: string): Promise<R[]> {
  const res = await fetch(`https://itunes.apple.com/search?term=${E(q)}&entity=ebook&country=us&lang=en_us&limit=25`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return [];
  const j = await res.json();
  return (j.results ?? [])
    .filter((i: any) => i?.trackName && String(i.artistName ?? "").split(",").length <= 3 && !isLikelyNonEnglish(i.trackName, i.description))
    .map((i: any) => ({
      source: "apple",
      title: String(i.trackName).trim(),
      author: String(i.artistName ?? "").trim(),
      url: i.trackViewUrl || "#",
      cover: i.artworkUrl100 ? String(i.artworkUrl100).replace("100x100bb", "300x300bb") : undefined,
      description: cleanDesc(i.description),
      note: i.releaseDate ? String(i.releaseDate).slice(0, 10) : undefined,
      year: i.releaseDate ? Number(String(i.releaseDate).slice(0, 4)) : undefined,
    }));
}

async function goodreadsSearch(q: string): Promise<R[]> {
  const res = await fetch(`https://www.goodreads.com/search?q=${E(q)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return [];
  const html = await res.text();
  const rows = html.split(/<tr[^>]*itemtype="http:\/\/schema\.org\/Book"[^>]*>/).slice(1, 15);
  const items: R[] = [];
  for (const row of rows) {
    const tm = row.match(/class="bookTitle"[^>]*href="([^"]+)"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/);
    const am = row.match(/class="authorName"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/);
    const title = clean(tm?.[2]);
    const author = clean(am?.[1]);
    if (!title || !author || /unknown author/i.test(author)) continue;
    const im = row.match(/class="bookCover"[^>]*src="([^"]+)"/);
    const cover = im?.[1] && !/nophoto/i.test(im[1]) ? im[1] : undefined;
    const ym = row.match(/published\s+(\d{4})/);
    const year = ym ? Number(ym[1]) : undefined;
    const href = tm?.[1]?.split("?")[0] ?? "";
    items.push({
      source: "goodreads",
      title,
      author,
      url: href ? `https://www.goodreads.com${href}` : "https://www.goodreads.com",
      cover,
      year,
    });
  }
  return items;
}

async function openLibrarySearch(q: string): Promise<R[]> {
  const res = await fetch(
    `https://openlibrary.org/search.json?q=${E(q)}&limit=15&fields=key,title,subtitle,author_name,first_publish_year,cover_i,isbn,edition_count,language,subject`,
    { headers: { "User-Agent": "BookFinder/1.0" }, signal: AbortSignal.timeout(5000) },
  );
  if (!res.ok) return [];
  const j = await res.json();
  const items: R[] = [];
  for (const d of j.docs ?? []) {
    const baseTitle = clean(d?.title);
    const sub = clean(d?.subtitle);
    const author = clean(d?.author_name?.[0]);
    if (!baseTitle || !author || /unknown author|\ball departments\b/i.test(author)) continue;
    if (Array.isArray(d.language) && d.language.length > 0 && !d.language.some((l: string) => /^eng?$/i.test(String(l)))) continue;
    const fullTitle = sub && !norm(baseTitle).includes(norm(sub)) ? `${baseTitle}: ${sub}` : baseTitle;
    if (isLikelyNonEnglish(fullTitle)) continue;
    const isbn = Array.isArray(d.isbn) && d.isbn.length
      ? String(d.isbn.find((x: string) => String(x).length === 13) ?? d.isbn[0])
      : undefined;
    const cover = d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : undefined;
    const year = typeof d.first_publish_year === "number" && d.first_publish_year > 1000 ? d.first_publish_year : undefined;
    const subjects = Array.isArray(d.subject) ? d.subject.slice(0, 12).map((x: any) => String(x)) : undefined;
    items.push({
      source: "openlibrary",
      title: fullTitle,
      subtitle: sub,
      author,
      url: d.key ? `https://openlibrary.org${d.key}` : "https://openlibrary.org",
      cover,
      year,
      isbn,
      subjects,
    });
  }
  return items;
}

async function syndeticsMeta(isbn?: string): Promise<{ title?: string; description?: string }> {
  if (!isbn) return {};
  try {
    const r = await fetch(`https://secure.syndetics.com/index.aspx?isbn=${E(isbn)}/SUMMARY.XML&client=multp&type=xw12`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return {};
    const xml = await r.text();
    const t = clean(xml.match(/<Fld245[^>]*>[\s\S]*?<a>([\s\S]*?)<\/a>/i)?.[1]);
    const d = cleanDesc(xml.match(/<Fld520[^>]*>[\s\S]*?<a>([\s\S]*?)<\/a>/i)?.[1]);
    return { title: t || undefined, description: d || undefined };
  } catch (_) {
    return {};
  }
}

async function cached(qn: string, source: string, fn: () => Promise<R[]>): Promise<R[]> {
  const { data } = await sb.from("source_results").select("data,fetched_at").eq("query_norm", qn).eq("source", source).maybeSingle();
  if (data && Date.now() - new Date(data.fetched_at).getTime() < TTL) return data.data as R[];
  try {
    const r = await fn();
    await sb.from("source_results").upsert({ query_norm: qn, source, data: r, fetched_at: new Date().toISOString() });
    return r;
  } catch (e) {
    if (data) return data.data as R[];
    throw e;
  }
}

const norm = (s?: string) => (s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
const surname = (a?: string) => {
  if (!a) return "";
  const s = a.includes(",") ? a.split(",")[0] : a.trim().split(/\s+/).pop()!;
  return norm(s);
};
const flip = (a?: string) => (a && a.includes(",") ? a.split(",").slice(1).join(" ").trim() + " " + a.split(",")[0].trim() : a);

function lev(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

type Fix = { title: string; author: string; short: string };

async function thunderFuzz(q: string): Promise<Fix | null> {
  const toks = norm(q).split(" ").filter(Boolean);
  if (!toks.length) return null;
  let si = 0;
  toks.forEach((t, i) => { if (t.length > toks[si].length) si = i; });
  const w = toks[si];
  if (w.length < 4) return null;
  const first = new Set<string>(), later = new Set<string>();
  for (let i = 0; i < w.length; i++) {
    if ("aeiouy".includes(w[i])) for (const v of "aeiouy") if (v !== w[i]) first.add(w.slice(0, i) + v + w.slice(i + 1));
    first.add(w.slice(0, i) + w.slice(i + 1));
    first.add(w.slice(0, i) + w[i] + w.slice(i));
    if (i < w.length - 1) first.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));
  }
  for (let i = 0; i <= w.length; i++) for (const v of "aeiou") later.add(w.slice(0, i) + v + w.slice(i));
  const cands = [...new Set([...first, ...later])].filter((x) => x !== w && x.length >= 3).slice(0, 30);
  const hits: ({ query: string; total: number; title: string; author: string } | null)[] = [];
  for (let i = 0; i < cands.length; i += 10) {
    const batch = await Promise.all(cands.slice(i, i + 10).map(async (cand) => {
      const qt = toks.map((t, j) => (j === si ? cand : t));
      try {
        const r = await fetch(`https://thunder.api.overdrive.com/v2/libraries/multcolib/media?query=${E(qt.join(" "))}&perPage=1&page=1&x-client-id=dewey`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) return null;
        const j = await r.json();
        const it = j.items?.[0];
        if (!it || !(j.totalItems > 0)) return null;
        const hay = norm(`${it.title} ${it.firstCreatorName ?? ""}`);
        if (!qt.every((t) => hay.includes(t))) return null;
        return { query: qt.join(" "), total: j.totalItems as number, title: String(it.title), author: String(it.firstCreatorName ?? "") };
      } catch (_) { return null; }
    }));
    hits.push(...batch);
  }
  const ok = (hits.filter(Boolean) as { query: string; total: number; title: string; author: string }[]).sort((a, b) => b.total - a.total);
  if (!ok.length) return null;
  return { title: ok[0].title.split(":")[0].trim(), author: ok[0].author, short: ok[0].query };
}

const STOP = new Set(["the", "a", "an", "of", "and", "to", "in", "on", "for", "with", "by", "at", "from", "into", "about", "as", "is", "are"]);
const GENERIC_WORDS = new Set([
  "book", "books", "novel", "novels", "story", "stories", "guide", "handbook", "manual",
  "companion", "introduction", "intro", "basics", "basic", "beginner", "beginners",
  "complete", "ultimate", "mastering", "master", "art", "craft", "crafts", "crafting",
  "making", "make", "how", "diy", "creations", "creation", "projects", "project",
  "ideas", "techniques", "technique", "secrets", "secret", "home", "modern", "easy",
  "simple", "creative", "practical", "essential", "illustrated", "edition", "volume",
  "series", "new", "selected", "collected", "poems", "poetry", "history", "life", "world",
]);

function anchorTokens(toks: string[]): string[] {
  const nonStop = toks.filter((t) => !STOP.has(t) && t.length >= 2);
  const base = nonStop.length ? nonStop : toks;
  const specific = base.filter((t) => !GENERIC_WORDS.has(t));
  return specific.length ? specific : base;
}

function tokenMatchesHay(tok: string, hayWords: string[], hayStr: string): boolean {
  if (hayWords.includes(tok)) return true;
  if (tok.length >= 4 && hayStr.includes(tok)) return true;
  const stem = tok.replace(/(ing|ers?|ed|es|s)$/, "");
  if (stem.length >= 4 && hayWords.some((w) => w === stem || w.startsWith(stem))) return true;
  return false;
}

async function resolve(q: string): Promise<Fix | null> {
  const nq = norm(q);
  const toks = nq.split(" ").filter(Boolean);
  if (!toks.length) return null;
  const limit = Math.max(2, Math.floor(nq.length * 0.3));
  const suspects = toks.map((t, i) => ({ t, i })).filter((x) => x.t.length >= 3 && !STOP.has(x.t));
  const found = await Promise.all(suspects.map(async ({ t, i }) => {
    const others = toks.filter((_, j) => j !== i).map((x) => `title:${x}`);
    let best: { title: string; author: string; d: number } | null = null;
    for (let L = t.length - 1; L >= Math.max(2, t.length - 4); L--) {
      const qq = [...others, `title:${t.slice(0, L)}*`].join(" AND ");
      try {
        const r = await fetch(`https://openlibrary.org/search.json?q=${E(qq)}&sort=editions&limit=20&fields=title,author_name`, { headers: { "User-Agent": "BookFinder/1.0" }, signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const j = await r.json();
        for (const d of j.docs ?? []) {
          const nt = norm(d.title);
          const d2 = Math.min(lev(nq, nt), lev(nq, nt.split(" ").slice(0, toks.length).join(" ")));
          if (!best || d2 < best.d) best = { title: String(d.title).split(":")[0].trim(), author: d.author_name?.[0] ?? "", d: d2 };
        }
      } catch (_) { /* try next prefix */ }
      if (best && best.d <= limit) break;
    }
    return best;
  }));
  const best = (found.filter(Boolean) as { title: string; author: string; d: number }[]).sort((a, b) => a.d - b.d)[0];
  if (!best || best.d > limit) return null;
  const words = best.title.split(/\s+/);
  return { title: best.title, author: best.author, short: words.length > toks.length ? words.slice(0, toks.length).join(" ") : best.title };
}

async function resolveAuthor(q: string): Promise<Fix | null> {
  const nq = norm(q);
  const toks = nq.split(" ").filter(Boolean);
  if (!toks.length || (toks.length === 1 && toks[0].length < 3)) return null;
  const limit = Math.max(2, Math.floor(nq.length * 0.3));
  const deadline = Date.now() + 4800;
  type AuthorCand = { name: string; d: number; works: number };
  const state: { best: AuthorCand | null } = { best: null };

  const consider = (docs: any[]) => {
    for (const d of docs ?? []) {
      const rawName = typeof d?.name === "string" ? d.name.trim() : "";
      if (!rawName) continue;
      const name = (flip(rawName) ?? rawName).trim();
      const cn = norm(name);
      if (!cn) continue;
      const works = Number(d.work_count ?? 0);
      const fullDist = lev(nq, cn);
      const dist = toks.length === 1 ? Math.min(fullDist, lev(nq, surname(name))) : fullDist;
      const cand: AuthorCand = { name, d: dist, works };
      const cur = state.best;
      if (!cur) { state.best = cand; continue; }
      const cHas = cand.works > 0 ? 1 : 0, bHas = cur.works > 0 ? 1 : 0;
      if (cand.d <= limit && cur.d <= limit && cHas !== bHas) {
        if (cHas > bHas) state.best = cand;
      } else if (cand.d < cur.d || (cand.d === cur.d && cand.works > cur.works)) {
        state.best = cand;
      }
    }
  };

  const olAuthors = async (query: string, lim: number) => {
    const rem = deadline - Date.now();
    if (rem < 300) return;
    try {
      const r = await fetch(
        `https://openlibrary.org/search/authors.json?q=${E(query)}&limit=${lim}`,
        { headers: { "User-Agent": "BookFinder/1.0" }, signal: AbortSignal.timeout(Math.min(4500, rem)) },
      );
      if (!r.ok) return;
      const j = await r.json();
      consider(j.docs ?? []);
    } catch (_) { /* ignore */ }
  };

  const suspects = toks.map((t, i) => ({ t, i })).filter((x) => x.t.length >= 3);
  const fuzzyQ = toks.map((t) => (t.length >= 3 ? `${t}~` : t)).join(" ");

  await Promise.all([
    olAuthors(nq, 10),
    olAuthors(fuzzyQ, 10),
    ...suspects.map(async ({ t, i }) => {
      const others = toks.filter((_, j) => j !== i);
      for (let L = t.length - 1; L >= Math.max(2, t.length - 4); L--) {
        if (Date.now() >= deadline - 300) break;
        const qq = [...others, `${t.slice(0, L)}*`].join(" ");
        await olAuthors(qq, 15);
        if (state.best && state.best.d <= limit && state.best.works > 0) break;
      }
    }),
  ]);

  if ((!state.best || state.best.d > limit) && Date.now() < deadline - 400) {
    let si = toks.length - 1;
    if (toks[si].length < 3) {
      toks.forEach((t, i) => { if (t.length > toks[si].length) si = i; });
    }
    const w = toks[si];
    if (w.length >= 3) {
      const variants = new Set<string>();
      for (let i = 0; i < w.length; i++) {
        if (i < w.length - 1) variants.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));
        if ("aeiouy".includes(w[i])) {
          for (const v of "aeiouy") if (v !== w[i]) variants.add(w.slice(0, i) + v + w.slice(i + 1));
        }
        variants.add(w.slice(0, i) + w.slice(i + 1));
      }
      if (w.length <= 5) {
        for (let i = 0; i <= w.length; i++) {
          for (const v of "aeiou") variants.add(w.slice(0, i) + v + w.slice(i));
        }
      }
      const cands = [...variants].filter((x) => x !== w && x.length >= 3).slice(0, 12);
      await Promise.all(cands.map((cand) => {
        const qt = toks.map((t, i) => (i === si ? cand : t)).join(" ");
        return olAuthors(qt, 10);
      }));
    }
  }

  if (!state.best || state.best.d > limit) return null;
  return { title: state.best.name, author: state.best.name, short: state.best.name };
}

function usedLinks(title: string, author?: string) {
  const e = E(`${title} ${author ?? ""}`.trim());
  return [
    { source: "ThriftBooks", url: `https://www.thriftbooks.com/browse/?b.search=${e}` },
    { source: "Better World Books", url: `https://www.betterworldbooks.com/search/results?q=${e}` },
    { source: "Amazon (used, low to high)", url: `https://www.amazon.com/s?s=price-asc-rank&k=${e}` },
  ];
}

async function olMeta(title: string, author?: string): Promise<{ cover?: string; year?: number; isbn?: string }> {
  try {
    const u = `https://openlibrary.org/search.json?limit=1&fields=cover_i,first_publish_year,isbn&title=${E(title)}${author ? `&author=${E(author)}` : ""}`;
    const j = await (await fetch(u, { signal: AbortSignal.timeout(2500) })).json();
    const d = j.docs?.[0];
    const isbn = Array.isArray(d?.isbn) && d.isbn.length
      ? String(d.isbn.find((x: string) => String(x).length === 13) ?? d.isbn[0])
      : undefined;
    return {
      cover: d?.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : undefined,
      year: typeof d?.first_publish_year === "number" ? d.first_publish_year : undefined,
      isbn,
    };
  } catch (_) { return {}; }
}

const VALID_STATUSES = new Set(["looking", "borrow_now", "library_hold", "buy_used", "got_it"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const url = new URL(req.url);
  let q = url.searchParams.get("q"), k = req.headers.get("x-app-key") ?? url.searchParams.get("k");
  let body: any = {};
  if (req.method === "POST") {
    body = await req.json().catch(() => ({}));
    q = body.q ?? q; k = body.k ?? k;
  }
  if (!authOk(k)) return out({ error: "unauthorized" }, 401);

  const action = url.searchParams.get("action") ?? body.action;

  if (action === "update") {
    const id = url.searchParams.get("id") ?? body.id;
    const status = url.searchParams.get("status") ?? body.status;
    if (!id || !status || !VALID_STATUSES.has(status)) return out({ error: "id and valid status required" }, 400);
    const { error } = await sb.from("saved_items").update({ status, updated_at: new Date().toISOString() }).eq("id", id);
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (action === "delete") {
    const id = url.searchParams.get("id") ?? body.id;
    if (!id) return out({ error: "id required" }, 400);
    const { error } = await sb.from("saved_items").delete().eq("id", id);
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (url.searchParams.get("saved")) {
    const { data } = await sb.from("saved_items").select("id,query,status,best,updated_at").order("updated_at", { ascending: false });
    return out({ saved: data ?? [] });
  }

  q = (q ?? "").trim().slice(0, 200);
  if (!q) return out({ error: "q required: any one of title, author, or ISBN" }, 400);

  if (url.searchParams.get("debug") === "mcl") {
    const res = await fetch(mclUrl(q, "BK"), { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
    const html = await res.text();
    const i = html.search(/\/v2\/record\/S\d+C\d+/);
    return out({ status: res.status, length: html.length, recordAt: i, snippet: i < 0 ? html.slice(0, 1500) : html.slice(Math.max(0, i - 300), i + 2500) });
  }

  const qn = q.toLowerCase();
  const cleanIsbn = q.replace(/[-\s]/g, "");
  const isIsbn = /^(?:97[89])?\d{9}[\dXx]$/.test(cleanIsbn);
  const errors: string[] = [];
  const guard = (p: Promise<R[]>) => p.catch((e) => { errors.push(String(e.message ?? e)); return [] as R[]; });
  const gather = (query: string) => {
    const n = "en4:" + query.toLowerCase();
    return Promise.all([
      guard(cached(n, "libby", () => libby(query))),
      guard(cached(n, "spotify", () => spotify(query))),
      guard(cached(n, "mcl_BK", () => mcl(query, "BK"))),
      guard(cached(n, "mcl_AB", () => mcl(query, "AB"))),
      guard(cached(n, "apple", () => appleBooks(query))),
      guard(cached(n, "gr_search", () => goodreadsSearch(query))),
      guard(cached(n, "ol_search", () => openLibrarySearch(query))),
    ]);
  };

  let usedQ = q;
  let corrected: { from: string; to: string; author?: string } | null = null;
  let [lib, spo, bk, ab, app, gr, ol] = await gather(q);

  const qt = norm(q).split(" ").filter(Boolean);
  const strongFor = (toks: string[], rs: R[]) =>
    toks.length > 0 &&
    rs.some((r) => {
      const t = norm(r.title), a = norm(r.author);
      return toks.every((w) => t.includes(w)) || toks.every((w) => a.includes(w));
    });
  if (!isIsbn && !strongFor(qt, [...lib, ...bk, ...ab, ...ol]) && !url.searchParams.get("exact")) {
    const [f1, f2, f3] = await Promise.all([thunderFuzz(q), resolve(q), resolveAuthor(q)]);
    for (const g of [f1, f2, f3]) {
      if (!g || corrected) continue;
      const toLabel = g === f1 ? g.title : g.short;
      if (!toLabel || norm(toLabel) === norm(q)) continue;
      const combined = g.title === g.author ? g.title : `${g.title} ${g.author}`.trim();
      for (const attempt of [...new Set([g.short, combined, g.title])]) {
        if (!attempt || norm(attempt) === norm(q)) continue;
        const [l2, s2, b2, a2, ap2, gr2, ol2] = await gather(attempt);
        const atoks = norm(toLabel).split(" ").filter(Boolean);
        if (strongFor(atoks, [...l2, ...b2, ...a2, ...ol2])) {
          [lib, spo, bk, ab, app, gr, ol] = [l2, s2, b2, a2, ap2, gr2, ol2];
          usedQ = attempt;
          corrected = { from: q, to: toLabel, author: g.author };
          break;
        }
      }
    }
  }

  const qq = norm(usedQ);
  const qq2 = qq.split(" ").filter(Boolean);
  const anchors = anchorTokens(qq2);
  const isRelevantLibraryHit = (r: R) => {
    if (isIsbn || !anchors.length) return true;
    const hayStr = norm([r.title, r.subtitle, r.author, r.series, ...(r.subjects ?? [])].filter(Boolean).join(" "));
    if (!hayStr) return false;
    const hayWords = hayStr.split(" ").filter(Boolean);
    return anchors.every((tok) => tokenMatchesHay(tok, hayWords, hayStr));
  };
  const isCompanion = (title: string) =>
    /\b(unofficial|guide|companion|recipes|cookbook|trivia|quiz|workbook|summary|study guide|fan guide|tribute guide|world of|encyclopedia|analysis)\b/i.test(title);
  const isBlankLogbook = (title: string) =>
    !/\b(log|journal|notebook|planner)\b/i.test(qq) && /\b(log ?book|logbook)\b/i.test(title);
  const tkey = (s?: string) => norm(s).replace(/^(the|a|an) /, "");
  const coreTitle = (s?: string) => tkey(String(s ?? "").split(":")[0]);

  const order: string[] = [];
  const map = new Map<string, { title: string; author?: string; cover?: string; year?: number; isbn?: string; description?: string; formats: R[] }>();
  const seenCore = new Set<string>();
  const byCore = new Map<string, string>();
  for (const r of [...lib, ...bk, ...ab]) {
    if (!isRelevantLibraryHit(r)) continue;
    const author = flip(r.author);
    const key = `${norm(r.title)}|${surname(r.author)}`;
    const ck = `${coreTitle(r.title)}|${surname(r.author)}`;
    if (!map.has(key)) {
      map.set(key, { title: r.title, author, cover: r.cover, year: r.year, isbn: r.isbn, description: r.description, formats: [] });
      order.push(key);
      seenCore.add(ck);
      if (!byCore.has(ck)) byCore.set(ck, key);
    } else {
      const exWork = map.get(key)!;
      if (!exWork.cover && r.cover) exWork.cover = r.cover;
      if (!exWork.year && r.year) exWork.year = r.year;
      if (!exWork.isbn && r.isbn) exWork.isbn = r.isbn;
      if (!exWork.description && r.description) exWork.description = r.description;
    }
    map.get(key)!.formats.push({ ...r, author });
  }

  for (const r of [...ol, ...gr]) {
    if (isBlankLogbook(r.title)) continue;
    const ck = `${coreTitle(r.title)}|${surname(r.author)}`;
    const key = `${norm(r.title)}|${surname(r.author)}`;
    if (seenCore.has(ck) || map.has(key)) {
      const existingKey = map.get(key) ? key : byCore.get(ck);
      const exWork = existingKey ? map.get(existingKey) : undefined;
      if (exWork) {
        if (!exWork.cover && r.cover) exWork.cover = r.cover;
        if (!exWork.year && r.year) exWork.year = r.year;
        if (!exWork.isbn && r.isbn) exWork.isbn = r.isbn;
        if (!exWork.description && r.description) exWork.description = r.description;
      }
      continue;
    }
    const nMain = norm(String(r.title).split(":")[0]);
    const nFull = norm(r.title);
    const aNorm = norm(r.author);
    const matchesAll = isIsbn || (qq2.length > 0 && qq2.every((t) => nFull.includes(t) || aNorm.includes(t)));
    if (!matchesAll) continue;
    if (!isIsbn && anchors.length > 0) {
      const mainHay = `${nMain} ${aNorm}`.trim();
      const mainWords = mainHay.split(" ").filter(Boolean);
      if (!anchors.every((tok) => tokenMatchesHay(tok, mainWords, mainHay))) continue;
    }
    seenCore.add(ck);
    byCore.set(ck, key);
    map.set(key, { title: r.title, author: r.author, cover: r.cover, year: r.year, isbn: r.isbn, description: r.description, formats: [] });
    order.push(key);
  }

  for (const sp of spo) {
    const n = norm(sp.title), a = norm(sp.author);
    if (!qq2.length || !qq2.every((t) => n.includes(t) || a.includes(t))) continue;
    const ck = `${coreTitle(sp.title)}|${surname(sp.author)}`;
    const key = `${norm(sp.title)}|${surname(sp.author)}`;
    const alreadyInMap = seenCore.has(ck) || map.has(key) || order.some((k) => {
      const w = map.get(k)!;
      const titleMatch = norm(sp.title).includes(norm(w.title)) || norm(w.title).includes(norm(sp.title));
      const authorMatch = !sp.author || !w.author || surname(sp.author) === surname(w.author);
      return titleMatch && authorMatch;
    });
    if (alreadyInMap) continue;
    seenCore.add(ck);
    byCore.set(ck, key);
    map.set(key, { title: sp.title, author: sp.author, cover: sp.cover, year: sp.year, description: sp.description, formats: [sp] });
    order.push(key);
  }

  let primaryAuthor = "";
  for (const key of order) {
    const w = map.get(key)!;
    if (norm(w.title) === qq && w.author && !isCompanion(w.title)) {
      primaryAuthor = surname(w.author);
      break;
    }
  }
  const relevance = (w: { title: string; author?: string; formats: R[] }) => {
    if (isIsbn) return 0;
    const n = norm(w.title), a = norm(w.author);
    const comp = isCompanion(w.title) ? 10 : 0;
    const hasLib = w.formats.some((f) => f.source === "libby" || f.source === "mcl");
    const libPenalty = hasLib ? 0 : 0.15;
    const sameAuth = primaryAuthor && surname(w.author) === primaryAuthor;
    if (n === qq) return (comp ? 2.5 : 0) + (sameAuth ? 0 : 0.5) + libPenalty;
    if (sameAuth) return 1 + comp + libPenalty;
    if (qq2.length && qq2.every((t) => a.includes(t))) return 2 + comp + libPenalty;
    if (n.includes(qq)) return 3 + comp + libPenalty;
    if (qq2.length && qq2.every((t) => n.includes(t))) return 3.2 + comp + libPenalty;
    if (qq2.length > 1 && qq2.every((t) => n.includes(t) || a.includes(t))) return 3.5 + comp + libPenalty;
    return 4 + comp + libPenalty;
  };
  const includeRead = !!url.searchParams.get("includeRead");
  let readList: { title?: string; author?: string }[] = [];
  if (!includeRead) {
    const { data: gr } = await sb.from("source_results").select("data").eq("query_norm", "goodreads").eq("source", "read").maybeSingle();
    if (Array.isArray(gr?.data)) readList = gr.data;
  }
  const isRead = (w: { title: string; author?: string }) => {
    if (!readList.length) return false;
    const x = tkey(w.title), cx = coreTitle(w.title), s1 = surname(w.author);
    return readList.some((b) => {
      const y = tkey(b.title), cy = coreTitle(b.title);
      if (!x || !y) return false;
      if (x !== y && (!cx || cx !== cy)) return false;
      const s2 = surname(b.author);
      return !s1 || !s2 || s1 === s2;
    });
  };

  let skippedRead = 0;
  const allRanked = order
    .map((key, i) => ({ key, i, s: relevance(map.get(key)!) }))
    .sort((a, b) => a.s - b.s || a.i - b.i);
  const keys = allRanked.filter(({ key }) => {
    if (!includeRead && isRead(map.get(key)!)) { skippedRead++; return false; }
    return true;
  }).slice(0, 10);

  const works = await Promise.all(keys.map(async ({ key, s }) => {
    const w = map.get(key)!;
    for (const sp of spo) {
      if (w.formats.some((f) => f.source === "spotify" && f.id === sp.id)) continue;
      const titleMatch = norm(sp.title).includes(norm(w.title)) || norm(w.title).includes(norm(sp.title));
      const authorMatch = !sp.author || !w.author || surname(sp.author) === surname(w.author);
      if (titleMatch && authorMatch) w.formats.push(sp);
    }
    const rank = (r: R) => r.source === "spotify" ? 2 : r.available ? 0 : r.owned ? 1 : 3;
    const formats = w.formats
      .map((r) => ({ ...r, rank: ["borrow_now", "hold", "spotify", "not_owned"][rank(r)] }))
      .sort((a, b) => rank(a) - rank(b) || (a.waitDays ?? 1e9) - (b.waitDays ?? 1e9));
    const borrowable = formats.some((f) => f.rank === "borrow_now");
    const status = borrowable ? "borrow_now" : formats.some((f) => f.rank === "hold") ? "library_hold" : "buy_used";
    const formatCover = formats.find((f) => f.cover)?.cover ?? w.cover;
    const formatIsbn = formats.find((f) => f.isbn)?.isbn ?? w.isbn;
    const formatYears = formats.map((f) => f.year).filter((y): y is number => !!y);
    const needOlMeta = !formatCover || (!w.year && !formatYears.length) || !formatIsbn;
    const meta = needOlMeta ? await olMeta(w.title, w.author) : {};
    const isbn = formatIsbn ?? meta.isbn;
    let description = formats.find((f) => f.description)?.description ?? w.description;
    let title = w.title;
    if (isbn && (!description || !title.includes(":"))) {
      const syn = await syndeticsMeta(isbn);
      if (!description && syn.description) description = syn.description;
      if (!title.includes(":") && syn.title && norm(syn.title.split(":")[0]) === norm(title)) {
        title = syn.title;
      }
    }
    const cover = formatCover ?? meta.cover ?? (isbn ? `https://covers.openlibrary.org/b/isbn/${E(isbn)}-M.jpg?default=false` : undefined);
    const year = meta.year ?? (formatYears.length ? Math.min(...formatYears) : w.year);
    const series = formats.find((f) => f.series)?.series;
    return { title, author: w.author, year, series, isbn, cover, description, status, formats, used: borrowable ? null : usedLinks(w.title, w.author), _s: s };
  }));

  const direct = works.filter((w) => w._s < 4).map(({ _s, ...w }) => w);
  const related = works.filter((w) => w._s >= 4).map(({ _s, ...w }) => w);
  const primary = direct[0] ?? null;
  const status = primary?.status ?? "buy_used";
  const best = primary ? { title: primary.title, author: primary.author, cover: primary.cover, status, top: primary.formats[0] ?? null } : null;
  const used = primary ? primary.used : usedLinks(corrected?.to ?? q, corrected?.author);
  const now = new Date().toISOString();
  const { data: ex } = await sb.from("saved_items").select("id,status").eq("query_norm", qn).maybeSingle();
  if (ex) await sb.from("saved_items").update({ status: ex.status === "got_it" ? "got_it" : status, best, updated_at: now }).eq("id", ex.id);
  else await sb.from("saved_items").insert({ query: q, query_norm: qn, status, best });

  const today = new Date().toISOString().slice(0, 10);
  const ownedKeys = new Set([...lib, ...bk, ...ab].map((r) => `${coreTitle(r.title)}|${surname(r.author)}`));
  const upcoming = app
    .filter((r) => {
      const k = `${coreTitle(r.title)}|${surname(r.author)}`;
      if (ownedKeys.has(k)) return false;
      if (isLikelyNonEnglish(r.title, r.description)) return false;
      if (!includeRead && isRead(r)) return false;
      const n = norm(r.title), a = norm(r.author);
      const matchesQ = qq2.every((t) => n.includes(t) || a.includes(t));
      const isFuture = !!(r.note && r.note > today);
      return matchesQ && (isFuture || (qq2.length && qq2.every((t) => a.includes(t))));
    })
    .sort((a, b) => String(b.note ?? "").localeCompare(String(a.note ?? "")))
    .slice(0, 8)
    .map((r) => ({ title: r.title, author: r.author, releaseDate: r.note, year: r.year, cover: r.cover, description: r.description, url: r.url }));

  return out({ query: q, corrected, status, primary, others: direct.slice(1), related, upcoming, used, errors, skippedRead, saved: true });
});

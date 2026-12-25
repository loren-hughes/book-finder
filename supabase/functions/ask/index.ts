import { createClient } from "npm:@supabase/supabase-js@2";

const authOk = (k: string | null) => {
  const raw = Deno.env.get("APP_ACCESS_KEY") ?? "";
  const keys = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return !!k && keys.includes(k);
};

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const UA = "Mozilla/5.0 (compatible; BookFinder/1.0)";
const MODELS = ["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-4-neon", "gemini-3.6-flash", "gemini-3.8-flash"];
const E = encodeURIComponent;
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });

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

const norm = (s?: string) => (s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
const tkey = (s?: string) => norm(s).replace(/^(the|a|an) /, "");
const coreKey = (s?: string) => tkey(String(s ?? "").split(":")[0]);
const flip = (a?: string) => (a && a.includes(",") ? a.split(",").slice(1).join(" ").trim() + " " + a.split(",")[0].trim() : (a ?? ""));
const surname = (a?: string) => {
  if (!a) return "";
  const first = a.split(/&|\band\b/i)[0].trim();
  const s = first.includes(",") ? first.split(",")[0] : first.split(/\s+/).pop()!;
  return norm(s);
};

function titlesMatch(wantTitle: string, gotTitle?: string): boolean {
  const w = tkey(wantTitle), wc = coreKey(wantTitle);
  const g = tkey(gotTitle), gc = coreKey(gotTitle);
  if (!w || !g) return false;
  if (w === g || (wc && gc && wc === gc)) return true;
  if (wc.length >= 6 && (g.startsWith(wc + " ") || w.startsWith(gc + " "))) return true;
  return false;
}

function authorsMatch(wantAuthor: string, gotAuthor?: string): boolean {
  const sn = surname(wantAuthor);
  if (!sn) return true;
  const g = norm(gotAuthor);
  if (!g) return false;
  return g.split(" ").includes(sn) || g.includes(sn);
}

type MclResult = {
  matched?: boolean;
  status: "borrow_now" | "hold" | "none";
  format?: string;
  holds?: number;
  url?: string;
  cover?: string;
  description?: string;
  year?: number;
  isbn?: string;
};

type LibbyResult = {
  matched: boolean;
  status: "borrow_now" | "hold" | "none";
  formats: any[];
  best?: any;
  cover?: string;
  description?: string;
  year?: number;
};

function extractText(resp: any): string {
  if (typeof resp?.output_text === "string" && resp.output_text.trim()) return resp.output_text;
  const outputs = resp?.steps ?? resp?.outputs ?? [];
  for (let i = outputs.length - 1; i >= 0; i--) {
    const item = outputs[i];
    if (item?.type && item.type !== "model_output") continue;
    if (typeof item?.text === "string" && item.text.trim()) return item.text;
    const content = item?.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (typeof c?.text === "string" && c.text.trim()) return c.text;
      }
    }
  }
  return "";
}

async function callGemini(apiKey: string, prompt: string) {
  const errs: string[] = [];
  for (const model of MODELS) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
          "Api-Revision": "2026-05-20",
        },
        body: JSON.stringify({
          model,
          store: false,
          input: [{ type: "text", text: prompt }],
          generation_config: { thinking_level: "low" },
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: {
              type: "object",
              properties: {
                note: { type: "string" },
                books: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      author: { type: "string" },
                      why: { type: "string" },
                    },
                    required: ["title", "author", "why"],
                  },
                },
              },
              required: ["books"],
            },
          },
        }),
        signal: AbortSignal.timeout(20000),
      });
      const resp = await r.json();
      if (r.ok) return resp;
      const msg = resp?.error?.message || `gemini ${r.status}`;
      errs.push(`${model}: ${msg}`);
      if (r.status !== 401) continue;
      throw new Error(msg);
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      errs.push(`${model}: ${msg}`);
      if (!/api key not valid|invalid api key/i.test(msg)) continue;
      throw e;
    }
  }
  throw new Error(errs.join(" | "));
}

async function discoverCatalogCandidates(userPrompt: string): Promise<{ title: string; author: string }[]> {
  const cleaned = userPrompt
    .replace(/\b(books?|novels?|guides?|recommendations?|recommend|suggest|about|on|for|with|that|have|has|looking|want|need|please|find|me|some|good|best|great)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const q = cleaned.length >= 3 ? cleaned.slice(0, 100) : userPrompt.slice(0, 100);
  const found: { title: string; author: string }[] = [];
  const seen = new Set<string>();
  const push = (t?: string, a?: string) => {
    const title = clean(t);
    const author = clean(flip(a));
    if (!title || !author || /unknown author|\ball departments\b/i.test(author)) return;
    const k = `${coreKey(title)}|${surname(author)}`;
    if (seen.has(k)) return;
    seen.add(k);
    found.push({ title, author });
  };

  await Promise.allSettled([
    (async () => {
      const r = await fetch(`https://thunder.api.overdrive.com/v2/libraries/multcolib/media?query=${E(q)}&perPage=10&page=1&x-client-id=dewey`, { signal: AbortSignal.timeout(3500) });
      if (!r.ok) return;
      const j = await r.json();
      for (const i of j.items ?? []) push(i.title, i.firstCreatorName);
    })(),
    (async () => {
      const r = await fetch(`https://multcolib.bibliocommons.com/v2/search?query=${E(q)}&searchType=smart&locale=en-US&f_FORMAT=BK`, {
        headers: { "User-Agent": UA, Accept: "text/html" },
        signal: AbortSignal.timeout(3500),
      });
      if (!r.ok) return;
      const html = await r.text();
      const isoRe = /<script[^>]*data-iso-key="[^"]*"[^>]*>([\s\S]*?)<\/script>/gi;
      let im: RegExpExecArray | null;
      while ((im = isoRe.exec(html))) {
        try {
          const j = JSON.parse(im[1]);
          if (j?.entities?.bibs) {
            for (const b of Object.values(j.entities.bibs) as any[]) {
              if (b?.briefInfo?.primaryLanguage && b.briefInfo.primaryLanguage !== "eng") continue;
              push(b?.briefInfo?.title, b?.briefInfo?.authors?.[0]);
            }
          }
        } catch (_) { /* ignore */ }
      }
    })(),
    (async () => {
      const r = await fetch(`https://openlibrary.org/search.json?q=${E(q)}&limit=12&fields=title,author_name,language`, {
        headers: { "User-Agent": "BookFinder/1.0" },
        signal: AbortSignal.timeout(3500),
      });
      if (!r.ok) return;
      const j = await r.json();
      for (const d of j.docs ?? []) {
        if (Array.isArray(d.language) && d.language.length && !d.language.some((l: string) => /^eng?$/i.test(String(l)))) continue;
        push(d.title, d.author_name?.[0]);
      }
    })(),
    (async () => {
      const r = await fetch(`https://itunes.apple.com/search?term=${E(q)}&entity=ebook&country=us&lang=en_us&limit=12`, { signal: AbortSignal.timeout(3500) });
      if (!r.ok) return;
      const j = await r.json();
      for (const i of j.results ?? []) push(i.trackName, i.artistName);
    })(),
  ]);

  return found.slice(0, 24);
}

async function libby(title: string, author: string): Promise<LibbyResult | null> {
  try {
    const r = await fetch(`https://thunder.api.overdrive.com/v2/libraries/multcolib/media?query=${E((title + " " + author).trim())}&perPage=6&page=1&x-client-id=dewey`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = await r.json();
    const items = (j.items ?? []).filter((i: any) => titlesMatch(title, i.title) && authorsMatch(author, i.firstCreatorName));
    if (!items.length) return { matched: false, status: "none", formats: [] };
    const formats = items.map((i: any) => ({
      format: i.type?.name, available: !!i.isAvailable, owned: !!i.isOwned,
      waitDays: i.isAvailable ? undefined : i.estimatedWaitDays, holds: i.holdsCount, url: `https://multcolib.overdrive.com/media/${i.id}`,
    }));
    const avail = formats.find((f: any) => f.available);
    const holds = formats.filter((f: any) => f.owned && !f.available).sort((a: any, b: any) => (a.waitDays ?? 1e9) - (b.waitDays ?? 1e9))[0];
    const withCover = items.find((i: any) => i.covers);
    const withDesc = items.find((i: any) => i.fullDescription || i.description);
    const yr = items[0]?.publishDate ? Number(String(items[0].publishDate).slice(0, 4)) : 0;
    return {
      matched: true,
      status: avail ? "borrow_now" : holds ? "hold" : "none",
      formats,
      best: avail ?? holds,
      cover: withCover?.covers?.cover150Wide?.href ?? withCover?.covers?.cover300Wide?.href,
      description: cleanDesc(withDesc?.fullDescription ?? withDesc?.description),
      year: yr > 1000 ? yr : undefined,
    };
  } catch (_) { return null; }
}

async function mclPrint(title: string, author: string): Promise<MclResult | null> {
  try {
    const u = `https://multcolib.bibliocommons.com/v2/search?query=${E((title + " " + author).trim())}&searchType=smart&locale=en-US&f_FORMAT=BK`;
    const r = await fetch(u, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const html = await r.text();
    let bibs: Record<string, any> = {};
    const isoRe = /<script[^>]*data-iso-key="[^"]*"[^>]*>([\s\S]*?)<\/script>/gi;
    let im: RegExpExecArray | null;
    while ((im = isoRe.exec(html))) {
      try { const j = JSON.parse(im[1]); if (j?.entities?.bibs) bibs = j.entities.bibs; } catch (_) { /* ignore */ }
    }
    const pos = new Map<string, number>();
    const ids: string[] = [];
    const re = /\/v2\/record\/(S\d+C\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) if (!pos.has(m[1])) { pos.set(m[1], m.index); ids.push(m[1]); }
    const matches: { id: string; available: boolean; format: string; holds?: number; url: string }[] = [];
    for (let n = 0; n < Math.min(ids.length, 6); n++) {
      const start = pos.get(ids[n])!;
      const end = n + 1 < ids.length ? pos.get(ids[n + 1])! : html.length;
      const raw = html.slice(start, end);
      const text = raw.replace(/<[^>]+>/g, "");
      const pick = (rx: RegExp) => text.match(rx) ?? raw.match(rx);
      const a = pick(/availability for (.+?), ([^,]+?), (Available|All copies in use|Unavailable|Not available|Coming soon|On order|In transit|Held for you)/);
      if (!a) continue;
      if (!titlesMatch(title, a[1])) continue;
      const au = raw.match(/searchType=author[^>]*>\s*([^<]+?)\s*</);
      const bibAuthor = bibs[ids[n]]?.briefInfo?.authors?.[0];
      if (!authorsMatch(author, au?.[1] ?? bibAuthor)) continue;
      const h = text.match(/Holds:\s*(\d+)\s*on\s*(\d+)\s*cop(?:y|ies)/i);
      matches.push({
        id: ids[n],
        available: a[3] === "Available",
        format: a[2],
        holds: h ? Number(h[1]) : bibs[ids[n]]?.availability?.heldCopies,
        url: `https://multcolib.bibliocommons.com/v2/record/${ids[n]}`,
      });
    }
    if (!matches.length) return { matched: false, status: "none" };
    const chosen = matches.find((x) => x.available) ?? matches.sort((a, b) => (a.holds ?? 1e9) - (b.holds ?? 1e9))[0];
    const bi = bibs[chosen.id]?.briefInfo;
    const pubYr = bi?.publicationDate ? Number(String(bi.publicationDate).match(/\d{4}/)?.[0] ?? 0) : 0;
    return {
      matched: true,
      status: chosen.available ? "borrow_now" : "hold",
      format: chosen.format,
      holds: chosen.holds,
      url: chosen.url,
      cover: bi?.jacket?.large || bi?.jacket?.medium || bi?.jacket?.small || undefined,
      description: cleanDesc(bi?.description),
      year: pubYr > 1000 ? pubYr : undefined,
      isbn: Array.isArray(bi?.isbns) && bi.isbns.length ? String(bi.isbns[0]) : undefined,
    };
  } catch (_) { return null; }
}

async function appleVerify(title: string, author: string): Promise<{ matched: boolean; cover?: string; description?: string; year?: number }> {
  try {
    const r = await fetch(`https://itunes.apple.com/search?term=${E((title + " " + author).trim())}&entity=ebook&country=us&lang=en_us&limit=5`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return { matched: false };
    const j = await r.json();
    const hit = (j.results ?? []).find((i: any) => titlesMatch(title, i.trackName) && authorsMatch(author, i.artistName));
    if (!hit) return { matched: false };
    const yr = hit.releaseDate ? Number(String(hit.releaseDate).slice(0, 4)) : 0;
    return {
      matched: true,
      cover: hit.artworkUrl100 ? String(hit.artworkUrl100).replace("100x100bb", "300x300bb") : undefined,
      description: cleanDesc(hit.description),
      year: yr > 1000 ? yr : undefined,
    };
  } catch (_) {
    return { matched: false };
  }
}

async function olVerify(title: string, author: string): Promise<{ matched: boolean; key?: string; cover?: string; year?: number; isbn?: string }> {
  try {
    const r = await fetch(
      `https://openlibrary.org/search.json?title=${E(title)}${author ? `&author=${E(author)}` : ""}&limit=5&fields=key,title,subtitle,author_name,cover_i,first_publish_year,isbn`,
      { headers: { "User-Agent": "BookFinder/1.0" }, signal: AbortSignal.timeout(4000) },
    );
    if (!r.ok) return { matched: false };
    const j = await r.json();
    const hit = (j.docs ?? []).find((d: any) => titlesMatch(title, d.title) && authorsMatch(author, (d.author_name ?? []).join(" ")));
    if (!hit) return { matched: false };
    const isbn = Array.isArray(hit.isbn) && hit.isbn.length
      ? String(hit.isbn.find((x: string) => String(x).length === 13) ?? hit.isbn[0])
      : undefined;
    return {
      matched: true,
      key: hit.key,
      cover: hit.cover_i ? `https://covers.openlibrary.org/b/id/${hit.cover_i}-M.jpg` : undefined,
      year: typeof hit.first_publish_year === "number" && hit.first_publish_year > 1000 ? hit.first_publish_year : undefined,
      isbn,
    };
  } catch (_) {
    return { matched: false };
  }
}

async function syndeticsSummary(isbn?: string): Promise<string | undefined> {
  if (!isbn) return undefined;
  try {
    const r = await fetch(`https://secure.syndetics.com/index.aspx?isbn=${E(isbn)}/SUMMARY.XML&client=multp&type=xw12`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return undefined;
    const xml = await r.text();
    return cleanDesc(xml.match(/<Fld520[^>]*>[\s\S]*?<a>([\s\S]*?)<\/a>/i)?.[1]);
  } catch (_) {
    return undefined;
  }
}

async function olWorkDesc(workKey?: string): Promise<string | undefined> {
  if (!workKey) return undefined;
  try {
    const r = await fetch(`https://openlibrary.org${workKey}.json`, {
      headers: { "User-Agent": "BookFinder/1.0" },
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return undefined;
    const j = await r.json();
    const raw = typeof j?.description === "string" ? j.description : j?.description?.value;
    return cleanDesc(raw);
  } catch (_) {
    return undefined;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const k = req.headers.get("x-app-key") ?? url.searchParams.get("k") ?? body.k ?? null;
  if (!authOk(k)) return out({ error: "unauthorized" }, 401);

  const apiKey = Deno.env.get("Gemini_API_Key") ?? Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) return out({ error: "Gemini_API_Key secret is not set" }, 503);

  const userPrompt = String(url.searchParams.get("q") ?? body.prompt ?? "").trim().slice(0, 1000);
  if (!userPrompt) return out({ error: "Describe what kind of books you're looking for" }, 400);

  const exclude: { title: string; author?: string }[] = Array.isArray(body.exclude) ? body.exclude.slice(0, 800) : [];
  const [{ data: gr }, catalogSeeds] = await Promise.all([
    sb.from("source_results").select("data").eq("query_norm", "goodreads").eq("source", "read").maybeSingle(),
    discoverCatalogCandidates(userPrompt),
  ]);
  const readList: { title?: string }[] = Array.isArray(gr?.data) ? gr.data : [];
  const seenTitles = new Set<string>([
    ...exclude.map((x) => tkey(x.title)),
    ...readList.map((x) => tkey(x.title)),
  ].filter(Boolean));

  const groundedHints = catalogSeeds
    .filter((c) => !seenTitles.has(tkey(c.title)))
    .slice(0, 20)
    .map((c) => `- "${c.title}" by ${c.author}`)
    .join("\n");

  const aiPrompt = [
    "You are a helpful librarian and book recommender.",
    "Recommend 10 to 12 real, verifiable published books in English that specifically match the user's request.",
    "CRITICAL: Only recommend real published books with exact, accurate titles and authors. Never invent titles or pair an author with a title they did not write (every pick will be verified against real library catalogs and discarded if not found).",
    groundedHints
      ? `\nVerified catalog books matching keywords (select any from this list that genuinely fit the user's request, and supplement only with real, well-known books you are certain exist):\n${groundedHints}\n`
      : "",
    "For each book, give a concise 1-sentence `why` explaining how it fits the request.",
    "Also provide a brief 1-sentence `note` summarizing your picks.",
    `\nUser request: ${userPrompt}`,
  ].join(" ");

  try {
    const resp = await callGemini(apiKey, aiPrompt);
    const rawText = extractText(resp);
    let parsed: { note?: string; books?: { title: string; author: string; why: string }[] } = {};
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      const m = rawText.match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    }

    const dedup = new Set<string>();
    const picks: { title: string; author: string; why: string[] }[] = [];
    for (const b of parsed.books ?? []) {
      const title = String(b?.title ?? "").trim();
      const author = String(b?.author ?? "").trim();
      const why = String(b?.why ?? "").trim();
      if (!title || seenTitles.has(tkey(title))) continue;
      const key = `${tkey(title)}|${surname(author)}`;
      if (dedup.has(key)) continue;
      dedup.add(key);
      picks.push({ title, author, why: why ? [why] : [] });
      if (picks.length >= 12) break;
    }

    const verifiedList = await Promise.all(
      picks.map(async (c) => {
        const [lib, mcl, app, ol] = await Promise.all([
          libby(c.title, c.author),
          mclPrint(c.title, c.author),
          appleVerify(c.title, c.author),
          olVerify(c.title, c.author),
        ]);
        const isReal = Boolean(lib?.matched || mcl?.matched || app.matched || ol.matched);
        if (!isReal) return null;
        const isbn = mcl?.isbn ?? ol.isbn;
        let description = mcl?.description ?? app.description ?? lib?.description;
        if (!description || /(\.\.\.|…)\s*$/.test(description)) {
          const full = (await syndeticsSummary(isbn)) ?? (await olWorkDesc(ol.key));
          if (full && (!description || full.length > description.length)) description = full;
        }
        const cover =
          lib?.cover ??
          mcl?.cover ??
          app.cover ??
          ol.cover ??
          (isbn ? `https://covers.openlibrary.org/b/isbn/${E(isbn)}-M.jpg?default=false` : undefined);
        const year = mcl?.year ?? ol.year ?? lib?.year ?? app.year;
        return {
          ...c,
          year,
          isbn,
          cover,
          description,
          libby: lib,
          mcl,
        };
      }),
    );

    const valid = verifiedList.filter((x): x is NonNullable<typeof x> => x !== null).slice(0, 10);

    const rank = (c: { libby?: { status?: string } | null; mcl?: MclResult | null }) => {
      if (c.libby?.status === "borrow_now" || c.mcl?.status === "borrow_now") return 0;
      if (c.libby?.status === "hold" || c.mcl?.status === "hold") return 1;
      return 2;
    };
    const items = valid.sort((a, b) => rank(a) - rank(b));

    return out({ prompt: userPrompt, note: String(parsed.note ?? "").trim(), count: items.length, items });
  } catch (e) {
    return out({ error: String((e as Error).message ?? e) }, 502);
  }
});

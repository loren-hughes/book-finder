import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const authOk = (k: string | null) => {
  const raw = Deno.env.get("APP_ACCESS_KEY") ?? "";
  const keys = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return !!k && keys.includes(k);
};

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
const UA = "Mozilla/5.0 (compatible; BookFinder/1.0)";
const E = encodeURIComponent;
const out = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: H });

const norm = (s?: string) =>
  (s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

const surname = (a?: string) => {
  if (!a) return "";
  const first = a.split(/,|&|\band\b/i)[0].trim();
  const s = a.includes(",") ? a.split(",")[0] : first.split(/\s+/).pop()!;
  return norm(s);
};

const sameWork = (t1?: string, a1?: string, t2?: string, a2?: string) => {
  const x = norm(t1).replace(/^(the|a|an) /, "");
  const y = norm(t2).replace(/^(the|a|an) /, "");
  if (!x || !y) return false;
  if (x !== y && !x.startsWith(y + " ") && !y.startsWith(x + " ")) return false;
  const s1 = surname(a1), s2 = surname(a2);
  return !s1 || !s2 || s1 === s2;
};

const cleanHtml = (s?: string) => (s ?? "").replace(/<[^>]+>/g, " ").replace(/&[a-z0-9#]+;/gi, " ").replace(/\s+/g, " ").trim();

const isLikelyNonEnglish = (title?: string, description?: string) => {
  const t = cleanHtml(title);
  const d = cleanHtml(description);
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
  const nt = norm(t);
  if (/\b(guia|para|del|las|los|una|como|exorcismo|minha|melhor|amiga|apoyo|matar|vampiros|edicion|espanol|traduction|ausgabe|signor|signora|senor|senora)\b/i.test(nt)) return true;
  return false;
};

async function fetchAppleBooks(q: string) {
  const r = await fetch(`https://itunes.apple.com/search?term=${E(q)}&entity=ebook&country=us&lang=en_us&limit=25`, { signal: AbortSignal.timeout(7000) });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results ?? []).map((i: any) => ({
    title: String(i.trackName ?? "").trim(),
    author: String(i.artistName ?? "").trim(),
    description: i.description ? String(i.description) : undefined,
    releaseDate: i.releaseDate ? String(i.releaseDate).slice(0, 10) : undefined,
    cover: i.artworkUrl100 ? String(i.artworkUrl100).replace("100x100bb", "300x300bb") : undefined,
    url: i.trackViewUrl,
    multiAuthor: String(i.artistName ?? "").split(",").length > 3,
  })).filter((x: any) => x.title && !isLikelyNonEnglish(x.title, x.description));
}

async function checkLibraryFormats(title: string, author?: string) {
  const q = `${title} ${author ?? ""}`.trim();
  const found: any[] = [];
  try {
    const r = await fetch(`https://thunder.api.overdrive.com/v2/libraries/multcolib/media?query=${E(q)}&perPage=8&page=1&x-client-id=dewey`, { signal: AbortSignal.timeout(5000) });
    if (r.ok) {
      const j = await r.json();
      for (const i of j.items ?? []) {
        if (i.isOwned && sameWork(title, author, i.title, i.firstCreatorName)) {
          found.push({
            source: "libby",
            format: i.type?.name ?? "Digital",
            available: !!i.isAvailable,
            holds: i.holdsCount,
            waitDays: i.isAvailable ? undefined : i.estimatedWaitDays,
            url: `https://multcolib.overdrive.com/media/${i.id}`,
          });
        }
      }
    }
  } catch (_) { /* ignore */ }
  try {
    const r = await fetch(`https://multcolib.bibliocommons.com/v2/search?query=${E(q)}&searchType=smart&locale=en-US`, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      signal: AbortSignal.timeout(7000),
    });
    if (r.ok) {
      const html = await r.text();
      const isoRe = /<script[^>]*data-iso-key="[^"]*"[^>]*>([\s\S]*?)<\/script>/gi;
      let im: RegExpExecArray | null;
      let bibs: Record<string, any> = {};
      while ((im = isoRe.exec(html))) {
        try { const j = JSON.parse(im[1]); if (j?.entities?.bibs) bibs = j.entities.bibs; } catch (_) { /* skip */ }
      }
      for (const [bid, bib] of Object.entries(bibs) as [string, any][]) {
        const b = bib?.briefInfo;
        const av = bib?.availability;
        if (b?.title && sameWork(title, author, b.title, b.authors?.[0])) {
          found.push({
            source: "mcl",
            format: b.format,
            available: av?.status === "AVAILABLE" || av?.statusType === "AVAILABLE" || (av?.availableCopies ?? 0) > 0,
            holds: av?.heldCopies,
            url: `https://multcolib.bibliocommons.com/v2/record/${bid}`,
          });
        }
      }
    }
  } catch (_) { /* ignore */ }
  return found;
}

async function getSettings() {
  const { data } = await sb.from("alert_settings").select("ntfy_topic, cron_secret, vapid_public, vapid_private").eq("id", "default").maybeSingle();
  return {
    ntfyTopic: (data?.ntfy_topic || Deno.env.get("NTFY_TOPIC") || "").trim(),
    cronSecret: (data?.cron_secret || "").trim(),
    vapidPublic: (data?.vapid_public || "").trim(),
    vapidPrivate: (data?.vapid_private || "").trim(),
  };
}

async function sendWebPush(settings: { vapidPublic: string; vapidPrivate: string }, title: string, body: string) {
  if (!settings.vapidPublic || !settings.vapidPrivate) return { sentCount: 0, error: "VAPID keys not configured" };
  const { data: subs } = await sb.from("push_subscriptions").select("*");
  if (!subs?.length) return { sentCount: 0, error: "No subscribed devices yet" };
  webpush.setVapidDetails("mailto:alerts@bookfinder.app", settings.vapidPublic, settings.vapidPrivate);
  const payload = JSON.stringify({ title, body, url: "/#alerts" });
  let sentCount = 0;
  let lastErr = "";
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
      sentCount++;
    } catch (e: any) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) {
        await sb.from("push_subscriptions").delete().eq("id", s.id);
      }
      lastErr = e?.message || `HTTP ${code || "error"}`;
    }
  }
  return { sentCount, total: subs.length, error: sentCount ? undefined : lastErr };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const url = new URL(req.url);
  const k = req.headers.get("x-app-key") ?? url.searchParams.get("k");
  const cronHdr = req.headers.get("x-cron-secret") ?? "";
  const settings = await getSettings();
  const isCron = !!cronHdr && !!settings.cronSecret && cronHdr === settings.cronSecret;
  if (!authOk(k) && !isCron) return out({ error: "unauthorized" }, 401);

  const action = url.searchParams.get("action") ?? "list";
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (action === "list") {
    const [{ data: books }, { data: authors }, { count: pushCount }] = await Promise.all([
      sb.from("watch_books").select("*").order("created_at", { ascending: false }),
      sb.from("watch_authors").select("*").order("created_at", { ascending: false }),
      sb.from("push_subscriptions").select("id", { count: "exact", head: true }),
    ]);
    return out({ books: books ?? [], authors: authors ?? [], vapidPublic: settings.vapidPublic, pushCount: pushCount ?? 0 });
  }

  if (action === "subscribe") {
    const endpoint = String(body.endpoint ?? "").trim();
    const p256dh = String(body.keys?.p256dh ?? "").trim();
    const auth = String(body.keys?.auth ?? "").trim();
    if (!endpoint || !p256dh || !auth) return out({ error: "invalid push subscription" }, 400);
    const { error } = await sb.from("push_subscriptions").upsert({
      endpoint, p256dh, auth, user_agent: req.headers.get("user-agent") ?? null,
    }, { onConflict: "endpoint" });
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (action === "unsubscribe") {
    const endpoint = String(body.endpoint ?? "").trim();
    if (!endpoint) return out({ error: "endpoint required" }, 400);
    await sb.from("push_subscriptions").delete().eq("endpoint", endpoint);
    return out({ ok: true });
  }

  if (action === "test_push") {
    const res = await sendWebPush(settings, "Book Finder Test", "Phone push notifications are working! Daily checks run at 8:00 AM PT.");
    return out({ ok: res.sentCount > 0, ...res });
  }

  if (action === "watch_book") {
    const title = String(body.title ?? url.searchParams.get("title") ?? "").trim();
    const author = String(body.author ?? url.searchParams.get("author") ?? "").trim();
    const releaseDate = String(body.releaseDate ?? url.searchParams.get("releaseDate") ?? "").trim() || null;
    const cover = String(body.cover ?? url.searchParams.get("cover") ?? "").trim() || null;
    if (!title) return out({ error: "title required" }, 400);
    const qn = `${norm(title)}|${surname(author)}`;
    const { data, error } = await sb.from("watch_books").upsert({
      title, author: author || null, query_norm: qn, release_date: releaseDate, cover, status: "watching",
    }, { onConflict: "query_norm" }).select().single();
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true, book: data });
  }

  if (action === "unwatch_book") {
    const id = String(body.id ?? url.searchParams.get("id") ?? "").trim();
    if (!id) return out({ error: "id required" }, 400);
    const { error } = await sb.from("watch_books").delete().eq("id", id);
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (action === "dismiss") {
    const id = String(body.id ?? url.searchParams.get("id") ?? "").trim();
    if (!id) return out({ error: "id required" }, 400);
    const { error } = await sb.from("watch_books").update({ status: "dismissed" }).eq("id", id);
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (action === "watch_author") {
    const author = String(body.author ?? url.searchParams.get("author") ?? "").trim();
    if (!author) return out({ error: "author required" }, 400);
    const an = norm(author);
    const sn = surname(author);
    const items = await fetchAppleBooks(author);
    const matching = items.filter((i: any) => !i.multiAuthor && (!sn || norm(i.author).includes(sn)));
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = matching.filter((i: any) => i.releaseDate && i.releaseDate > today);
    const knownTitles = [...new Set(matching.map((i: any) => norm(i.title)))];
    const { data, error } = await sb.from("watch_authors").upsert({
      author, author_norm: an, known_titles: knownTitles, last_checked_at: new Date().toISOString(),
    }, { onConflict: "author_norm" }).select().single();
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true, author: data, upcoming });
  }

  if (action === "unwatch_author") {
    const id = String(body.id ?? url.searchParams.get("id") ?? "").trim();
    if (!id) return out({ error: "id required" }, 400);
    const { error } = await sb.from("watch_authors").delete().eq("id", id);
    if (error) return out({ error: error.message }, 500);
    return out({ ok: true });
  }

  if (action === "check") {
    const [{ data: books }, { data: authors }] = await Promise.all([
      sb.from("watch_books").select("*"),
      sb.from("watch_authors").select("*"),
    ]);
    const now = new Date().toISOString();
    const newFinds: any[] = [];

    for (const b of books ?? []) {
      if (b.status === "dismissed") continue;
      if (b.status === "watching" || b.status === "new_release") {
        const fmts = await checkLibraryFormats(b.title, b.author);
        if (fmts.length > 0) {
          await sb.from("watch_books").update({
            status: "found", found_formats: fmts, last_checked_at: now, notified_at: now,
          }).eq("id", b.id);
          newFinds.push({ id: b.id, kind: "book_found", title: b.title, author: b.author, formats: fmts });
        } else {
          await sb.from("watch_books").update({ last_checked_at: now }).eq("id", b.id);
        }
      }
    }

    const cutoff = new Date(Date.now() - 90 * 86400e3).toISOString().slice(0, 10);
    for (const a of authors ?? []) {
      const items = await fetchAppleBooks(a.author);
      const sn = surname(a.author);
      const known = new Set<string>(Array.isArray(a.known_titles) ? a.known_titles : []);
      const matching = items.filter((i: any) => !i.multiAuthor && (!sn || norm(i.author).includes(sn)));
      for (const it of matching) {
        const nt = norm(it.title);
        if (!nt || known.has(nt)) continue;
        known.add(nt);
        if (isLikelyNonEnglish(it.title, it.description)) continue;
        if (it.releaseDate && it.releaseDate < cutoff) continue;
        const qn = `${nt}|${sn}`;
        const fmts = await checkLibraryFormats(it.title, a.author);
        const status = fmts.length ? "found" : "new_release";
        const { data: upserted } = await sb.from("watch_books").upsert({
          title: it.title, author: a.author, query_norm: qn, release_date: it.releaseDate ?? null,
          cover: it.cover ?? null, status, found_formats: fmts.length ? fmts : null,
          last_checked_at: now, notified_at: now,
        }, { onConflict: "query_norm" }).select("id").maybeSingle();
        newFinds.push({ id: upserted?.id, kind: "author_new_book", title: it.title, author: a.author, releaseDate: it.releaseDate, inLibrary: fmts.length > 0 });
      }
      await sb.from("watch_authors").update({ known_titles: [...known], last_checked_at: now }).eq("id", a.id);
    }

    if (newFinds.length) {
      const lines = newFinds.map((f) =>
        f.kind === "book_found"
          ? `Now at Multnomah/Libby: ${f.title}${f.author ? ` (${f.author})` : ""}`
          : `New book by ${f.author}: ${f.title}${f.releaseDate ? ` (releases ${f.releaseDate})` : ""}`
      );
      await sendWebPush(settings, "Book Finder Alert", lines.join("\n"));
    }

    const [{ data: updatedBooks }, { data: updatedAuthors }] = await Promise.all([
      sb.from("watch_books").select("*").order("created_at", { ascending: false }),
      sb.from("watch_authors").select("*").order("created_at", { ascending: false }),
    ]);
    return out({
      checkedBooks: (books ?? []).length,
      checkedAuthors: (authors ?? []).length,
      newFinds,
      books: updatedBooks ?? [],
      authors: updatedAuthors ?? [],
      vapidPublic: settings.vapidPublic,
    });
  }

  return out({ error: "unknown action" }, 400);
});
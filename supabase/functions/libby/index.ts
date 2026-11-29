import { createClient } from "npm:@supabase/supabase-js@2";

const authOk = (k: string | null) => {
  const raw = Deno.env.get("APP_ACCESS_KEY") ?? "";
  const keys = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return !!k && keys.includes(k);
};

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });

const SENTRY = "https://sentry.libbyapp.com";
const VANDAL = "https://vandal.libbyapp.com";
const THUNDER = "https://thunder.api.overdrive.com";
const LIBBY_LIBRARY = "multcolib";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TAG_CACHE_TTL = 5 * 60 * 1000;
const REFRESH_INTERVAL = 12 * 60 * 60 * 1000;

interface StoredAuth {
  identity: string;
  cards?: any[];
  refreshedAt?: number;
  linkedAt?: string;
}

function libbyHeaders(identity?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "User-Agent": UA,
    Accept: "application/json",
    Origin: "https://libbyapp.com",
    Referer: "https://libbyapp.com/",
    ...(identity ? { Authorization: `Bearer ${identity}` } : {}),
    ...extra,
  };
}

function encodeTagName(name: string): string {
  const bytes = new TextEncoder().encode(name || "tag");
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return encodeURIComponent(btoa(bin));
}

function tagKind(behaviors: Record<string, unknown> | undefined): string {
  if (!behaviors || typeof behaviors !== "object") return "custom";
  if ("borrowed" in behaviors) return "borrowed";
  if ("sampled" in behaviors) return "sampled";
  if ("notify-me" in behaviors) return "notify-me";
  if ("wish-list-sync" in behaviors) return "wishlist";
  return "custom";
}

function flipSortAuthor(s?: string): string {
  if (!s) return "";
  const idx = s.indexOf(",");
  if (idx > 0) {
    const last = s.slice(0, idx).trim();
    const rest = s.slice(idx + 1).trim();
    return rest ? `${rest} ${last}` : last;
  }
  return s.trim();
}

const norm = (s?: string) =>
  (s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const surname = (a?: string) => {
  if (!a) return "";
  const s = a.includes(",") ? a.split(",")[0] : a.trim().split(/\s+/).pop()!;
  return norm(s);
};

async function getStoredAuth(): Promise<StoredAuth | null> {
  const { data } = await sb
    .from("source_results")
    .select("data")
    .eq("query_norm", "libby_oauth")
    .eq("source", "token")
    .maybeSingle();
  if (data?.data?.identity) return data.data as StoredAuth;
  const envTok = Deno.env.get("LIBBY_IDENTITY_TOKEN");
  if (envTok) return { identity: envTok };
  return null;
}

async function saveStoredAuth(tok: StoredAuth) {
  await sb.from("source_results").upsert({
    query_norm: "libby_oauth",
    source: "token",
    data: tok,
    fetched_at: new Date().toISOString(),
  });
}

async function bustTagsCache() {
  await sb.from("source_results").delete().eq("query_norm", "libby_tags_cache").eq("source", "index");
}

async function createAnonymousChip(): Promise<string> {
  const r = await fetch(`${SENTRY}/chip?client=dewey`, {
    method: "POST",
    headers: libbyHeaders(),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.identity) throw new Error(`Libby chip failed (${r.status})`);
  return String(j.identity);
}

async function refreshChip(identity: string): Promise<string> {
  const r = await fetch(`${SENTRY}/chip?client=dewey`, {
    method: "POST",
    headers: libbyHeaders(identity),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.identity) throw new Error(`Libby refresh failed (${r.status})`);
  return String(j.identity);
}

async function syncAccount(identity: string): Promise<any> {
  const r = await fetch(`${SENTRY}/chip/sync`, {
    headers: libbyHeaders(identity),
    signal: AbortSignal.timeout(12000),
  });
  if (r.status === 401 || r.status === 403) throw new Error("not_connected");
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Libby sync failed (${r.status})`);
  return j;
}

async function activeSession(forceSync = false): Promise<{ identity: string; card: any; cards: any[] }> {
  const stored = await getStoredAuth();
  if (!stored?.identity) throw new Error("not_connected");
  let identity = stored.identity;
  let cards = Array.isArray(stored.cards) ? stored.cards : [];
  const needRefresh = Date.now() - (stored.refreshedAt ?? 0) > REFRESH_INTERVAL;
  if (needRefresh || forceSync || !cards.length) {
    try {
      const nextId = await refreshChip(identity);
      identity = nextId;
    } catch (_) {
      // Keep existing identity if refresh had a transient hiccup; sync will validate
    }
    const sync = await syncAccount(identity);
    cards = Array.isArray(sync.cards) ? sync.cards : cards;
    await saveStoredAuth({
      identity,
      cards,
      refreshedAt: Date.now(),
      linkedAt: stored.linkedAt ?? new Date().toISOString(),
    });
  }
  const card =
    cards.find((c: any) => String(c.advantageKey ?? "").toLowerCase() === LIBBY_LIBRARY) ?? cards[0] ?? null;
  return { identity, card, cards };
}

async function vandalReq(
  identity: string,
  urlStr: string,
  init: { method?: string; body?: string; extraHeaders?: Record<string, string>; timeoutMs?: number } = {},
): Promise<Response> {
  const doFetch = (tok: string) =>
    fetch(urlStr, {
      method: init.method ?? "GET",
      ...(init.body !== undefined ? { body: init.body } : {}),
      headers: libbyHeaders(tok, init.extraHeaders ?? {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 12000),
    });
  let r = await doFetch(identity);
  if (r.status === 401 || r.status === 403) {
    const refreshed = await activeSession(true);
    r = await doFetch(refreshed.identity);
    if (r.status === 401 || r.status === 403) throw new Error("not_connected");
  }
  return r;
}

async function fetchTagList(identity: string): Promise<any[]> {
  const r = await vandalReq(identity, `${VANDAL}/tags`, { timeoutMs: 10000 });
  const j = await r.json().catch(() => ({}));
  if (r.status === 404 && j?.result === "no_collection_for_chip") return [];
  if (!r.ok) throw new Error(`Libby tags failed (${r.status})`);
  return Array.isArray(j.tags) ? j.tags : [];
}

async function fetchSingleTagPage(
  identity: string,
  uuid: string,
  name: string,
  start: number,
  end: number,
  sort = "newest",
): Promise<any> {
  const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(name)}?enc=1&sort=${encodeURIComponent(sort)}&range=${start}...${end}`;
  const r = await vandalReq(identity, u, { timeoutMs: 12000 });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Libby tag read failed (${r.status})`);
  return j.tag ?? j;
}

async function resolveOverdriveTitleId(title: string, author?: string): Promise<string | null> {
  async function searchThunder(t: string): Promise<any[]> {
    const q = `${t} ${author ?? ""}`.trim();
    if (!q) return [];
    const u = `${THUNDER}/v2/libraries/${LIBBY_LIBRARY}/media?query=${encodeURIComponent(q)}&perPage=10&page=1&show=all&x-client-id=dewey`;
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const j = await r.json().catch(() => ({}));
    return Array.isArray(j.items) ? j.items : [];
  }
  let items = await searchThunder(title);
  if (!items.length && /[:—(]/.test(title)) {
    const shortTitle = title.split(/[:—(]/)[0].trim();
    if (shortTitle) items = await searchThunder(shortTitle);
  }
  if (!items.length) return null;
  const nt = norm(title).replace(/^(the|a|an) /, "");
  const shortNt = norm(title.split(/[:—(]/)[0]).replace(/^(the|a|an) /, "");
  const sa = surname(author);
  const match = items.find((it) => {
    const itTitle = norm(it.title).replace(/^(the|a|an) /, "");
    if (!itTitle || !nt) return false;
    const titleOk =
      itTitle === nt ||
      itTitle.startsWith(nt) ||
      nt.startsWith(itTitle) ||
      (shortNt && (itTitle === shortNt || itTitle.startsWith(shortNt)));
    const itSa = surname(it.firstCreatorName);
    const authorOk = !sa || !itSa || sa === itSa;
    return titleOk && authorOk;
  });
  return String((match ?? items[0]).id ?? "") || null;
}

async function enrichMediaBulk(ids: string[]): Promise<Record<string, any>> {
  const map: Record<string, any> = {};
  const uniq = [...new Set(ids.filter((x) => /^\d+$/.test(x)))].slice(0, 100);
  const batches: string[][] = [];
  for (let i = 0; i < uniq.length; i += 25) batches.push(uniq.slice(i, i + 25));
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const u = `${THUNDER}/v2/libraries/${LIBBY_LIBRARY}/media/bulk?titleIds=${batch.join(",")}&x-client-id=dewey`;
        const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return;
        const j = await r.json().catch(() => ({}));
        for (const it of j.items ?? []) {
          const id = String(it.id ?? "");
          if (!id) continue;
          const ds = it.detailedSeries;
          const series = ds?.seriesName
            ? ds.readingOrder
              ? `${ds.seriesName} #${ds.readingOrder}`
              : ds.seriesName
            : it.series || undefined;
          map[id] = {
            title: it.title,
            author: it.firstCreatorName,
            format: it.type?.name,
            owned: !!it.isOwned,
            available: !!it.isAvailable,
            availCopies: it.availableCopies,
            totalCopies: it.ownedCopies,
            holds: it.holdsCount,
            waitDays: it.isAvailable ? undefined : it.estimatedWaitDays,
            cover: it.covers?.cover150Wide?.href ?? it.covers?.cover300Wide?.href,
            series,
            url: `https://${LIBBY_LIBRARY}.overdrive.com/media/${id}`,
          };
        }
      } catch (_) {
        /* ignore batch failure */
      }
    }),
  );
  return map;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const key = req.headers.get("x-app-key") ?? url.searchParams.get("k") ?? body.k ?? null;
  if (!authOk(key)) return out({ error: "unauthorized" }, 401);

  const action = String(url.searchParams.get("action") ?? body.action ?? "status");

  try {
    if (action === "status") {
      const stored = await getStoredAuth();
      if (!stored?.identity) return out({ connected: false });
      const cards = Array.isArray(stored.cards) ? stored.cards : [];
      const primary =
        cards.find((c: any) => String(c.advantageKey ?? "").toLowerCase() === LIBBY_LIBRARY) ?? cards[0];
      return out({
        connected: true,
        cardCount: cards.length,
        libraryName: primary?.library?.name ?? primary?.cardName ?? undefined,
        linkedAt: stored.linkedAt,
      });
    }

    if (action === "pair_start") {
      const identity = await createAnonymousChip();
      const r = await fetch(`${SENTRY}/chip/clone/code?role=pointer`, {
        headers: libbyHeaders(identity),
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j?.code) {
        return out({ error: "Could not request a setup code from Libby", detail: j }, 502);
      }
      const pending = {
        identity,
        code: String(j.code),
        expiry: j.expiry ? Number(j.expiry) : undefined,
        createdAt: Date.now(),
      };
      await sb.from("source_results").upsert({
        query_norm: "libby_oauth",
        source: "pending",
        data: pending,
        fetched_at: new Date().toISOString(),
      });
      return out({ code: pending.code, expiry: pending.expiry });
    }

    if (action === "pair_poll") {
      const { data } = await sb
        .from("source_results")
        .select("data")
        .eq("query_norm", "libby_oauth")
        .eq("source", "pending")
        .maybeSingle();
      const pending = data?.data;
      if (!pending?.identity || !pending?.code) {
        return out({ error: "no_pending_code" }, 400);
      }
      const r = await fetch(
        `${SENTRY}/chip/clone/code?role=pointer&code=${encodeURIComponent(String(pending.code))}`,
        { headers: libbyHeaders(pending.identity), signal: AbortSignal.timeout(10000) },
      );
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return out({ connected: false, error: `poll_${r.status}` });

      if (j.result === "fulfilled" && j.blessing && j.blessing !== "failure") {
        const cr = await fetch(`${SENTRY}/chip/clone`, {
          method: "POST",
          headers: libbyHeaders(pending.identity, { "Content-Type": "application/x-www-form-urlencoded" }),
          body: new URLSearchParams({ blessing: String(j.blessing) }).toString(),
          signal: AbortSignal.timeout(10000),
        });
        if (!cr.ok) {
          const txt = await cr.text().catch(() => "");
          return out({ error: `Clone failed (${cr.status}): ${txt.slice(0, 200)}` }, 502);
        }
        const finalIdentity = await refreshChip(pending.identity);
        const sync = await syncAccount(finalIdentity);
        const cards = Array.isArray(sync.cards) ? sync.cards : [];
        if (!cards.length) {
          return out({ error: "Linked to Libby, but no library cards were found on that Libby device." }, 400);
        }
        await saveStoredAuth({
          identity: finalIdentity,
          cards,
          refreshedAt: Date.now(),
          linkedAt: new Date().toISOString(),
        });
        await sb.from("source_results").delete().eq("query_norm", "libby_oauth").eq("source", "pending");
        await bustTagsCache();
        return out({
          connected: true,
          cardCount: cards.length,
          libraryName: cards[0]?.library?.name ?? cards[0]?.cardName,
        });
      }

      if (j.code && String(j.code) !== String(pending.code)) {
        const updated = {
          ...pending,
          code: String(j.code),
          expiry: j.expiry ? Number(j.expiry) : pending.expiry,
        };
        await sb.from("source_results").upsert({
          query_norm: "libby_oauth",
          source: "pending",
          data: updated,
          fetched_at: new Date().toISOString(),
        });
        return out({ connected: false, code: updated.code, expiry: updated.expiry });
      }

      return out({ connected: false, code: pending.code, expiry: pending.expiry });
    }

    if (action === "link_code") {
      const code = String(body.code ?? url.searchParams.get("code") ?? "").replace(/\s+/g, "");
      const rawToken = String(body.token ?? "").trim();

      if (rawToken) {
        const finalIdentity = await refreshChip(rawToken).catch(() => rawToken);
        const sync = await syncAccount(finalIdentity);
        const cards = Array.isArray(sync.cards) ? sync.cards : [];
        if (!cards.length) return out({ error: "No library cards found on that Libby identity." }, 400);
        await saveStoredAuth({
          identity: finalIdentity,
          cards,
          refreshedAt: Date.now(),
          linkedAt: new Date().toISOString(),
        });
        await bustTagsCache();
        return out({ connected: true, cardCount: cards.length });
      }

      if (!/^\d{8}$/.test(code)) {
        return out({ error: "Enter an 8-digit Libby setup code." }, 400);
      }

      const identity = await createAnonymousChip();
      let r = await fetch(`${SENTRY}/chip/clone/code`, {
        method: "POST",
        headers: libbyHeaders(identity, { "Content-Type": "application/json; charset=UTF-8" }),
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(10000),
      });
      let j = await r.json().catch(() => ({}));

      if (!r.ok || (j.result !== "cloned" && !j.blessing)) {
        r = await fetch(`${SENTRY}/chip/clone/code`, {
          method: "POST",
          headers: libbyHeaders(identity, { "Content-Type": "application/x-www-form-urlencoded" }),
          body: new URLSearchParams({ code, role: "pointer" }).toString(),
          signal: AbortSignal.timeout(10000),
        });
        j = await r.json().catch(() => ({}));
      }

      if (j.blessing && j.blessing !== "failure") {
        await fetch(`${SENTRY}/chip/clone`, {
          method: "POST",
          headers: libbyHeaders(identity, { "Content-Type": "application/x-www-form-urlencoded" }),
          body: new URLSearchParams({ blessing: String(j.blessing) }).toString(),
          signal: AbortSignal.timeout(10000),
        });
      } else if (j.result !== "cloned") {
        return out(
          {
            error:
              "Libby rejected that code (codes expire quickly, or your Libby app expects you to enter the code shown above into Libby → Copy To Another Device).",
          },
          400,
        );
      }

      const finalIdentity = await refreshChip(identity);
      const sync = await syncAccount(finalIdentity);
      const cards = Array.isArray(sync.cards) ? sync.cards : [];
      if (!cards.length) {
        return out({ error: "Linked, but no library cards were found on that Libby account." }, 400);
      }
      await saveStoredAuth({
        identity: finalIdentity,
        cards,
        refreshedAt: Date.now(),
        linkedAt: new Date().toISOString(),
      });
      await bustTagsCache();
      return out({ connected: true, cardCount: cards.length });
    }

    if (action === "disconnect") {
      await sb.from("source_results").delete().eq("query_norm", "libby_oauth");
      await bustTagsCache();
      return out({ ok: true, connected: false });
    }

    if (action === "tags") {
      const refresh = url.searchParams.get("refresh") === "1" || body.refresh === true;
      if (!refresh) {
        const { data } = await sb
          .from("source_results")
          .select("data,fetched_at")
          .eq("query_norm", "libby_tags_cache")
          .eq("source", "index")
          .maybeSingle();
        if (data && Date.now() - new Date(data.fetched_at).getTime() < TAG_CACHE_TTL) {
          return out({ ...data.data, cached: true });
        }
      }

      const { identity } = await activeSession();
      const rawTags = await fetchTagList(identity);
      const tags = rawTags.map((t: any) => ({
        uuid: String(t.uuid ?? ""),
        name: String(t.name ?? ""),
        description: String(t.description ?? ""),
        total: Number(t.totalTaggings ?? 0),
        kind: tagKind(t.behaviors),
        createTime: t.createTime,
      })).filter((t) => t.uuid && t.name);

      // Sort custom & actionable smart tags first, autonomous receipt/sample tags last
      const order: Record<string, number> = { custom: 0, "notify-me": 1, wishlist: 2, borrowed: 3, sampled: 4 };
      tags.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || a.name.localeCompare(b.name));

      // Fetch taggings for non-autonomous tags so any book card can immediately show & edit its tags
      const indexable = tags.filter((t) => t.kind !== "borrowed" && t.kind !== "sampled" && t.total > 0);
      const tagMap: Record<string, { titleIds: string[]; books: { id: string; t: string; a: string }[] }> = {};

      await Promise.all(
        indexable.map(async (t) => {
          try {
            const detail = await fetchSingleTagPage(identity, t.uuid, t.name, 0, Math.min(Math.max(t.total, 50), 400));
            const tgs: any[] = Array.isArray(detail?.taggings) ? detail.taggings : [];
            tagMap[t.uuid] = {
              titleIds: tgs.map((x) => String(x.titleId ?? "")).filter(Boolean),
              books: tgs
                .map((x) => ({
                  id: String(x.titleId ?? ""),
                  t: String(x.sortTitle ?? ""),
                  a: flipSortAuthor(x.sortAuthor),
                }))
                .filter((x) => x.id),
            };
          } catch (_) {
            tagMap[t.uuid] = { titleIds: [], books: [] };
          }
        }),
      );

      const payload = { connected: true, tags, tagMap };
      await sb.from("source_results").upsert({
        query_norm: "libby_tags_cache",
        source: "index",
        data: payload,
        fetched_at: new Date().toISOString(),
      });
      return out(payload);
    }

    if (action === "tag_items") {
      const uuid = String(url.searchParams.get("uuid") ?? body.uuid ?? "").trim();
      const name = String(url.searchParams.get("name") ?? body.name ?? "");
      const sort = String(url.searchParams.get("sort") ?? body.sort ?? "newest");
      if (!uuid || !name) return out({ error: "uuid and name required" }, 400);

      const { identity } = await activeSession();
      const allTaggings: any[] = [];
      let tagMeta: any = null;
      const pageSize = 200;
      for (let start = 0; start < 600; start += pageSize) {
        const detail = await fetchSingleTagPage(identity, uuid, name, start, start + pageSize, sort);
        if (!tagMeta) tagMeta = detail;
        const batch: any[] = Array.isArray(detail?.taggings) ? detail.taggings : [];
        allTaggings.push(...batch);
        const total = Number(detail?.totalTaggings ?? batch.length);
        if (batch.length < pageSize || allTaggings.length >= total) break;
      }

      const ids = allTaggings.map((x) => String(x.titleId ?? "")).filter(Boolean);
      const mediaMap = await enrichMediaBulk(ids);

      const items = allTaggings.map((x) => {
        const id = String(x.titleId ?? "");
        const m = mediaMap[id];
        return {
          titleId: id,
          title: m?.title ?? x.sortTitle ?? "Untitled",
          author: m?.author ?? flipSortAuthor(x.sortAuthor),
          format:
            m?.format ??
            (x.titleFormat === "audiobook" ? "Audiobook" : x.titleFormat === "magazine" ? "Magazine" : "Ebook"),
          taggedAt: x.createTime ? new Date(Number(x.createTime)).toISOString().slice(0, 10) : undefined,
          owned: m?.owned,
          available: m?.available,
          availCopies: m?.availCopies,
          totalCopies: m?.totalCopies,
          holds: m?.holds,
          waitDays: m?.waitDays,
          cover: m?.cover,
          series: m?.series,
          url: m?.url ?? `https://share.libbyapp.com/title/${encodeURIComponent(id)}`,
        };
      });

      return out({
        uuid,
        name: tagMeta?.name ?? name,
        description: tagMeta?.description ?? "",
        total: Number(tagMeta?.totalTaggings ?? items.length),
        kind: tagKind(tagMeta?.behaviors),
        items,
      });
    }

    if (action === "add_tagging") {
      const uuid = String(body.uuid ?? "").trim();
      const name = String(body.name ?? "");
      let titleId = String(body.titleId ?? "").trim();
      const title = String(body.title ?? "").trim();
      const author = String(body.author ?? "").trim();
      if (!uuid || !name) return out({ error: "uuid and name required" }, 400);

      const { identity, card } = await activeSession();
      if (!titleId && title) {
        titleId = (await resolveOverdriveTitleId(title, author)) ?? "";
      }
      if (!titleId) {
        return out({ error: "Could not find this title in OverDrive/Libby catalog." }, 404);
      }

      const tagging: Record<string, unknown> = {
        titleId,
        createTime: Date.now(),
      };
      if (card?.cardId) tagging.cardId = String(card.cardId);
      if (card?.library?.websiteId != null) tagging.websiteId = card.library.websiteId;

      const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(name)}/tagging/${encodeURIComponent(titleId)}?enc=1`;
      const r = await vandalReq(identity, u, {
        method: "POST",
        extraHeaders: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ tagging }),
        timeoutMs: 10000,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return out({ error: `Libby tag add failed (${r.status})`, detail: j }, 502);
      await bustTagsCache();
      return out({ ok: true, titleId, result: j.result ?? "created" });
    }

    if (action === "remove_tagging") {
      const uuid = String(body.uuid ?? "").trim();
      const name = String(body.name ?? "");
      const ids: string[] = Array.isArray(body.titleIds)
        ? body.titleIds.map(String).filter(Boolean)
        : body.titleId
          ? [String(body.titleId)]
          : [];
      if (!uuid || !name || !ids.length) return out({ error: "uuid, name, and titleId required" }, 400);

      const { identity } = await activeSession();
      for (const id of ids) {
        const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(name)}/tagging/${encodeURIComponent(id)}?enc=1`;
        const r = await vandalReq(identity, u, { method: "DELETE", timeoutMs: 10000 });
        if (!r.ok && r.status !== 404) {
          const txt = await r.text().catch(() => "");
          return out({ error: `Libby untag failed (${r.status}): ${txt.slice(0, 200)}` }, 502);
        }
      }
      await bustTagsCache();
      return out({ ok: true, removed: ids });
    }

    if (action === "create_tag") {
      const name = String(body.name ?? "").trim();
      const description = String(body.description ?? "").trim();
      const behavior = String(body.behavior ?? "").trim();
      if (!name) return out({ error: "Tag name required" }, 400);

      const { identity } = await activeSession();
      const uuid = crypto.randomUUID();
      const behaviors: Record<string, unknown> = {};
      if (behavior === "notify-me") {
        behaviors["notify-me"] = { type: "subscription" };
      }
      const tag = {
        name,
        description,
        uuid,
        createTime: Date.now(),
        totalTaggings: 0,
        behaviors,
      };
      const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(name)}?enc=1`;
      const r = await vandalReq(identity, u, {
        method: "POST",
        extraHeaders: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ tag }),
        timeoutMs: 10000,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return out({ error: `Could not create tag (${r.status})`, detail: j }, 502);
      await bustTagsCache();
      return out({
        ok: true,
        tag: { uuid, name, description, total: 0, kind: tagKind(behaviors) },
      });
    }

    if (action === "rename_tag") {
      const uuid = String(body.uuid ?? "").trim();
      const oldName = String(body.oldName ?? "");
      const newName = String(body.name ?? "").trim();
      const description = body.description !== undefined ? String(body.description).trim() : undefined;
      if (!uuid || !oldName || !newName) return out({ error: "uuid, oldName, and name required" }, 400);

      const { identity } = await activeSession();
      const existing = await fetchSingleTagPage(identity, uuid, oldName, 0, 1);
      const copy: Record<string, unknown> = { ...(existing && typeof existing === "object" ? existing : {}) };
      delete copy.taggings;
      const updatedTag: Record<string, unknown> = {
        ...copy,
        uuid,
        name: newName,
        description: description !== undefined ? description : String(existing?.description ?? ""),
        createTime: existing?.createTime ?? Date.now(),
        totalTaggings: existing?.totalTaggings ?? 0,
        behaviors: existing?.behaviors ?? {},
      };
      const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(newName)}?enc=1`;
      const r = await vandalReq(identity, u, {
        method: "POST",
        extraHeaders: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ tag: updatedTag }),
        timeoutMs: 10000,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return out({ error: `Could not update tag (${r.status})`, detail: j }, 502);
      await bustTagsCache();
      return out({
        ok: true,
        tag: {
          uuid,
          name: newName,
          description: updatedTag.description,
          total: Number(updatedTag.totalTaggings ?? 0),
          kind: tagKind(existing?.behaviors),
        },
      });
    }

    if (action === "delete_tag") {
      const uuid = String(body.uuid ?? "").trim();
      const name = String(body.name ?? "");
      if (!uuid || !name) return out({ error: "uuid and name required" }, 400);

      const { identity } = await activeSession();
      const u = `${VANDAL}/tag/${encodeURIComponent(uuid)}/${encodeTagName(name)}?enc=1`;
      const r = await vandalReq(identity, u, { method: "DELETE", timeoutMs: 10000 });
      if (!r.ok) {
        const txt = await r.text().catch(() => "");
        return out({ error: `Could not delete tag (${r.status}): ${txt.slice(0, 200)}` }, 502);
      }
      await bustTagsCache();
      return out({ ok: true });
    }

    return out({ error: "unknown action" }, 400);
  } catch (e) {
    const msg = String((e as Error).message || e);
    if (msg === "not_connected") return out({ error: "not_connected", connected: false }, 412);
    return out({ error: msg }, 502);
  }
});

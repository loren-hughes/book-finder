import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const BOOK_FINDER_ROOT = process.env.BOOK_FINDER_ROOT
  ? path.resolve(process.env.BOOK_FINDER_ROOT)
  : path.resolve(import.meta.dirname, "..");

// Shared mutable Supabase + WebPush state controlled per test
let activeSbHandler = null;

const STUB_SUPABASE_SOURCE = `
export function createClient() {
  return globalThis.__bfTestCreateSbProxy();
}
`;

const STUB_WEBPUSH_SOURCE = `
export default {
  setVapidDetails() {},
  async sendNotification() { return {}; }
};
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("npm:@supabase/supabase-js")) {
      return {
        url: "data:text/javascript," + encodeURIComponent(STUB_SUPABASE_SOURCE),
        shortCircuit: true,
      };
    }
    if (specifier.startsWith("npm:web-push")) {
      return {
        url: "data:text/javascript," + encodeURIComponent(STUB_WEBPUSH_SOURCE),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

function createDefaultSbMock() {
  const inserts = [];
  const upserts = [];
  const makeChain = (table) => {
    const state = { table, filters: {} };
    const chain = {
      select() { return chain; },
      eq(col, val) { state.filters[col] = val; return chain; },
      order() { return Promise.resolve({ data: [], count: 0, error: null }); },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve({ data: { id: "row_1", ...state.lastPayload }, error: null }); },
      insert(payload) {
        inserts.push({ table, payload });
        state.lastPayload = payload;
        return Object.assign(Promise.resolve({ data: payload, error: null }), chain);
      },
      upsert(payload) {
        upserts.push({ table, payload });
        state.lastPayload = payload;
        return Object.assign(Promise.resolve({ data: payload, error: null }), chain);
      },
      update(payload) {
        state.lastPayload = payload;
        return chain;
      },
      delete() { return chain; },
    };
    return chain;
  };
  return {
    inserts,
    upserts,
    client: {
      from(table) {
        return makeChain(table);
      },
    },
  };
}

globalThis.__bfTestCreateSbProxy = () => ({
  from(table) {
    return activeSbHandler.client.from(table);
  },
});

let importSeq = 0;

async function loadEdgeFunction(relPath, { env = {}, fetchImpl, sbMock } = {}) {
  const fullPath = path.join(BOOK_FINDER_ROOT, relPath);
  const envMap = {
    APP_ACCESS_KEY: "test-secret",
    SUPABASE_URL: "https://test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service-role",
    LIBRARY_CARD_NUMBER: "29000000000000",
    LIBRARY_PIN: "1234",
    ...env,
  };
  activeSbHandler = sbMock ?? createDefaultSbMock();
  let capturedHandler = null;
  globalThis.Deno = {
    env: {
      get(key) {
        return Object.prototype.hasOwnProperty.call(envMap, key) ? envMap[key] : undefined;
      },
    },
    serve(handler) {
      capturedHandler = handler;
    },
  };
  const prevFetch = globalThis.fetch;
  if (fetchImpl) globalThis.fetch = fetchImpl;
  try {
    const url = `${pathToFileURL(fullPath).href}?v=${++importSeq}`;
    await import(url);
    assert.equal(typeof capturedHandler, "function", `Expected Deno.serve handler in ${relPath}`);
    return {
      sb: activeSbHandler,
      async request(urlStr, init = {}) {
        const prev = globalThis.fetch;
        if (fetchImpl) globalThis.fetch = fetchImpl;
        try {
          const headers = new Headers(init.headers ?? {});
          if (!headers.has("x-app-key")) headers.set("x-app-key", "test-secret");
          return await capturedHandler(new Request(urlStr, { ...init, headers }));
        } finally {
          globalThis.fetch = prev;
        }
      },
    };
  } finally {
    globalThis.fetch = prevFetch;
  }
}

function makeMiniDom() {
  class MiniClassList {
    constructor(node) { this.node = node; }
    _set() { return new Set((this.node.className || "").split(/\s+/).filter(Boolean)); }
    _sync(s) { this.node.className = [...s].join(" "); }
    add(...cls) { const s = this._set(); cls.forEach((c) => s.add(c)); this._sync(s); }
    remove(...cls) { const s = this._set(); cls.forEach((c) => s.delete(c)); this._sync(s); }
    contains(c) { return this._set().has(c); }
    toggle(c, force) {
      const s = this._set();
      const on = force !== undefined ? !!force : !s.has(c);
      if (on) s.add(c); else s.delete(c);
      this._sync(s);
      return on;
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.className = "";
      this.id = "";
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = "";
      this.href = "";
      this.title = "";
      this.type = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = { setProperty() {} };
      this.classList = new MiniClassList(this);
      this._text = "";
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this._text = v == null ? "" : String(v);
      this.children = [];
    }
    appendChild(child) {
      if (child && typeof child === "object") child.parentNode = this;
      this.children.push(child);
      return child;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains && c.contains(target));
    }
    blur() {}
    focus() {}
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children ?? []) {
          if (ch instanceof MiniElement) {
            if (matches(ch, sel)) out.push(ch);
            visit(ch);
          }
        }
      };
      visit(this);
      return out;
    }
  }

  function matches(el, sel) {
    if (sel.startsWith("[") && sel.endsWith("]")) {
      const attr = sel.slice(1, -1).split("=")[0];
      return el.attrs.has(attr);
    }
    if (sel.startsWith(".")) {
      const needed = sel.slice(1).split(".");
      return needed.every((c) => el.classList.contains(c));
    }
    return el.tagName === sel.toUpperCase();
  }

  const byId = new Map();
  const body = new MiniElement("body");
  const documentElement = new MiniElement("html");

  const ensureId = (id) => {
    if (!byId.has(id)) {
      const e = new MiniElement("div");
      e.id = id;
      byId.set(id, e);
      body.appendChild(e);
    }
    return byId.get(id);
  };

  [
    "gate", "app", "view", "aabtn", "aapanel", "fsdown", "fsreset", "fsup",
    "key", "keybtn", "keymsg", "banner", "v-main", "v-later", "v-wtr", "v-read", "v-alerts",
    "q", "scanbtn", "scanin", "go", "out", "askq", "askbtn", "askstat", "askout",
    "recbtn", "recstat", "exclco", "recs", "libbtn", "branch", "spbtn", "libstat", "lib",
    "laterq", "laterbtn", "lateravail", "laterstat", "laterlist",
    "wtrq", "wtrsort", "wtrsyncbtn", "wtrstat", "wtr",
    "readq", "readsyncbtn", "importcard", "importclose", "csvin", "csvbtn", "grrefreshbtn",
    "importstat", "grsyncbadge", "grcookie", "grcookiesave", "grcookietest", "grcookieclear", "grsyncmsg",
    "readshelfbar", "readstat", "readlist",
    "alertcheck", "alertstat", "pushcard", "pushenable", "pushtest", "pushstat",
    "alertbooks", "alertauthors", "authorq", "authorbtn",
  ].forEach(ensureId);

  const document = {
    body,
    documentElement,
    activeElement: null,
    getElementById(id) { return byId.get(id) ?? ensureId(id); },
    createElement(tag) { return new MiniElement(tag); },
    createTextNode(txt) { return { textContent: String(txt) }; },
    addEventListener() {},
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
  };

  return { document, MiniElement };
}

function loadFrontendContext({ fetchImpl } = {}) {
  const html = fs.readFileSync(path.join(BOOK_FINDER_ROOT, "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length >= 2, "Expected inline scripts in index.html");

  const { document } = makeMiniDom();
  const storage = new Map();
  const alerts = [];

  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); },
  };

  const sandbox = {
    document,
    localStorage,
    location: { href: "https://bookfinder.test/", search: "", hash: "", pathname: "/" },
    history: { replaceState() {} },
    navigator: {},
    alert(msg) { alerts.push(String(msg)); },
    confirm() { return true; },
    fetch: fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    Image: class { set src(_) {} },
    DOMParser: class {
      parseFromString(str) {
        return { body: { textContent: String(str).replace(/<[^>]+>/g, " ") } };
      }
    },
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Math,
    Date,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    Uint8Array,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const code of scripts) {
    vm.runInContext(code, ctx);
  }
  return { ctx, alerts, document, localStorage };
}

function makeBiblioLoginMock(handlers, { loginCookies = ["bc_access_token=tok123; Path=/", "session_id=sid123; Path=/"] } = {}) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method ?? "GET").toUpperCase();

    if (url === "https://multcolib.bibliocommons.com/user/login" && method === "GET") {
      return new Response('<form class="loginForm"><input name="authenticity_token" value="csrf_tok"></form>', { status: 200 });
    }
    if (url.startsWith("https://multcolib.bibliocommons.com/user/login?") && method === "POST") {
      const headers = new Headers({ location: "https://multcolib.bibliocommons.com/user_dashboard" });
      for (const c of loginCookies) headers.append("set-cookie", c);
      return new Response("", { status: 302, headers });
    }
    if (url === "https://multcolib.bibliocommons.com/user_dashboard") {
      return new Response("<html><body><a href='/logout'>Log Out</a></body></html>", { status: 200 });
    }
    return await handlers(url, method, init);
  };
}

function isoHtml(stateObj, extraBody = "") {
  return `<html><body>${extraBody}<script data-iso-key="_0">${JSON.stringify(stateObj)}</script></body></html>`;
}

// ============================================================================
// 1. Commit 484f58b: Retry and fallback when BiblioCommons omits accountId
// ============================================================================
test("[484f58b] library falls back to /v2/checkedout when /v2/holds omits accountId", async () => {
  let holdsCalls = 0;
  let checkedOutCalls = 0;
  let postedHoldPayload = null;

  const fetchImpl = makeBiblioLoginMock(async (url, method, init) => {
    if (url === "https://multcolib.bibliocommons.com/v2/holds") {
      holdsCalls++;
      return new Response(isoHtml({ auth: { authToken: "tok123", sessionId: "sid123" }, entities: { holds: {} } }), { status: 200 });
    }
    if (url === "https://multcolib.bibliocommons.com/v2/checkedout") {
      checkedOutCalls++;
      return new Response(isoHtml({
        auth: { authToken: "tok123", sessionId: "sid123" },
        entities: { accounts: { "778899": { id: "778899" } } },
      }), { status: 200 });
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/holds") && method === "POST") {
      postedHoldPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl });
  const res = await fn.request("https://example.test/library?action=placehold&confirm=1&id=S152C1234567&pickup=GRG");
  const body = await res.json();

  assert.equal(res.status, 200, `Expected 200 after fallback to checkedout, got ${res.status}: ${JSON.stringify(body)}`);
  assert.ok(holdsCalls >= 2, `Expected /v2/holds retry before fallback, got ${holdsCalls} call(s)`);
  assert.equal(checkedOutCalls, 1, "Expected fallback to /v2/checkedout");
  assert.equal(postedHoldPayload?.accountId, "778899");
});

// ============================================================================
// 2. Commit f20b5c9: Digital record lookup without invalid f_FORMAT param & no print fallback
// ============================================================================
test("[f20b5c9] library digital_hold omits invalid f_FORMAT=EBOOK and returns 404 when only physical records match", async () => {
  const searchUrls = [];
  let gatewayHoldCalled = false;

  const fetchImpl = makeBiblioLoginMock(async (url, method) => {
    if (url.startsWith("https://multcolib.bibliocommons.com/v2/search?")) {
      searchUrls.push(url);
      if (url.includes("f_FORMAT=EBOOK") || url.includes("f_FORMAT=EAUDIOBOOK")) {
        return new Response("<html><body>No results for invalid format filter</body></html>", { status: 200 });
      }
      return new Response(
        isoHtml(
          {
            entities: {
              bibs: {
                S152C1111111: {
                  id: "S152C1111111",
                  briefInfo: { title: "Print Only Book", format: "BK" },
                  availability: { bibType: "PHYSICAL" },
                },
              },
            },
          },
          '<a href="/v2/record/S152C1111111">Record</a><span>availability for Print Only Book, Book, Available</span>',
        ),
        { status: 200 },
      );
    }
    if (url === "https://multcolib.bibliocommons.com/v2/holds") {
      return new Response(isoHtml({ entities: { accounts: { "1": { id: "1" } } } }), { status: 200 });
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/holds") && method === "POST") {
      gatewayHoldCalled = true;
      return new Response("{}", { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl });
  const res = await fn.request("https://example.test/library?action=digital_hold&confirm=1&q=Print+Only+Book&kind=ebook");

  assert.ok(searchUrls.length >= 1, "Expected catalog search");
  for (const u of searchUrls) {
    assert.ok(!u.includes("f_FORMAT=EBOOK") && !u.includes("f_FORMAT=EAUDIOBOOK"), `Invalid f_FORMAT in URL: ${u}`);
  }
  assert.equal(res.status, 404, "Must return 404 instead of placing digital hold on physical record S152C1111111");
  assert.equal(gatewayHoldCalled, false, "Must not call gateway holds endpoint for physical fallback record");
});

// ============================================================================
// 3. Commit 2359b74: Read availability.bibType and callNumber + fallback from empty f_FORMAT=AB bibs
// ============================================================================
test("[2359b74] library digital_borrow falls back when f_FORMAT=AB has empty bibs and detects availability.bibType DIGITAL", async () => {
  let borrowedPayload = null;

  const fetchImpl = makeBiblioLoginMock(async (url, method, init) => {
    if (url.startsWith("https://multcolib.bibliocommons.com/v2/search?")) {
      if (url.includes("f_FORMAT=AB")) {
        // Real BiblioCommons quirk: valid state object, but empty bibs map for OverDrive audiobooks
        return new Response(isoHtml({ entities: { bibs: {} } }), { status: 200 });
      }
      return new Response(
        isoHtml({
          entities: {
            bibs: {
              S152C7777777: {
                id: "S152C7777777",
                briefInfo: { title: "Dune", format: "AB", callNumber: "Libby Audiobook" },
                availability: { bibType: "DIGITAL" },
              },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url === "https://multcolib.bibliocommons.com/v2/holds") {
      return new Response(isoHtml({ entities: { accounts: { "42": { id: "42" } } } }), { status: 200 });
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/checkouts") && method === "POST") {
      borrowedPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ checkoutId: "co_1" }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl });
  const res = await fn.request("https://example.test/library?action=digital_borrow&confirm=1&q=Dune&kind=audiobook");
  const body = await res.json();

  assert.equal(res.status, 200, `Expected digital audiobook borrow to succeed, got ${res.status}: ${JSON.stringify(body)}`);
  assert.equal(borrowedPayload?.metadataId, "S152C7777777");
  assert.equal(borrowedPayload?.materialType, "DIGITAL");
});

// ============================================================================
// 4. Commit e827963: Show estimated wait days and 0-hold counts on Multnomah print holds
// ============================================================================
test("[e827963] search computes MCL print waitDays/holds (singular copy + iso availability) and frontend wait() renders 0 holds", async () => {
  const mclBkHtml = isoHtml(
    {
      entities: {
        bibs: {
          S152C2000001: { id: "S152C2000001", briefInfo: { primaryLanguage: "eng" }, availability: { heldCopies: 2, totalCopies: 1 } },
          S152C2000002: { id: "S152C2000002", briefInfo: { primaryLanguage: "eng" }, availability: { heldCopies: 0, totalCopies: 2 } },
        },
      },
    },
    [
      '<a href="/v2/record/S152C2000001">R1</a><a href="?searchType=author">Frank Herbert</a><span>availability for Dune, Book, All copies in use</span><span>Holds: 2 on 1 copy</span>',
      '<a href="/v2/record/S152C2000002">R2</a><a href="?searchType=author">Frank Herbert</a><span>availability for Dune Messiah, Book, In transit</span>',
    ].join("\n"),
  );

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("multcolib.bibliocommons.com/v2/search") && url.includes("f_FORMAT=BK")) {
      return new Response(mclBkHtml, { status: 200 });
    }
    if (url.includes("multcolib.bibliocommons.com/v2/search")) {
      return new Response("<html></html>", { status: 200 });
    }
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (url.includes("itunes.apple.com")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("<html></html>", { status: 200 });
    if (url.includes("openlibrary.org")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    throw new Error(`Unexpected search fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "", SPOTIFY_CLIENT_SECRET: "" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/search?q=Dune&exact=1");
  const data = await res.json();

  const works = [data.primary, ...(data.others ?? []), ...(data.related ?? [])].filter(Boolean);
  const dune = works.find((w) => w.title === "Dune");
  const messiah = works.find((w) => w.title === "Dune Messiah");

  assert.ok(dune, "Expected Dune in search results");
  assert.equal(dune.formats[0].holds, 2, "Expected singular '1 copy' regex to parse 2 holds");
  assert.equal(dune.formats[0].waitDays, 63, "Expected waitDays = ceil((2+1)/1 * 21) = 63");

  assert.ok(messiah, "Expected Dune Messiah in search results");
  assert.equal(messiah.formats[0].holds, 0, "Expected 0 holds extracted from iso entities.bibs availability");
  assert.equal(messiah.formats[0].waitDays, 11, "Expected waitDays = ceil((0+1)/2 * 21) = 11");

  const { ctx } = loadFrontendContext();
  assert.equal(ctx.wait({ rank: "hold", waitDays: 11, holds: 0 }), "~11 days · 0 holds");
  assert.equal(ctx.wait({ rank: "hold", waitDays: 21, holds: 1 }), "~21 days · 1 hold");
});

// ============================================================================
// 5. Commit 385c83a: Treat 409 already-on-shelf as For later ✓ and remove duplicate Hold pill
// ============================================================================
test("[385c83a] index.html treats 409 ShelfItemAlreadyExists as For later ✓ and omits duplicate Hold badge next to Place hold", async () => {
  const { ctx, alerts } = loadFrontendContext({
    fetchImpl: async (url) => {
      if (String(url).includes("action=forlater_list")) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      }
      if (String(url).includes("action=forlater")) {
        return {
          ok: false,
          status: 409,
          json: async () => ({ status: 409, body: '{"error":{"code":"ShelfItemAlreadyExists","message":"Item already on shelf"}}' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const btn = ctx.el("button", "ibtn", "For later");
  ctx.saveForLaterMultco(
    { title: "Circe", author: "Madeline Miller" },
    { url: "https://multcolib.bibliocommons.com/v2/record/S152C3333333" },
    btn,
  );
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(alerts, [], "Must not alert error when item is already on For Later shelf (HTTP 409)");
  assert.equal(btn.textContent, "For later ✓");

  const cardEl = ctx.work(
    {
      title: "Circe",
      author: "Madeline Miller",
      formats: [
        {
          source: "mcl",
          format: "Book",
          rank: "hold",
          holds: 4,
          waitDays: 28,
          url: "https://multcolib.bibliocommons.com/v2/record/S152C3333333",
        },
      ],
    },
    true,
  );
  const holdBadges = cardEl.querySelectorAll(".b.hold");
  assert.equal(holdBadges.length, 0, "Must not render duplicate 'Hold' pill next to 'Place hold' button on MCL hold rows");
});

// ============================================================================
// 6. Commit 988c90a: Filter non-English MCL records via primaryLanguage and decode &#x27; in titles
// ============================================================================
test("[988c90a] search filters non-English MCL records via primaryLanguage and decodes &#x27; in MCL titles", async () => {
  const mclHtml = isoHtml(
    {
      entities: {
        bibs: {
          S152C3000001: { id: "S152C3000001", briefInfo: { primaryLanguage: "spa" } },
          S152C3000002: { id: "S152C3000002", briefInfo: { primaryLanguage: "eng" } },
        },
      },
    },
    [
      '<a href="/v2/record/S152C3000001">R1</a><a href="?searchType=author">J.R.R. Tolkien</a><span>availability for El hobbit, Book, Available</span>',
      '<a href="/v2/record/S152C3000002">R2</a><a href="?searchType=author">Clara Bell</a><span>availability for The Witch&#x27;s Hobbit Guide, Book, Available</span>',
    ].join("\n"),
  );

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("multcolib.bibliocommons.com/v2/search") && url.includes("f_FORMAT=BK")) return new Response(mclHtml, { status: 200 });
    if (url.includes("multcolib.bibliocommons.com/v2/search")) return new Response("<html></html>", { status: 200 });
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (url.includes("itunes.apple.com")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("<html></html>", { status: 200 });
    if (url.includes("openlibrary.org")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    throw new Error(`Unexpected search fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "", SPOTIFY_CLIENT_SECRET: "" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/search?q=hobbit&exact=1");
  const data = await res.json();
  const titles = [data.primary, ...(data.others ?? []), ...(data.related ?? [])].filter(Boolean).map((w) => w.title);

  assert.ok(!titles.includes("El hobbit"), `Expected Spanish MCL record (primaryLanguage=spa) to be excluded, got: ${JSON.stringify(titles)}`);
  assert.ok(titles.includes("The Witch's Hobbit Guide"), `Expected &#x27; to decode to apostrophe, got: ${JSON.stringify(titles)}`);
});

// ============================================================================
// 7. Commit 148fb24: Fix digital_hold 500 by including patron email in materialParams
// ============================================================================
test("[148fb24] library digital_hold extracts digitalNotificationEmail into materialParams.email and redacts it in hold_log", async () => {
  let postedPayload = null;

  const fetchImpl = makeBiblioLoginMock(async (url, method, init) => {
    if (url === "https://multcolib.bibliocommons.com/v2/holds") {
      return new Response(
        isoHtml({
          entities: {
            accounts: {
              "556677": { id: "556677", digitalNotificationEmail: "patron@example.org" },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/holds") && method === "POST") {
      postedPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  const sbMock = createDefaultSbMock();
  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl, sbMock });
  const res = await fn.request("https://example.test/library?action=digital_hold&confirm=1&id=S152C4444444");

  assert.equal(res.status, 200);
  assert.equal(postedPayload?.materialParams?.email, "patron@example.org", "Expected extracted digitalNotificationEmail in materialParams.email");
  const holdLog = sbMock.inserts.find((x) => x.table === "hold_log");
  assert.equal(holdLog?.payload?.request?.materialParams?.email, "(hidden)", "Expected email PII redacted in hold_log");
});

// ============================================================================
// 8. Commit 41b93a8: Fix For Later shelf removal by including required shelfItemIds
// ============================================================================
test("[41b93a8] library forlater_list exposes shelfItemId and forlater_remove resolves and sends shelfItemIds", async () => {
  let deletePayload = null;
  const shelfJson = {
    entities: {
      shelves: {
        user_99: {
          SHELF_ITEM_42: { id: "SHELF_ITEM_42", metadataId: "S152C8888888" },
        },
      },
      bibs: {
        S152C8888888: {
          id: "S152C8888888",
          briefInfo: { title: "Piranesi", authors: ["Susanna Clarke"], format: "BK" },
          availability: { status: "AVAILABLE", availableCopies: 2, totalCopies: 4, heldCopies: 0 },
        },
      },
    },
    shelves: { for_later: { pagination: { count: 1, pages: 1 } } },
  };

  const fetchImpl = makeBiblioLoginMock(async (url, method, init) => {
    if (url === "https://multcolib.bibliocommons.com/v2/holds") {
      return new Response(isoHtml({ auth: { currentUserId: "user_99", authToken: "tok123" }, entities: { accounts: { "1": { id: "1" } } } }), { status: 200 });
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/shelves/for_later") && method === "GET") {
      return new Response(JSON.stringify(shelfJson), { status: 200 });
    }
    if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/shelves/for_later") && method === "DELETE") {
      deletePayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl });

  const listRes = await fn.request("https://example.test/library?action=forlater_list");
  const listData = await listRes.json();
  assert.equal(listData.items?.[0]?.shelfItemId, "SHELF_ITEM_42", "Expected forlater_list to attach shelfItemId from entities.shelves");

  const remRes = await fn.request("https://example.test/library?action=forlater_remove&id=S152C8888888");
  assert.equal(remRes.status, 200);
  assert.deepEqual(deletePayload?.shelfItemIds, ["SHELF_ITEM_42"], "Expected forlater_remove to resolve and send required shelfItemIds");
});

// ============================================================================
// 9. Commit d490abc: Retry For Later removal after refreshing BiblioCommons auth token on 401
// ============================================================================
test("[d490abc] library forlater_remove ignores empty bc_access_token cookie and retries DELETE after refreshing token on 401", async () => {
  const seenTokens = [];

  const fetchImpl = makeBiblioLoginMock(
    async (url, method, init) => {
      if (url === "https://multcolib.bibliocommons.com/v2/holds") {
        return new Response(
          isoHtml({ auth: { currentUserId: "user_99", authToken: "stale-token" }, entities: { accounts: { "1": { id: "1" } } } }),
          { status: 200 },
        );
      }
      if (url === "https://multcolib.bibliocommons.com/v2/shelves/for_later") {
        return new Response(
          isoHtml({ auth: { authToken: "fresh-token-999" }, entities: {} }),
          {
            status: 200,
            headers: { "set-cookie": "bc_access_token=fresh-token-999; Path=/" },
          },
        );
      }
      if (url.startsWith("https://gateway.bibliocommons.com/v2/libraries/multcolib/shelves/for_later") && method === "DELETE") {
        const tok = init.headers?.["X-Access-Token"] ?? "";
        seenTokens.push(tok);
        if (tok !== "fresh-token-999") {
          return new Response(JSON.stringify({ error: "token expired" }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    },
    { loginCookies: ["bc_access_token=; Path=/", "session_id=sid123; Path=/"] },
  );

  const fn = await loadEdgeFunction("supabase/functions/library/index.ts", { fetchImpl });
  const res = await fn.request("https://example.test/library?action=forlater_remove&id=S152C8888888&shelfItemId=SHELF_ITEM_42");
  const data = await res.json();

  assert.equal(seenTokens[0], "stale-token", "Expected empty bc_access_token cookie to fall back to session.authToken");
  assert.equal(seenTokens.length, 2, "Expected DELETE retry after 401");
  assert.equal(seenTokens[1], "fresh-token-999", "Expected refreshed token on retry");
  assert.equal(data.status, 200);
});

// ============================================================================
// 10. Commit b079e71: Filter non-English Apple Books results in search & alerts using title + description
// ============================================================================
test("[b079e71] search and alerts filter out Apple Books results with foreign-language descriptions even when titles are ASCII", async () => {
  const applePayload = {
    results: [
      {
        trackName: "Nightmare Stories",
        artistName: "Stephen King",
        description: "Una novela oscura sobre una familia que descubre secretos entre las sombras de la historia en Madrid.",
        releaseDate: "2027-09-15T07:00:00Z",
        trackViewUrl: "https://books.apple.com/us/book/nightmare-stories/id1",
      },
      {
        trackName: "Holly Returns",
        artistName: "Stephen King",
        description: "A gripping suspense novel following Holly Gibney as she investigates a mysterious disappearance in Ohio.",
        releaseDate: "2027-10-01T07:00:00Z",
        trackViewUrl: "https://books.apple.com/us/book/holly-returns/id2",
      },
    ],
  };

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("itunes.apple.com/search")) return new Response(JSON.stringify(applePayload), { status: 200 });
    if (url.includes("multcolib.bibliocommons.com/v2/search")) return new Response("<html></html>", { status: 200 });
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("<html></html>", { status: 200 });
    if (url.includes("openlibrary.org")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const searchFn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "", SPOTIFY_CLIENT_SECRET: "" },
    fetchImpl,
  });
  const sRes = await searchFn.request("https://example.test/search?q=Stephen+King&exact=1");
  const sData = await sRes.json();
  const searchUpcomingTitles = (sData.upcoming ?? []).map((u) => u.title);
  assert.deepEqual(searchUpcomingTitles, ["Holly Returns"], `Expected search upcoming to filter Spanish-description Apple Book, got: ${JSON.stringify(searchUpcomingTitles)}`);

  const alertsFn = await loadEdgeFunction("supabase/functions/alerts/index.ts", { fetchImpl });
  const aRes = await alertsFn.request("https://example.test/alerts?action=watch_author&author=Stephen+King");
  const aData = await aRes.json();
  const alertUpcomingTitles = (aData.upcoming ?? []).map((u) => u.title);
  assert.deepEqual(alertUpcomingTitles, ["Holly Returns"], `Expected alerts watch_author to filter Spanish-description Apple Book, got: ${JSON.stringify(alertUpcomingTitles)}`);
});

function createStatefulGoodreadsSbMock() {
  const store = new Map();
  const keyOf = (qn, src) => `${qn}::${src}`;
  const makeChain = (table) => {
    const state = { filters: {} };
    const chain = {
      select() { return chain; },
      eq(col, val) { state.filters[col] = val; return chain; },
      maybeSingle() {
        if (table === "source_results") {
          const row = store.get(keyOf(state.filters.query_norm, state.filters.source)) ?? null;
          return Promise.resolve({ data: row, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      upsert(payload) {
        if (table === "source_results") {
          store.set(keyOf(payload.query_norm, payload.source), {
            data: payload.data,
            fetched_at: payload.fetched_at,
          });
        }
        return Promise.resolve({ data: payload, error: null });
      },
      delete() {
        const delChain = {
          eq(c1, v1) {
            state.filters[c1] = v1;
            return {
              eq(c2, v2) {
                state.filters[c2] = v2;
                store.delete(keyOf(state.filters.query_norm, state.filters.source));
                return Promise.resolve({ error: null });
              },
            };
          },
        };
        return delChain;
      },
    };
    return chain;
  };
  return {
    store,
    getShelf(sh) { return store.get(keyOf("goodreads", sh))?.data ?? []; },
    client: { from: makeChain },
  };
}

// ============================================================================
// 11. Commit cc11f9d: Goodreads & StoryGraph CSV importer, cross-format smart merge & cross-shelf unification
// ============================================================================
test("[cc11f9d] CSV importer parses Goodreads and StoryGraph exports, merges cross-format editions by ISBN-10/13, and unifies shelves", async () => {
  const { ctx } = loadFrontendContext();
  assert.equal(typeof ctx.mapCsvToShelves, "function", "Expected mapCsvToShelves in index.html");

  const grCsv = [
    "Book Id,Title,Author,ISBN,ISBN13,My Rating,Date Read,Date Added,Bookshelves,Exclusive Shelf,Binding,Private Notes",
    '54493401,"Project Hail Mary (Kindle Edition)",Andy Weir,"=""0593135202""","=""9780593135204""",0,,2025/04/10,sci-fi,to-read,Kindle Edition,"Read before the movie"',
  ].join("\n");

  const sgCsv = [
    "Title,Authors,Contributors,ISBN/UID,Format,Read Status,Last Date Read,Star Rating,Review,Tags,Moods",
    '"Project Hail Mary: A Novel",Andy Weir,Ray Porter,0593135202,audio,read,2026/12/20,5.0,"Loved Rocky!",space,adventurous',
  ].join("\n");

  const parsedGr = ctx.mapCsvToShelves(grCsv);
  assert.equal(parsedGr.source, "goodreads");
  assert.equal(parsedGr.shelves["to-read"].length, 1);
  assert.equal(parsedGr.shelves["to-read"][0].isbn, "0593135202");

  const parsedSg = ctx.mapCsvToShelves(sgCsv);
  assert.equal(parsedSg.source, "storygraph");
  assert.equal(parsedSg.shelves.read.length, 1);

  const sbMock = createStatefulGoodreadsSbMock();
  const grFn = await loadEdgeFunction("supabase/functions/goodreads/index.ts", { sbMock });

  const r1 = await grFn.request("https://example.test/goodreads?action=merge_import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(parsedGr),
  });
  assert.equal(r1.status, 200);
  assert.equal(sbMock.getShelf("to-read").length, 1);

  const r2 = await grFn.request("https://example.test/goodreads?action=merge_import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(parsedSg),
  });
  const d2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(d2.crossShelfMoved, 1, "Expected read import to deduplicate matching book off to-read shelf");
  assert.equal(sbMock.getShelf("to-read").length, 0);

  const readShelf = sbMock.getShelf("read");
  assert.equal(readShelf.length, 1);
  assert.equal(readShelf[0].rating, 5);
  assert.equal(readShelf[0].review, "Loved Rocky!");
  assert.equal(readShelf[0].privateNotes, "Read before the movie", "Expected non-destructive merge to preserve Goodreads privateNotes");
  assert.deepEqual([...(readShelf[0].formats ?? [])].sort(), ["audiobook", "ebook"]);
  assert.deepEqual([...(readShelf[0].sources ?? [])].sort(), ["goodreads", "storygraph"]);
});

// ============================================================================
// 12. Production Bug Regression Test: Sequels & numbered series volumes must NOT collapse into one book
// ============================================================================
test("[goodreads-sequel-volume-bug] merge_import preserves sequels and numbered series volumes as separate books while still merging editions", async () => {
  const sbMock = createStatefulGoodreadsSbMock();
  const grFn = await loadEdgeFunction("supabase/functions/goodreads/index.ts", { sbMock });

  const res = await grFn.request("https://example.test/goodreads?action=merge_import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "goodreads",
      shelves: {
        read: [
          { title: "Dune", author: "Frank Herbert", isbn13: "9780441172719", rating: 5, format: "Paperback" },
          { title: "Dune Messiah", author: "Frank Herbert", isbn13: "9780593098233", rating: 4, format: "Paperback" },
          { title: "Foundation", author: "Isaac Asimov", isbn13: "9780553293357", rating: 5, format: "Paperback" },
          { title: "Foundation and Empire", author: "Isaac Asimov", isbn13: "9780553293371", rating: 5, format: "Paperback" },
          { title: "Saga, Volume 1 (Saga, #1)", author: "Brian K. Vaughan", isbn13: "9781607066019", rating: 5, format: "Paperback" },
          { title: "Saga, Volume 2 (Saga, #2)", author: "Brian K. Vaughan", isbn13: "9781607066927", rating: 5, format: "Paperback" },
          { title: "Heartstopper: Volume 1", author: "Alice Oseman", isbn13: "9781338617436", rating: 5, format: "Paperback" },
          { title: "Heartstopper: Volume 2", author: "Alice Oseman", isbn13: "9781338617450", rating: 5, format: "Paperback" },
        ],
      },
    }),
  });
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.equal(data.stats?.read?.added, 8, `Expected all 8 distinct sequels/volumes to stay separate, got stats: ${JSON.stringify(data.stats?.read)}`);
  assert.equal(data.stats?.read?.merged, 0);

  // Confirm cross-format edition of "Dune" (with a different edition ISBN) still merges into "Dune" without touching "Dune Messiah"
  const res2 = await grFn.request("https://example.test/goodreads?action=merge_import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "storygraph",
      shelves: {
        read: [
          { title: "Dune (Kindle Edition)", author: "Frank Herbert", isbn13: "9781101658055", format: "digital", review: "Re-read on Kindle" },
        ],
      },
    }),
  });
  const data2 = await res2.json();
  assert.equal(data2.stats?.read?.added, 0);
  assert.equal(data2.stats?.read?.merged, 1);
  assert.equal(sbMock.getShelf("read").length, 8);
});


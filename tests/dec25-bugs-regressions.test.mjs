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

let activeSbHandler = null;

const STUB_SUPABASE_SOURCE = `
export function createClient() {
  return globalThis.__bfDec25CreateSbProxy();
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("npm:@supabase/supabase-js")) {
      return {
        url: "data:text/javascript," + encodeURIComponent(STUB_SUPABASE_SOURCE),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

function createDefaultSbMock() {
  const makeChain = () => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      order() { return Promise.resolve({ data: [], count: 0, error: null }); },
      maybeSingle() { return Promise.resolve({ data: null, error: null }); },
      single() { return Promise.resolve({ data: { id: "row_1" }, error: null }); },
      insert(payload) { return Object.assign(Promise.resolve({ data: payload, error: null }), chain); },
      upsert(payload) { return Object.assign(Promise.resolve({ data: payload, error: null }), chain); },
      update() { return chain; },
      delete() { return chain; },
    };
    return chain;
  };
  return {
    client: {
      from() { return makeChain(); },
    },
  };
}

globalThis.__bfDec25CreateSbProxy = () => ({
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
    const url = `${pathToFileURL(fullPath).href}?dec25=${++importSeq}`;
    await import(url);
    assert.equal(typeof capturedHandler, "function", `Expected Deno.serve handler in ${relPath}`);
    return {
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

  return {
    document: {
      body,
      documentElement,
      activeElement: null,
      getElementById(id) { return byId.get(id) ?? ensureId(id); },
      createElement(tag) { return new MiniElement(tag); },
      createTextNode(txt) { return { textContent: String(txt) }; },
      addEventListener() {},
      querySelectorAll(sel) { return body.querySelectorAll(sel); },
    },
  };
}

function loadFrontendContext({ fetchImpl } = {}) {
  const html = fs.readFileSync(path.join(BOOK_FINDER_ROOT, "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const { document } = makeMiniDom();
  const storage = new Map();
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
    alert() {},
    confirm() { return true; },
    fetch: fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })),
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
  for (const code of scripts) vm.runInContext(code, ctx);
  return { ctx, document };
}

function isoHtml(stateObj, extraBody = "") {
  return `<html><body>${extraBody}<script data-iso-key="_0">${JSON.stringify(stateObj)}</script></body></html>`;
}

// ============================================================================
// Bug 1: Dax Dagger ("Ravenous") Spotify audiobook description cut off at 500 chars
// ============================================================================
test("[bug-1] search preserves full >500-char Spotify/book descriptions without cutting off mid-word at 500 chars", async () => {
  const fullDaxDesc =
    "Author(s): Dax Dagger Narrator(s): Christopher Ragland The monsters lurking in the shadows are very real – and they’re hungry Whistler Dodd is dead. " +
    "The acclaimed horror author is survived only by his final, unfinished, manuscript. Kirk Quade has the opportunity of a lifetime. " +
    "The struggling author must finish writing the book if he wants to receive a two-book deal with Dodd’s publisher. " +
    "There’s just one rule: if Dodd turns up, don’t let him finish the novel. " +
    "Sequestered in the dead author's house deep in the woods, Kirk soon discovers that Dodd's terrifying creations are clawing their way off the page and into our world.";

  assert.ok(fullDaxDesc.length > 600, "Fixture description must exceed old 500-char limit");

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "https://accounts.spotify.com/api/token") {
      return new Response(JSON.stringify({ access_token: "sp_tok" }), { status: 200 });
    }
    if (url.startsWith("https://api.spotify.com/v1/search?")) {
      return new Response(
        JSON.stringify({
          audiobooks: {
            items: [
              {
                id: "1LKdYlCEZIbJvw72TtvrEi",
                name: "Ravenous: A spine-chilling psychological horror for fans of Stranger Things, Grady Hendrix and Joe Hill",
                authors: [{ name: "Dax Dagger" }],
                languages: ["en"],
                external_urls: { spotify: "https://open.spotify.com/show/1LKdYlCEZIbJvw72TtvrEi" },
                images: [{ url: "https://i.scdn.co/image/dax1" }],
                description: fullDaxDesc,
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("multcolib.bibliocommons.com")) return new Response("<html></html>", { status: 200 });
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (url.includes("itunes.apple.com")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("", { status: 202 });
    if (url.includes("openlibrary.org")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    if (url.includes("syndetics.com")) return new Response("", { status: 404 });
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "cid", SPOTIFY_CLIENT_SECRET: "csec" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/search?q=Dax+Dagger&exact=1");
  const data = await res.json();

  assert.ok(data.primary, "Expected Dax Dagger book as primary result");
  assert.ok(
    data.primary.description.includes("Sequestered in the dead author's house deep in the woods"),
    `Expected full untruncated description, got (${data.primary.description?.length} chars): ${data.primary.description}`,
  );
  assert.ok(
    data.primary.description.endsWith("into our world."),
    `Expected description to end cleanly with final sentence, got: ${data.primary.description}`,
  );

  // Also confirm frontend Info button keeps the full >500-char description intact even when OverDrive & OpenLibrary lack the book
  const { ctx } = loadFrontendContext({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ items: [], docs: [] }), text: async () => "" }),
  });
  const card = ctx.work(data.primary, true);
  const infoBtn = card.querySelectorAll(".ibtn").find((b) => b.textContent.includes("Info"));
  infoBtn.onclick();
  await new Promise((r) => setTimeout(r, 25));
  const descEl = card.querySelectorAll(".desc")[0];
  assert.ok(descEl.textContent.endsWith("into our world."), `Expected UI Info box to display full description, got: ${descEl.textContent}`);
});

// ============================================================================
// Bugs 2 & 3: Ask Book Assistant hallucinated books ("Mastering Candle Making" by Elizabeth Letcavage, etc.)
// and returned items with no cover images or descriptions
// ============================================================================
test("[bugs-2-3] ask rejects hallucinated books not in any real catalog and attaches cover + description to verified books", async () => {
  const geminiBooks = {
    note: "Books on wax crafting and candle making.",
    books: [
      {
        title: "Mastering Candle Making",
        author: "Elizabeth Letcavage",
        why: "Offers technical insight into manipulating, melting, and shaping wax for structural craft projects.",
      },
      {
        title: "The Wax Artist",
        author: "Rhoda Lerman",
        why: "Fictionalizes the life of an 18th-century wax sculptor capturing human emotion and anatomy in chilling detail.",
      },
      {
        title: "Creating with Wax",
        author: "Livia McRee",
        why: "Provides hands-on artistic instruction on sculpting and molding various types of wax mediums.",
      },
      {
        title: "Practical Wax Modeling",
        author: "Hiroshi Tsuyuki",
        why: "Step-by-step wax carving and modeling techniques for jewelry and sculptural forms.",
      },
    ],
  };

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      return new Response(JSON.stringify({ output_text: JSON.stringify(geminiBooks) }), { status: 200 });
    }
    if (url.includes("thunder.api.overdrive.com")) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (url.includes("multcolib.bibliocommons.com")) {
      return new Response("<html></html>", { status: 200 });
    }
    if (url.includes("itunes.apple.com/search")) {
      const u = new URL(url);
      const term = (u.searchParams.get("term") || "").toLowerCase();
      if (term.includes("practical wax modeling")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                trackName: "Practical Wax Modeling : Advanced Techniques for Wax Carvers",
                artistName: "Hiroshi Tsuyuki",
                artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Publication/v4/wax/100x100bb.jpg",
                description: "Comprehensive instructional guide to carving and modeling wax for lost-wax casting and jewelry design.",
                releaseDate: "2018-05-01T07:00:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    if (url.includes("openlibrary.org/search.json")) {
      const u = new URL(url);
      const qStr = `${u.searchParams.get("title") || ""} ${u.searchParams.get("author") || ""} ${u.searchParams.get("q") || ""}`.toLowerCase();
      if (qStr.includes("practical wax modeling")) {
        return new Response(
          JSON.stringify({
            numFound: 1,
            docs: [
              {
                key: "/works/OL20000001W",
                title: "Practical wax modeling",
                author_name: ["Hiroshi Tsuyuki"],
                cover_i: 13307652,
                first_publish_year: 2018,
                isbn: ["0997979887"],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ numFound: 0, docs: [] }), { status: 200 });
    }
    if (url.includes("syndetics.com")) return new Response("", { status: 404 });
    throw new Error(`Unexpected ask fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/ask/index.ts", {
    env: { Gemini_API_Key: "gem-test-key" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "basic wax modeling" }),
  });
  const data = await res.json();

  assert.equal(res.status, 200);
  const titles = (data.items ?? []).map((x) => x.title);
  assert.ok(!titles.includes("Mastering Candle Making"), `Hallucinated 'Mastering Candle Making' must be rejected, got: ${JSON.stringify(titles)}`);
  assert.ok(!titles.includes("The Wax Artist"), `Hallucinated 'The Wax Artist' must be rejected, got: ${JSON.stringify(titles)}`);
  assert.ok(!titles.includes("Creating with Wax"), `Hallucinated 'Creating with Wax' must be rejected, got: ${JSON.stringify(titles)}`);
  assert.ok(titles.some((t) => /practical wax modeling/i.test(t)), `Verified book 'Practical Wax Modeling' must be kept, got: ${JSON.stringify(titles)}`);

  const verified = data.items.find((x) => /practical wax modeling/i.test(x.title));
  assert.ok(verified.cover, "Expected verified Ask pick to include a cover image URL");
  assert.ok(
    verified.description && verified.description.includes("carving and modeling wax"),
    `Expected verified Ask pick to include a real book description, got: ${verified.description}`,
  );

  // Also confirm frontend recRow displays c.description when clicking Info (ⓘ) instead of "No description found."
  const { ctx } = loadFrontendContext({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ items: [], docs: [] }), text: async () => "" }),
  });
  const rowEl = ctx.recRow(verified);
  const infoBtn = rowEl.querySelectorAll(".ibtn").find((b) => b.textContent === "ⓘ");
  infoBtn.onclick();
  await new Promise((r) => setTimeout(r, 25));
  const descEl = rowEl.querySelectorAll(".desc")[0];
  assert.ok(
    descEl.textContent.includes("carving and modeling wax"),
    `Expected recRow Info box to show verified description, got: ${descEl.textContent}`,
  );
});

// ============================================================================
// Bug 4: Search term "Felting" first book (Multnomah print record S152C579042) missing cover and description
// ============================================================================
test("[bug-4] search extracts cover, description, year, and isbn from BiblioCommons briefInfo for MCL print books", async () => {
  const mclFeltingHtml = isoHtml(
    {
      entities: {
        bibs: {
          S152C579042: {
            id: "S152C579042",
            briefInfo: {
              title: "Felting",
              authors: ["López del Prado Rivas, Elvira"],
              format: "BK",
              primaryLanguage: "eng",
              publicationDate: "2013",
              isbns: ["9780764345319", "0764345311"],
              subjectHeadings: ["Felt work", "Felting"],
              description:
                '"Basic felt techniques are thoroughly explained and illustrated with over 550 step-by-step photographs. Twenty-eight original projects presented use both industrial felt and felted wool."--Amazon.com.',
              jacket: {
                medium: "https://secure.syndetics.com/index.aspx?isbn=9780764345319/MC.GIF&client=multp&type=xw12&oclc=876411268",
                large: "https://secure.syndetics.com/index.aspx?isbn=9780764345319/LC.JPG&client=multp&type=xw12&oclc=876411268",
              },
            },
            availability: { heldCopies: 0, totalCopies: 2 },
          },
        },
      },
    },
    '<a href="/v2/record/S152C579042">Felting</a><a href="?searchType=author">López del Prado Rivas, Elvira</a><span>availability for Felting, Book, Available</span>',
  );

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("multcolib.bibliocommons.com/v2/search") && url.includes("f_FORMAT=BK")) {
      return new Response(mclFeltingHtml, { status: 200 });
    }
    if (url.includes("multcolib.bibliocommons.com/v2/search")) return new Response("<html></html>", { status: 200 });
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (url.includes("itunes.apple.com")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("", { status: 202 });
    // Simulate OpenLibrary failing compound Spanish surname lookup (exact real-world behavior for Felting)
    if (url.includes("openlibrary.org")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    if (url.includes("syndetics.com")) return new Response("", { status: 404 });
    throw new Error(`Unexpected search fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "", SPOTIFY_CLIENT_SECRET: "" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/search?q=Felting&exact=1");
  const data = await res.json();

  assert.ok(data.primary, "Expected Felting as primary result");
  assert.equal(data.primary.title, "Felting");
  assert.ok(
    data.primary.cover && data.primary.cover.includes("syndetics.com") && data.primary.cover.includes("9780764345319"),
    `Expected BiblioCommons jacket cover URL on primary result, got: ${data.primary.cover}`,
  );
  assert.ok(
    data.primary.description && data.primary.description.includes("Basic felt techniques are thoroughly explained"),
    `Expected BiblioCommons briefInfo.description on primary result, got: ${data.primary.description}`,
  );
  assert.equal(data.primary.year, 2013);
});

// ============================================================================
// Bug 5: "Candle creations" missed real used book ("Candle Creations: Ideas for Decoration and Display"
// by Vivian Peritts), showed unrelated books ("Air-Dry Masterpieces", "What We Remember Will Be Saved"),
// and showed bogus self-correction ("Showing results for 'Candle creations' (you typed 'Candle creations')")
// ============================================================================
test("[bug-5] search surfaces OpenLibrary/Syndetics print books for used-book queries, filters unrelated full-text noise, and avoids no-op correction banner", async () => {
  const mclNoisyHtml = isoHtml(
    {
      entities: {
        bibs: {
          S152C2212834: {
            id: "S152C2212834",
            briefInfo: {
              title: "What We Remember Will Be Saved",
              subtitle: "A Story of Refugees and the Things They Carry",
              authors: ["Saldaña, Stephanie"],
              format: "BK",
              primaryLanguage: "eng",
              subjectHeadings: ["Refugees Iraq", "Refugees Syria", "Personal belongings"],
              description: "Journalist and scholar Stephanie Saldaña sets out across nine countries to meet refugees.",
            },
            availability: { heldCopies: 0, totalCopies: 3 },
          },
        },
      },
    },
    '<a href="/v2/record/S152C2212834">Record</a><a href="?searchType=author">Saldaña, Stephanie</a><span>availability for What We Remember Will Be Saved, Book, Available</span>',
  );

  const libbyNoisyPayload = {
    totalItems: 1,
    items: [
      {
        id: "12468922",
        title: "Air-Dry Masterpieces",
        firstCreatorName: "Hazel Brady",
        type: { name: "eBook" },
        isOwned: true,
        isAvailable: false,
        holdsCount: 3,
        estimatedWaitDays: 56,
        languages: [{ id: "en", name: "English" }],
        description: "Over 50 creative clay projects for everyday spaces from trinket dishes and mugs to candle holders...",
      },
    ],
  };

  const openLibraryPayload = {
    numFound: 3,
    docs: [
      {
        key: "/works/OL5965515W",
        title: "Candle Creations",
        author_name: ["Vivian Peritts"],
        first_publish_year: 2001,
        cover_i: 664110,
        isbn: ["9780873492645", "0873492641"],
        language: ["eng"],
        edition_count: 1,
      },
      {
        key: "/works/OL9999999W",
        title: "Thank God for Bitcoin",
        author_name: ["Bitcoin and Bible Group"],
        first_publish_year: 2020,
        cover_i: 11050624,
        isbn: ["1641991267"],
        language: ["eng"],
        edition_count: 2,
      },
    ],
  };

  const syndeticsXml =
    '<USMARC><VarDFlds><Titles><Fld245><a>Candle Creations: Ideas for Decoration and Display</a></Fld245></Titles>' +
    "<Notes><Fld520><a>This comprehensive guide to decorative candle-making shows how to transform ordinary candles into extraordinary decorations and gifts.</a></Fld520></Notes></VarDFlds></USMARC>";

  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("multcolib.bibliocommons.com/v2/search") && url.includes("f_FORMAT=BK")) {
      return new Response(mclNoisyHtml, { status: 200 });
    }
    if (url.includes("multcolib.bibliocommons.com/v2/search")) return new Response("<html></html>", { status: 200 });
    if (url.includes("thunder.api.overdrive.com")) return new Response(JSON.stringify(libbyNoisyPayload), { status: 200 });
    if (url.includes("itunes.apple.com")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
    if (url.includes("goodreads.com")) return new Response("", { status: 202 });
    if (url.includes("openlibrary.org/search/authors.json")) return new Response(JSON.stringify({ docs: [] }), { status: 200 });
    if (url.includes("openlibrary.org/search.json")) return new Response(JSON.stringify(openLibraryPayload), { status: 200 });
    if (url.includes("syndetics.com") && url.includes("9780873492645") && url.includes("SUMMARY.XML")) {
      return new Response(syndeticsXml, { status: 200 });
    }
    if (url.includes("syndetics.com")) return new Response("", { status: 404 });
    throw new Error(`Unexpected search fetch: ${url}`);
  };

  const fn = await loadEdgeFunction("supabase/functions/search/index.ts", {
    env: { SPOTIFY_CLIENT_ID: "", SPOTIFY_CLIENT_SECRET: "" },
    fetchImpl,
  });
  const res = await fn.request("https://example.test/search?q=Candle+creations");
  const data = await res.json();

  // 1. Must NOT emit bogus self-correction ("Candle creations" -> "Candle creations")
  assert.equal(data.corrected, null, `Expected corrected to be null, got: ${JSON.stringify(data.corrected)}`);

  // 2. Must surface Vivian Peritts's "Candle Creations" (available used at ThriftBooks/AbeBooks)
  const directWorks = [data.primary, ...(data.others ?? [])].filter(Boolean);
  const peritts = directWorks.find((w) => /peritts/i.test(w.author || ""));
  assert.ok(peritts, `Expected Vivian Peritts's Candle Creations in direct results, got: ${JSON.stringify(directWorks)}`);
  assert.ok(/candle creations/i.test(peritts.title), `Expected Candle Creations title, got: ${peritts.title}`);
  assert.equal(peritts.cover, "https://covers.openlibrary.org/b/id/664110-M.jpg");
  assert.ok(
    peritts.description && peritts.description.includes("comprehensive guide to decorative candle-making"),
    `Expected Syndetics summary description on Vivian Peritts book, got: ${peritts.description}`,
  );
  assert.ok(
    Array.isArray(peritts.used) && peritts.used.some((u) => u.source === "ThriftBooks"),
    "Expected used-book links (including ThriftBooks) on unowned print book",
  );

  // 3. Must NOT include unrelated books ("Air-Dry Masterpieces", "What We Remember Will Be Saved", "Thank God for Bitcoin")
  const allTitles = [...directWorks, ...(data.related ?? [])].map((w) => w.title);
  assert.ok(!allTitles.includes("Air-Dry Masterpieces"), `Unrelated clay book 'Air-Dry Masterpieces' must not appear, got: ${JSON.stringify(allTitles)}`);
  assert.ok(!allTitles.includes("What We Remember Will Be Saved"), `Unrelated book 'What We Remember Will Be Saved' must not appear, got: ${JSON.stringify(allTitles)}`);
  assert.ok(!allTitles.includes("Thank God for Bitcoin"), `Unrelated OL full-text hit 'Thank God for Bitcoin' must not appear, got: ${JSON.stringify(allTitles)}`);
});

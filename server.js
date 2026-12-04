require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const acorn = require("acorn");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY || "";
const DATA_FILE = path.resolve(process.env.DATA_FILE || "./data/db.json");
const WP_API = (process.env.SOURCE_WP_API || "https://myflixbd.to/wp-json/wp/v2").replace(/\/+$/, "");
const SOURCE_SITE = (process.env.SOURCE_SITE || "https://myflixbd.to").replace(/\/+$/, "");
const IMPORT_DELAY_MS = Math.max(0, Number(process.env.IMPORT_DELAY_MS || 700));

const origins = (process.env.CORS_ORIGIN || "*").split(",").map(x => x.trim()).filter(Boolean);
app.use(cors({
  origin: origins.includes("*") ? "*" : origins,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "x-api-key"]
}));

function ensureDB() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ movies: [], series: [], genres: [], updatedAt: null }, null, 2));
  }
}
function readDB() {
  ensureDB();
  const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return {
    movies: Array.isArray(d.movies) ? d.movies : [],
    series: Array.isArray(d.series) ? d.series : [],
    genres: Array.isArray(d.genres) ? d.genres : [],
    updatedAt: d.updatedAt || null
  };
}
function writeDB(d) {
  d.updatedAt = new Date().toISOString();
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
function auth(req, res, next) {
  if (!API_KEY) return res.status(503).json({ ok: false, error: "API_KEY is not configured." });
  if ((req.get("x-api-key") || "") !== API_KEY) return res.status(401).json({ ok: false, error: "Invalid or missing API key." });
  next();
}
function cleanText(v) {
  return String(v || "").replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&#8217;|&#039;/g, "'").replace(/&#8220;|&#8221;/g, '"')
    .replace(/\s+/g, " ").trim();
}
function safeUrl(value, base) {
  if (!value || typeof value !== "string") return null;
  try {
    const u = new URL(value, base);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    return u.href;
  } catch { return null; }
}
function normalizeWP(item, type) {
  const terms = (item?._embedded?.["wp:term"] || []).flat();
  const poster = item?._embedded?.["wp:featuredmedia"]?.[0]?.source_url || null;
  return {
    id: String(item.id),
    type,
    title: cleanText(item.title?.rendered),
    slug: item.slug || "",
    sourcePage: safeUrl(item.link, SOURCE_SITE),
    poster: safeUrl(poster, SOURCE_SITE),
    description: cleanText(item.excerpt?.rendered || item.content?.rendered || ""),
    publishedAt: item.date || null,
    modifiedAt: item.modified || null,
    genres: terms.filter(t => String(t.taxonomy || "").includes("genre")).map(t => ({ id: t.id, name: cleanText(t.name), taxonomy: t.taxonomy })),
    years: terms.filter(t => String(t.taxonomy || "").includes("year")).map(t => ({ id: t.id, name: cleanText(t.name), taxonomy: t.taxonomy })),
    servers: [],
    downloads: [],
    seasons: []
  };
}
function pageNum(v, fallback, max) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}
function paginate(arr, page, perPage) {
  const start = (page - 1) * perPage;
  return { page, perPage, total: arr.length, totalPages: Math.ceil(arr.length / perPage), results: arr.slice(start, start + perPage) };
}
function pause(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function fetchText(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": "MovieStreamBD-Authorized-Metadata-Importer/2.0", "Accept": "text/html,application/json,*/*" },
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}
async function fetchJSON(url) {
  const r = await fetch(url, {
    headers: { "User-Agent": "MovieStreamBD-Authorized-Metadata-Importer/2.0", "Accept": "application/json" },
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return { data: await r.json(), headers: r.headers };
}

// Safely read static JS literals from a seasonsData variable without executing remote JavaScript.
function literalFromAST(node) {
  if (!node) return undefined;
  if (node.type === "Literal") return node.value;
  if (node.type === "ArrayExpression") return node.elements.map(e => literalFromAST(e));
  if (node.type === "ObjectExpression") {
    const out = {};
    for (const p of node.properties) {
      if (p.type !== "Property" || p.computed || p.kind !== "init") continue;
      const key = p.key.name ?? p.key.value;
      if (typeof key !== "string") continue;
      const value = literalFromAST(p.value);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (node.type === "UnaryExpression" && node.operator === "!") return !literalFromAST(node.argument);
  if (node.type === "UnaryExpression" && node.operator === "-") return -literalFromAST(node.argument);
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis.map(q => q.value.cooked).join("");
  return undefined;
}
function findSeasonsData(html) {
  const $ = cheerio.load(html);
  let found = null;
  $("script").each((_, el) => {
    if (found) return;
    const code = $(el).html() || "";
    if (!code.includes("seasonsData")) return;
    try {
      const ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
      function walk(node) {
        if (!node || typeof node !== "object" || found) return;
        if (node.type === "VariableDeclarator" && node.id?.name === "seasonsData") {
          const v = literalFromAST(node.init);
          if (Array.isArray(v)) { found = v; return; }
        }
        if (node.type === "AssignmentExpression" &&
            ((node.left?.type === "Identifier" && node.left.name === "seasonsData") ||
             (node.left?.type === "MemberExpression" && node.left.property?.name === "seasonsData"))) {
          const v = literalFromAST(node.right);
          if (Array.isArray(v)) { found = v; return; }
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "start" || k === "end" || k === "loc") continue;
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === "object") walk(v);
        }
      }
      walk(ast);
    } catch { /* Ignore scripts that are not parseable static JS. */ }
  });
  return found;
}
function collectPageMedia(html, pageUrl) {
  const $ = cheerio.load(html);
  const servers = [];
  const downloads = [];
  const addServer = (name, url, typeHint = "") => {
    const u = safeUrl(url, pageUrl);
    if (!u) return;
    const ext = (u.split("?")[0].split(".").pop() || "").toLowerCase();
    const type = typeHint || (ext === "m3u8" ? "hls" : ext === "mp4" ? "mp4" : "embed");
    if (!servers.some(x => x.url === u)) servers.push({ name: cleanText(name) || `Server ${servers.length + 1}`, type, url: u });
  };
  const addDownload = (label, url) => {
    const u = safeUrl(url, pageUrl);
    if (!u) return;
    if (!downloads.some(x => x.url === u)) downloads.push({ quality: cleanText(label) || "Download", url: u });
  };

  $(".btn-server[data-url]").each((i, el) => {
    const b = $(el);
    addServer(b.text().trim() || `Server ${i + 1}`, b.attr("data-url"), b.attr("data-type") || "");
  });
  $("a[href]").each((_, el) => {
    const a = $(el), href = a.attr("href") || "", label = a.text().trim() || a.attr("title") || "Download";
    if (/download|fifadekho|drive\.google|gofile|mediafire|pixeldrain/i.test(label + " " + href)) {
      addDownload(label, href);
    }
  });

  const seasonsData = findSeasonsData(html) || [];
  const seasons = seasonsData.map((s, index) => {
    const seasonTitle = cleanText(s.title || s.name || `Season ${index + 1}`);
    const seasonServers = Array.isArray(s.servers) ? s.servers.map((srv, j) => ({
      name: cleanText(srv.label || srv.name || `Server ${j + 1}`),
      type: /m3u8/i.test(srv.url || "") ? "hls" : /\.mp4(?:$|\?)/i.test(srv.url || "") ? "mp4" : "embed",
      url: safeUrl(srv.url, pageUrl)
    })).filter(x => x.url) : [];
    return {
      id: String(s.id || index + 1),
      title: seasonTitle,
      episodeRange: seasonTitle,
      reverse: Boolean(s.reverse),
      servers: seasonServers,
      episodes: Array.isArray(s.episodes) ? s.episodes.map((ep, j) => {
        if (typeof ep === "string" || typeof ep === "number") return { id: String(j + 1), title: `Episode ${ep}`, servers: seasonServers };
        return {
          id: String(ep.id || ep.episode || j + 1),
          title: cleanText(ep.title || ep.name || `Episode ${j + 1}`),
          servers: Array.isArray(ep.servers) ? ep.servers.map((srv, k) => ({
            name: cleanText(srv.label || srv.name || `Server ${k + 1}`),
            type: /m3u8/i.test(srv.url || "") ? "hls" : /\.mp4(?:$|\?)/i.test(srv.url || "") ? "mp4" : "embed",
            url: safeUrl(srv.url, pageUrl)
          })).filter(x => x.url) : seasonServers
        };
      }) : []
    };
  });

  return { servers, downloads, seasons };
}
async function enrichWithPage(item) {
  if (!item.sourcePage) return item;
  const html = await fetchText(item.sourcePage);
  const media = collectPageMedia(html, item.sourcePage);
  item.servers = media.servers;
  item.downloads = media.downloads;
  item.seasons = media.seasons;
  return item;
}

app.get("/", (_req, res) => res.json({ name: "MovieStream BD API", version: "2.0.0", docs: "/api/v1" }));
app.get("/api/v1", (_req, res) => res.json({
  ok: true, service: "MovieStream BD API", version: "2.0.0",
  endpoints: [
    "GET /api/v1/health", "GET /api/v1/movies", "GET /api/v1/movies/:id",
    "GET /api/v1/series", "GET /api/v1/series/:id",
    "GET /api/v1/series/:id/seasons", "GET /api/v1/genres", "GET /api/v1/search?q=",
    "POST /api/v1/admin/import?type=movie|series&pages=1&per_page=20&full=true"
  ],
  adminAuth: "x-api-key header required for import."
}));
app.get("/api/v1/health", (_req, res) => {
  const d = readDB();
  res.json({ ok: true, service: "MovieStream BD API", version: "2.0.0",
    movies: d.movies.length, series: d.series.length,
    totalSeasons: d.series.reduce((n, s) => n + (s.seasons || []).length, 0),
    updatedAt: d.updatedAt });
});

for (const type of ["movies", "series"]) {
  app.get(`/api/v1/${type}`, (req, res) => {
    const d = readDB();
    let arr = d[type];
    const q = cleanText(req.query.q).toLowerCase();
    if (q) arr = arr.filter(x => x.title.toLowerCase().includes(q));
    const page = pageNum(req.query.page, 1, 100000);
    const perPage = pageNum(req.query.per_page, 20, 100);
    res.json({ ok: true, ...paginate(arr, page, perPage) });
  });
  app.get(`/api/v1/${type}/:id`, (req, res) => {
    const item = readDB()[type].find(x => String(x.id) === String(req.params.id));
    if (!item) return res.status(404).json({ ok: false, error: "Not found." });
    res.json({ ok: true, result: item });
  });
}
app.get("/api/v1/series/:id/seasons", (req, res) => {
  const item = readDB().series.find(x => String(x.id) === String(req.params.id));
  if (!item) return res.status(404).json({ ok: false, error: "Series not found." });
  res.json({ ok: true, seriesId: item.id, seasons: item.seasons || [] });
});
app.get("/api/v1/genres", (_req, res) => res.json({ ok: true, results: readDB().genres }));
app.get("/api/v1/search", (req, res) => {
  const q = cleanText(req.query.q).toLowerCase();
  if (!q) return res.status(400).json({ ok: false, error: "Use ?q=keyword" });
  const d = readDB();
  const results = [...d.movies, ...d.series].filter(x => x.title.toLowerCase().includes(q));
  res.json({ ok: true, query: q, total: results.length, results: results.slice(0, 100) });
});

// Full import: WP catalog metadata + public page's static server/episode/download data.
// This does not execute source JavaScript. Check your permission and source terms before publishing.
app.post("/api/v1/admin/import", auth, async (req, res) => {
  const type = String(req.query.type || "movie").toLowerCase();
  if (!["movie", "series"].includes(type)) return res.status(400).json({ ok: false, error: "type must be movie or series" });
  const pages = pageNum(req.query.pages, 1, 10);
  const perPage = pageNum(req.query.per_page, 20, 100);
  const full = String(req.query.full || "true").toLowerCase() !== "false";
  const wpType = type === "movie" ? "movie" : "tv_show";
  const target = type === "movie" ? "movies" : "series";
  const db = readDB();
  let imported = 0, updated = 0, enriched = 0;
  const errors = [];

  for (let p = 1; p <= pages; p++) {
    try {
      const url = new URL(`${WP_API}/${wpType}`);
      url.searchParams.set("page", String(p));
      url.searchParams.set("per_page", String(perPage));
      url.searchParams.set("_embed", "1");
      const { data } = await fetchJSON(url.href);
      if (!Array.isArray(data)) throw new Error("Unexpected catalog response.");
      for (const raw of data) {
        let item = normalizeWP(raw, type);
        if (!item.title) continue;
        if (full && item.sourcePage) {
          try { item = await enrichWithPage(item); enriched++; }
          catch (e) { errors.push({ id: item.id, title: item.title, stage: "page-enrichment", message: e.message }); }
        }
        const idx = db[target].findIndex(x => String(x.id) === item.id);
        if (idx >= 0) { db[target][idx] = { ...db[target][idx], ...item }; updated++; }
        else { db[target].push(item); imported++; }
        for (const g of [...item.genres, ...item.years]) {
          if (!db.genres.some(x => x.id === g.id && x.taxonomy === g.taxonomy)) db.genres.push(g);
        }
        await pause(IMPORT_DELAY_MS);
      }
    } catch (e) {
      errors.push({ page: p, stage: "catalog", message: e.message });
    }
  }
  writeDB(db);
  res.json({
    ok: true, type, fullImport: full, pagesRequested: pages, perPage,
    imported, updated, pagesEnriched: enriched,
    stored: db[target].length, errors,
    note: "Some sites generate episode/player data dynamically; those fields may need a source-specific parser if not embedded in page HTML."
  });
});


// Extra integration endpoints for website clients.
function findCatalogItem(type, id) {
  const d = readDB();
  const arr = type === "movie" ? d.movies : type === "series" ? d.series : [...d.movies, ...d.series];
  return arr.find(x => String(x.id) === String(id) || String(x.slug || "").toLowerCase() === String(id).toLowerCase());
}
app.get("/api/v1/categories", (_req, res) => {
  const d = readDB();
  const all = [...d.movies, ...d.series].flatMap(x => x.genres || []);
  const unique = new Map(all.map(g => [String(g.id || g.name), g]));
  res.json({ ok: true, results: [...unique.values()] });
});
app.get("/api/v1/years", (_req, res) => {
  const d = readDB();
  const all = [...d.movies, ...d.series].flatMap(x => x.years || []);
  const unique = new Map(all.map(y => [String(y.id || y.name), y]));
  res.json({ ok: true, results: [...unique.values()] });
});
app.get("/api/v1/movie/:id/servers", (req, res) => {
  const x = findCatalogItem("movie", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Movie not found." });
  res.json({ ok:true, movieId:x.id, results:x.servers || [] });
});
app.get("/api/v1/movie/:id/downloads", (req, res) => {
  const x = findCatalogItem("movie", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Movie not found." });
  res.json({ ok:true, movieId:x.id, results:x.downloads || [] });
});
app.get("/api/v1/series/:id/episodes", (req, res) => {
  const x = findCatalogItem("series", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Series not found." });
  const seasons = x.seasons || [];
  const seasonNo = req.query.season;
  const selected = seasonNo ? seasons.filter(s => String(s.id) === String(seasonNo) || String(s.title).toLowerCase() === ("season " + seasonNo).toLowerCase()) : seasons;
  res.json({ ok:true, seriesId:x.id, results:selected.flatMap(s => (s.episodes || []).map(ep => ({...ep, seasonId:s.id, seasonTitle:s.title}))) });
});
app.get("/api/v1/series/:id/servers", (req, res) => {
  const x = findCatalogItem("series", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Series not found." });
  res.json({ ok:true, seriesId:x.id, results:x.servers || [] });
});
app.get("/api/v1/series/:id/downloads", (req, res) => {
  const x = findCatalogItem("series", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Series not found." });
  res.json({ ok:true, seriesId:x.id, results:x.downloads || [] });
});
app.get("/api/v1/catalog/:type/:id", (req, res) => {
  const x = findCatalogItem(req.params.type, req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Catalog item not found." });
  res.json({ ok:true, result:x });
});
app.get("/api/v1/catalog/:type/:id/seasons", (req, res) => {
  const x = findCatalogItem("series", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Series not found." });
  res.json({ ok:true, seriesId:x.id, results:x.seasons || [] });
});
app.get("/api/v1/catalog/:type/:id/episodes", (req, res) => {
  const x = findCatalogItem("series", req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Series not found." });
  const seasons = x.seasons || [];
  const seasonNo = req.query.season;
  const selected = seasonNo ? seasons.filter(s => String(s.id) === String(seasonNo) || String(s.title).toLowerCase() === ("season " + seasonNo).toLowerCase()) : seasons;
  res.json({ ok:true, results:selected.flatMap(s => (s.episodes || []).map(ep => ({...ep, seasonId:s.id, seasonTitle:s.title}))) });
});
app.get("/api/v1/catalog/:type/:id/servers", (req, res) => {
  const x = findCatalogItem(req.params.type, req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Catalog item not found." });
  res.json({ ok:true, results:x.servers || [] });
});
app.get("/api/v1/catalog/:type/:id/downloads", (req, res) => {
  const x = findCatalogItem(req.params.type, req.params.id);
  if (!x) return res.status(404).json({ ok:false, error:"Catalog item not found." });
  res.json({ ok:true, results:x.downloads || [] });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ ok: false, error: "Internal server error." });
});

ensureDB();
app.listen(PORT, "0.0.0.0", () => console.log(`MovieStream BD API listening on ${PORT}`));

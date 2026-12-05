require("dotenv").config();

const express = require("express");
const { createMovieBoxRouter } = require("./src/providers/moviebox");
const cors = require("cors");
const { cleanText, pageNum, paginate } = require("./src/utils/text");
const { createDatabaseAdapter } = require("./src/db/adapter");
const { importCatalog } = require("./src/services/importService");
const { runDatabaseMigration } = require("./src/services/migrationService");
const {
  securityHeaders,
  createAuthMiddleware,
  createRateLimiter,
  normalizeCatalogTypeParam,
  isValidIdParam
} = require("./src/middleware/security");

function createApp(options = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(securityHeaders);
  app.use(express.json({ limit: "2mb" }));

  const config = {
    port: Number(options.port || process.env.PORT || 3000),
    getApiKey: options.getApiKey || (() => process.env.API_KEY || ""),
    wpApi: (options.wpApi || process.env.SOURCE_WP_API || "https://myflixbd.to/wp-json/wp/v2").replace(/\/+$/, ""),
    sourceSite: (options.sourceSite || process.env.SOURCE_SITE || "https://myflixbd.to").replace(/\/+$/, ""),
    importDelayMs: Math.max(0, Number(options.importDelayMs ?? process.env.IMPORT_DELAY_MS ?? 700)),
    rateLimitWindowMs: Math.max(1000, Number(options.rateLimitWindowMs ?? process.env.RATE_LIMIT_WINDOW_MS ?? 60000)),
    rateLimitMax: Math.max(1, Number(options.rateLimitMax ?? process.env.RATE_LIMIT_MAX ?? 120)),
    adminRateLimitMax: Math.max(1, Number(options.adminRateLimitMax ?? process.env.ADMIN_RATE_LIMIT_MAX ?? 20)),
    fetchImpl: options.fetchImpl || fetch
  };

  const adapter = options.adapter || createDatabaseAdapter();
  const auth = createAuthMiddleware(config.getApiKey);

  const publicLimiter = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitMax,
    keyPrefix: "public"
  });
  const adminLimiter = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    max: config.adminRateLimitMax,
    keyPrefix: "admin",
    message: "Too many admin requests, please try again later."
  });

  const origins = String(options.corsOrigin ?? process.env.CORS_ORIGIN ?? "*")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: origins.includes("*") ? "*" : origins,
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["Content-Type", "x-api-key"]
    })
  );

  app.use("/api/v1", publicLimiter);

  app.use("/api/v1/moviebox", createMovieBoxRouter(config.fetchImpl));


  function readDB() {
    return adapter.read();
  }

  function findCatalogItem(type, rawId) {
    if (!isValidIdParam(rawId)) return null;
    const id = String(rawId).trim();
    const d = readDB();
    const arr = type === "movie" ? d.movies : type === "series" ? d.series : [...d.movies, ...d.series];
    return (
      arr.find((x) => String(x.id) === id) ||
      arr.find((x) => String(x.slug || "").toLowerCase() === id.toLowerCase()) ||
      null
    );
  }

  function extractQueryString(raw) {
    const val = Array.isArray(raw) ? raw[0] : raw;
    return cleanText(val);
  }

  function filterSeasonEpisodes(seasons, seasonQuery) {
    if (!seasonQuery) return seasons;
    const q = String(seasonQuery).trim().toLowerCase();
    return seasons.filter(
      (s) =>
        String(s.id).toLowerCase() === q ||
        (s.seasonNumber !== undefined && String(s.seasonNumber) === q) ||
        String(s.title || "").toLowerCase() === q ||
        String(s.title || "").toLowerCase() === `season ${q}`
    );
  }

  app.get("/", (_req, res) =>
    res.json({ name: "MovieStream BD API", version: "2.0.0", docs: "/api/v1" })
  );

  app.get("/api/v1", (_req, res) =>
    res.json({
      ok: true,
      service: "MovieStream BD API",
      version: "2.0.0",
      endpoints: [
        "GET /api/v1/health",
        "GET /api/v1/movies",
        "GET /api/v1/movies/:id",
        "GET /api/v1/movie/:id/servers",
        "GET /api/v1/movie/:id/downloads",
        "GET /api/v1/movie/:id/related",
        "GET /api/v1/series",
        "GET /api/v1/series/:id",
        "GET /api/v1/series/:id/seasons",
        "GET /api/v1/series/:id/episodes",
        "GET /api/v1/series/:id/servers",
        "GET /api/v1/series/:id/downloads",
        "GET /api/v1/series/:id/related",
        "GET /api/v1/catalog/:type/:id",
        "GET /api/v1/catalog/:type/:id/seasons",
        "GET /api/v1/catalog/:type/:id/episodes",
        "GET /api/v1/catalog/:type/:id/servers",
        "GET /api/v1/catalog/:type/:id/downloads",
        "GET /api/v1/catalog/:type/:id/related",
        "GET /api/v1/genres",
        "GET /api/v1/categories",
        "GET /api/v1/years",
        "GET /api/v1/search?q=",
        "POST /api/v1/admin/import?type=movie|series&pages=1&per_page=20&full=true",
        "POST /api/v1/admin/migrate",
        "POST /api/v1/admin/backup",
        "GET /api/v1/admin/backups",
        "POST /api/v1/admin/restore"
      ],
      adminAuth: "x-api-key header required for admin endpoints."
    })
  );

  app.get("/api/v1/health", (_req, res) => {
    const d = readDB();
    res.json({
      ok: true,
      service: "MovieStream BD API",
      version: "2.0.0",
      movies: d.movies.length,
      series: d.series.length,
      totalSeasons: d.series.reduce((n, s) => n + (s.seasons || []).length, 0),
      storage: adapter.getInfo(),
      updatedAt: d.updatedAt
    });
  });

  for (const type of ["movies", "series"]) {
    app.get(`/api/v1/${type}`, (req, res) => {
      const q = extractQueryString(req.query.q);
      if (q.length > 200) {
        return res.status(400).json({ ok: false, error: "Query parameter q is too long (max 200 chars)." });
      }
      const d = readDB();
      let arr = d[type];
      if (q) {
        const qLower = q.toLowerCase();
        arr = arr.filter((x) => String(x.title || "").toLowerCase().includes(qLower));
      }
      const page = pageNum(req.query.page, 1, 100000);
      const perPage = pageNum(req.query.per_page, 20, 100);
      res.json({ ok: true, ...paginate(arr, page, perPage) });
    });

    app.get(`/api/v1/${type}/:id`, (req, res) => {
      if (!isValidIdParam(req.params.id)) {
        return res.status(400).json({ ok: false, error: "Invalid id parameter." });
      }
      const item = findCatalogItem(type === "movies" ? "movie" : "series", req.params.id);
      if (!item) return res.status(404).json({ ok: false, error: "Not found." });
      res.json({ ok: true, result: item });
    });
  }

  app.get("/api/v1/series/:id/seasons", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid series id." });
    }
    const item = findCatalogItem("series", req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: "Series not found." });
    res.json({ ok: true, seriesId: item.id, seasons: item.seasons || [] });
  });

  app.get("/api/v1/genres", (_req, res) => res.json({ ok: true, results: readDB().genres }));

  app.get("/api/v1/search", (req, res) => {
    const q = extractQueryString(req.query.q);
    if (!q) return res.status(400).json({ ok: false, error: "Use ?q=keyword" });
    if (q.length > 200) {
      return res.status(400).json({ ok: false, error: "Query parameter q is too long (max 200 chars)." });
    }
    const qLower = q.toLowerCase();
    const d = readDB();
    const results = [...d.movies, ...d.series].filter((x) =>
      String(x.title || "").toLowerCase().includes(qLower)
    );
    res.json({ ok: true, query: qLower, total: results.length, results: results.slice(0, 100) });
  });

  app.get("/api/v1/categories", (_req, res) => {
    const d = readDB();
    const all = [...d.movies, ...d.series].flatMap((x) => x.genres || []);
    const unique = new Map(all.map((g) => [String(g.id || g.name), g]));
    res.json({ ok: true, results: [...unique.values()] });
  });

  app.get("/api/v1/years", (_req, res) => {
    const d = readDB();
    const all = [...d.movies, ...d.series].flatMap((x) => x.years || []);
    const unique = new Map(all.map((y) => [String(y.id || y.name), y]));
    res.json({ ok: true, results: [...unique.values()] });
  });

  app.get("/api/v1/movie/:id/servers", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid movie id." });
    }
    const x = findCatalogItem("movie", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Movie not found." });
    res.json({ ok: true, movieId: x.id, results: x.servers || [] });
  });

  app.get("/api/v1/movie/:id/downloads", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid movie id." });
    }
    const x = findCatalogItem("movie", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Movie not found." });
    res.json({ ok: true, movieId: x.id, results: x.downloads || [] });
  });

  app.get("/api/v1/movie/:id/related", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid movie id." });
    }
    const x = findCatalogItem("movie", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Movie not found." });
    res.json({ ok: true, movieId: x.id, results: x.related || [] });
  });

  app.get("/api/v1/series/:id/episodes", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid series id." });
    }
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    const seasons = x.seasons || [];
    const seasonNo = extractQueryString(req.query.season);
    const selected = filterSeasonEpisodes(seasons, seasonNo);
    res.json({
      ok: true,
      seriesId: x.id,
      results: selected.flatMap((s) =>
        (s.episodes || []).map((ep) => ({
          ...ep,
          seasonId: s.id,
          seasonNumber: s.seasonNumber ?? null,
          seasonTitle: s.title
        }))
      )
    });
  });

  app.get("/api/v1/series/:id/servers", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid series id." });
    }
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    res.json({ ok: true, seriesId: x.id, results: x.servers || [] });
  });

  app.get("/api/v1/series/:id/downloads", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid series id." });
    }
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    res.json({ ok: true, seriesId: x.id, results: x.downloads || [] });
  });

  app.get("/api/v1/series/:id/related", (req, res) => {
    if (!isValidIdParam(req.params.id)) {
      return res.status(400).json({ ok: false, error: "Invalid series id." });
    }
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    res.json({ ok: true, seriesId: x.id, results: x.related || [] });
  });

  app.get("/api/v1/catalog/:type/:id", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem(type, req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Catalog item not found." });
    res.json({ ok: true, result: x });
  });

  app.get("/api/v1/catalog/:type/:id/seasons", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    res.json({ ok: true, seriesId: x.id, results: x.seasons || [] });
  });

  app.get("/api/v1/catalog/:type/:id/episodes", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem("series", req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Series not found." });
    const seasons = x.seasons || [];
    const seasonNo = extractQueryString(req.query.season);
    const selected = filterSeasonEpisodes(seasons, seasonNo);
    res.json({
      ok: true,
      results: selected.flatMap((s) =>
        (s.episodes || []).map((ep) => ({
          ...ep,
          seasonId: s.id,
          seasonNumber: s.seasonNumber ?? null,
          seasonTitle: s.title
        }))
      )
    });
  });

  app.get("/api/v1/catalog/:type/:id/servers", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem(type, req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Catalog item not found." });
    res.json({ ok: true, results: x.servers || [] });
  });

  app.get("/api/v1/catalog/:type/:id/downloads", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem(type, req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Catalog item not found." });
    res.json({ ok: true, results: x.downloads || [] });
  });

  app.get("/api/v1/catalog/:type/:id/related", (req, res) => {
    const type = normalizeCatalogTypeParam(req.params.type);
    if (!type) return res.status(400).json({ ok: false, error: "type must be movie or series" });
    if (!isValidIdParam(req.params.id)) return res.status(400).json({ ok: false, error: "Invalid catalog id." });
    const x = findCatalogItem(type, req.params.id);
    if (!x) return res.status(404).json({ ok: false, error: "Catalog item not found." });
    res.json({ ok: true, results: x.related || [] });
  });

  // Admin endpoints
  app.post("/api/v1/admin/import", adminLimiter, auth, async (req, res, next) => {
    try {
      const type = String(req.query.type || "movie").toLowerCase();
      if (!["movie", "series"].includes(type)) {
        return res.status(400).json({ ok: false, error: "type must be movie or series" });
      }
      const pages = pageNum(req.query.pages, 1, 10);
      const perPage = pageNum(req.query.per_page, 20, 100);
      const full = String(req.query.full || "true").toLowerCase() !== "false";

      const result = await importCatalog({
        adapter,
        type,
        pages,
        perPage,
        full,
        wpApi: config.wpApi,
        sourceSite: config.sourceSite,
        importDelayMs: config.importDelayMs,
        fetchImpl: config.fetchImpl
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/admin/migrate", adminLimiter, auth, async (req, res, next) => {
    try {
      const createBackup = String(req.query.backup || "true").toLowerCase() !== "false";
      const report = await runDatabaseMigration(adapter, {
        createBackup,
        sourceSite: config.sourceSite
      });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/admin/backup", adminLimiter, auth, async (req, res, next) => {
    try {
      const reason = cleanText(req.body?.reason || req.query.reason || "manual");
      const backup = await adapter.withWriteLock(async () => adapter.createBackup(reason));
      res.json({ ok: true, backup });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/admin/backups", adminLimiter, auth, (_req, res, next) => {
    try {
      const backups = adapter.listBackups();
      res.json({ ok: true, results: backups });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/admin/restore", adminLimiter, auth, async (req, res, next) => {
    try {
      const backupFile = req.body?.backupFile || req.query.backupFile;
      if (!backupFile || typeof backupFile !== "string") {
        return res.status(400).json({ ok: false, error: "backupFile is required." });
      }
      const result = await adapter.withWriteLock(async () => adapter.restoreBackup(backupFile));
      res.json({ ok: true, ...result });
    } catch (err) {
      if (/required|invalid|not found|format/i.test(err.message)) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      next(err);
    }
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
      return res.status(400).json({ ok: false, error: "Invalid JSON payload." });
    }
    console.error("[API Error]", err.message);
    res.status(500).json({ ok: false, error: "Internal server error." });
  });

  return { app, adapter, config };
}

if (require.main === module) {
  const { app, adapter, config } = createApp();
  adapter
    .init()
    .then(() => {
      app.listen(config.port, "0.0.0.0", () => {
        console.log(`MovieStream BD API listening on ${config.port}`);
      });
    })
    .catch((err) => {
      console.error("Failed to initialize database adapter:", err.message);
      process.exit(1);
    });
}

module.exports = { createApp };

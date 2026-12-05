const crypto = require("node:crypto");
const express = require("express");

const API_BASE = "https://h5-api.aoneroom.com";
const SPORT_BASE = "https://h5-sport-api.aoneroom.com";
const WEB_REFERER = process.env.MOVIEBOX_REFERER || "https://moviebox01.com/";

function clientToken() {
  const ts = Math.floor(Date.now() / 1000);
  const digest = crypto.createHash("md5").update(String(ts).split("").reverse().join("")).digest("hex");
  return `${ts},${digest}`;
}

function upstreamHeaders() {
  return {
    "User-Agent": process.env.UPSTREAM_USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/json",
    "Content-Type": "application/json",
    Referer: WEB_REFERER,
    "X-Client-Info": JSON.stringify({ timezone: "Asia/Dhaka" }),
    "X-Request-Lang": "en",
    "X-Client-Token": clientToken()
  };
}

function safeInt(value, fallback, max = 100) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

function createMovieBoxRouter(fetchImpl = fetch) {
  const router = express.Router();

  async function forward(req, res, { path, method = "GET", body, sport = false }) {
    const base = sport ? SPORT_BASE : API_BASE;
    const url = new URL(path, base);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: upstreamHeaders(),
        body: method === "POST" ? JSON.stringify(body || {}) : undefined,
        signal: AbortSignal.timeout(20000)
      });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
      if (!response.ok) {
        return res.status(response.status === 429 ? 429 : 502).json({
          ok: false, provider: "moviebox", upstreamStatus: response.status, error: "Upstream request failed", data
        });
      }
      res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=60");
      return res.json({ ok: true, provider: "moviebox", data });
    } catch (error) {
      return res.status(502).json({ ok: false, provider: "moviebox", error: "Upstream unavailable", detail: error.name === "TimeoutError" ? "Request timed out" : error.message });
    }
  }

  router.get("/health", (_req, res) => res.json({
    ok: true, provider: "moviebox", apiBase: API_BASE, sportsBase: SPORT_BASE,
    clientToken: "timestamp-md5-reversed-timestamp", routes: "GET /home, /trending, /ranking, /filter-options, /upcoming, /tabs, /hot-search, /search-suggest, /filter, /platform, /detail, /play, /captions, /related, /comments, /staff, /sports/matches, /sports/leagues"
  }));

  router.get("/home", (req, res) => forward(req, res, { path: `/wefeed-h5api-bff/home?host=${encodeURIComponent(req.query.host || "movie-box.co")}` }));
  router.get("/trending", (req, res) => forward(req, res, { path: `/wefeed-h5api-bff/subject/trending?page=${safeInt(req.query.page,1,1000)}&perPage=${safeInt(req.query.perPage,28,100)}` }));
  router.get("/ranking", (req, res) => {
    const id = String(req.query.id || "872031290915189720").replace(/[^0-9]/g, "");
    return forward(req, res, { path: `/wefeed-h5api-bff/ranking-list/content?id=${id}&page=${safeInt(req.query.page,1,1000)}&perPage=${safeInt(req.query.perPage,20,100)}` });
  });
  router.get("/filter-options", (req, res) => forward(req, res, { path: "/wefeed-h5api-bff/filter" }));
  router.get("/hot-search", (req, res) => forward(req, res, { path: "/wefeed-h5api-bff/subject/everyone-search" }));
  router.get("/upcoming", (req, res) => forward(req, res, { path: `/wefeed-h5api-bff/upcoming-subject-list?page=${safeInt(req.query.page,1,1000)}&perPage=${safeInt(req.query.perPage,24,100)}` }));
  router.get("/tabs", (req, res) => forward(req, res, { path: "/wefeed-h5api-bff/tab/get-bottom-tab-list" }));

  router.post("/search", (req, res) => {
    const keyword = String(req.body?.keyword || "").trim().slice(0, 150);
    if (!keyword) return res.status(400).json({ ok: false, error: "keyword is required" });
    return forward(req, res, { method: "POST", path: "/wefeed-h5api-bff/subject/search", body: {
      keyword, page: safeInt(req.body?.page,1,10000), perPage: safeInt(req.body?.perPage,24,100),
      subjectType: [0,1,2,6,7].includes(Number(req.body?.subjectType)) ? Number(req.body.subjectType) : 0
    }});
  });
  router.post("/search-suggest", (req, res) => {
    const keyword = String(req.body?.keyword || "").trim().slice(0, 100);
    if (!keyword) return res.status(400).json({ ok: false, error: "keyword is required" });
    return forward(req, res, { method: "POST", path: "/wefeed-h5api-bff/subject/search-suggest", body: { keyword, perPage: safeInt(req.body?.perPage,10,20) } });
  });
  router.post("/filter", (req, res) => {
    const allowed = ["page","perPage","channelId","genre","country","year","sort"];
    const body = {};
    for (const key of allowed) if (req.body?.[key] !== undefined) body[key] = req.body[key];
    body.page = safeInt(body.page,1,10000);
    body.perPage = safeInt(body.perPage,24,100);
    body.channelId = [1,2,6,7].includes(Number(body.channelId)) ? Number(body.channelId) : 1;
    if (!["ForYou","Hottest","Latest","Rating"].includes(body.sort)) body.sort = "ForYou";
    return forward(req, res, { method: "POST", path: "/wefeed-h5api-bff/subject/filter", body });
  });
  router.get("/platform", (req, res) => {
    const platform = String(req.query.platform || "Netflix").replace(/[^a-zA-Z0-9]/g, "").slice(0, 30);
    return forward(req, res, { path: `/wefeed-h5api-bff/platform/play-list?page=${safeInt(req.query.page,1,1000)}&perPage=${Math.min(6,safeInt(req.query.perPage,6,6))}&platform=${encodeURIComponent(platform)}` });
  });
  router.get("/detail", (req, res) => {
    const detailPath = String(req.query.detailPath || "").replace(/^\/+/, "").slice(0, 300);
    const subjectId = String(req.query.subjectId || "").replace(/[^0-9]/g, "");
    if (!detailPath || !subjectId) return res.status(400).json({ ok: false, error: "detailPath and subjectId are required" });
    return forward(req, res, { path: `/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}&subjectId=${subjectId}` });
  });
  router.get("/play", (req, res) => {
    const subjectId = String(req.query.subjectId || "").replace(/[^0-9]/g, "");
    const detailPath = String(req.query.detailPath || "").replace(/^\/+/, "").slice(0, 300);
    if (!subjectId || !detailPath) return res.status(400).json({ ok: false, error: "subjectId and detailPath are required" });
    const se = safeInt(req.query.se,0,1000);
    const ep = safeInt(req.query.ep,0,10000);
    const url = `/wefeed-h5api-bff/subject/play?subjectId=${subjectId}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(detailPath)}&streamSignType=1`;
    return forward(req, res, { path: url });
  });
  router.get("/captions", (req, res) => {
    const id = String(req.query.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const subjectId = String(req.query.subjectId || "").replace(/[^0-9]/g, "");
    const detailPath = String(req.query.detailPath || "").replace(/^\/+/, "").slice(0, 300);
    if (!id || !subjectId || !detailPath) return res.status(400).json({ ok: false, error: "id, subjectId and detailPath are required" });
    return forward(req, res, { path: `/wefeed-h5api-bff/subject/caption?format=MP4&id=${encodeURIComponent(id)}&subjectId=${subjectId}&detailPath=${encodeURIComponent(detailPath)}` });
  });
  router.get("/related", (req, res) => {
    const id = String(req.query.subjectId || "").replace(/[^0-9]/g, "");
    if (!id) return res.status(400).json({ ok: false, error: "subjectId is required" });
    return forward(req, res, { path: `/wefeed-h5api-bff/subject/detail-rec?subjectId=${id}&page=${safeInt(req.query.page,1,1000)}&perPage=${safeInt(req.query.perPage,18,100)}` });
  });
  router.get("/comments", (req, res) => {
    const id = String(req.query.id || "").replace(/[^0-9]/g, "");
    if (!id) return res.status(400).json({ ok: false, error: "id is required" });
    return forward(req, res, { path: `/wefeed-h5api-bff/post/list/subject?id=${id}&page=${safeInt(req.query.page,0,1000)}&perPage=${safeInt(req.query.perPage,20,100)}` });
  });
  router.get("/staff", (req, res) => {
    const staffId = String(req.query.staffId || "").replace(/[^0-9]/g, "");
    if (!staffId) return res.status(400).json({ ok: false, error: "staffId is required" });
    const action = req.query.action === "info" ? "staff-related" : "subject-list";
    const query = action === "staff-related" ? `staffId=${staffId}` : `perPage=${safeInt(req.query.perPage,24,100)}&page=${safeInt(req.query.page,1,1000)}&staffId=${staffId}`;
    return forward(req, res, { path: `/wefeed-h5api-bff/staff/${action}?${query}` });
  });
  router.get("/sports/matches", (req, res) => forward(req, res, { sport: true, path: "/wefeed-h5api-bff/live/match-list-v5" }));
  router.get("/sports/leagues", (req, res) => forward(req, res, { sport: true, path: "/wefeed-h5api-bff/live/league-tab" }));

  return router;
}

module.exports = { createMovieBoxRouter, clientToken };

const crypto = require("crypto");

function securityHeaders(_req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  next();
}

function timingSafeEquals(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a || ""), "utf8").digest();
  const hashB = crypto.createHash("sha256").update(String(b || ""), "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function createAuthMiddleware(getApiKey = () => process.env.API_KEY || "") {
  return function auth(req, res, next) {
    const configuredKey = String(getApiKey() || "");
    if (!configuredKey) {
      return res.status(503).json({ ok: false, error: "API_KEY is not configured." });
    }
    const provided = req.get("x-api-key") || "";
    if (!provided || !timingSafeEquals(provided, configuredKey)) {
      return res.status(401).json({ ok: false, error: "Invalid or missing API key." });
    }
    next();
  };
}

function createRateLimiter(options = {}) {
  const windowMs = Math.max(1000, Number(options.windowMs || 60000));
  const max = Math.max(1, Number(options.max || 120));
  const keyPrefix = options.keyPrefix || "rl";
  const message = options.message || "Too many requests, please try again later.";
  const buckets = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(k);
    }
  }, Math.min(windowMs, 60000));
  if (typeof timer.unref === "function") timer.unref();

  return function rateLimit(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();

    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const resetSeconds = Math.ceil((entry.resetAt - now) / 1000);

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetSeconds));

    if (entry.count > max) {
      res.setHeader("Retry-After", String(Math.max(1, resetSeconds)));
      return res.status(429).json({ ok: false, error: message });
    }

    next();
  };
}

function normalizeCatalogTypeParam(rawType) {
  const t = String(rawType || "").trim().toLowerCase();
  if (t === "movie" || t === "movies") return "movie";
  if (t === "series" || t === "tv_show" || t === "tvshow") return "series";
  return null;
}

function isValidIdParam(rawId) {
  if (typeof rawId !== "string") return false;
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

module.exports = {
  securityHeaders,
  timingSafeEquals,
  createAuthMiddleware,
  createRateLimiter,
  normalizeCatalogTypeParam,
  isValidIdParam
};

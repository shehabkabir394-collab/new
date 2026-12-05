const { cleanText, normalizeTitleKey, pageNum } = require("../utils/text");
const { safeUrl, normalizeComparableUrl, isSameHost } = require("../utils/url");
const {
  collectPageMedia,
  sanitizeDownloads,
  normalizeServerList,
  isJunkEpisodeLabel
} = require("../parsers/mediaParser");

function normalizeWP(item, type, sourceSite) {
  const terms = (item?._embedded?.["wp:term"] || []).flat();
  const poster = item?._embedded?.["wp:featuredmedia"]?.[0]?.source_url || null;
  const genres = terms
    .filter((t) => String(t.taxonomy || "").includes("genre"))
    .map((t) => ({ id: t.id, name: cleanText(t.name), taxonomy: t.taxonomy }));
  const years = terms
    .filter((t) => String(t.taxonomy || "").includes("year"))
    .map((t) => ({ id: t.id, name: cleanText(t.name), taxonomy: t.taxonomy }));

  let releaseYear = null;
  if (years.length > 0) {
    const ym = String(years[0].name || "").match(/\b(19\d{2}|20\d{2})\b/);
    if (ym) releaseYear = Number.parseInt(ym[1], 10);
  }

  return {
    id: String(item.id),
    type,
    contentType: type,
    title: cleanText(item.title?.rendered),
    slug: item.slug || "",
    sourcePage: safeUrl(item.link, sourceSite),
    poster: safeUrl(poster, sourceSite),
    backdrop: null,
    description: cleanText(item.excerpt?.rendered || item.content?.rendered || ""),
    releaseYear,
    publishedAt: item.date || null,
    modifiedAt: item.modified || null,
    genres,
    years,
    rating: null,
    runtime: null,
    cast: [],
    director: null,
    language: null,
    quality: null,
    servers: [],
    downloads: [],
    seasons: [],
    related: []
  };
}

function findDuplicateIndex(list, candidate) {
  if (!Array.isArray(list) || !candidate) return -1;
  const candId = candidate.id !== undefined && candidate.id !== null ? String(candidate.id) : "";
  const candSlug = String(candidate.slug || "").trim().toLowerCase();
  const candUrl = normalizeComparableUrl(candidate.sourcePage);
  const candTitle = normalizeTitleKey(candidate.title);
  const candYear = candidate.releaseYear ? Number(candidate.releaseYear) : null;

  return list.findIndex((existing) => {
    if (!existing) return false;
    if (candId && String(existing.id) === candId) return true;
    const exSlug = String(existing.slug || "").trim().toLowerCase();
    if (candSlug && exSlug && candSlug === exSlug) return true;
    const exUrl = normalizeComparableUrl(existing.sourcePage);
    if (candUrl && exUrl && candUrl === exUrl) return true;
    if (candYear && existing.releaseYear && Number(existing.releaseYear) === candYear) {
      if (candTitle && normalizeTitleKey(existing.title) === candTitle) return true;
    }
    return false;
  });
}

function mergeArrayUnique(existingArr, incomingArr, keyFn) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(incomingArr) ? incomingArr : []), ...(Array.isArray(existingArr) ? existingArr : [])]) {
    if (!item) continue;
    const key = keyFn(item);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}

function mergeCatalogItem(existing, incoming, options = {}) {
  const { enrichmentSucceeded = false, sanitizeContext = {} } = options;
  if (!existing) return incoming;
  if (!incoming) return existing;

  const existingServers = normalizeServerList(existing.servers || [], existing.sourcePage);
  const incomingServers = normalizeServerList(incoming.servers || [], incoming.sourcePage);
  const mergedServers =
    incomingServers.length > 0
      ? incomingServers
      : existingServers;

  const serverUrlSet = new Set(mergedServers.map((s) => normalizeComparableUrl(s.url)).filter(Boolean));
  const mergedRelated =
    Array.isArray(incoming.related) && incoming.related.length > 0
      ? incoming.related
      : Array.isArray(existing.related)
        ? existing.related
        : [];
  const relatedUrlSet = new Set(mergedRelated.map((r) => normalizeComparableUrl(r.url)).filter(Boolean));

  const dlCtx = {
    ...sanitizeContext,
    pageUrl: incoming.sourcePage || existing.sourcePage,
    serverUrls: serverUrlSet,
    relatedUrls: relatedUrlSet
  };

  const cleanIncomingDownloads = sanitizeDownloads(incoming.downloads || [], dlCtx);
  const cleanExistingDownloads = sanitizeDownloads(existing.downloads || [], dlCtx);

  const mergedDownloads =
    enrichmentSucceeded && cleanIncomingDownloads.length > 0
      ? cleanIncomingDownloads
      : cleanIncomingDownloads.length > 0
        ? cleanIncomingDownloads
        : cleanExistingDownloads;

  const mergedSeasons =
    Array.isArray(incoming.seasons) && incoming.seasons.length > 0
      ? incoming.seasons
      : Array.isArray(existing.seasons)
        ? existing.seasons
        : [];

  const mergedGenres = mergeArrayUnique(
    existing.genres,
    incoming.genres,
    (g) => `${String(g.taxonomy || "genre")}:${String(g.id || g.name).toLowerCase()}`
  );
  const mergedYears = mergeArrayUnique(
    existing.years,
    incoming.years,
    (y) => `${String(y.taxonomy || "year")}:${String(y.id || y.name).toLowerCase()}`
  );
  const mergedCast =
    Array.isArray(incoming.cast) && incoming.cast.length > 0
      ? incoming.cast
      : Array.isArray(existing.cast)
        ? existing.cast
        : [];

  return {
    ...existing,
    ...incoming,
    // Preserve stable primary ID on existing record
    id: existing.id ? String(existing.id) : String(incoming.id),
    type: incoming.type || existing.type,
    contentType: incoming.contentType || existing.contentType || incoming.type || existing.type,
    title: incoming.title || existing.title,
    slug: incoming.slug || existing.slug || "",
    sourcePage: incoming.sourcePage || existing.sourcePage || null,
    poster: incoming.poster || existing.poster || null,
    backdrop: incoming.backdrop || existing.backdrop || null,
    description: incoming.description || existing.description || "",
    releaseYear: incoming.releaseYear ?? existing.releaseYear ?? null,
    publishedAt: incoming.publishedAt || existing.publishedAt || null,
    modifiedAt: incoming.modifiedAt || existing.modifiedAt || null,
    rating: incoming.rating ?? existing.rating ?? null,
    runtime: incoming.runtime || existing.runtime || null,
    director: incoming.director || existing.director || null,
    language: incoming.language || existing.language || null,
    quality: incoming.quality || existing.quality || null,
    genres: mergedGenres,
    years: mergedYears,
    cast: mergedCast,
    servers: mergedServers,
    downloads: mergedDownloads,
    seasons: mergedSeasons,
    related: mergedRelated
  };
}

function buildCatalogLookup(db) {
  const lookup = new Map();
  for (const item of [...(db.movies || []), ...(db.series || [])]) {
    const norm = normalizeComparableUrl(item.sourcePage);
    if (norm) lookup.set(norm, item);
  }
  return lookup;
}

function isAllowedSourceUrl(targetUrl, allowedBaseUrls = []) {
  const safe = safeUrl(targetUrl);
  if (!safe) return false;
  return allowedBaseUrls.some((base) => base && isSameHost(safe, base));
}

async function fetchText(url, fetchImpl = fetch) {
  const r = await fetchImpl(url, {
    headers: {
      "User-Agent": "MovieStreamBD-Authorized-Metadata-Importer/2.0",
      Accept: "text/html,application/json,*/*"
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

async function fetchJSON(url, fetchImpl = fetch) {
  const r = await fetchImpl(url, {
    headers: {
      "User-Agent": "MovieStreamBD-Authorized-Metadata-Importer/2.0",
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return { data: await r.json(), headers: r.headers };
}

async function enrichWithPage(item, options = {}) {
  const {
    sourceSite = "",
    wpApi = "",
    catalogLookup = new Map(),
    fetchImpl = fetch
  } = options;

  if (!item.sourcePage) return { item, enriched: false };
  if (!isAllowedSourceUrl(item.sourcePage, [sourceSite, wpApi])) {
    throw new Error("Source page host is outside configured SOURCE_SITE/SOURCE_WP_API allowlist.");
  }

  const html = await fetchText(item.sourcePage, fetchImpl);
  const media = collectPageMedia(html, item.sourcePage, {
    currentId: item.id,
    currentType: item.type,
    sourceSite,
    catalogLookup,
    existingItem: item
  });

  const meta = media.metadata || {};
  const enrichedItem = {
    ...item,
    poster: item.poster || meta.poster || null,
    backdrop: meta.backdrop || item.backdrop || null,
    description: item.description || meta.description || "",
    releaseYear: item.releaseYear ?? meta.releaseYear ?? null,
    genres: item.genres?.length ? item.genres : meta.genres || [],
    rating: meta.rating ?? item.rating ?? null,
    runtime: meta.runtime || item.runtime || null,
    cast: meta.cast?.length ? meta.cast : item.cast || [],
    director: meta.director || item.director || null,
    language: meta.language || item.language || null,
    quality: meta.quality || item.quality || null,
    servers: media.servers,
    downloads: media.downloads,
    seasons: media.seasons,
    related: media.related
  };

  return { item: enrichedItem, enriched: true };
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rebuildGenres(db) {
  const map = new Map();
  for (const entry of [...(db.movies || []), ...(db.series || [])]) {
    for (const g of [...(entry.genres || []), ...(entry.years || [])]) {
      if (!g || !g.name) continue;
      const key = `${String(g.taxonomy || "genre")}:${String(g.id ?? g.name).toLowerCase()}`;
      if (!map.has(key)) map.set(key, g);
    }
  }
  return [...map.values()];
}

async function importCatalog(options) {
  const {
    adapter,
    type = "movie",
    pages = 1,
    perPage = 20,
    full = true,
    wpApi,
    sourceSite,
    importDelayMs = 700,
    fetchImpl = fetch
  } = options;

  const wpType = type === "movie" ? "movie" : "tv_show";
  const target = type === "movie" ? "movies" : "series";

  return adapter.withWriteLock(async () => {
    const originalDb = adapter.read();
    // Deep clone in memory so partial/fatal failures cannot corrupt originalDb
    const workingDb = JSON.parse(JSON.stringify(originalDb));
    const catalogLookup = buildCatalogLookup(workingDb);
    const knownCatalogUrls = new Set(catalogLookup.keys());

    let imported = 0;
    let updated = 0;
    let enriched = 0;
    const errors = [];

    for (let p = 1; p <= pages; p++) {
      try {
        const url = new URL(`${wpApi}/${wpType}`);
        url.searchParams.set("page", String(p));
        url.searchParams.set("per_page", String(perPage));
        url.searchParams.set("_embed", "1");

        const { data } = await fetchJSON(url.href, fetchImpl);
        if (!Array.isArray(data)) {
          throw new Error("Unexpected catalog response.");
        }

        for (const raw of data) {
          let item = normalizeWP(raw, type, sourceSite);
          if (!item.title || isJunkEpisodeLabel(item.title)) continue;

          if (item.sourcePage) {
            const normPage = normalizeComparableUrl(item.sourcePage);
            if (normPage) {
              catalogLookup.set(normPage, item);
              knownCatalogUrls.add(normPage);
            }
          }

          let enrichmentSucceeded = false;
          if (full && item.sourcePage) {
            try {
              const res = await enrichWithPage(item, {
                sourceSite,
                wpApi,
                catalogLookup,
                fetchImpl
              });
              item = res.item;
              if (res.enriched) {
                enriched++;
                enrichmentSucceeded = true;
              }
            } catch (e) {
              errors.push({
                id: item.id,
                title: item.title,
                stage: "page-enrichment",
                message: e.message
              });
            }
          }

          const dupIdx = findDuplicateIndex(workingDb[target], item);
          if (dupIdx >= 0) {
            workingDb[target][dupIdx] = mergeCatalogItem(workingDb[target][dupIdx], item, {
              enrichmentSucceeded,
              sanitizeContext: { sourceSite, knownCatalogUrls }
            });
            updated++;
          } else {
            workingDb[target].push(item);
            imported++;
          }

          if (importDelayMs > 0) {
            await pause(importDelayMs);
          }
        }
      } catch (e) {
        errors.push({ page: p, stage: "catalog", message: e.message });
      }
    }

    workingDb.genres = rebuildGenres(workingDb);
    const saved = adapter.write(workingDb);

    return {
      ok: true,
      type,
      fullImport: full,
      pagesRequested: pageNum(pages, 1, 10),
      perPage: pageNum(perPage, 20, 100),
      imported,
      updated,
      pagesEnriched: enriched,
      stored: saved[target].length,
      errors,
      note: "Parses static HTML, server buttons, related cards, downloads, metadata, and static seasonsData literals."
    };
  });
}

module.exports = {
  normalizeWP,
  findDuplicateIndex,
  mergeCatalogItem,
  buildCatalogLookup,
  isAllowedSourceUrl,
  enrichWithPage,
  rebuildGenres,
  importCatalog
};

const { cleanText } = require("../utils/text");
const { safeUrl, normalizeComparableUrl } = require("../utils/url");
const {
  sanitizeDownloads,
  normalizeServerList,
  isJunkEpisodeLabel,
  parseSeasonNumber,
  parseEpisodeNumber
} = require("../parsers/mediaParser");
const { findDuplicateIndex, mergeCatalogItem, rebuildGenres } = require("./importService");

function normalizeRelatedList(related, pageUrl, currentId, defaultType) {
  if (!Array.isArray(related)) return [];
  const seen = new Set();
  const selfNorm = normalizeComparableUrl(pageUrl);
  const out = [];

  for (const r of related) {
    if (!r) continue;
    const url = safeUrl(r.url, pageUrl);
    if (!url) continue;
    const norm = normalizeComparableUrl(url);
    if (!norm || norm === selfNorm || seen.has(norm)) continue;
    const title = cleanText(r.title);
    if (!title || isJunkEpisodeLabel(title)) continue;
    const id = String(r.id || norm);
    if (currentId && id === String(currentId)) continue;
    seen.add(norm);
    out.push({
      id,
      title,
      type: r.type === "series" ? "series" : r.type === "movie" ? "movie" : defaultType,
      url,
      poster: safeUrl(r.poster, pageUrl)
    });
  }
  return out;
}

function migrateSeasons(seasons, context, stats) {
  if (!Array.isArray(seasons)) return [];
  return seasons.map((s, sIdx) => {
    const rawTitle = cleanText(s.title || s.name || "");
    const seasonNumber = Number.isFinite(Number(s.seasonNumber))
      ? Number(s.seasonNumber)
      : parseSeasonNumber(rawTitle, s.id, sIdx + 1);
    const title = !rawTitle || isJunkEpisodeLabel(rawTitle) ? `Season ${seasonNumber}` : rawTitle;
    if (rawTitle !== title) stats.seasonsNormalized++;

    const seasonServers = normalizeServerList(s.servers || [], context.pageUrl);
    const seasonDownloadsBefore = Array.isArray(s.downloads) ? s.downloads.length : 0;
    const seasonDownloads = sanitizeDownloads(s.downloads || [], {
      ...context,
      serverUrls: new Set([
        ...(context.serverUrls || []),
        ...seasonServers.map((srv) => normalizeComparableUrl(srv.url)).filter(Boolean)
      ])
    });
    stats.invalidDownloadsRemoved += Math.max(0, seasonDownloadsBefore - seasonDownloads.length);

    const rawEpisodes = Array.isArray(s.episodes) ? s.episodes : [];
    const episodes = [];
    for (let eIdx = 0; eIdx < rawEpisodes.length; eIdx++) {
      const ep = rawEpisodes[eIdx];
      if (!ep) continue;
      const rawEpTitle = cleanText(ep.title || ep.name || "");
      const epServers = normalizeServerList(ep.servers || [], context.pageUrl);
      const epDownloadsBefore = Array.isArray(ep.downloads) ? ep.downloads.length : 0;
      const epDownloads = sanitizeDownloads(ep.downloads || [], {
        ...context,
        serverUrls: new Set([
          ...(context.serverUrls || []),
          ...epServers.map((srv) => normalizeComparableUrl(srv.url)).filter(Boolean)
        ])
      });
      stats.invalidDownloadsRemoved += Math.max(0, epDownloadsBefore - epDownloads.length);

      if (isJunkEpisodeLabel(rawEpTitle) && epServers.length === 0 && epDownloads.length === 0) {
        stats.episodesCleaned++;
        continue;
      }

      const episodeNumber = Number.isFinite(Number(ep.episodeNumber))
        ? Number(ep.episodeNumber)
        : parseEpisodeNumber(ep, episodes.length + 1);
      const cleanedTitle =
        !rawEpTitle || isJunkEpisodeLabel(rawEpTitle) || /^\d+$/.test(rawEpTitle)
          ? `Episode ${episodeNumber}`
          : rawEpTitle;
      if (cleanedTitle !== rawEpTitle) stats.episodesCleaned++;

      const epObj = {
        id: String(ep.id || episodeNumber || eIdx + 1),
        episodeNumber,
        title: cleanedTitle,
        servers: epServers,
        downloads: epDownloads
      };
      const epUrl = safeUrl(ep.url, context.pageUrl);
      if (epUrl) epObj.url = epUrl;
      episodes.push(epObj);
    }

    return {
      id: String(s.id || seasonNumber || sIdx + 1),
      seasonNumber,
      title,
      episodeRange: title,
      reverse: Boolean(s.reverse),
      servers: seasonServers,
      downloads: seasonDownloads,
      episodes
    };
  });
}

function migrateCatalogList(items, type, knownCatalogUrls, sourceSite, stats) {
  const deduped = [];
  for (const rawItem of items) {
    if (!rawItem) continue;
    const pageUrl = safeUrl(rawItem.sourcePage, sourceSite);
    const servers = normalizeServerList(rawItem.servers || [], pageUrl);
    const related = normalizeRelatedList(rawItem.related || [], pageUrl, rawItem.id, type);

    const dlCtx = {
      pageUrl,
      sourceSite,
      knownCatalogUrls,
      serverUrls: new Set(servers.map((s) => normalizeComparableUrl(s.url)).filter(Boolean)),
      relatedUrls: new Set(related.map((r) => normalizeComparableUrl(r.url)).filter(Boolean))
    };

    const beforeDlCount = Array.isArray(rawItem.downloads) ? rawItem.downloads.length : 0;
    const downloads = sanitizeDownloads(rawItem.downloads || [], dlCtx);
    stats.invalidDownloadsRemoved += Math.max(0, beforeDlCount - downloads.length);

    let releaseYear = rawItem.releaseYear ?? null;
    if (!releaseYear && Array.isArray(rawItem.years) && rawItem.years.length > 0) {
      const ym = String(rawItem.years[0].name || "").match(/\b(19\d{2}|20\d{2})\b/);
      if (ym) releaseYear = Number.parseInt(ym[1], 10);
    }

    const normalizedItem = {
      id: String(rawItem.id),
      type,
      contentType: rawItem.contentType || type,
      title: cleanText(rawItem.title),
      slug: rawItem.slug || "",
      sourcePage: pageUrl,
      poster: safeUrl(rawItem.poster, sourceSite),
      backdrop: safeUrl(rawItem.backdrop, sourceSite),
      description: cleanText(rawItem.description || ""),
      releaseYear,
      publishedAt: rawItem.publishedAt || null,
      modifiedAt: rawItem.modifiedAt || null,
      genres: Array.isArray(rawItem.genres) ? rawItem.genres : [],
      years: Array.isArray(rawItem.years) ? rawItem.years : [],
      rating: rawItem.rating ?? null,
      runtime: rawItem.runtime || null,
      cast: Array.isArray(rawItem.cast) ? rawItem.cast : [],
      director: rawItem.director || null,
      language: rawItem.language || null,
      quality: rawItem.quality || null,
      servers,
      downloads,
      seasons: migrateSeasons(rawItem.seasons || [], dlCtx, stats),
      related
    };

    const dupIdx = findDuplicateIndex(deduped, normalizedItem);
    if (dupIdx >= 0) {
      deduped[dupIdx] = mergeCatalogItem(deduped[dupIdx], normalizedItem, {
        enrichmentSucceeded: true,
        sanitizeContext: dlCtx
      });
      stats.duplicatesRemoved++;
    } else {
      deduped.push(normalizedItem);
    }
  }
  return deduped;
}

async function runDatabaseMigration(adapter, options = {}) {
  const { createBackup = true, sourceSite = process.env.SOURCE_SITE || "" } = options;

  return adapter.withWriteLock(async () => {
    const backup = createBackup ? adapter.createBackup("pre-migration") : null;
    const currentDb = adapter.read();
    const workingDb = JSON.parse(JSON.stringify(currentDb));

    const knownCatalogUrls = new Set(
      [...workingDb.movies, ...workingDb.series]
        .map((x) => normalizeComparableUrl(x?.sourcePage))
        .filter(Boolean)
    );

    const stats = {
      moviesBefore: workingDb.movies.length,
      seriesBefore: workingDb.series.length,
      duplicatesRemoved: 0,
      invalidDownloadsRemoved: 0,
      seasonsNormalized: 0,
      episodesCleaned: 0
    };

    const migratedMovies = migrateCatalogList(workingDb.movies, "movie", knownCatalogUrls, sourceSite, stats);
    const migratedSeries = migrateCatalogList(workingDb.series, "series", knownCatalogUrls, sourceSite, stats);

    const migratedDb = {
      ...workingDb,
      movies: migratedMovies,
      series: migratedSeries
    };
    migratedDb.genres = rebuildGenres(migratedDb);

    const saved = adapter.write(migratedDb);

    return {
      ok: true,
      backupFile: backup ? backup.fileName : null,
      schemaVersion: saved.schemaVersion,
      moviesBefore: stats.moviesBefore,
      moviesAfter: saved.movies.length,
      seriesBefore: stats.seriesBefore,
      seriesAfter: saved.series.length,
      duplicatesRemoved: stats.duplicatesRemoved,
      invalidDownloadsRemoved: stats.invalidDownloadsRemoved,
      seasonsNormalized: stats.seasonsNormalized,
      episodesCleaned: stats.episodesCleaned,
      updatedAt: saved.updatedAt
    };
  });
}

module.exports = {
  runDatabaseMigration,
  migrateCatalogList,
  migrateSeasons
};

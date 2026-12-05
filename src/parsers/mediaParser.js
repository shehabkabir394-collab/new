const cheerio = require("cheerio");
const acorn = require("acorn");
const { cleanText } = require("../utils/text");
const { safeUrl, normalizeComparableUrl, extractSlugFromUrl, isSameHost } = require("../utils/url");

const JUNK_EPISODE_TITLE_RE = /^(all\s*ep(?:isode)?s?|all|full\s*season|watch\s*all|complete\s*season|all\s*parts?)$/i;

const DOWNLOAD_HOST_RE = /(?:drive\.google\.com|drive\.usercontent\.google\.com|docs\.google\.com\/uc|mega\.nz|mediafire\.com|gofile\.io|pixeldrain\.com|1fichier\.com|krakenfiles\.com|buzzheavier\.com|send\.cm|terabox\.com|1024terabox\.com|dropbox\.com|onedrive\.live\.com|fifadekho|archive\.org\/download|hubcloud|gdflix|filepress|gdtot|katdrive|qiwi\.gg|workers\.dev|r2\.dev)/i;
const DIRECT_FILE_EXT_RE = /\.(?:mkv|mp4|avi|mov|webm|zip|rar|7z|srt|vtt)(?:$|[?#])/i;
const STREAM_MANIFEST_RE = /\.(?:m3u8|mpd|ts)(?:$|[?#])/i;
const IMAGE_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|svg|ico|avif)(?:$|[?#])/i;
const PLAYER_WATCH_URL_RE = /(?:\/(?:embed|player|watch|stream|play)\b|[?&](?:embed|player|autoplay)=|vidsrc|2embed|superembed|filemoon|streamtape|doodstream|dood\.|mixdrop|voe\.sx|uqload|upstream\.to|vidcloud|megacloud|rabbitstream|hydrax|fembed|sbembed|embedsb)/i;
const CATALOG_PATH_RE = /^\/(?:movies?|films?|series|tvshows?|tv-shows?|tv_show|shows?|anime|drama|episodes?|seasons?|genres?|category|categories|tag|tags|actors?|cast|directors?|years?|release-year|quality|network|author|page|search|feed|tag|comments|wp-json|wp-admin|wp-login)(?:\/|$)/i;

function literalFromAST(node) {
  if (!node) return undefined;
  if (node.type === "Literal") return node.value;
  if (node.type === "ArrayExpression") return node.elements.map((e) => literalFromAST(e));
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
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked).join("");
  }
  return undefined;
}

function findSeasonsData(html) {
  const $ = typeof html === "string" ? cheerio.load(html) : html;
  let found = null;
  $("script").each((_, el) => {
    if (found) return;
    const code = $(el).html() || "";
    if (!code.includes("seasonsData")) return;
    try {
      const ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "script",
        allowReturnOutsideFunction: true
      });
      function walk(node) {
        if (!node || typeof node !== "object" || found) return;
        if (node.type === "VariableDeclarator" && node.id?.name === "seasonsData") {
          const v = literalFromAST(node.init);
          if (Array.isArray(v)) {
            found = v;
            return;
          }
        }
        if (
          node.type === "AssignmentExpression" &&
          ((node.left?.type === "Identifier" && node.left.name === "seasonsData") ||
            (node.left?.type === "MemberExpression" && node.left.property?.name === "seasonsData"))
        ) {
          const v = literalFromAST(node.right);
          if (Array.isArray(v)) {
            found = v;
            return;
          }
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "start" || k === "end" || k === "loc") continue;
          if (Array.isArray(v)) v.forEach(walk);
          else if (v && typeof v === "object") walk(v);
        }
      }
      walk(ast);
    } catch {
      /* Ignore scripts that are not parseable static JS. */
    }
  });
  return found;
}

function detectQuality(label = "", url = "", contextText = "") {
  const combined = `${cleanText(label)} ${cleanText(contextText)} ${String(url || "")}`;

  let resolution = null;
  if (/\b2160p\b/i.test(combined)) resolution = "2160p";
  else if (/\b4k\b/i.test(combined)) resolution = "4K";
  else if (/\b1440p\b/i.test(combined)) resolution = "1440p";
  else if (/\b1080p\b/i.test(combined)) resolution = "1080p";
  else if (/\b720p\b/i.test(combined)) resolution = "720p";
  else if (/\b480p\b/i.test(combined)) resolution = "480p";
  else if (/\b360p\b/i.test(combined)) resolution = "360p";
  else if (/\b240p\b/i.test(combined)) resolution = "240p";

  let format = null;
  if (/\bWEB[-_. ]?DL\b/i.test(combined)) format = "WEB-DL";
  else if (/\bWEB[-_. ]?Rip\b/i.test(combined)) format = "WEBRip";
  else if (/\bBlu[-_. ]?Ray\b/i.test(combined)) format = "BluRay";
  else if (/\bBDRip\b/i.test(combined)) format = "BDRip";
  else if (/\bHDRip\b/i.test(combined)) format = "HDRip";
  else if (/\bHDTV\b/i.test(combined)) format = "HDTV";
  else if (/\bDVDRip\b/i.test(combined)) format = "DVDRip";
  else if (/\bHDCAM\b/i.test(combined)) format = "HDCAM";
  else if (/\bCAM(?:Rip)?\b/i.test(combined)) format = "CAM";
  else if (/\bFull[\s-]?HD\b/i.test(combined)) format = "Full HD";
  else if (/\bHD\b/i.test(combined)) format = "HD";
  else if (/\bSD\b/i.test(combined)) format = "SD";

  const sizeMatch = combined.match(/\b(\d+(?:\.\d+)?\s*(?:GB|MB))\b/i);
  const size = sizeMatch ? sizeMatch[1].toUpperCase().replace(/\s+/, " ") : null;

  const quality = resolution || format || "Download";
  return { quality, resolution, format, size };
}

function classifyServerType(url, typeHint = "") {
  const hint = cleanText(typeHint).toLowerCase();
  if (hint && ["hls", "mp4", "embed"].includes(hint)) return hint;
  if (STREAM_MANIFEST_RE.test(url)) return "hls";
  if (/\.mp4(?:$|[?#])/i.test(url)) return "mp4";
  return "embed";
}

function isPlayerOrWatchUrl(url, serverUrlsSet = new Set()) {
  const norm = normalizeComparableUrl(url);
  if (!norm) return true;
  if (serverUrlsSet.has(norm)) return true;
  if (STREAM_MANIFEST_RE.test(url)) return true;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }

  // Allow explicit download endpoints even on hosts that also host files
  const hasExplicitDownloadSignal =
    /[?&](?:download|dl)=1\b/i.test(parsed.search) ||
    /\/(?:download|dl)\b/i.test(parsed.pathname) ||
    DOWNLOAD_HOST_RE.test(url) ||
    /\.(?:mkv|avi|mov|zip|rar|7z|srt)(?:$|[?#])/i.test(parsed.pathname);

  if (PLAYER_WATCH_URL_RE.test(url) && !hasExplicitDownloadSignal) {
    return true;
  }
  if (/\/(?:e|v|embed)\/[a-zA-Z0-9_-]+/i.test(parsed.pathname) && !DOWNLOAD_HOST_RE.test(url)) {
    return true;
  }
  return false;
}

function isCatalogOrRelatedUrl(url, pageUrl, sourceSite, knownCatalogUrls = new Set()) {
  const norm = normalizeComparableUrl(url);
  if (!norm) return true;
  if (pageUrl && norm === normalizeComparableUrl(pageUrl)) return true;
  if (knownCatalogUrls.has(norm)) return true;
  if (IMAGE_EXT_RE.test(url)) return true;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }

  const sameAsSource = (pageUrl && isSameHost(url, pageUrl)) || (sourceSite && isSameHost(url, sourceSite));
  if (sameAsSource) {
    const isDirectFile = DIRECT_FILE_EXT_RE.test(parsed.pathname);
    const hasExplicitDownloadPath = /\/(?:download|get-file|dl)\b/i.test(parsed.pathname) || /[?&](?:download|dl)=/i.test(parsed.search);
    if (!isDirectFile && !hasExplicitDownloadPath) {
      if (CATALOG_PATH_RE.test(parsed.pathname)) return true;
      // WordPress post permalink on source site (e.g. /batman-begins-2005/) without file extension or download route
      if (parsed.pathname === "/" || /^\/[a-z0-9-]+\/?$/i.test(parsed.pathname)) return true;
    }
  } else {
    // External link whose path clearly looks like a movie/series info page rather than a file host
    if (
      !DOWNLOAD_HOST_RE.test(url) &&
      !DIRECT_FILE_EXT_RE.test(url) &&
      /^\/(?:movies?|series|tvshows?|tv-shows?|shows?|episodes?|genres?|watch)\b/i.test(parsed.pathname)
    ) {
      return true;
    }
  }

  return false;
}

function isValidDownloadCandidate(url, label = "", context = {}) {
  const safe = safeUrl(url, context.pageUrl);
  if (!safe) return false;

  const {
    pageUrl = null,
    sourceSite = null,
    serverUrls = new Set(),
    relatedUrls = new Set(),
    knownCatalogUrls = new Set(),
    hasDownloadAttr = false,
    inDownloadContainer = false,
    inRelatedOrPlayerContainer = false,
    wrapsPosterImage = false
  } = context;

  if (inRelatedOrPlayerContainer || wrapsPosterImage) return false;

  const norm = normalizeComparableUrl(safe);
  if (!norm) return false;
  if (relatedUrls.has(norm)) return false;
  if (isPlayerOrWatchUrl(safe, serverUrls)) return false;
  if (isCatalogOrRelatedUrl(safe, pageUrl, sourceSite, knownCatalogUrls)) return false;

  const combinedText = `${cleanText(label)} ${cleanText(context.contextText || "")} ${safe}`;
  const isKnownDownloadHost = DOWNLOAD_HOST_RE.test(safe);
  const isDirectFile = DIRECT_FILE_EXT_RE.test(safe);
  const hasDownloadText = /\b(?:download|dl|direct\s*link|g-?drive|google\s*drive|mega|mediafire|gofile|pixeldrain|1fichier|terabox|480p|720p|1080p|2160p|4k)\b/i.test(
    combinedText
  );

  return Boolean(hasDownloadAttr || inDownloadContainer || isKnownDownloadHost || isDirectFile || hasDownloadText);
}

function sanitizeDownloads(downloads, context = {}) {
  if (!Array.isArray(downloads)) return [];
  const seen = new Set();
  const out = [];
  for (const d of downloads) {
    if (!d) continue;
    const rawUrl = typeof d === "string" ? d : d.url || d.href || d.link;
    const rawLabel = typeof d === "string" ? "" : d.label || d.quality || d.title || d.name || "";
    const safe = safeUrl(rawUrl, context.pageUrl);
    if (!safe) continue;
    if (!isValidDownloadCandidate(safe, rawLabel, context)) continue;

    const norm = normalizeComparableUrl(safe);
    if (seen.has(norm)) continue;
    seen.add(norm);

    const detected = detectQuality(rawLabel, safe, d.size || "");
    const entry = {
      quality: detected.quality,
      url: safe
    };
    if (detected.format) entry.format = detected.format;
    const size = d.size || detected.size;
    if (size) entry.size = size;
    const cleanLabel = cleanText(rawLabel);
    if (cleanLabel && cleanLabel !== detected.quality) entry.label = cleanLabel;
    out.push(entry);
  }
  return out;
}

function isJunkEpisodeLabel(text) {
  return JUNK_EPISODE_TITLE_RE.test(cleanText(text));
}

function parseSeasonNumber(title, id, fallback) {
  const text = `${cleanText(title)} ${cleanText(id)}`;
  const m = text.match(/season\s*0*(\d+)/i) || text.match(/\bs0*(\d+)\b/i) || text.match(/\b(\d+)\b/);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0 && n < 200) return n;
  }
  return fallback;
}

function parseEpisodeNumber(epRaw, fallback) {
  const explicit = epRaw?.episodeNumber ?? epRaw?.episode ?? epRaw?.number ?? epRaw?.ep;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const n = Number.parseInt(String(explicit).replace(/[^\d]/g, ""), 10);
    if (Number.isFinite(n) && n > 0 && n < 5000) return n;
  }
  const text = `${cleanText(epRaw?.title || epRaw?.name || "")} ${String(epRaw?.url || epRaw?.link || "")}`;
  const m =
    text.match(/(?:s\d+\s*e|episode|ep\.?)\s*0*(\d+)/i) ||
    text.match(/\b\d+\s*x\s*0*(\d+)\b/i) ||
    text.match(/^0*(\d{1,4})(?:\s*[-:.]|\b)/);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0 && n < 5000) return n;
  }
  return fallback;
}

function normalizeServerList(rawServers, pageUrl) {
  if (!Array.isArray(rawServers)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawServers.length; i++) {
    const srv = rawServers[i];
    if (!srv) continue;
    const rawUrl = typeof srv === "string" ? srv : srv.url || srv.src || srv.embed || srv.link;
    const url = safeUrl(rawUrl, pageUrl);
    if (!url) continue;
    const norm = normalizeComparableUrl(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const name = cleanText(
      typeof srv === "string" ? "" : srv.name || srv.label || srv.title || srv.server
    ) || `Server ${out.length + 1}`;
    const type = classifyServerType(url, typeof srv === "object" ? srv.type || srv.dataType : "");
    out.push({ name, type, url });
  }
  return out;
}

function inferRelatedType(url, cardClass = "", fallbackType = "movie") {
  const combined = `${String(url || "")} ${String(cardClass || "")}`.toLowerCase();
  if (/(?:tvshows?|tv-shows?|tv_show|series|\/tv\/|\/shows?\/)/i.test(combined)) return "series";
  if (/(?:movies?|films?)/i.test(combined)) return "movie";
  return fallbackType === "series" ? "series" : "movie";
}

function extractRelatedId($el, url, catalogLookup = new Map()) {
  const norm = normalizeComparableUrl(url);
  if (norm && catalogLookup.has(norm)) {
    return String(catalogLookup.get(norm).id);
  }
  const dataId = $el.attr("data-id") || $el.attr("data-post") || $el.find("[data-id]").first().attr("data-id");
  if (dataId && /^\d+$/.test(String(dataId).trim())) {
    return String(dataId).trim();
  }
  const classAttr = $el.attr("class") || "";
  const postMatch = classAttr.match(/\bpost-(\d+)\b/);
  if (postMatch) return postMatch[1];

  const idAttr = $el.attr("id") || "";
  const idMatch = idAttr.match(/(?:post|item|movie|series)-(\d+)/i);
  if (idMatch) return idMatch[1];

  const slug = extractSlugFromUrl(url);
  return slug || norm || "";
}

function extractRelatedContent($, pageUrl, options = {}) {
  const {
    currentId = null,
    currentType = "movie",
    catalogLookup = new Map()
  } = options;

  const related = [];
  const seenUrls = new Set();
  const selfNorm = normalizeComparableUrl(pageUrl);

  const containerSelectors = [
    ".srelacionados",
    "#single_relacionados",
    ".related-movies",
    ".related-series",
    ".related-posts",
    ".related-content",
    "section.related",
    "#related",
    ".related"
  ];

  const candidateCards = [];
  const seenNodes = new Set();

  const pushCard = (el) => {
    if (!seenNodes.has(el)) {
      seenNodes.add(el);
      candidateCards.push(el);
    }
  };

  for (const sel of containerSelectors) {
    $(sel).each((_, container) => {
      const $c = $(container);
      const articles = $c.find("article, .item, .post, .movie-card, .series-card, li");
      if (articles.length > 0) {
        articles.each((__, card) => pushCard(card));
      } else {
        $c.find("a[href]").each((__, link) => pushCard(link));
      }
    });
  }

  // Heading-based fallback (e.g. <h2>Related Movies</h2> followed by cards)
  $("h2, h3, h4, .widget-title").each((_, heading) => {
    const text = cleanText($(heading).text());
    if (!/related|similar|you may also like|recommended/i.test(text)) return;
    const $section = $(heading).closest("section, .module, .box, .widget, div");
    $section.find("article, .item, .post").each((__, card) => pushCard(card));
  });

  for (const card of candidateCards) {
    const $card = $(card);
    const $link = $card.is("a[href]") ? $card : $card.find("a[href]").first();
    const rawHref = $link.attr("href") || "";
    const url = safeUrl(rawHref, pageUrl);
    if (!url) continue;

    const norm = normalizeComparableUrl(url);
    if (!norm || norm === selfNorm || seenUrls.has(norm)) continue;
    if (isPlayerOrWatchUrl(url) || DOWNLOAD_HOST_RE.test(url) || DIRECT_FILE_EXT_RE.test(url)) continue;

    const $img = $card.find("img").first();
    const rawPoster =
      $img.attr("data-src") ||
      $img.attr("data-lazy-src") ||
      $img.attr("data-original") ||
      $img.attr("src") ||
      "";
    const poster = safeUrl(rawPoster, pageUrl);

    const title = cleanText(
      $card.find(".data h3, .data h4, .title, h3, h4").first().text() ||
        $link.attr("title") ||
        $img.attr("alt") ||
        $link.text()
    );
    if (!title || isJunkEpisodeLabel(title)) continue;

    const id = extractRelatedId($card, url, catalogLookup);
    if (!id || (currentId && String(id) === String(currentId))) continue;

    const type = inferRelatedType(url, `${$card.attr("class") || ""} ${$card.closest("[class]").attr("class") || ""}`, currentType);
    seenUrls.add(norm);
    related.push({
      id: String(id),
      title,
      type,
      url,
      poster: poster || null
    });
  }

  return related;
}

function extractSeasonsFromDOM($, pageUrl, downloadContext) {
  const seasons = [];
  const seasonContainers = $("#seasons .se-c, .seasons-list .season-item, .season-block, [data-season-number]");
  if (seasonContainers.length === 0) return seasons;

  seasonContainers.each((sIdx, sEl) => {
    const $s = $(sEl);
    const rawSeasonTitle = cleanText(
      $s.find(".se-t, .season-title, h3, h4").first().text() ||
        $s.attr("data-season-title") ||
        `Season ${sIdx + 1}`
    );
    const seasonNumber = parseSeasonNumber(
      rawSeasonTitle,
      $s.attr("data-season-number") || $s.attr("data-season") || $s.attr("id") || "",
      sIdx + 1
    );
    const seasonTitle =
      !rawSeasonTitle || isJunkEpisodeLabel(rawSeasonTitle) ? `Season ${seasonNumber}` : rawSeasonTitle;

    const seasonServers = [];
    $s.find("> .season-servers .btn-server[data-url], > .se-q .btn-server[data-url]").each((srvIdx, bEl) => {
      const $b = $(bEl);
      const u = safeUrl($b.attr("data-url"), pageUrl);
      if (u) {
        seasonServers.push({
          name: cleanText($b.text()) || `Server ${srvIdx + 1}`,
          type: classifyServerType(u, $b.attr("data-type")),
          url: u
        });
      }
    });

    const episodes = [];
    $s.find(".episodios li, .episode-item, [data-episode], [data-episode-number]").each((epIdx, epEl) => {
      const $ep = $(epEl);
      const $epLink = $ep.find("a[href]").first();
      const epUrl = safeUrl($epLink.attr("href") || $ep.attr("data-url"), pageUrl);
      const rawEpTitle = cleanText(
        $ep.find(".episodiotitle a, .ep-title, .episode-title").first().text() ||
          $epLink.text() ||
          $ep.attr("data-title") ||
          ""
      );
      const rawNumHint =
        $ep.find(".numerando").first().text() ||
        $ep.attr("data-episode-number") ||
        $ep.attr("data-episode") ||
        "";

      const epServers = [];
      $ep.find(".btn-server[data-url], [data-player-url]").each((k, srvEl) => {
        const $srv = $(srvEl);
        const u = safeUrl($srv.attr("data-url") || $srv.attr("data-player-url"), pageUrl);
        if (u) {
          epServers.push({
            name: cleanText($srv.text()) || `Server ${k + 1}`,
            type: classifyServerType(u, $srv.attr("data-type")),
            url: u
          });
        }
      });

      const epServerUrlSet = new Set(epServers.map((s) => normalizeComparableUrl(s.url)).filter(Boolean));
      const epDownloadsRaw = [];
      $ep.find("a[href]").each((_, aEl) => {
        const $a = $(aEl);
        const href = $a.attr("href");
        const label = $a.text() || $a.attr("title") || "";
        const inDl = $a.closest(".download, .dl-links, .download-links").length > 0 || $a.is("[download]");
        if (inDl || DOWNLOAD_HOST_RE.test(href || "") || DIRECT_FILE_EXT_RE.test(href || "") || /download/i.test(label)) {
          epDownloadsRaw.push({ label, url: href });
        }
      });
      const epDownloads = sanitizeDownloads(epDownloadsRaw, {
        ...downloadContext,
        pageUrl,
        serverUrls: new Set([...(downloadContext.serverUrls || []), ...epServerUrlSet])
      });

      const episodeNumber = parseEpisodeNumber(
        {
          episode: rawNumHint,
          title: rawEpTitle,
          url: epUrl
        },
        epIdx + 1
      );

      if (isJunkEpisodeLabel(rawEpTitle) && epServers.length === 0 && epDownloads.length === 0) {
        return;
      }

      const title =
        !rawEpTitle || isJunkEpisodeLabel(rawEpTitle) || /^\d+$/.test(rawEpTitle)
          ? `Episode ${episodeNumber}`
          : rawEpTitle;

      const episodeObj = {
        id: String($ep.attr("data-id") || episodeNumber || epIdx + 1),
        episodeNumber,
        title,
        servers: normalizeServerList(epServers, pageUrl),
        downloads: epDownloads
      };
      if (epUrl && !isPlayerOrWatchUrl(epUrl)) {
        episodeObj.url = epUrl;
      }
      episodes.push(episodeObj);
    });

    seasons.push({
      id: String($s.attr("data-season-id") || seasonNumber || sIdx + 1),
      seasonNumber,
      title: seasonTitle,
      episodeRange: seasonTitle,
      reverse: false,
      servers: normalizeServerList(seasonServers, pageUrl),
      downloads: [],
      episodes
    });
  });

  return seasons;
}

function extractSeasonsAndEpisodes($, html, pageUrl, downloadContext = {}) {
  const seasonsData = findSeasonsData(html);
  if (!Array.isArray(seasonsData) || seasonsData.length === 0) {
    return extractSeasonsFromDOM($, pageUrl, downloadContext);
  }

  return seasonsData.map((s, index) => {
    const rawSeasonTitle = cleanText(s.title || s.name || "");
    const seasonNumber = parseSeasonNumber(rawSeasonTitle, s.id || s.season || s.number, index + 1);
    const seasonTitle =
      !rawSeasonTitle || isJunkEpisodeLabel(rawSeasonTitle)
        ? `Season ${seasonNumber}`
        : rawSeasonTitle;

    const seasonServers = normalizeServerList(s.servers || [], pageUrl);
    const seasonDownloads = sanitizeDownloads(s.downloads || [], {
      ...downloadContext,
      pageUrl,
      serverUrls: new Set([
        ...(downloadContext.serverUrls || []),
        ...seasonServers.map((srv) => normalizeComparableUrl(srv.url)).filter(Boolean)
      ])
    });

    const rawEpisodes = Array.isArray(s.episodes) ? s.episodes : [];
    const episodes = [];

    for (let j = 0; j < rawEpisodes.length; j++) {
      const ep = rawEpisodes[j];
      if (ep === null || ep === undefined) continue;

      if (typeof ep === "string" || typeof ep === "number") {
        const rawStr = cleanText(ep);
        if (isJunkEpisodeLabel(rawStr)) continue;
        const epNum = parseEpisodeNumber({ episode: rawStr, title: rawStr }, episodes.length + 1);
        episodes.push({
          id: String(epNum),
          episodeNumber: epNum,
          title: /^\d+$/.test(rawStr) || !rawStr ? `Episode ${epNum}` : rawStr,
          // CRITICAL: Never copy seasonServers into episodes without episode-specific servers
          servers: [],
          downloads: []
        });
        continue;
      }

      const rawEpTitle = cleanText(ep.title || ep.name || "");
      const epNumber = parseEpisodeNumber(ep, episodes.length + 1);

      // Episode-specific servers ONLY (never fallback to seasonServers)
      const rawEpServers = Array.isArray(ep.servers)
        ? ep.servers
        : Array.isArray(ep.players)
          ? ep.players
          : ep.player
            ? [ep.player]
            : [];
      const epServers = normalizeServerList(rawEpServers, pageUrl);

      // Episode-specific downloads kept strictly separate from servers
      const rawEpDownloads = Array.isArray(ep.downloads)
        ? ep.downloads
        : Array.isArray(ep.links)
          ? ep.links
          : ep.download
            ? [ep.download]
            : [];
      const epServerUrls = new Set([
        ...(downloadContext.serverUrls || []),
        ...epServers.map((srv) => normalizeComparableUrl(srv.url)).filter(Boolean)
      ]);
      const epDownloads = sanitizeDownloads(rawEpDownloads, {
        ...downloadContext,
        pageUrl,
        inDownloadContainer: true,
        serverUrls: epServerUrls
      });

      // Skip pure UI placeholder entries like "All Ep" that have no episode-specific media
      if (isJunkEpisodeLabel(rawEpTitle) && epServers.length === 0 && epDownloads.length === 0) {
        continue;
      }

      const cleanedTitle =
        !rawEpTitle || isJunkEpisodeLabel(rawEpTitle) || /^\d+$/.test(rawEpTitle)
          ? `Episode ${epNumber}`
          : rawEpTitle;

      const epObj = {
        id: String(ep.id || ep.episode || epNumber || j + 1),
        episodeNumber: epNumber,
        title: cleanedTitle,
        servers: epServers,
        downloads: epDownloads
      };
      const epPageUrl = safeUrl(ep.url || ep.link, pageUrl);
      if (epPageUrl && !isPlayerOrWatchUrl(epPageUrl)) {
        epObj.url = epPageUrl;
      }
      episodes.push(epObj);
    }

    return {
      id: String(s.id || seasonNumber || index + 1),
      seasonNumber,
      title: seasonTitle,
      episodeRange: seasonTitle,
      reverse: Boolean(s.reverse),
      servers: seasonServers,
      downloads: seasonDownloads,
      episodes
    };
  });
}

function parseJsonLd($) {
  const objects = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) objects.push(...parsed);
      else if (parsed && Array.isArray(parsed["@graph"])) objects.push(...parsed["@graph"]);
      else if (parsed && typeof parsed === "object") objects.push(parsed);
    } catch {
      /* ignore malformed JSON-LD */
    }
  });
  return objects;
}

function formatDurationISO(value) {
  if (!value) return null;
  const s = cleanText(value);
  const iso = s.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso) {
    const h = Number.parseInt(iso[1] || "0", 10);
    const m = Number.parseInt(iso[2] || "0", 10);
    const totalMinutes = h * 60 + m;
    if (totalMinutes > 0) return `${totalMinutes} min`;
  }
  if (/\d+\s*(?:min|mins|minute|minutes|h|hr|hrs)/i.test(s)) return s;
  if (/^\d+$/.test(s)) return `${s} min`;
  return s || null;
}

function parseLabeledMeta($, labelRegex) {
  let result = null;
  $(".custom_fields, .mvic-info p, .mvici-left p, .mvici-right p, .meta-info li, .info-list li, tr").each(
    (_, el) => {
      if (result) return;
      const $el = $(el);
      const labelText = cleanText($el.find("b, strong, span.variante, th").first().text());
      const fullText = cleanText($el.text());
      if (labelText && labelRegex.test(labelText)) {
        const val = cleanText($el.find(".valor, td").last().text()) || cleanText(fullText.replace(labelText, "").replace(/^[:\s-]+/, ""));
        if (val) result = val;
      } else {
        const m = fullText.match(new RegExp(`^${labelRegex.source}\\s*[:\\-]\\s*(.+)$`, "i"));
        if (m && m[1]) result = cleanText(m[1]);
      }
    }
  );
  return result;
}

function extractPageMetadata($, pageUrl, item = {}) {
  const jsonLdList = parseJsonLd($);
  const mediaLd =
    jsonLdList.find((x) =>
      ["Movie", "TVSeries", "VideoObject", "CreativeWork"].includes(String(x?.["@type"] || ""))
    ) || {};

  // Backdrop (only if found in page meta/DOM and not equal to poster)
  const ogImage = safeUrl($('meta[property="og:image"]').attr("content"), pageUrl);
  const domBackdrop = safeUrl(
    $(".backdrop img, .wallpaper img, .galeria img, .g-item a, [data-backdrop]").first().attr("data-backdrop") ||
      $(".backdrop img, .wallpaper img, .galeria img").first().attr("data-src") ||
      $(".backdrop img, .wallpaper img, .galeria img").first().attr("src"),
    pageUrl
  );
  const ldImage =
    typeof mediaLd.image === "string"
      ? safeUrl(mediaLd.image, pageUrl)
      : safeUrl(mediaLd.image?.url, pageUrl);
  const backdropCandidate = domBackdrop || (ogImage && ogImage !== item.poster ? ogImage : null) || (ldImage && ldImage !== item.poster ? ldImage : null);
  const backdrop = backdropCandidate || null;

  // Poster fallback if missing from WP featuredmedia
  let poster = item.poster || null;
  if (!poster) {
    const domPoster = safeUrl(
      $(".poster img, .sheader .poster img, [itemprop='image']").first().attr("data-src") ||
        $(".poster img, .sheader .poster img, [itemprop='image']").first().attr("src"),
      pageUrl
    );
    poster = domPoster || ldImage || ogImage || null;
  }

  // Description fallback
  let description = cleanText(item.description || "");
  if (!description) {
    description = cleanText(
      $("#info .wp-content, .sheader .description, [itemprop='description']").first().text() ||
        mediaLd.description ||
        $('meta[property="og:description"]').attr("content") ||
        $('meta[name="description"]').attr("content") ||
        ""
    );
  }

  // Release Year (from taxonomy, DOM, or JSON-LD — never fabricate)
  let releaseYear = null;
  if (Array.isArray(item.years) && item.years.length > 0) {
    const yMatch = String(item.years[0].name || "").match(/\b(19\d{2}|20\d{2})\b/);
    if (yMatch) releaseYear = Number.parseInt(yMatch[1], 10);
  }
  if (!releaseYear) {
    const yearText =
      cleanText($(".sheader .extra .date, [itemprop='datePublished'], .year, .release-year").first().text()) ||
      cleanText(mediaLd.datePublished || "") ||
      parseLabeledMeta($, /^(?:release|year|released)$/i) ||
      "";
    const ym = yearText.match(/\b(19\d{2}|20\d{2})\b/);
    if (ym) releaseYear = Number.parseInt(ym[1], 10);
  }

  // Rating
  let rating = null;
  const rawRating =
    cleanText($(".dt_rating_vgs, [itemprop='ratingValue'], .imdb-rating, .rating-value, .starstruck-rating").first().text()) ||
    (mediaLd.aggregateRating?.ratingValue !== undefined ? String(mediaLd.aggregateRating.ratingValue) : "") ||
    parseLabeledMeta($, /^(?:imdb|rating|score)$/i) ||
    "";
  const rMatch = rawRating.match(/(\d+(?:\.\d+)?)/);
  if (rMatch) {
    const num = Number.parseFloat(rMatch[1]);
    if (Number.isFinite(num) && num > 0 && num <= 10) rating = num;
  }

  // Runtime
  const rawRuntime =
    cleanText($(".sheader .extra .runtime, [itemprop='duration'], .runtime, .duration").first().text()) ||
    cleanText(mediaLd.duration || "") ||
    parseLabeledMeta($, /^(?:runtime|duration|length)$/i) ||
    "";
  const runtime = formatDurationISO(rawRuntime);

  // Cast
  const castSet = new Set();
  $("#cast .person .name, #cast [itemprop='actor'] [itemprop='name'], [itemprop='actor'], .cast a, .actors a").each(
    (_, el) => {
      const name = cleanText($(el).text());
      if (name && name.length <= 80 && !/^cast$/i.test(name)) castSet.add(name);
    }
  );
  if (castSet.size === 0 && Array.isArray(mediaLd.actor)) {
    for (const act of mediaLd.actor) {
      const name = cleanText(typeof act === "string" ? act : act?.name);
      if (name) castSet.add(name);
    }
  }
  if (castSet.size === 0) {
    const castText = parseLabeledMeta($, /^(?:cast|actors|stars|starring)$/i);
    if (castText) {
      castText
        .split(",")
        .map((x) => cleanText(x))
        .filter(Boolean)
        .forEach((x) => castSet.add(x));
    }
  }
  const cast = [...castSet];

  // Director
  let director =
    cleanText($("[itemprop='director'] [itemprop='name'], [itemprop='director'], .director a").first().text()) ||
    cleanText(
      Array.isArray(mediaLd.director)
        ? mediaLd.director.map((d) => (typeof d === "string" ? d : d?.name)).filter(Boolean).join(", ")
        : typeof mediaLd.director === "object"
          ? mediaLd.director?.name
          : mediaLd.director
    ) ||
    parseLabeledMeta($, /^directors?$/i) ||
    null;
  if (director === "") director = null;

  // Language
  let language =
    cleanText($("[itemprop='inLanguage'], .language a, .language").first().text()) ||
    cleanText(Array.isArray(mediaLd.inLanguage) ? mediaLd.inLanguage.join(", ") : mediaLd.inLanguage) ||
    parseLabeledMeta($, /^(?:language|audio)$/i) ||
    null;
  if (language === "") language = null;

  // Quality (explicit badge or labeled meta)
  let quality =
    cleanText($(".quality, .calidad2, .badge-quality, [data-quality]").first().text() || $("[data-quality]").first().attr("data-quality")) ||
    parseLabeledMeta($, /^quality$/i) ||
    null;
  if (quality) {
    const qDet = detectQuality(quality, "", "");
    quality = qDet.quality !== "Download" ? qDet.quality : quality;
  } else {
    quality = null;
  }

  // Genres fallback from DOM if WP terms empty
  let genres = Array.isArray(item.genres) ? item.genres : [];
  if (genres.length === 0) {
    const domGenres = [];
    $(".sgeneros a, [rel='tag'], .genres a").each((i, el) => {
      const name = cleanText($(el).text());
      if (name && !domGenres.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
        domGenres.push({ id: extractSlugFromUrl($(el).attr("href")) || i + 1, name, taxonomy: "genre" });
      }
    });
    genres = domGenres;
  }

  return {
    poster,
    backdrop,
    description,
    releaseYear,
    genres,
    rating,
    runtime,
    cast,
    director,
    language,
    quality
  };
}

function collectPageMedia(html, pageUrl, options = {}) {
  const $ = cheerio.load(html);
  const {
    currentId = null,
    currentType = "movie",
    sourceSite = null,
    catalogLookup = new Map(),
    existingItem = {}
  } = options;

  const servers = [];
  const serverUrls = new Set();

  const addServer = (name, url, typeHint = "") => {
    const u = safeUrl(url, pageUrl);
    if (!u) return;
    const norm = normalizeComparableUrl(u);
    if (serverUrls.has(norm)) return;
    serverUrls.add(norm);
    servers.push({
      name: cleanText(name) || `Server ${servers.length + 1}`,
      type: classifyServerType(u, typeHint),
      url: u
    });
  };

  // 1. Collect player servers first so download parser excludes all server URLs
  $(".btn-server[data-url]").each((i, el) => {
    const b = $(el);
    // Avoid pulling episode-nested server buttons as top-level movie/series servers if nested in #seasons
    if (b.closest("#seasons, .seasons-list, .episodios").length > 0) return;
    addServer(b.text().trim() || `Server ${i + 1}`, b.attr("data-url"), b.attr("data-type") || "");
  });
  $(".dooplay_player iframe[src], #player iframe[src], .video-player iframe[src]").each((i, el) => {
    const src = $(el).attr("src");
    addServer(`Player ${i + 1}`, src, "");
  });

  // 2. Collect related content before downloads so related URLs are excluded from downloads
  const related = extractRelatedContent($, pageUrl, {
    currentId,
    currentType,
    catalogLookup
  });
  const relatedUrls = new Set(related.map((r) => normalizeComparableUrl(r.url)).filter(Boolean));
  const knownCatalogUrls = new Set(catalogLookup.keys());

  const downloadContext = {
    pageUrl,
    sourceSite,
    serverUrls,
    relatedUrls,
    knownCatalogUrls
  };

  // 3. Collect downloads strictly (excluding related cards, player/watch links, and episode-nested links)
  const rawDownloadCandidates = [];
  $("a[href]").each((_, el) => {
    const $a = $(el);
    if ($a.closest("#seasons, .seasons-list, .episodios").length > 0) return;

    const href = $a.attr("href") || "";
    const inRelatedOrPlayerContainer =
      $a.closest(
        ".srelacionados, #single_relacionados, .related-movies, .related-series, .related-posts, section.related, #related, .related, .dooplay_player, #player, .playex, .video-player, .btn-server"
      ).length > 0;
    const wrapsPosterImage = $a.find("img").length > 0 || $a.closest("article.item, .poster").length > 0;
    const inDownloadContainer =
      $a.closest(".download, #download, #downloads, .downloads, .links_table, .download-links, .dl-links, .link-download, [data-download]").length > 0;
    const hasDownloadAttr = $a.attr("download") !== undefined;

    const rowText = cleanText($a.closest("tr, li, .link-row, .download-item").text());
    const label = cleanText($a.text() || $a.attr("title") || $a.attr("data-quality") || "");

    if (
      isValidDownloadCandidate(href, label, {
        ...downloadContext,
        contextText: rowText,
        hasDownloadAttr,
        inDownloadContainer,
        inRelatedOrPlayerContainer,
        wrapsPosterImage
      })
    ) {
      rawDownloadCandidates.push({
        label: label || rowText,
        url: href,
        contextText: rowText
      });
    }
  });

  const downloads = sanitizeDownloads(
    rawDownloadCandidates.map((c) => ({
      quality: detectQuality(c.label, c.url, c.contextText).quality,
      label: c.label,
      size: detectQuality(c.label, c.url, c.contextText).size,
      url: c.url
    })),
    downloadContext
  );

  // 4. Seasons & Episodes
  const seasons = extractSeasonsAndEpisodes($, html, pageUrl, downloadContext);

  // 5. Rich page metadata
  const metadata = extractPageMetadata($, pageUrl, existingItem);

  return {
    servers,
    downloads,
    seasons,
    related,
    metadata
  };
}

module.exports = {
  findSeasonsData,
  detectQuality,
  classifyServerType,
  isPlayerOrWatchUrl,
  isCatalogOrRelatedUrl,
  isValidDownloadCandidate,
  sanitizeDownloads,
  isJunkEpisodeLabel,
  parseSeasonNumber,
  parseEpisodeNumber,
  normalizeServerList,
  extractRelatedContent,
  extractSeasonsAndEpisodes,
  extractPageMetadata,
  collectPageMedia
};

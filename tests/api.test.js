const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const { createApp } = require("../server");
const { createDatabaseAdapter } = require("../src/db/adapter");
const { collectPageMedia, sanitizeDownloads, detectQuality } = require("../src/parsers/mediaParser");
const { runDatabaseMigration } = require("../src/services/migrationService");

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "moviestream-test-"));
}

async function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`
      });
    });
  });
}

describe("MovieStream BD API v2 Test Suite", () => {
  let tmpDir;
  let adapter;
  let apiServer;
  let baseUrl;
  let mockSourceFailMode = false;

  const TEST_API_KEY = "test-secret-key-12345";

  const mockMovieHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta property="og:image" content="https://myflixbd.to/wp-content/uploads/batman-backdrop.jpg" />
        <meta name="description" content="Batman fights crime in Gotham." />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Movie",
            "name": "The Batman",
            "datePublished": "2022-03-04",
            "duration": "PT2H56M",
            "aggregateRating": { "@type": "AggregateRating", "ratingValue": "7.8" },
            "director": { "@type": "Person", "name": "Matt Reeves" },
            "actor": [{ "@type": "Person", "name": "Robert Pattinson" }, { "@type": "Person", "name": "Zoe Kravitz" }],
            "inLanguage": "English"
          }
        </script>
      </head>
      <body>
        <span class="quality">1080p</span>
        <button class="btn-server" data-url="https://player.example.com/embed/batman" data-type="embed">Server 1</button>
        <button class="btn-server" data-url="https://cdn.example.com/stream/batman.m3u8" data-type="hls">HLS Server</button>

        <div class="download-links">
          <a href="https://drive.google.com/file/d/abc123/view">Download 480p (550 MB)</a>
          <a href="https://pixeldrain.com/u/xyz789">Download 720p WEB-DL 1.2 GB</a>
          <a href="https://gofile.io/d/1080link">1080p BluRay Download (2.4 GB)</a>
          <a href="https://player.example.com/watch/batman">Watch Online 1080p</a>
          <a href="https://cdn.example.com/stream/batman.m3u8">Download M3U8</a>
          <a href="https://myflixbd.to/movies/batman-begins-2005/">Batman Begins 2005 Download</a>
        </div>

        <div class="srelacionados">
          <article class="item post-201">
            <a href="https://myflixbd.to/movies/batman-begins-2005/" title="Batman Begins">
              <img data-src="https://myflixbd.to/wp-content/uploads/begins.jpg" alt="Batman Begins" />
            </a>
            <div class="data"><h3>Batman Begins</h3></div>
          </article>
          <article class="item post-202">
            <a href="https://myflixbd.to/tvshows/gotham-series/" title="Gotham">
              <img src="https://myflixbd.to/wp-content/uploads/gotham.jpg" alt="Gotham" />
            </a>
            <div class="data"><h3>Gotham</h3></div>
          </article>
        </div>
      </body>
    </html>
  `;

  const mockSeriesHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta property="og:image" content="https://myflixbd.to/wp-content/uploads/dark-backdrop.jpg" />
      </head>
      <body>
        <span class="quality">720p</span>
        <div class="custom_fields"><b class="variante">Language</b><span class="valor">German</span></div>
        <div class="custom_fields"><b class="variante">Director</b><span class="valor">Baran bo Odar</span></div>
        <div id="cast">
          <div class="person"><span class="name">Louis Hofmann</span></div>
        </div>
        <div class="srelacionados">
          <article class="item" data-id="301">
            <a href="https://myflixbd.to/tvshows/1899-series/">
              <img src="https://myflixbd.to/wp-content/uploads/1899.jpg" alt="1899" />
            </a>
            <div class="data"><h3>1899</h3></div>
          </article>
        </div>
        <script>
          var seasonsData = [
            {
              id: 1,
              title: "Season 1",
              servers: [
                { label: "Season Fallback Player", url: "https://player.example.com/embed/dark-s1" }
              ],
              episodes: [
                { id: 0, title: "All Ep" },
                {
                  id: 101,
                  episode: 1,
                  title: "Secrets",
                  servers: [{ label: "Ep1 Player", url: "https://player.example.com/embed/dark-s1e1" }],
                  downloads: [
                    { label: "720p Download", url: "https://drive.google.com/file/d/darks1e1/view" },
                    { label: "Watch Ep1", url: "https://player.example.com/watch/dark-s1e1" }
                  ]
                },
                {
                  id: 102,
                  episode: 2,
                  title: "All Ep",
                  downloads: [
                    { label: "1080p", url: "https://mediafire.com/file/darks1e2/ep2.mkv/file" }
                  ]
                }
              ]
            }
          ];
        </script>
      </body>
    </html>
  `;

  const mockWpMovies = [
    {
      id: 101,
      slug: "the-batman-2022",
      link: "https://myflixbd.to/movies/the-batman-2022/",
      title: { rendered: "The Batman" },
      excerpt: { rendered: "<p>Batman investigates corruption.</p>" },
      date: "2022-03-04T00:00:00",
      modified: "2022-03-05T00:00:00",
      _embedded: {
        "wp:featuredmedia": [{ source_url: "https://myflixbd.to/wp-content/uploads/batman.jpg" }],
        "wp:term": [
          [{ id: 10, name: "Action", taxonomy: "genres" }],
          [{ id: 20, name: "2022", taxonomy: "release-year" }]
        ]
      }
    }
  ];

  const mockWpSeries = [
    {
      id: 501,
      slug: "dark-2017",
      link: "https://myflixbd.to/tvshows/dark-2017/",
      title: { rendered: "Dark" },
      excerpt: { rendered: "<p>A missing child sets four families on a frantic hunt.</p>" },
      date: "2017-12-01T00:00:00",
      modified: "2020-06-27T00:00:00",
      _embedded: {
        "wp:featuredmedia": [{ source_url: "https://myflixbd.to/wp-content/uploads/dark.jpg" }],
        "wp:term": [
          [{ id: 11, name: "Sci-Fi", taxonomy: "genres" }],
          [{ id: 21, name: "2017", taxonomy: "release-year" }]
        ]
      }
    }
  ];

  async function mockFetch(url) {
    if (mockSourceFailMode) {
      return { ok: false, status: 503, text: async () => "Unavailable", json: async () => ({}) };
    }
    if (url.includes("/wp-json/wp/v2/movie")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => mockWpMovies };
    }
    if (url.includes("/wp-json/wp/v2/tv_show")) {
      return { ok: true, status: 200, headers: new Map(), json: async () => mockWpSeries };
    }
    if (url === "https://myflixbd.to/movies/the-batman-2022/") {
      return { ok: true, status: 200, text: async () => mockMovieHtml };
    }
    if (url === "https://myflixbd.to/tvshows/dark-2017/") {
      return { ok: true, status: 200, text: async () => mockSeriesHtml };
    }
    return { ok: false, status: 404, text: async () => "Not Found", json: async () => ({}) };
  }

  before(async () => {
    tmpDir = createTempDir();
    adapter = createDatabaseAdapter({
      dataFile: path.join(tmpDir, "db.json"),
      backupDir: path.join(tmpDir, "backups")
    });
    await adapter.init();

    const { app } = createApp({
      adapter,
      getApiKey: () => TEST_API_KEY,
      wpApi: "https://myflixbd.to/wp-json/wp/v2",
      sourceSite: "https://myflixbd.to",
      importDelayMs: 0,
      rateLimitMax: 200,
      adminRateLimitMax: 50,
      fetchImpl: mockFetch
    });
    const started = await startServer(app);
    apiServer = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    if (apiServer) {
      await new Promise((resolve) => apiServer.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. Download Parser: detects 480p/720p/1080p and rejects related & player/watch URLs", () => {
    const parsed = collectPageMedia(mockMovieHtml, "https://myflixbd.to/movies/the-batman-2022/", {
      currentId: "101",
      currentType: "movie",
      sourceSite: "https://myflixbd.to"
    });

    assert.equal(parsed.downloads.length, 3);
    assert.deepEqual(
      parsed.downloads.map((d) => d.quality),
      ["480p", "720p", "1080p"]
    );
    assert.equal(parsed.downloads[0].size, "550 MB");
    assert.equal(parsed.downloads[1].format, "WEB-DL");
    assert.equal(parsed.downloads[2].format, "BluRay");

    // Ensure no player, m3u8, or related movie links leaked into downloads
    const dlUrls = parsed.downloads.map((d) => d.url);
    assert.equal(dlUrls.some((u) => u.includes("player.example.com")), false);
    assert.equal(dlUrls.some((u) => u.includes(".m3u8")), false);
    assert.equal(dlUrls.some((u) => u.includes("batman-begins-2005")), false);

    // Direct quality helper check
    assert.equal(detectQuality("Download 4K HDRip", "https://mega.nz/file/1").quality, "4K");
    assert.equal(detectQuality("2160p", "https://mega.nz/file/2").quality, "2160p");
  });

  it("2. Related Content Parser: extracts structured related items separate from downloads", () => {
    const parsed = collectPageMedia(mockMovieHtml, "https://myflixbd.to/movies/the-batman-2022/", {
      currentId: "101",
      currentType: "movie",
      sourceSite: "https://myflixbd.to"
    });

    assert.equal(parsed.related.length, 2);
    assert.deepEqual(parsed.related[0], {
      id: "201",
      title: "Batman Begins",
      type: "movie",
      url: "https://myflixbd.to/movies/batman-begins-2005/",
      poster: "https://myflixbd.to/wp-content/uploads/begins.jpg"
    });
    assert.deepEqual(parsed.related[1], {
      id: "202",
      title: "Gotham",
      type: "series",
      url: "https://myflixbd.to/tvshows/gotham-series/",
      poster: "https://myflixbd.to/wp-content/uploads/gotham.jpg"
    });
  });

  it("3. Season & Episode Parser: cleans 'All Ep', never copies season servers, separates episode downloads", () => {
    const parsed = collectPageMedia(mockSeriesHtml, "https://myflixbd.to/tvshows/dark-2017/", {
      currentId: "501",
      currentType: "series",
      sourceSite: "https://myflixbd.to"
    });

    assert.equal(parsed.seasons.length, 1);
    const s1 = parsed.seasons[0];
    assert.equal(s1.seasonNumber, 1);
    assert.equal(s1.title, "Season 1");
    assert.equal(s1.servers.length, 1);

    // "All Ep" placeholder with no media was filtered out -> 2 real episodes remain
    assert.equal(s1.episodes.length, 2);

    const ep1 = s1.episodes[0];
    assert.equal(ep1.episodeNumber, 1);
    assert.equal(ep1.title, "Secrets");
    assert.equal(ep1.servers.length, 1);
    assert.equal(ep1.servers[0].url, "https://player.example.com/embed/dark-s1e1");
    assert.equal(ep1.downloads.length, 1);
    assert.equal(ep1.downloads[0].quality, "720p");
    assert.equal(ep1.downloads[0].url, "https://drive.google.com/file/d/darks1e1/view");

    // Episode 2 had "All Ep" title + download, no episode-specific servers -> renamed to "Episode 2" and servers MUST be []
    const ep2 = s1.episodes[1];
    assert.equal(ep2.episodeNumber, 2);
    assert.equal(ep2.title, "Episode 2");
    assert.deepEqual(ep2.servers, []);
    assert.equal(ep2.downloads.length, 1);
    assert.equal(ep2.downloads[0].quality, "1080p");
  });

  it("4. Movie & Series Import Tests + Details Metadata", async () => {
    // Reject missing/bad API key
    const unauth = await fetch(`${baseUrl}/api/v1/admin/import?type=movie`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // Import movies
    const mRes = await fetch(`${baseUrl}/api/v1/admin/import?type=movie&pages=1&per_page=20&full=true`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY }
    });
    assert.equal(mRes.status, 200);
    const mJson = await mRes.json();
    assert.equal(mJson.ok, true);
    assert.equal(mJson.imported, 1);
    assert.equal(mJson.updated, 0);

    // Import series
    const sRes = await fetch(`${baseUrl}/api/v1/admin/import?type=series&pages=1&per_page=20&full=true`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY }
    });
    assert.equal(sRes.status, 200);
    const sJson = await sRes.json();
    assert.equal(sJson.ok, true);
    assert.equal(sJson.imported, 1);

    // Verify metadata on imported movie
    const movieDetail = await fetch(`${baseUrl}/api/v1/movies/101`).then((r) => r.json());
    assert.equal(movieDetail.ok, true);
    assert.equal(movieDetail.result.title, "The Batman");
    assert.equal(movieDetail.result.releaseYear, 2022);
    assert.equal(movieDetail.result.rating, 7.8);
    assert.equal(movieDetail.result.runtime, "176 min");
    assert.equal(movieDetail.result.director, "Matt Reeves");
    assert.deepEqual(movieDetail.result.cast, ["Robert Pattinson", "Zoe Kravitz"]);
    assert.equal(movieDetail.result.language, "English");
    assert.equal(movieDetail.result.quality, "1080p");
    assert.equal(movieDetail.result.contentType, "movie");
    assert.equal(movieDetail.result.backdrop, "https://myflixbd.to/wp-content/uploads/batman-backdrop.jpg");
  });

  it("5. Duplicate Import Test & Error Resilience: re-import updates without duplicates and preserves data on error", async () => {
    const dupRes = await fetch(`${baseUrl}/api/v1/admin/import?type=movie&pages=1&per_page=20&full=true`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY }
    });
    const dupJson = await dupRes.json();
    assert.equal(dupJson.imported, 0);
    assert.equal(dupJson.updated, 1);
    assert.equal(dupJson.stored, 1);

    // Simulate source outage during re-import -> existing DB records & enrichment must stay intact
    mockSourceFailMode = true;
    const errRes = await fetch(`${baseUrl}/api/v1/admin/import?type=movie&pages=1&per_page=20&full=true`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY }
    });
    mockSourceFailMode = false;
    assert.equal(errRes.status, 200);
    const errJson = await errRes.json();
    assert.equal(errJson.stored, 1);
    assert.ok(errJson.errors.length >= 1);

    const stillIntact = await fetch(`${baseUrl}/api/v1/movies/101`).then((r) => r.json());
    assert.equal(stillIntact.result.downloads.length, 3);
    assert.equal(stillIntact.result.related.length, 2);
  });

  it("6. API Compatibility & New Related Endpoints", async () => {
    const endpoints = [
      "/api/v1",
      "/api/v1/health",
      "/api/v1/movies",
      "/api/v1/movies/101",
      "/api/v1/series",
      "/api/v1/series/501",
      "/api/v1/series/501/seasons",
      "/api/v1/series/501/episodes?season=1",
      "/api/v1/genres",
      "/api/v1/search?q=batman",
      "/api/v1/categories",
      "/api/v1/years",
      "/api/v1/movie/101/servers",
      "/api/v1/movie/101/downloads",
      "/api/v1/movie/101/related",
      "/api/v1/series/501/servers",
      "/api/v1/series/501/downloads",
      "/api/v1/series/501/related",
      "/api/v1/catalog/movie/101",
      "/api/v1/catalog/movie/101/servers",
      "/api/v1/catalog/movie/101/downloads",
      "/api/v1/catalog/movie/101/related",
      "/api/v1/catalog/series/501/seasons",
      "/api/v1/catalog/series/501/episodes?season=1",
      "/api/v1/catalog/series/501/related"
    ];

    for (const ep of endpoints) {
      const r = await fetch(`${baseUrl}${ep}`);
      assert.equal(r.status, 200, `Expected 200 on ${ep}`);
      const body = await r.json();
      assert.equal(body.ok, true, `Expected ok:true on ${ep}`);
    }

    const movieRel = await fetch(`${baseUrl}/api/v1/movie/101/related`).then((r) => r.json());
    assert.equal(movieRel.results.length, 2);
    const seriesRel = await fetch(`${baseUrl}/api/v1/series/501/related`).then((r) => r.json());
    assert.equal(seriesRel.results.length, 1);
    const catalogRel = await fetch(`${baseUrl}/api/v1/catalog/movie/101/related`).then((r) => r.json());
    assert.equal(catalogRel.results.length, 2);

    // Invalid catalog type validation
    const badType = await fetch(`${baseUrl}/api/v1/catalog/invalid/101`);
    assert.equal(badType.status, 400);
  });

  it("7. Data Backup, Restore, Path Traversal Protection & Old Download Cleanup Migration", async () => {
    // Inject dirty legacy data (duplicate movie, invalid related/watch download links, "All Ep" junk episode)
    const dirtyDb = adapter.read();
    dirtyDb.movies.push({
      ...dirtyDb.movies[0],
      id: "101",
      downloads: [
        { quality: "Download", url: "https://myflixbd.to/movies/batman-begins-2005/" },
        { quality: "Watch", url: "https://player.example.com/watch/batman" },
        { quality: "Download 720p", url: "https://pixeldrain.com/u/clean720" }
      ]
    });
    adapter.write(dirtyDb);

    // Run migration via admin endpoint
    const migRes = await fetch(`${baseUrl}/api/v1/admin/migrate`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY }
    });
    assert.equal(migRes.status, 200);
    const migJson = await migRes.json();
    assert.equal(migJson.ok, true);
    assert.ok(migJson.backupFile);
    assert.equal(migJson.duplicatesRemoved, 1);
    assert.ok(migJson.invalidDownloadsRemoved >= 2);
    assert.equal(migJson.moviesAfter, 1);

    // Verify clean downloads remain
    const dls = await fetch(`${baseUrl}/api/v1/movie/101/downloads`).then((r) => r.json());
    assert.equal(
      dls.results.some((x) => x.url.includes("batman-begins-2005") || x.url.includes("player.example.com")),
      false
    );

    // Verify backup listing and restore
    const listRes = await fetch(`${baseUrl}/api/v1/admin/backups`, {
      headers: { "x-api-key": TEST_API_KEY }
    }).then((r) => r.json());
    assert.ok(listRes.results.length >= 1);

    // Block path traversal on restore
    const traversalRes = await fetch(`${baseUrl}/api/v1/admin/restore`, {
      method: "POST",
      headers: { "x-api-key": TEST_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ backupFile: "../../package.json" })
    });
    assert.equal(traversalRes.status, 400);

    // Direct migration unit check for sanitizeDownloads
    const sanitized = sanitizeDownloads(
      [
        { quality: "Download", url: "https://myflixbd.to/movies/some-movie/" },
        { quality: "Stream", url: "https://cdn.example.com/video.m3u8" },
        { quality: "1080p", url: "https://gofile.io/d/valid1080" }
      ],
      { pageUrl: "https://myflixbd.to/movies/current/", sourceSite: "https://myflixbd.to" }
    );
    assert.equal(sanitized.length, 1);
    assert.equal(sanitized[0].quality, "1080p");
  });

  it("8. Rate Limiting enforcement", async () => {
    const rlDir = createTempDir();
    const rlAdapter = createDatabaseAdapter({
      dataFile: path.join(rlDir, "db.json"),
      backupDir: path.join(rlDir, "backups")
    });
    await rlAdapter.init();
    const { app } = createApp({ adapter: rlAdapter, rateLimitMax: 2, rateLimitWindowMs: 60000 });
    const started = await startServer(app);
    try {
      const r1 = await fetch(`${started.baseUrl}/api/v1/health`);
      const r2 = await fetch(`${started.baseUrl}/api/v1/health`);
      const r3 = await fetch(`${started.baseUrl}/api/v1/health`);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
    } finally {
      await new Promise((resolve) => started.server.close(resolve));
      fs.rmSync(rlDir, { recursive: true, force: true });
    }
  });
});

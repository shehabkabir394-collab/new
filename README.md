# MovieStream BD API v2

A Node.js/Express REST API for a movie and series catalog. It imports public WordPress catalog metadata and inspects each title page for player, download and static season/episode data.

## Install
```bash
git clone https://github.com/shehabkabir394-collab/new.git
cd new
npm install
cp .env.example .env
# Edit .env and set API_KEY
npm start
``

Health: `/api/v1/health`  
Endpoint index: `/api/v1`

## Read endpoints (website integration)
All read endpoints are public by default. If you want to restrict them, add an auth middleware before the routes and use a server-side proxy in your frontend. Never expose an admin credential.

- `GET /api/v1/health`
- `GET /api/v1/movies?page=1&per_page=20&q=batman`
- `GET /api/v1/movies/:id`
- `GET /api/v1/movie/:id/servers`
- `GET /api/v1/movie/:id/downloads`
- `GET /api/v1/movie/:id/related`
- `GET /api/v1/series?page=1&per_page=20&q=dark`
- `GET /api/v1/series/:id`
- `GET /api/v1/series/:id/seasons`
- `GET /api/v1/series/:id/episodes?season=1`
- `GET /api/v1/series/:id/servers`
- `GET /api/v1/series/:id/downloads`
- `GET /api/v1/series/:id/related`
- `GET /api/v1/catalog/:type/:id` where type is movie or series
- `GET /api/v1/catalog/:type/:id/seasons`
- `GET /api/v1/catalog/:type/:id/episodes?season=1`
- `GET /api/v1/catalog/:type/:id/servers`
- `GET /api/v1/catalog/:type/:id/downloads`
- `GET /api/v1/catalog/:type/:id/related`
- `GET /api/v1/search?q=keyword`
- `GET /api/v1/genres`
- `GET /api/v1/categories`
- `GET /api/v1/years`

List endpoints return paginated JSON. Movie and series detail responses include metadata (`releaseYear`, `rating`, `runtime`, `cast`, `director`, `language`, `quality`, `backdrop`, `contentType`), poster, description, player servers, validated downloads, `related` items, and (for series) seasons/episodes when the source page contains those fields.

## Import & Migration
Admin endpoints are protected by `x-api-key` using `API_KEY`.

Import movies:
```bash
curl -X POST "https://YOUR-API.onrender.com/api/v1/admin/import?type=movie&pages=10&per_page=50&full=true" -H "x-api-key: YOUR_API_KEY"
```
Import series:
```bash
curl -X POST "https://YOUR-API.onrender.com/api/v1/admin/import?type=series&pages=10&per_page=50&full=true" -H "x-api-key: YOUR_API_KEY"
```
Clean up old invalid downloads, deduplicate entries, and create a pre-migration backup:
```bash
npm run migrate
# or via API:
curl -X POST "https://YOUR-API.onrender.com/api/v1/admin/migrate" -H "x-api-key: YOUR_API_KEY"
```
Backup & restore endpoints:
- `POST /api/v1/admin/backup`
- `GET /api/v1/admin/backups`
- `POST /api/v1/admin/restore` (`{ "backupFile": "db-...json" }`)

- `pages` maximum is 10 per request; continue with additional requests as needed.
- `per_page` maximum is 100.
- `full=true` fetches each title page to parse player/download and static season/episode data.
- `full=false` imports catalog metadata only.
- Import movies and series separately.
- The source can throttle or block requests; use small batches and respect its terms.

## Use from another website
If the other website can call the API directly, fetch its public read endpoints:
```js
const API_BASE = "https://YOUR-API.onrender.com";

async function getMovies(page = 1) {
  const response = await fetch(`${API_BASE}/api/v1/movies?page=${page}&per_page=20`);
  if (!response.ok) throw new Error("Movie API request failed");
  return response.json();
}
```
Example player data:
```js
const detail = await fetch(`${API_BASE}/api/v1/series/SERIES_ID`).then(r => r.json());
// detail.result.seasons[].episodes[].servers[]
```

## Render deployment
1. Create a Render Web Service from this repository.
2. Build command: `npm install`; Start command: `npm start`.
3. Add variables from `.env.example` in Render Environment.
4. Deploy and test `/api/v1/health`.

**Storage warning:** this version writes to a local JSON file. Render Free filesystems are ephemeral; imported catalog data can be lost after restart/redeploy. For persistent production storage, attach a persistent disk (paid) or migrate storage to a managed database such as Supabase. Do not assume free Render storage is permanent.

## Parsing limitations and rights
The importer does not execute remote JavaScript. It parses server buttons and static `seasonsData` literals found in the page HTML. If episodes/players are generated later by browser JavaScript or a protected API call, a source-specific parser is needed. Missing episodes are not fabricated. Only import or republish media links, artwork and metadata that you have permission to use.

## Live MovieBox upstream wrapper

This provider forwards requests to the configured MovieBox web BFF host and returns the upstream JSON. It does not import catalog records into the local JSON database.

Base path: `/api/v1/moviebox`

- `GET /health`
- `GET /home?host=movie-box.co`
- `POST /search` body: `{"keyword":"Inception","page":1,"perPage":24,"subjectType":0}`
- `POST /search-suggest` body: `{"keyword":"Squid","perPage":10}`
- `GET /hot-search`
- `GET /trending?page=1&perPage=28`
- `GET /ranking?id=872031290915189720&page=1&perPage=20`
- `POST /filter` body: `{"page":1,"perPage":24,"channelId":1,"genre":"Action","country":"India","year":"2026","sort":"Latest"}`
- `GET /filter-options`
- `GET /platform?platform=Netflix&page=1&perPage=6` (provider limit: 6)
- `GET /detail?detailPath=<slug>&subjectId=<id>`
- `GET /play?subjectId=<id>&detailPath=<slug>&se=0&ep=0`
- `GET /captions?id=<streamId>&subjectId=<id>&detailPath=<slug>`
- `GET /related?subjectId=<id>&page=1&perPage=18`
- `GET /comments?id=<subjectId>&page=0&perPage=20`
- `GET /staff?staffId=<id>&page=1&perPage=24` or `action=info`
- `GET /upcoming?page=1&perPage=24`
- `GET /tabs`
- `GET /sports/matches`, `GET /sports/leagues`

The wrapper generates the timestamp/reversed-timestamp MD5 client token described in the integration notes. It deliberately does not set restriction-override headers. Playback returns the provider's JSON response and stream references; it does not bypass DRM, paywalls, geo/access controls, or provider restrictions. Provider endpoints and response fields can change; verify each route against an account/access method you are authorized to use.

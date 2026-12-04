# MovieStream BD API v2

Separate Node.js/Express API with catalog metadata, seasons, episode metadata, server/mirror URLs and download URLs.

## Install and run
```bash
npm install
cp .env.example .env
# Edit .env and set a long private API_KEY
npm start
```
Local health check: `http://localhost:3000/api/v1/health`

## Full import
Import movie catalog pages:
```bash
curl -X POST "http://localhost:3000/api/v1/admin/import?type=movie&pages=2&per_page=20&full=true" -H "x-api-key: YOUR_API_KEY"
```
Import TV series pages:
```bash
curl -X POST "http://localhost:3000/api/v1/admin/import?type=series&pages=2&per_page=20&full=true" -H "x-api-key: YOUR_API_KEY"
```
Set `full=false` to import catalog metadata only. `pages` max is 10 per request and `per_page` max is 100. Import in smaller batches to avoid source rate limits.

The full importer:
- Reads WordPress public catalog fields and embedded featured images.
- Fetches each item's public page.
- Reads `.btn-server[data-url]` player button URLs and download anchors.
- Attempts to parse a static `seasonsData` JavaScript literal using Acorn without executing remote JavaScript.
- Stores URLs as supplied by the source. It does not proxy or download the video files.

Important: A site's page can generate episode data through runtime JavaScript or protected requests. In that case the generic parser may not see every episode; the parser reports no guarantee of completeness. A source-specific parser may be needed.

## Read endpoints
- `GET /api/v1/health`
- `GET /api/v1/movies?page=1&per_page=20`
- `GET /api/v1/movies/:id`
- `GET /api/v1/series?page=1&per_page=20`
- `GET /api/v1/series/:id`
- `GET /api/v1/series/:id/seasons`
- `GET /api/v1/genres`
- `GET /api/v1/search?q=keyword`

## Render
1. Push this folder to a new GitHub repository.
2. Create a Render Web Service and connect the repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add environment variables from `.env.example`.
6. Attach a persistent disk mounted at `/var/data`; keep `DATA_FILE=/var/data/db.json`.
7. Set `API_KEY` to a strong secret. Never put this key in frontend JavaScript.

## cPanel
Create a separate Node.js application folder/app. Startup file: `server.js`. Run NPM install from the cPanel Node.js app interface and configure environment variables there.

## Security / permissions
Only import and republish streams, downloads, artwork and metadata that you own or have explicit permission to redistribute. Keep admin key private, use HTTPS, and restrict CORS to your own site.

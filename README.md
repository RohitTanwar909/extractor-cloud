# Extractor Cloud — Cloudflare Workers

A serverless video metadata/source extractor running directly on Cloudflare Workers. No Python, Flask, Docker, Node build step, or external server is required.

## Deploy from GitHub

1. Open **Cloudflare Dashboard → Workers & Pages**.
2. Select **Create application → Workers → Import a repository** (or connect Git).
3. Authorize GitHub if prompted, then select `RohitTanwar909/extractor-cloud`.
4. Configure the project:
   - **Production branch:** `main` (or the repository's default branch)
   - **Build command:** leave empty
   - **Deploy command:** leave empty
   - **Root directory:** `/`
   - **Worker entry point:** `src/index.js` (if the dashboard asks)
5. Deploy. The repository includes `wrangler.jsonc`, which names the Worker `extractor-cloud` and sets `src/index.js` as the entry point.

If the dashboard presents a build preset, choose **None / No framework**. This is a native Worker and does not need npm install or a build command.

## Endpoints

- `GET /` — extractor web interface
- `GET /health` — health check
- `GET /api/extract?url=https%3A%2F%2Fexample.com%2Fvideo-page` — extract video links and page metadata

Example:

```text
https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/api/extract?url=https%3A%2F%2Fexample.com%2Fvideo-page
```

## Response format

The API returns `success`, `source`, `page` metadata, `count`, and a `videos` array. Each video item contains `video_url`, `thumbnail`, `title`, `description`, `category`, `categories`, and `tags`.

## Extraction support

- HTML `<video src>`, nested `<source src>`, and video MIME source tags
- Open Graph video metadata
- JSON-LD `VideoObject` data, including nested `@graph` objects
- Common `data-video`, `data-video-url`, `data-video-src`, and `data-src` attributes
- Page title, description, thumbnail, category links, and tag links
- Relative video and image URL resolution and duplicate removal

## Limitations and security

- Reads the HTML returned by the target website. It does not run browser JavaScript or a headless browser.
- It cannot bypass login requirements, DRM, paywalls, or anti-bot protections. Sites that hide media URLs in client-side scripts may return no video links.
- Public HTTP/HTTPS target URLs only. Obvious localhost and private IP literal destinations and unsafe redirect destinations are rejected.
- Cloudflare Workers outbound networking and execution limits apply. Some websites may refuse automated requests.
- This endpoint is an unauthenticated URL-fetching service. Before sharing it publicly, add authentication, rate limiting, and usage controls. Do not use it to fetch private or internal resources.

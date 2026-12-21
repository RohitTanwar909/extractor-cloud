# Extractor Cloud — Cloudflare Workers

A serverless video metadata/source extractor running directly on Cloudflare Workers. No Python, Flask, Docker, or external server is required.

## Deploy with Cloudflare Dashboard

1. Open **Workers & Pages** in the Cloudflare dashboard.
2. Choose **Create application → Worker → Deploy**.
3. Open the Worker editor and replace its starter code with the contents of `src/index.js`.
4. Save and deploy.

Alternatively, connect this GitHub repository to Cloudflare Workers Builds. Set the entry point to `src/index.js`; no build command is required.

## API

- `GET /` — extractor web interface
- `GET /health` — health check
- `GET /api/extract?url=https%3A%2F%2Fexample.com%2Fvideo-page` — extract video links and page metadata

## Response

Returns `success`, `source`, `page` metadata, `count`, and a `videos` array containing `video_url`, `thumbnail`, `title`, `description`, `category`, `categories`, and `tags`.

## Notes and limitations

- Extracts URLs exposed in the fetched HTML: video/source tags, Open Graph video metadata, and common data attributes.
- Does not execute page JavaScript, run a headless browser, bypass logins, DRM, paywalls, anti-bot protections, or extract media hidden behind client-side playback.
- Cloudflare Workers has execution and outbound-fetch limits. Some target websites may block automated requests.
- Only public HTTP/HTTPS URLs should be submitted. Obvious localhost/private-network hostnames and addresses are rejected; do not expose this endpoint as an unrestricted public proxy. Add authentication and rate limiting before production use.

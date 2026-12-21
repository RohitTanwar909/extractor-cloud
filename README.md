# Extractor Cloud — Cloudflare Python Worker

Python video URL and metadata extractor running on Cloudflare Workers with Flask's WSGI adapter, BeautifulSoup, and the Workers Fetch API.

## Deploy from GitHub

In **Cloudflare Dashboard → Workers & Pages**, connect this repository and configure:

- Production branch: `main`
- Root directory: `/`
- Build command: `uv sync --group dev`
- Deploy command: `uv run pywrangler deploy`
- Entry point (if requested): `src/worker.py`

The project uses `wrangler.jsonc` and enables the `python_workers` compatibility flag. Use Cloudflare's current Python Workers/pywrangler build workflow; if the dashboard build image does not provide `uv`, enable/install it before running these commands.

## Local development

Requires Python 3.13, uv, and Node.js.

```bash
uv sync --group dev
uv run pywrangler dev
uv run pywrangler deploy
```

## Endpoints

- `GET /` — web interface
- `GET /health` — health check
- `GET /api/extract?url=https%3A%2F%2Fexample.com%2Fvideo-page` — extraction API

## Response format

The success response preserves the original API shape: `success`, `source`, `page`, `count`, and `videos`. Each video has `video_url`, `thumbnail`, `title`, `description`, `category`, `categories`, and `tags`.

## Extractor features

- HTML `<video src>` and nested `<source src>`
- Video MIME types and common video extensions
- Open Graph video metadata
- JSON-LD `VideoObject`, including nested `@graph`
- `data-video`, `data-video-url`, `data-video-src`, and `data-src`
- Page title, description, thumbnail, categories, and tags
- Relative URL resolution and duplicate removal
- Redirect handling and HTTP error responses

## Runtime notes and limitations

- The uploaded original app listed Playwright in requirements, but its `app.py` did not call Playwright. This port does not add browser automation.
- Normal Python Requests socket networking was replaced with Cloudflare's Fetch API.
- The extractor reads HTML delivered by the target server; it does not execute the target page's JavaScript.
- It cannot bypass authentication, DRM, paywalls, or anti-bot protections.
- Cloudflare Workers have runtime, memory, and outbound-fetch limits. Test your target domains before relying on the service.
- URL validation blocks obvious private/local address literals and revalidates redirects. Add authentication, rate limits, and usage controls before exposing a public URL-fetching API.


## Recovered original project

The exact original upload is preserved at [recovered-original/webex-main-original.zip](recovered-original/webex-main-original.zip). It contains the original Flask app, app.py, index.html, requirements.txt, Dockerfile, and README. The original archive is kept unchanged; the Cloudflare Worker implementation remains separate in src/worker.py.

## Important Cloudflare fetch limitation

The Cloudflare version preserves the original HTML parsing and JSON response structure, but it cannot use the original requests.get() socket-based network path. It uses the Workers Fetch API instead. If a target site returns HTTP 503 to Cloudflare, that is the target site's response to Cloudflare's outbound request; changing the parser or redeploying the same code will not reliably remove an IP/network block. The original Flask ZIP can still be deployed on a conventional Python host if a target requires the original Requests network path.

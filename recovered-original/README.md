# Recovered original Flask project

The exact uploaded source archive has been recovered from the conversation Library and preserved here as `webex-main-original.zip`.

It contains the original `app.py`, `index.html`, `requirements.txt`, `Dockerfile`, and README. This is the original Flask/Requests project, kept unchanged for reference and fallback deployment.

## Cloudflare deployment

The deployable Cloudflare Python Worker remains at the repository root (`src/worker.py`, `pyproject.toml`, `wrangler.jsonc`). It retains the original extraction/parsing behavior but uses the Cloudflare Fetch API for outbound requests because Cloudflare Workers do not provide the same ordinary outbound socket networking as a conventional Flask server. Some target sites may return 403/503 or block Cloudflare egress; no Worker code can guarantee access when the target site rejects Cloudflare's network.

Deploy settings: build command `uv sync --group dev`; deploy command `uv run pywrangler deploy`; entrypoint `src/worker.py`.

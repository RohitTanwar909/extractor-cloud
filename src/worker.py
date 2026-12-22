from flask import Flask, request, jsonify, Response as FlaskResponse
from bs4 import BeautifulSoup
from urllib.parse import urljoin, urlsplit, quote
import ipaddress
import json
import re

from js import fetch as js_fetch, AbortSignal, Object
from pyodide.ffi import run_sync, to_js
from workers import wsgi

app = Flask(__name__)

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0 Safari/537.36"
    ),
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;"
        "q=0.9,image/avif,image/webp,*/*;q=0.8"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}

VIDEO_EXTENSIONS = (".mp4", ".webm", ".m4v", ".mov", ".m3u8", ".mpd")
IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg")
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
MAX_REDIRECTS = 5
MAX_HTML_CHARS = 5_000_000


class ExtractorError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def clean(value):
    return value.strip() if value else None


def is_public_http_url(value):
    try:
        parts = urlsplit(value)
        if parts.scheme not in ("http", "https"):
            return False
        if not parts.hostname or parts.username or parts.password:
            return False

        host = parts.hostname.rstrip(".").lower()
        if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".test")):
            return False

        try:
            address = ipaddress.ip_address(host)
            if (
                address.is_private
                or address.is_loopback
                or address.is_link_local
                or address.is_multicast
                or address.is_reserved
                or address.is_unspecified
            ):
                return False
        except ValueError:
            pass

        return True
    except Exception:
        return False


def absolute(value, page_url):
    if not value:
        return None
    try:
        return urljoin(page_url, value.strip())
    except Exception:
        return None


def meta(soup, *names):
    for name in names:
        tag = soup.find("meta", attrs={"property": name})
        if not tag:
            tag = soup.find("meta", attrs={"name": name})
        if tag and tag.get("content"):
            return clean(tag["content"])
    return None


def get_title(soup):
    return (
        meta(soup, "og:title", "twitter:title")
        or clean(soup.title.string if soup.title else None)
    )


def get_description(soup):
    return meta(soup, "og:description", "twitter:description", "description")


def get_thumbnail(soup, page_url):
    image = meta(soup, "og:image", "twitter:image", "twitter:image:src")
    return absolute(image, page_url) if image else None


def get_categories(soup):
    categories = []
    for anchor in soup.find_all("a", href=True):
        label = clean(anchor.get_text(" ", strip=True))
        href = anchor["href"].lower()
        if label and ("/category/" in href or "/categories/" in href):
            if label not in categories:
                categories.append(label)
    return categories


def get_tags(soup):
    tags = []
    for anchor in soup.find_all("a", href=True):
        label = clean(anchor.get_text(" ", strip=True))
        href = anchor["href"].lower()
        if label and ("/tag/" in href or "/tags/" in href):
            if label not in tags:
                tags.append(label)
    return tags


def add_video(videos, value, page_url, thumbnail=None, title=None,
              description=None, category=None, categories=None, tags=None):
    if not value:
        return

    video_url = absolute(value, page_url)
    if not video_url or not video_url.startswith(("http://", "https://")):
        return

    path = urlsplit(video_url).path.lower()
    if path.endswith(IMAGE_EXTENSIONS):
        return

    if any(item["video_url"] == video_url for item in videos):
        return

    videos.append({
        "video_url": video_url,
        "thumbnail": thumbnail,
        "title": title,
        "description": description,
        "category": category,
        "categories": categories or [],
        "tags": tags or [],
    })


def extract_jsonld(soup, page_url, videos, page):
    def visit(value):
        if isinstance(value, list):
            for item in value:
                visit(item)
            return
        if not isinstance(value, dict):
            return

        obj_type = value.get("@type")
        types = obj_type if isinstance(obj_type, list) else [obj_type]

        if "VideoObject" in types:
            video_url = value.get("contentUrl") or value.get("embedUrl") or value.get("url")
            thumbnail = value.get("thumbnailUrl")
            if isinstance(thumbnail, list):
                thumbnail = thumbnail[0] if thumbnail else None

            add_video(
                videos,
                video_url,
                page_url,
                absolute(thumbnail, page_url) or page["thumbnail"],
                value.get("name") or page["title"],
                value.get("description") or page["description"],
                page["category"],
                page["categories"],
                page["tags"],
            )

        if "@graph" in value:
            visit(value["@graph"])

    for script in soup.find_all("script", type="application/ld+json"):
        try:
            visit(json.loads(script.string or script.get_text()))
        except Exception:
            continue


def fetch_html(initial_url):
    current_url = initial_url

    for _ in range(MAX_REDIRECTS + 1):
        if not is_public_http_url(current_url):
            raise ExtractorError("Invalid or blocked URL/redirect destination", 400)

        response = None
        last_error = None

        # Retry transient upstream errors. Persistent bot/IP blocks still require
        # an allowed upstream/browser-capable fetch service.
        for attempt in range(3):
            options = to_js({
                "method": "GET",
                "headers": HEADERS,
                "redirect": "manual",
                "signal": AbortSignal.timeout(25000),
            }, dict_converter=Object.fromEntries)

            try:
                response = run_sync(js_fetch(current_url, options))
                status = int(response.status)
                if status not in (408, 425, 429, 500, 502, 503, 504):
                    break
                last_error = "Target website returned HTTP " + str(status)
            except Exception as exc:
                last_error = str(exc)
                if attempt == 2:
                    if "timeout" in last_error.lower() or "abort" in last_error.lower():
                        raise ExtractorError("Target website timed out", 504)
                    raise ExtractorError("Unable to fetch webpage: " + last_error, 502)

        if response is None:
            raise ExtractorError("Unable to fetch webpage: " + (last_error or "unknown fetch error"), 502)

        status = int(response.status)

        if status in REDIRECT_STATUSES:
            location = response.headers.get("location")
            if not location:
                raise ExtractorError("Redirect response has no Location header", 502)
            current_url = urljoin(current_url, location)
            continue

        if status == 403:
            raise ExtractorError(
                "Target website returned HTTP 403; automated access was refused", 403
            )

        if status < 200 or status >= 300:
            raise ExtractorError(
                "Target website returned HTTP " + str(status)
                + " after 3 attempts. The upstream site may be unavailable "
                + "or blocking requests from this runtime.",
                502,
            )

        content_type = response.headers.get("content-type") or ""
        if content_type and not re.search(
            r"text/html|application/xhtml\+xml", content_type, re.I
        ):
            raise ExtractorError(
                "Target URL did not return an HTML page (" + content_type + ")", 415
            )

        try:
            html = run_sync(response.text())
        except Exception as exc:
            raise ExtractorError("Unable to read target webpage: " + str(exc), 502)

        if len(html) > MAX_HTML_CHARS:
            raise ExtractorError("Target webpage is too large to process", 413)

        return html, current_url

    raise ExtractorError("Too many redirects", 502)


RENDER_FALLBACK_API = "https://webex-3r4h.onrender.com/api/extract?url="


def fetch_render_fallback(page_url):
    """Fallback to the working Flask extractor if Cloudflare receives blocked
    or incomplete HTML from the target website.
    """
    fallback_url = RENDER_FALLBACK_API + quote(page_url, safe="")
    options = to_js({
        "method": "GET",
        "headers": {"Accept": "application/json", "User-Agent": HEADERS["User-Agent"]},
        "signal": AbortSignal.timeout(55000),
    }, dict_converter=Object.fromEntries)
    try:
        response = run_sync(js_fetch(fallback_url, options))
        if int(response.status) < 200 or int(response.status) >= 300:
            return None
        raw = run_sync(response.text())
        if len(raw) > MAX_HTML_CHARS:
            return None
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get("success") is not True:
            return None
        videos = data.get("videos")
        if not isinstance(videos, list) or not videos:
            return None
        data["source"] = page_url
        data["count"] = len(videos)
        data.setdefault("page", {
            "title": None, "description": None, "thumbnail": None,
            "category": None, "categories": [], "tags": [],
        })
        return data
    except Exception:
        return None


def extract_with_fallback(page_url):
    try:
        result = extract_page(page_url)
        if result.get("count", 0) > 0:
            return result
        fallback = fetch_render_fallback(page_url)
        return fallback if fallback is not None else result
    except ExtractorError:
        fallback = fetch_render_fallback(page_url)
        if fallback is not None:
            return fallback
        raise


def extract_page(page_url):
    if not is_public_http_url(page_url):
        raise ExtractorError("Invalid URL", 400)

    html, final_url = fetch_html(page_url)
    soup = BeautifulSoup(html, "html.parser")

    title = get_title(soup)
    description = get_description(soup)
    thumbnail = get_thumbnail(soup, final_url)
    categories = get_categories(soup)
    tags = get_tags(soup)
    category = categories[0] if categories else None

    page = {
        "title": title,
        "description": description,
        "thumbnail": thumbnail,
        "category": category,
        "categories": categories,
        "tags": tags,
    }
    videos = []

    for video in soup.find_all("video"):
        poster = absolute(video.get("poster"), final_url)
        video_title = clean(video.get("title")) or title

        for source in video.find_all("source"):
            src = source.get("src")
            if src:
                add_video(
                    videos, src, final_url, poster or thumbnail,
                    video_title, description, category, categories, tags
                )

        src = video.get("src")
        if src:
            add_video(
                videos, src, final_url, poster or thumbnail,
                video_title, description, category, categories, tags
            )

    for source in soup.find_all("source"):
        src = source.get("src")
        if not src:
            continue
        mime = (source.get("type") or "").lower()
        if "video" in mime or any(ext in src.lower() for ext in VIDEO_EXTENSIONS):
            add_video(
                videos, src, final_url, thumbnail,
                title, description, category, categories, tags
            )

    og_video = meta(soup, "og:video", "og:video:url", "og:video:secure_url")
    if og_video:
        add_video(
            videos, og_video, final_url, thumbnail,
            title, description, category, categories, tags
        )

    extract_jsonld(soup, final_url, videos, page)

    # Player configuration is often embedded in script tags rather than in
    # ordinary <video>/<source> elements. Search scripts and inline page data
    # for media URLs, including JSON-escaped slashes and query-string URLs.
    media_url_pattern = re.compile(
        r"""(?:https?:)?//[^\s"'<>]+?\.(?:mp4|webm|m4v|mov|m3u8|mpd)(?:\?[^\s"'<>]*)?""",
        re.I,
    )

    def decode_script_url(value):
        value = value.strip().strip(chr(34) + chr(39) + " ,;)")
        value = value.replace(r"\/", "/")
        value = value.replace(r"\u0026", "&").replace(r"\u003d", "=")
        value = value.replace("&amp;", "&")
        if value.startswith("//"):
            value = "https:" + value
        return value

    attributes = (
        "data-video", "data-video-url", "data-video-src", "data-src",
        "data-file", "data-url", "data-hls", "data-dash",
    )
    for element in soup.find_all(True):
        for attr in attributes:
            value = element.get(attr)
            if value and (
                any(ext in value.lower() for ext in VIDEO_EXTENSIONS)
                or value.startswith(("http://", "https://", "//"))
            ):
                add_video(
                    videos, value, final_url, thumbnail,
                    title, description, category, categories, tags
                )

    for script in soup.find_all("script"):
        script_text = script.string or script.get_text() or ""
        for match in media_url_pattern.finditer(script_text):
            candidate = decode_script_url(match.group(0))
            add_video(
                videos, candidate, final_url, thumbnail,
                title, description, category, categories, tags
            )

    # Some sites place player data in JSON script blocks or data attributes.
    media_keys = {
        "contenturl", "videourl", "video_url", "file", "src",
        "source", "hls", "dash", "manifest", "playbackurl",
    }

    def scan_player_data(value, key=None):
        if isinstance(value, dict):
            for child_key, child_value in value.items():
                scan_player_data(child_value, str(child_key).lower())
        elif isinstance(value, list):
            for child in value:
                scan_player_data(child, key)
        elif isinstance(value, str) and key in media_keys:
            if any(ext in value.lower() for ext in VIDEO_EXTENSIONS):
                add_video(
                    videos, decode_script_url(value), final_url, thumbnail,
                    title, description, category, categories, tags
                )

    for script in soup.find_all("script"):
        raw = script.string or script.get_text() or ""
        if not raw or len(raw) > 2_000_000:
            continue
        try:
            scan_player_data(json.loads(raw))
        except Exception:
            pass

    return {
        "success": True,
        "source": page_url,
        "page": page,
        "count": len(videos),
        "videos": videos,
    }


HOME = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Video Metadata Extractor</title>
<style>
*{box-sizing:border-box}body{font-family:Arial,sans-serif;max-width:850px;margin:40px auto;padding:20px;background:#f5f5f5;color:#18202a}
.box{background:#fff;padding:25px;border-radius:14px;box-shadow:0 4px 18px #0001}
input{width:100%;padding:14px;border:1px solid #ccc;border-radius:8px;font-size:16px}
button{margin-top:12px;padding:12px 20px;border:0;border-radius:8px;background:#111;color:#fff;font-size:16px;cursor:pointer}
button:disabled{opacity:.6}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f1f1f1;padding:15px;border-radius:8px}
.small{color:#666}
</style>
</head>
<body><div class="box">
<h1>Video Metadata Extractor</h1>
<p class="small">Paste a public webpage URL to extract video source URLs and page metadata.</p>
<input id="url" type="url" placeholder="https://example.com/page">
<button id="go" onclick="extract()">Extract Video URLs</button>
<pre id="result">Ready.</pre>
</div>
<script>
async function extract(){
 const url=document.getElementById('url').value.trim();
 const out=document.getElementById('result');
 const button=document.getElementById('go');
 if(!url){out.textContent='Enter a URL';return}
 out.textContent='Extracting...';button.disabled=true;
 try{
  const response=await fetch('/api/extract?url='+encodeURIComponent(url));
  const data=await response.json();
  out.textContent=JSON.stringify(data,null,2);
 }catch(error){out.textContent=String(error)}
 finally{button.disabled=false}
}
</script>
</body></html>"""


@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return response


@app.route("/", methods=["GET"])
@app.route("/index.html", methods=["GET"])
def home():
    return FlaskResponse(HOME, content_type="text/html; charset=utf-8")


@app.route("/health", methods=["GET"])
def health():
    return jsonify({
        "status": "ok",
        "service": "video-metadata-extractor",
        "runtime": "cloudflare-python-workers",
    })


@app.route("/api/extract", methods=["GET", "OPTIONS"])
def api_extract():
    if request.method == "OPTIONS":
        return ("", 204)

    url = (request.args.get("url") or "").strip()
    if not url:
        return jsonify({"success": False, "error": "Missing url parameter"}), 400

    if not is_public_http_url(url):
        return jsonify({"success": False, "error": "Invalid URL"}), 400

    try:
        return jsonify(extract_with_fallback(url)), 200
    except ExtractorError as exc:
        payload = {"success": False, "error": str(exc)}
        if exc.status == 403:
            payload["message"] = (
                "The website refused the automated request. "
                "The extractor cannot access this page."
            )
        if exc.status == 502:
            payload["details"] = str(exc)
            payload["error"] = "Unable to fetch webpage"
        if exc.status == 504:
            payload["error"] = "Target website timed out"
        return jsonify(payload), exc.status
    except Exception as exc:
        return jsonify({
            "success": False,
            "error": "Internal extractor error",
            "details": str(exc),
        }), 500


Default = wsgi.entrypoint(app)

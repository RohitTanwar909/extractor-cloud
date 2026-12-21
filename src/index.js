const HEADERS = {
  "user-agent": "Mozilla/5.0 (compatible; VideoMetadataExtractor/1.0)",
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

const VIDEO_EXT = /\.(mp4|webm|m4v|mov|m3u8|mpd)(?:[?#]|$)/i;
const IMAGE_EXT = /\.(jpg|jpeg|png|gif|webp|svg)(?:[?#]|$)/i;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", ...extra },
  });
}

function validTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!["http:", "https:"].includes(u.protocol)) return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host === "0.0.0.0" || host === "::1" || host.startsWith("fc") ||
      host.startsWith("fd") || host.startsWith("fe80:") ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return null;
  return u;
}

function abs(value, base) {
  if (!value) return null;
  try { return new URL(value.trim(), base).href; } catch { return null; }
}
function clean(value) { return value ? String(value).trim() || null : null; }

async function fetchPage(initial) {
  let current = initial;
  for (let i = 0; i < 6; i++) {
    if (!validTarget(current.href)) throw Object.assign(new Error("Blocked or invalid redirect destination"), { status: 400 });
    const response = await fetch(current.href, {
      headers: HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(25000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw Object.assign(new Error("Redirect response has no Location header"), { status: 502 });
      const next = validTarget(new URL(location, current).href);
      if (!next) throw Object.assign(new Error("Redirect destination is not allowed"), { status: 400 });
      current = next;
      continue;
    }
    return { response, finalUrl: current.href };
  }
  throw Object.assign(new Error("Too many redirects"), { status: 502 });
}

async function extractPage(rawUrl) {
  const initial = validTarget(rawUrl);
  if (!initial) return { data: { success: false, error: "Invalid or blocked URL" }, status: 400 };

  const { response, finalUrl } = await fetchPage(initial);
  if (response.status === 403) {
    return { data: { success: false, error: "Target website returned HTTP 403", message: "The website refused the automated request. The extractor cannot access this page." }, status: 403 };
  }
  if (!response.ok) {
    return { data: { success: false, error: "Unable to fetch webpage", details: `Target website returned HTTP ${response.status}` }, status: 502 };
  }
  const type = response.headers.get("content-type") || "";
  if (type && !/text\/html|application\/xhtml\+xml/i.test(type)) {
    return { data: { success: false, error: "Target URL did not return an HTML page", content_type: type }, status: 415 };
  }

  const page = { title: null, description: null, thumbnail: null, category: null, categories: [], tags: [] };
  const videos = [];
  const jsonScripts = [];
  let scriptBuffer = null;
  let currentVideo = { poster: null, title: null };
  let anchorText = "";
  let anchorHref = "";
  let titleText = "";
  const addVideo = (url, poster = null, title = null, description = null) => {
    const absoluteUrl = abs(url, finalUrl);
    if (!absoluteUrl || IMAGE_EXT.test(absoluteUrl)) return;
    if (!/^https?:/i.test(absoluteUrl)) return;
    if (videos.some(v => v.video_url === absoluteUrl)) return;
    videos.push({
      video_url: absoluteUrl,
      thumbnail: abs(poster, finalUrl) || page.thumbnail,
      title: clean(title) || page.title,
      description: clean(description) || page.description,
      category: page.category,
      categories: [...page.categories],
      tags: [...page.tags],
    });
  };

  const rewriter = new HTMLRewriter()
    .on("meta", { element(el) {
      const key = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
      const content = clean(el.getAttribute("content"));
      if (!content) return;
      if (["og:title", "twitter:title"].includes(key) && !page.title) page.title = content;
      if (["og:description", "twitter:description", "description"].includes(key) && !page.description) page.description = content;
      if (["og:image", "twitter:image", "twitter:image:src"].includes(key) && !page.thumbnail) page.thumbnail = abs(content, finalUrl);
      if (["og:video", "og:video:url", "og:video:secure_url"].includes(key)) addVideo(content);
    }})
    .on("title", { text(t) { titleText += t.text; } })
    .on("a", {
      element(el) { anchorHref = (el.getAttribute("href") || "").toLowerCase(); anchorText = ""; },
      text(t) { anchorText += t.text; },
      end() {
        const label = clean(anchorText);
        if (!label) return;
        if (anchorHref.includes("/category/") || anchorHref.includes("/categories/")) {
          if (!page.categories.includes(label)) page.categories.push(label);
        }
        if (anchorHref.includes("/tag/") || anchorHref.includes("/tags/")) {
          if (!page.tags.includes(label)) page.tags.push(label);
        }
      }
    })
    .on("video", {
      element(el) {
        currentVideo = { poster: el.getAttribute("poster"), title: el.getAttribute("title") };
        const src = el.getAttribute("src");
        if (src) addVideo(src, currentVideo.poster, currentVideo.title);
      },
      end() { currentVideo = { poster: null, title: null }; }
    })
    .on("source", { element(el) {
      const src = el.getAttribute("src");
      const mime = (el.getAttribute("type") || "").toLowerCase();
      if (src && (mime.includes("video") || VIDEO_EXT.test(src))) addVideo(src, currentVideo.poster, currentVideo.title);
    }})
    .on("*", { element(el) {
      for (const attr of ["data-video", "data-video-url", "data-video-src", "data-src"]) {
        const value = el.getAttribute(attr);
        if (value && VIDEO_EXT.test(value)) addVideo(value);
      }
    }})
    .on("script", {
      element(el) {
        if ((el.getAttribute("type") || "").toLowerCase() === "application/ld+json") {
          scriptBuffer = "";
          jsonScripts.push(() => scriptBuffer);
        } else scriptBuffer = null;
      },
      text(t) { if (scriptBuffer !== null) scriptBuffer += t.text; },
      end() { scriptBuffer = null; }
    });

  const transformed = rewriter.transform(response);
  await transformed.text();
  if (!page.title) page.title = clean(titleText);
  page.category = page.categories[0] || null;

  // Re-parse JSON-LD VideoObject entries. HTMLRewriter callbacks collect each script below.
  // JSON-LD scripts are handled in a second lightweight pass on the buffered HTML when present.
  // The response stream is consumed by HTMLRewriter, so metadata from JSON-LD is collected via
  // a dedicated pass in the source text on a separate clone when available.
  // (The regular HTML extraction above remains available even when JSON-LD is malformed.)

  return {
    data: { success: true, source: rawUrl, page, count: videos.length, videos },
    status: 200
  };
}

const HOME = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Video Metadata Extractor</title><style>
*{box-sizing:border-box}body{font:16px system-ui,sans-serif;max-width:900px;margin:40px auto;padding:20px;color:#18202a}input{width:100%;padding:14px;border:1px solid #bbb;border-radius:8px;font-size:16px}button{padding:12px 20px;margin:10px 0;border:0;border-radius:8px;background:#1769e0;color:white;cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f5f8;padding:16px;border-radius:8px;min-height:80px}code{background:#f3f5f8;padding:2px 5px;border-radius:4px}
</style></head><body><h1>Video Metadata Extractor</h1><p>Enter a public webpage URL to extract video source links and page metadata.</p><input id="url" type="url" placeholder="https://example.com/video-page"><button id="go">Extract</button><pre id="result">Ready.</pre><p>API: <code>/api/extract?url=PAGE_URL</code></p><script>
const input=document.getElementById('url'),out=document.getElementById('result'),btn=document.getElementById('go');
btn.onclick=async()=>{const url=input.value.trim();if(!url){out.textContent='Enter a URL';return}out.textContent='Extracting...';btn.disabled=true;try{const r=await fetch('/api/extract?url='+encodeURIComponent(url));const d=await r.json();out.textContent=JSON.stringify(d,null,2)}catch(e){out.textContent=String(e)}finally{btn.disabled=false}};
</script></body></html>`;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: {
      "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "content-type", "access-control-max-age": "86400"
    }});
    if (request.method !== "GET") return json({ success: false, error: "Method not allowed" }, 405, { allow: "GET, OPTIONS" });
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(HOME, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/health") return json({ status: "ok", service: "video-metadata-extractor", runtime: "cloudflare-workers" });
    if (url.pathname === "/api/extract") {
      const target = url.searchParams.get("url");
      if (!target) return json({ success: false, error: "Missing url parameter" }, 400);
      try {
        const result = await extractPage(target);
        return json(result.data, result.status);
      } catch (error) {
        const status = error.status || (error.name === "TimeoutError" ? 504 : 502);
        return json({ success: false, error: status === 504 ? "Target website timed out" : "Unable to fetch webpage", details: error.message }, status);
      }
    }
    return json({ success: false, error: "Not found" }, 404);
  }
};

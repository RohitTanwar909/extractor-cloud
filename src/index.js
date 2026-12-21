const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
};

const VIDEO_EXT = /\\.(mp4|webm|m4v|mov|m3u8|mpd)(?:[?#]|$)/i;
const IMAGE_EXT = /\\.(jpg|jpeg|png|gif|webp|svg)(?:[?#]|$)/i;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      ...extra,
    },
  });
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\\[|\\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host === "0.0.0.0" || host === "::" || host === "::1") return true;

  // Reject private, loopback, link-local, multicast and reserved IPv4 literals.
  const parts = host.split(".");
  if (parts.length === 4 && parts.every(p => /^\\d+$/.test(p) && Number(p) <= 255)) {
    const [a, b] = parts.map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19))) return true;
  }
  // Block common private/local IPv6 ranges and IPv4-mapped loopback/private addresses.
  if (host.includes(":")) {
    if (/^(fc|fd|fe[89ab])/i.test(host) || host.startsWith("::ffff:")) return true;
    if (host === "::1" || host === "::") return true;
  }
  return false;
}

function validTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u;
}

function clean(value) {
  return value ? String(value).trim() || null : null;
}

function absolute(value, base) {
  if (!value) return null;
  try { return new URL(String(value).trim(), base).href; } catch { return null; }
}

function getMeta(map, ...keys) {
  for (const key of keys) if (map.has(key)) return map.get(key);
  return null;
}

function addJsonLdVideos(raw, pageUrl, videos, page) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return; }
  const objects = [];
  const visit = value => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value && typeof value === "object") {
      objects.push(value);
      if (value["@graph"]) visit(value["@graph"]);
    }
  };
  visit(parsed);

  for (const obj of objects) {
    const types = Array.isArray(obj["@type"]) ? obj["@type"] : [obj["@type"]];
    if (!types.includes("VideoObject")) continue;
    const videoUrl = obj.contentUrl || obj.embedUrl || obj.url;
    let thumbnail = obj.thumbnailUrl;
    if (Array.isArray(thumbnail)) thumbnail = thumbnail[0] || null;
    addVideo(videos, videoUrl, pageUrl, absolute(thumbnail, pageUrl) || page.thumbnail,
      obj.name || page.title, obj.description || page.description, page);
  }
}

function addVideo(videos, value, pageUrl, thumbnail, title, description, page) {
  if (!value) return;
  const videoUrl = absolute(value, pageUrl);
  if (!videoUrl || !/^https?:/i.test(videoUrl) || IMAGE_EXT.test(videoUrl)) return;
  if (videos.some(item => item.video_url === videoUrl)) return;
  videos.push({
    video_url: videoUrl,
    thumbnail: absolute(thumbnail, pageUrl) || page.thumbnail,
    title: clean(title) || page.title,
    description: clean(description) || page.description,
    category: page.category,
    categories: [...page.categories],
    tags: [...page.tags],
  });
}

async function fetchPage(initial) {
  let current = initial;
  for (let i = 0; i < 6; i++) {
    if (!validTarget(current.href)) {
      throw Object.assign(new Error("Blocked or invalid redirect destination"), { status: 400 });
    }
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
  if (!initial) return { data: { success: false, error: "Invalid URL" }, status: 400 };

  const { response, finalUrl } = await fetchPage(initial);
  if (response.status === 403) {
    return {
      data: {
        success: false,
        error: "Target website returned HTTP 403",
        message: "The website refused the automated request. The extractor cannot access this page.",
      },
      status: 403,
    };
  }
  if (!response.ok) {
    return {
      data: { success: false, error: "Unable to fetch webpage", details: `Target website returned HTTP ${response.status}` },
      status: 502,
    };
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType && !/text\\/html|application\\/xhtml\\+xml/i.test(contentType)) {
    return {
      data: { success: false, error: "Target URL did not return an HTML page", content_type: contentType },
      status: 415,
    };
  }

  const page = { title: null, description: null, thumbnail: null, category: null, categories: [], tags: [] };
  const videos = [];
  const metaValues = new Map();
  const jsonLdScripts = [];
  let jsonLdBuffer = null;
  let titleText = "";
  let anchorHref = "";
  let anchorText = "";
  let currentVideo = { poster: null, title: null };

  const rewriter = new HTMLRewriter()
    .on("meta", { element(el) {
      const key = (el.getAttribute("property") || el.getAttribute("name") || "").toLowerCase();
      const value = clean(el.getAttribute("content"));
      if (key && value && !metaValues.has(key)) metaValues.set(key, value);
    }})
    .on("title", { text(text) { titleText += text.text; } })
    .on("a", {
      element(el) {
        anchorHref = (el.getAttribute("href") || "").toLowerCase();
        anchorText = "";
      },
      text(text) { anchorText += text.text; },
      end() {
        const label = clean(anchorText);
        if (!label) return;
        if ((anchorHref.includes("/category/") || anchorHref.includes("/categories/")) && !page.categories.includes(label)) page.categories.push(label);
        if ((anchorHref.includes("/tag/") || anchorHref.includes("/tags/")) && !page.tags.includes(label)) page.tags.push(label);
      },
    })
    .on("video", {
      element(el) {
        currentVideo = { poster: el.getAttribute("poster"), title: el.getAttribute("title") };
        const src = el.getAttribute("src");
        if (src) addVideo(videos, src, finalUrl, currentVideo.poster, currentVideo.title, null, page);
      },
      end() { currentVideo = { poster: null, title: null }; },
    })
    .on("source", { element(el) {
      const src = el.getAttribute("src");
      const mime = (el.getAttribute("type") || "").toLowerCase();
      if (src && (mime.includes("video") || VIDEO_EXT.test(src))) {
        addVideo(videos, src, finalUrl, currentVideo.poster, currentVideo.title, null, page);
      }
    }})
    .on("*", { element(el) {
      for (const attr of ["data-video", "data-video-url", "data-video-src", "data-src"]) {
        const value = el.getAttribute(attr);
        if (value && VIDEO_EXT.test(value)) addVideo(videos, value, finalUrl, null, null, null, page);
      }
    }})
    .on("script", {
      element(el) {
        jsonLdBuffer = (el.getAttribute("type") || "").toLowerCase() === "application/ld+json" ? "" : null;
      },
      text(text) { if (jsonLdBuffer !== null) jsonLdBuffer += text.text; },
      end() {
        if (jsonLdBuffer !== null) jsonLdScripts.push(jsonLdBuffer);
        jsonLdBuffer = null;
      },
    });

  await rewriter.transform(response).text();

  page.title = getMeta(metaValues, "og:title", "twitter:title") || clean(titleText);
  page.description = getMeta(metaValues, "og:description", "twitter:description", "description");
  const thumbnail = getMeta(metaValues, "og:image", "twitter:image", "twitter:image:src");
  page.thumbnail = absolute(thumbnail, finalUrl);
  page.category = page.categories[0] || null;
  // Apply page-level metadata to video entries discovered before the metadata tags were parsed.
  for (const item of videos) {
    item.thumbnail = item.thumbnail || page.thumbnail;
    item.title = item.title || page.title;
    item.description = item.description || page.description;
    item.category = item.category || page.category;
    item.categories = [...page.categories];
    item.tags = [...page.tags];
  }

  const ogVideo = getMeta(metaValues, "og:video", "og:video:url", "og:video:secure_url");
  if (ogVideo) addVideo(videos, ogVideo, finalUrl, page.thumbnail, page.title, page.description, page);
  for (const raw of jsonLdScripts) addJsonLdVideos(raw, finalUrl, videos, page);

  return {
    data: { success: true, source: rawUrl, page, count: videos.length, videos },
    status: 200,
  };
}

const HOME = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Video Metadata Extractor</title><style>
*{box-sizing:border-box}body{font:16px system-ui,sans-serif;max-width:900px;margin:40px auto;padding:20px;color:#18202a}input{width:100%;padding:14px;border:1px solid #bbb;border-radius:8px;font-size:16px}button{padding:12px 20px;margin:10px 0;border:0;border-radius:8px;background:#1769e0;color:white;cursor:pointer}button:disabled{opacity:.6}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f5f8;padding:16px;border-radius:8px;min-height:80px}code{background:#f3f5f8;padding:2px 5px;border-radius:4px}
</style></head><body><h1>Video Metadata Extractor</h1><p>Enter a public webpage URL to extract video source links and page metadata.</p><input id="url" type="url" placeholder="https://example.com/video-page"><button id="go">Extract</button><pre id="result">Ready.</pre><p>API: <code>/api/extract?url=PAGE_URL</code></p><script>
const input=document.getElementById('url'),out=document.getElementById('result'),btn=document.getElementById('go');
btn.onclick=async()=>{const url=input.value.trim();if(!url){out.textContent='Enter a URL';return}out.textContent='Extracting...';btn.disabled=true;try{const r=await fetch('/api/extract?url='+encodeURIComponent(url));const d=await r.json();out.textContent=JSON.stringify(d,null,2)}catch(e){out.textContent=String(e)}finally{btn.disabled=false}};
</script></body></html>`;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
      }});
    }
    if (request.method !== "GET") return json({ success: false, error: "Method not allowed" }, 405, { allow: "GET, OPTIONS" });
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(HOME, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/health") {
      return json({ status: "ok", service: "video-metadata-extractor", runtime: "cloudflare-workers" });
    }
    if (url.pathname === "/api/extract") {
      const target = url.searchParams.get("url");
      if (!target) return json({ success: false, error: "Missing url parameter" }, 400);
      try {
        const result = await extractPage(target);
        return json(result.data, result.status);
      } catch (error) {
        const status = error.status || (error.name === "TimeoutError" ? 504 : 502);
        return json({
          success: false,
          error: status === 504 ? "Target website timed out" : status === 400 ? "Invalid or blocked URL" : "Unable to fetch webpage",
          details: error.message,
        }, status);
      }
    }
    return json({ success: false, error: "Not found" }, 404);
  },
};

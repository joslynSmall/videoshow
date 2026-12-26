const ALLOWED_HOST = /(^|\.)(oulehdtv\.tv|oulehdtv\.com|yuntongclouds\.com)$/i;
const SNAPSHOT_HOST = /^video\.jiongka\.dpdns\.org$/i;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "content-length, content-range, accept-ranges, x-cache, x-media-ip",
  "cache-control": "no-store",
};
// 按十进制 GB 计量。保留原 v1 对象，其他分区与它共享 4.8 GB 的总预算。
const CACHE_NAMES = ["v1", "v1-1", "v1-2", "v1-3", "v1-4"];
const MAX_ENTRIES_PER_SHARD = 700;
const MAX_BYTES_PER_SHARD = 4_800_000_000 / CACHE_NAMES.length;
const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 8 * 1024 * 1024;
// 只有很小的区间探测（例如取头部 2 字节）才直接透传上游；
// 正常 HLS 分片即使带 Range 也按整段缓存，避免原生播放器每次都回源。
const RANGE_PROBE_MAX = 4096;
const ROUTE_SAMPLE_BYTES = 192 * 1024;

function cacheName(key) {
  // 只按原分片地址散列，同一分片的不同入口、用户和 Range 落到同一处。
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  }
  return CACHE_NAMES[(hash >>> 0) % CACHE_NAMES.length];
}

function cacheStub(env, name) {
  return env.SEGMENTS.get(env.SEGMENTS.idFromName(name));
}

async function cacheStats(env) {
  const shards = await Promise.all(CACHE_NAMES.map(async (name) => {
    const response = await cacheStub(env, name).fetch("https://do/stats");
    if (!response.ok) throw new Error("cache stats unavailable");
    return response.json();
  }));
  const totals = { rows: 0, bytes: 0, hit: 0, miss: 0 };
  for (const shard of shards) {
    for (const field of Object.keys(totals)) totals[field] += shard[field];
  }
  return {
    ...totals,
    maxEntries: MAX_ENTRIES_PER_SHARD * CACHE_NAMES.length,
    maxBytes: MAX_BYTES_PER_SHARD * CACHE_NAMES.length,
  };
}

function corsPreflight() {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "Range",
      "access-control-max-age": "86400",
    },
  });
}

function absolutize(text, baseUrl) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      if (line.trim().startsWith("#")) {
        return line.replace(/URI="([^"]*)"/gi, (match, uri) => {
          try { return 'URI="' + new URL(uri.trim(), baseUrl).toString() + '"'; } catch { return match; }
        });
      }
      try { return new URL(line.trim(), baseUrl).toString(); } catch { return line; }
    })
    .join(eol);
}

function proxyPlaylist(text, baseUrl, origin) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const wrap = (uri) => {
    let abs;
    try { abs = new URL(uri.trim(), baseUrl).toString(); } catch { return uri; }
    if (!/^https?:\/\//i.test(abs)) return uri;
    return `${origin}/media?url=${encodeURIComponent(abs)}&proxy=1`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      if (line.trim().startsWith("#")) {
        return line.replace(/URI="([^"]*)"/gi, (_match, uri) => `URI="${wrap(uri)}"`);
      }
      return wrap(line);
    })
    .join(eol);
}

// 解析单个 Range 请求。有效时返回闭区间字节范围（以 total 为界）；
// 无法满足的区间返回 { unsatisfiable: true }。
function parseRange(header, total) {
  if (!header) return null;
  const raw = String(header).trim();
  if (!/^bytes=/i.test(raw)) return null;
  const spec = raw.slice(6).split(",")[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === "" && match[2] === "")) return { unsatisfiable: true };
  const startText = match[1];
  const endText = match[2];
  const hasTotal = Number.isFinite(total) && total >= 0;
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    if (!hasTotal) return null;
    if (total === 0) return { unsatisfiable: true };
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startText);
  const end = endText === "" ? (hasTotal ? total - 1 : Infinity) : Number(endText);
  if (!Number.isFinite(start) || Number.isNaN(end) || end < start) return { unsatisfiable: true };
  if (!hasTotal) return { start, end };
  if (total === 0 || start >= total) return { unsatisfiable: true };
  return { start, end: Math.min(end, total - 1) };
}

function rangeRequestKind(header) {
  if (!header) return { kind: "none" };
  const raw = String(header).trim();
  if (!/^bytes=/i.test(raw)) return { kind: "other" };
  const spec = raw.slice(6).trim();
  if (spec.includes(",")) return { kind: "other" };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === "" && match[2] === "")) return { kind: "other" };
  if (match[1] === "") return { kind: "probe" };
  const start = Number(match[1]);
  if (!Number.isFinite(start)) return { kind: "other" };
  if (match[2] === "") return start === 0 ? { kind: "full" } : { kind: "slice" };
  const end = Number(match[2]);
  if (!Number.isFinite(end) || end < start) return { kind: "other" };
  if (end - start + 1 <= RANGE_PROBE_MAX) return { kind: "probe" };
  return { kind: "slice" };
}

function responseHeaders(upstream, cache) {
  const ct = upstream.headers.get("content-type") || "video/mp2t";
  const headers = {
    ...CORS,
    "content-type": ct,
    "accept-ranges": "bytes",
    "x-cache": cache,
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers["content-range"] = contentRange;
  return headers;
}

export class SegmentCache {
  constructor(state, env) {
    this.sql = state.storage.sql;
    this.env = env;
    this.sql.exec("CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, body BLOB NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL)");
    // 轻量访问表：只存 key 和最近访问时间，避免改写大 BLOB 行。
    this.sql.exec("CREATE TABLE IF NOT EXISTS access (k TEXT PRIMARY KEY, ts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS stats (name TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    // 新分区首次启用后的一个缓存周期内可读旧数据。持久化截止时间，避免实例重启后延长。
    this.legacyUntil = 0;
    if (state.id.name !== CACHE_NAMES[0]) {
      this.sql.exec("INSERT OR IGNORE INTO stats (name, v) VALUES ('legacyUntil', ?)", Date.now() + TTL_MS);
      this.legacyUntil = this.sql.exec("SELECT v FROM stats WHERE name = 'legacyUntil'").toArray()[0].v;
    }
  }

  bump(name) {
    this.sql.exec(
      "INSERT OR REPLACE INTO stats (name, v) VALUES (?, COALESCE((SELECT v FROM stats WHERE name = ?), 0) + 1)",
      name,
      name,
    );
  }

  async fetch(request) {
    const u = new URL(request.url);
    const key = u.searchParams.get("key") || "";
    const legacy = Date.now() < this.legacyUntil && !u.searchParams.has("legacy");
    const readLegacy = () => {
      u.searchParams.set("legacy", "1");
      return cacheStub(this.env, CACHE_NAMES[0]).fetch(u.href);
    };
    if (u.pathname === "/probe") {
      // 只取测速窗口，避免跨节点传送整段。测速不计入播放命中率，也不更新 LRU。
      const row = this.sql.exec(
        "SELECT substr(body, 1, ?) AS sample, length(body) AS total FROM cache WHERE k = ? AND expires >= ?",
        ROUTE_SAMPLE_BYTES, key, Date.now(),
      ).toArray()[0];
      if (!row && legacy) return readLegacy();
      if (!row || row.total < ROUTE_SAMPLE_BYTES) return new Response(null, { status: 404 });
      return new Response(row.sample, { headers: { "content-range": `bytes 0-${ROUTE_SAMPLE_BYTES - 1}/${row.total}` } });
    }
    if (u.pathname === "/get") {
      const now = Date.now();
      const rows = this.sql.exec("SELECT body, expires FROM cache WHERE k = ?", key).toArray();
      if (!rows.length) {
        if (legacy) return readLegacy();
        this.bump("miss");
        return new Response("", { status: 404 });
      }
      const row = rows[0];
      if (Number(row.expires) < now) {
        this.sql.exec("DELETE FROM cache WHERE k = ?", key);
        this.sql.exec("DELETE FROM access WHERE k = ?", key);
        this.bump("miss");
        return new Response("", { status: 404 });
      }
      this.sql.exec("INSERT OR REPLACE INTO access (k, ts) VALUES (?, ?)", key, now);
      this.bump("hit");
      return new Response(row.body, { headers: { "content-type": "video/mp2t" } });
    }
    if (u.pathname === "/stats") {
      const row = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM cache").toArray()[0] || {};
      const counters = {};
      for (const item of this.sql.exec("SELECT name, v FROM stats").toArray()) {
        counters[item.name] = Number(item.v);
      }
      return Response.json({
        rows: Number(row.n || 0),
        bytes: Number(row.bytes || 0),
        hit: counters.hit || 0,
        miss: counters.miss || 0,
        maxEntries: MAX_ENTRIES_PER_SHARD,
        maxBytes: MAX_BYTES_PER_SHARD,
      });
    }
    if (u.pathname === "/put") {
      const body = await request.arrayBuffer();
      if (!body.byteLength || body.byteLength > MAX_BODY) return Response.json({ stored: 0 }, { status: 413 });
      const now = Date.now();
      const expires = now + TTL_MS;
      // 清理过期的原片和访问记录。
      this.sql.exec("DELETE FROM access WHERE k IN (SELECT k FROM cache WHERE expires < ?)", now);
      this.sql.exec("DELETE FROM cache WHERE expires < ?", now);
      this.sql.exec("INSERT OR REPLACE INTO cache (k, body, expires, created) VALUES (?, ?, ?, ?)", key, body, expires, now);
      this.sql.exec("INSERT OR REPLACE INTO access (k, ts) VALUES (?, ?)", key, now);
      const stat = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM cache").toArray()[0] || {};
      let count = Number(stat.n || 0);
      let total = Number(stat.bytes || 0);
      // LRU：按 access.ts 最近访问时间淘汰，直到条数和总字节都在上限内。
      while (count > MAX_ENTRIES_PER_SHARD || total > MAX_BYTES_PER_SHARD) {
        const victim = this.sql.exec(
          "SELECT c.k AS k, LENGTH(c.body) AS len FROM cache c LEFT JOIN access a ON a.k = c.k ORDER BY COALESCE(a.ts, c.created) ASC, c.created ASC LIMIT 1",
        ).toArray()[0];
        if (!victim) break;
        this.sql.exec("DELETE FROM cache WHERE k = ?", victim.k);
        this.sql.exec("DELETE FROM access WHERE k = ?", victim.k);
        total -= Number(victim.len || 0);
        count -= 1;
      }
      return Response.json({ stored: body.byteLength });
    }
    return new Response("not found", { status: 404 });
  }
}

async function putCache(stub, key, bytes) {
  if (!stub || !bytes?.byteLength) return;
  try {
    await stub.fetch("https://do/put?key=" + encodeURIComponent(key), { method: "PUT", body: bytes });
  } catch (err) {
    // 缓存写入失败不影响本次播放。
    console.error("cf_media_do_put_error", err && (err.stack || err.message) || String(err));
  }
}

async function cacheStream(stub, key, stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > MAX_BODY) {
        try { await reader.cancel(); } catch {}
        return;
      }
      chunks.push(value);
    }
  } catch {
    return;
  }
  if (!total) return;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  await putCache(stub, key, out);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return corsPreflight();
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === "/stats") {
      try {
        return Response.json(await cacheStats(env), { headers: CORS });
      } catch (err) {
        console.error("cf_media_stats_error", err && (err.stack || err.message) || String(err));
        return new Response("unavailable", { status: 503, headers: CORS });
      }
    }
    if (reqUrl.pathname === "/speed") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("method not allowed", { status: 405, headers: CORS });
      }
      const requested = Number(reqUrl.searchParams.get("bytes"));
      const bytes = Number.isFinite(requested)
        ? Math.min(Math.max(Math.floor(requested), 1024), 1024 * 1024)
        : 384 * 1024;
      let body = null;
      if (request.method !== "HEAD") {
        const data = new Uint8Array(bytes);
        for (let offset = 0; offset < bytes; offset += 65536) {
          crypto.getRandomValues(data.subarray(offset, Math.min(bytes, offset + 65536)));
        }
        body = data;
      }
      return new Response(body, {
        status: 200,
        headers: {
          ...CORS,
          "content-type": "application/octet-stream",
          "content-length": String(bytes),
          "cache-control": "no-store",
        },
      });
    }
    if (reqUrl.pathname !== "/media") return new Response("not found", { status: 404, headers: CORS });
    const raw = reqUrl.searchParams.get("url") || "";
    let target;
    try { target = new URL(raw); } catch { return new Response("bad url", { status: 400, headers: CORS }); }
    const allowed = ALLOWED_HOST.test(target.hostname) ||
      (SNAPSHOT_HOST.test(target.hostname) && target.pathname === "/api/snapshot");
    if (target.protocol !== "https:" || !allowed) {
      return new Response("host not allowed", { status: 400, headers: CORS });
    }
    const proxyMode = reqUrl.searchParams.get("proxy") === "1";
    const probe = reqUrl.searchParams.get("probe") === "1";
    const clientIp = request.headers.get("cf-connecting-ip") || "";
    const family = clientIp.includes(":") ? "6" : clientIp ? "4" : "";
    const key = target.toString();
    const started = Date.now();
    const head = request.method === "HEAD";
    const rangeHeader = request.headers.get("range");
    const isPlaylistPath = /\.m3u8$/i.test(target.pathname) || target.pathname === "/api/snapshot";
    if (probe && (request.method !== "GET" || isPlaylistPath || rangeHeader !== `bytes=0-${ROUTE_SAMPLE_BYTES - 1}`)) {
      return new Response("bad probe", { status: 400, headers: CORS });
    }
    const logHit = (cache, status, extra = {}) => console.log(JSON.stringify({
      event: "cf_media",
      host: target.hostname,
      type: isPlaylistPath ? "playlist" : "segment",
      cache,
      status,
      ms: Date.now() - started,
      method: request.method,
      range: rangeHeader || "",
      family,
      colo: request.cf?.colo || "",
      asn: request.cf?.asn || 0,
      ...(probe ? { probe: true } : {}),
      ...extra,
    }));
    // DNS 可能同时返回 A 和 AAAA。协议不符时节省手机流量，避免重复下载相同样本。
    const expectedFamily = /^cf-media-v([46])\./.exec(reqUrl.hostname)?.[1];
    if (probe && expectedFamily && expectedFamily !== family) {
      logHit("PROBE_SKIP", 204);
      return new Response(null, { status: 204, headers: { ...CORS, "x-media-ip": family } });
    }
    let stub = null;
    const getStub = () => {
      if (stub) return stub;
      try { stub = cacheStub(env, cacheName(key)); } catch { stub = null; }
      return stub;
    };
    const fetchUpstream = (opts = {}) => {
      const headers = { "user-agent": UA, accept: "*/*", ...(opts.headers || {}) };
      if (opts.range) headers.range = opts.range;
      return fetch(target.toString(), {
        method: opts.method || "GET",
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
    };
    const rewritePlaylist = async (upstream, ct) => {
      if (!isPlaylistPath && !/mpegurl/i.test(ct || "")) return null;
      const text = await upstream.text();
      const isM3u8 = text.trimStart().startsWith("#EXTM3U");
      const body = isM3u8
        ? (proxyMode ? proxyPlaylist(text, target.toString(), reqUrl.origin) : absolutize(text, target.toString()))
        : text;
      logHit(proxyMode ? "PLAYLIST_PROXY" : "PLAYLIST", upstream.status);
      return new Response(head ? null : body, {
        status: upstream.status,
        headers: { ...CORS, "content-type": ct || "application/vnd.apple.mpegurl" },
      });
    };
    const passThroughRange = async () => {
      let upstream;
      try {
        upstream = await fetchUpstream({ range: rangeHeader });
      } catch {
        logHit("ERROR", 504);
        return new Response("upstream timeout", { status: 504, headers: CORS });
      }
      const headers = responseHeaders(upstream, "BYPASS");
      logHit("BYPASS", upstream.status);
      return new Response(upstream.body, { status: upstream.status, headers });
    };
    const streamWithCache = (body, init) => {
      const targetStub = getStub();
      if (!targetStub || !ctx?.waitUntil) return new Response(body, init);
      try {
        const [toClient, toCache] = body.tee();
        ctx.waitUntil(cacheStream(targetStub, key, toCache));
        return new Response(toClient, init);
      } catch {
        return new Response(body, init);
      }
    };

    if (isPlaylistPath) {
      let upstream;
      try {
        upstream = await fetchUpstream();
      } catch {
        logHit("ERROR", 504);
        return new Response("upstream timeout", { status: 504, headers: CORS });
      }
      const ct = upstream.headers.get("content-type") || "";
      const rewritten = await rewritePlaylist(upstream, ct);
      if (rewritten) return rewritten;
      logHit("PLAYLIST_RAW", upstream.status);
      return new Response(head ? null : upstream.body, {
        status: upstream.status,
        headers: responseHeaders(upstream, "BYPASS"),
      });
    }

    // 无论是否带 Range 或 HEAD，都优先读整段缓存；原生播放器常带 Range: bytes=0-。
    const targetStub = getStub();
    if (targetStub) {
      let cached = null;
      try {
        const action = probe ? "probe" : "get";
        cached = await targetStub.fetch(`https://do/${action}?key=${encodeURIComponent(key)}`);
      } catch (err) {
        console.error("cf_media_do_get_error", err && (err.stack || err.message) || String(err));
        stub = null;
      }
      if (probe && cached?.status === 200) {
        const sample = await cached.arrayBuffer();
        logHit("PROBE_HIT", 206);
        return new Response(sample, {
          status: 206,
          headers: {
            ...CORS,
            "content-type": "video/mp2t",
            "content-length": String(sample.byteLength),
            "content-range": cached.headers.get("content-range"),
            "x-cache": "HIT",
            "x-media-ip": family,
          },
        });
      }
      if (cached?.status === 200) {
        let full = null;
        try { full = new Uint8Array(await cached.arrayBuffer()); } catch { full = null; }
        if (full) {
          const cachedTotal = full.byteLength;
          const parsed = parseRange(rangeHeader, cachedTotal);
          if (parsed?.unsatisfiable) {
            logHit("HIT", 416, { total: cachedTotal });
            return new Response(null, {
              status: 416,
              headers: { ...CORS, "content-range": `bytes */${cachedTotal}`, "accept-ranges": "bytes" },
            });
          }
          if (parsed) {
            const slice = full.slice(parsed.start, parsed.end + 1);
            logHit("HIT", 206, { total: cachedTotal, start: parsed.start, end: parsed.end });
            return new Response(head ? null : slice, {
              status: 206,
              headers: {
                ...CORS,
                "content-type": "video/mp2t",
                "content-length": String(slice.byteLength),
                "content-range": `bytes ${parsed.start}-${parsed.end}/${cachedTotal}`,
                "accept-ranges": "bytes",
                "x-cache": "HIT",
              },
            });
          }
          logHit("HIT", 200, { total: cachedTotal });
          return new Response(head ? null : full, {
            status: 200,
            headers: {
              ...CORS,
              "content-type": "video/mp2t",
              "content-length": String(cachedTotal),
              "accept-ranges": "bytes",
              "x-cache": "HIT",
            },
          });
        }
      }
    }

    // 线路测速只读共享缓存，冷分片留给正常播放请求回源。
    if (probe) {
      logHit("PROBE_MISS", 204);
      return new Response(null, { status: 204, headers: CORS });
    }

    if (head) {
      let upstream;
      try {
        upstream = await fetchUpstream({ method: "HEAD" });
      } catch {
        logHit("ERROR", 504);
        return new Response("upstream timeout", { status: 504, headers: CORS });
      }
      const headers = responseHeaders(upstream, "MISS");
      logHit("HEAD_MISS", upstream.status);
      return new Response(null, { status: upstream.status, headers });
    }

    const requested = rangeRequestKind(rangeHeader);
    if (requested.kind === "probe" || requested.kind === "other") {
      return passThroughRange();
    }

    let upstream;
    try {
      upstream = await fetchUpstream();
    } catch {
      logHit("ERROR", 504);
      return new Response("upstream timeout", { status: 504, headers: CORS });
    }
    const ct = upstream.headers.get("content-type") || "";
    const rewritten = await rewritePlaylist(upstream, ct);
    if (rewritten) return rewritten;
    const status = upstream.status;
    const body = upstream.body;
    const lengthHeader = upstream.headers.get("content-length");
    const total = lengthHeader && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
    const canCache = status === 200 && Boolean(body) && (total == null || total <= MAX_BODY);

    if (requested.kind === "slice") {
      if (!canCache || total == null) {
        if (status !== 200 || !body) {
          logHit("BYPASS", status);
          return new Response(body, { status, headers: responseHeaders(upstream, "BYPASS") });
        }
        try { await body.cancel(); } catch {}
        return passThroughRange();
      }
      let bytes;
      try {
        bytes = new Uint8Array(await upstream.arrayBuffer());
      } catch {
        bytes = null;
      }
      if (!bytes || bytes.byteLength > MAX_BODY) {
        return passThroughRange();
      }
      if (targetStub) {
        const put = putCache(targetStub, key, bytes);
        if (ctx?.waitUntil) ctx.waitUntil(put);
        else await put;
      }
      const parsed = parseRange(rangeHeader, bytes.byteLength);
      if (parsed?.unsatisfiable) {
        logHit("MISS", 416, { total: bytes.byteLength });
        return new Response(null, {
          status: 416,
          headers: { ...CORS, "content-range": `bytes */${bytes.byteLength}`, "accept-ranges": "bytes" },
        });
      }
      if (parsed) {
        const slice = bytes.slice(parsed.start, parsed.end + 1);
        logHit("MISS", 206, { total: bytes.byteLength, start: parsed.start, end: parsed.end });
        return new Response(slice, {
          status: 206,
          headers: {
            ...CORS,
            "content-type": ct || "video/mp2t",
            "content-length": String(slice.byteLength),
            "content-range": `bytes ${parsed.start}-${parsed.end}/${bytes.byteLength}`,
            "accept-ranges": "bytes",
            "x-cache": "MISS",
          },
        });
      }
      logHit("MISS", status, { total: bytes.byteLength });
      return new Response(bytes, {
        status,
        headers: {
          ...CORS,
          "content-type": ct || "video/mp2t",
          "content-length": String(bytes.byteLength),
          "accept-ranges": "bytes",
          "x-cache": "MISS",
        },
      });
    }

    if (requested.kind === "full") {
      if (status === 200 && body) {
        const headers = responseHeaders(upstream, canCache ? "MISS" : "BYPASS");
        if (total != null && total > 0) {
          headers["content-range"] = `bytes 0-${total - 1}/${total}`;
          headers["content-length"] = String(total);
          logHit("MISS", 206, { total });
          return streamWithCache(body, { status: 206, headers });
        }
        logHit("MISS", 200, { total: total ?? null });
        return streamWithCache(body, { status: 200, headers });
      }
      logHit("BYPASS", status);
      return new Response(body, { status, headers: responseHeaders(upstream, "BYPASS") });
    }

    if (!body) {
      logHit("BYPASS", status);
      return new Response(null, { status, headers: responseHeaders(upstream, "BYPASS") });
    }
    if (!canCache) {
      logHit("BYPASS", status);
      return new Response(body, { status, headers: responseHeaders(upstream, "BYPASS") });
    }
    logHit("MISS", status, { total: total ?? null });
    return streamWithCache(body, { status, headers: responseHeaders(upstream, "MISS") });
  },
};

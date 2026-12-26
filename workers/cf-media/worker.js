const ALLOWED_HOST = /(^|\.)(oulehdtv\.tv|oulehdtv\.com|yuntongclouds\.com)$/i;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "content-length, content-range, accept-ranges, x-cache",
  "cache-control": "no-store",
};
const MAX_ENTRIES = 700;
const MAX_BYTES = 3 * 1024 * 1024 * 1024;
const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 8 * 1024 * 1024;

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

export class SegmentCache {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, body BLOB NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL)");
    // 轻量访问表：只存 key 和最近访问时间，避免改写大 BLOB 行。
    this.sql.exec("CREATE TABLE IF NOT EXISTS access (k TEXT PRIMARY KEY, ts INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS stats (name TEXT PRIMARY KEY, v INTEGER NOT NULL)");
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
    if (u.pathname === "/get") {
      const now = Date.now();
      const rows = this.sql.exec("SELECT body, expires FROM cache WHERE k = ?", key).toArray();
      if (!rows.length) {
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
        maxEntries: MAX_ENTRIES,
        maxBytes: MAX_BYTES,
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
      let guard = 0;
      // LRU：按 access.ts 最近访问时间淘汰，直到条数和总字节都在上限内。
      while ((count > MAX_ENTRIES || total > MAX_BYTES) && guard < 1000) {
        guard += 1;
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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return corsPreflight();
    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === "/stats") {
      try {
        const stub = env.SEGMENTS.get(env.SEGMENTS.idFromName("v1"));
        const res = await stub.fetch("https://do/stats");
        return new Response(res.body, { headers: { ...CORS, "content-type": "application/json" } });
      } catch (err) {
        console.error("cf_media_stats_error", err && (err.stack || err.message) || String(err));
        return new Response("unavailable", { status: 503, headers: CORS });
      }
    }
    if (reqUrl.pathname !== "/media") return new Response("not found", { status: 404, headers: CORS });
    const raw = reqUrl.searchParams.get("url") || "";
    let target;
    try { target = new URL(raw); } catch { return new Response("bad url", { status: 400, headers: CORS }); }
    if (target.protocol !== "https:" || !ALLOWED_HOST.test(target.hostname)) {
      return new Response("host not allowed", { status: 400, headers: CORS });
    }
    const key = target.toString();
    const started = Date.now();
    const logHit = (cache, status) => console.log(JSON.stringify({ event: "cf_media", host: target.hostname, type: /\.m3u8$/i.test(target.pathname) ? "playlist" : "segment", cache, status, ms: Date.now() - started }));
    const head = request.method === "HEAD";
    const isPlaylistPath = /\.m3u8$/i.test(target.pathname);
    const range = request.headers.get("range");
    const rangeHeader = typeof range === "string" && range ? range : null;
    let stub = null;
    if (!isPlaylistPath && !rangeHeader && !head) {
      try {
        stub = env.SEGMENTS.get(env.SEGMENTS.idFromName("v1"));
        const cached = await stub.fetch("https://do/get?key=" + encodeURIComponent(key));
        if (cached.status === 200) {
          logHit("HIT", 200);
          return new Response(cached.body, {
            status: 200,
            headers: { ...CORS, "content-type": "video/mp2t", "x-cache": "HIT" },
          });
        }
      } catch (err) {
        // DO 暂时不可用时直接回源，不影响本次播放。
        console.error("cf_media_do_get_error", err && (err.stack || err.message) || String(err));
        stub = null;
      }
    }
    const upstreamHeaders = { "user-agent": UA, accept: "*/*" };
    if (rangeHeader) upstreamHeaders.range = rangeHeader;
    let upstream;
    try {
      upstream = await fetch(target.toString(), {
        headers: upstreamHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      logHit("ERROR", 504);
      return new Response("upstream timeout", { status: 504, headers: CORS });
    }
    const ct = upstream.headers.get("content-type") || "";
    if (isPlaylistPath || /mpegurl/i.test(ct)) {
      const text = await upstream.text();
      const body = text.trimStart().startsWith("#EXTM3U") ? absolutize(text, target.toString()) : text;
      logHit("PLAYLIST", upstream.status);
      return new Response(head ? null : body, {
        status: upstream.status,
        headers: { ...CORS, "content-type": ct || "application/vnd.apple.mpegurl" },
      });
    }
    const body = await upstream.arrayBuffer();
    if (!head && !rangeHeader && upstream.status === 200 && body.byteLength > 0 && body.byteLength <= MAX_BODY && stub) {
      try {
        await stub.fetch("https://do/put?key=" + encodeURIComponent(key), { method: "PUT", body });
      } catch (err) {
        // 缓存写入失败不影响本次播放。
        console.error("cf_media_do_put_error", err && (err.stack || err.message) || String(err));
      }
    }
    logHit(rangeHeader ? "BYPASS" : "MISS", upstream.status);
    const headers = {
      ...CORS,
      "content-type": ct || "video/mp2t",
      "x-cache": rangeHeader ? "BYPASS" : "MISS",
    };
    const cr = upstream.headers.get("content-range");
    if (cr) headers["content-range"] = cr;
    const ar = upstream.headers.get("accept-ranges");
    if (ar) headers["accept-ranges"] = ar;
    return new Response(head ? null : body, { status: upstream.status, headers });
  },
};

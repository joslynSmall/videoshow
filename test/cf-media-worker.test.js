import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import worker from "../workers/cf-media/worker.js";

const SEG = "https://cloud.yuntongclouds.com/ts6/test/seg-1-v1-a1.ts";
const MEDIA_URL = "https://cf-media.jiongka.dpdns.org/media?url=" + encodeURIComponent(SEG) + "&proxy=1";
const CONTENT = new Uint8Array(Array.from({ length: 12000 }, (_, i) => i % 251));
const originalFetch = globalThis.fetch;
const originalLog = console.log;

before(() => {
  console.log = () => {};
});
after(() => {
  console.log = originalLog;
  globalThis.fetch = originalFetch;
});

function makeEnv() {
  const cache = new Map();
  const stub = {
    async fetch(input, init = {}) {
      const u = new URL(typeof input === "string" ? input : input.url);
      const key = u.searchParams.get("key") || "";
      if (u.pathname === "/probe") {
        const bytes = cache.get(key);
        if (!bytes || bytes.length < 196608) return new Response(null, { status: 404 });
        return new Response(bytes.slice(0, 196608), {
          headers: { "content-range": `bytes 0-196607/${bytes.length}` },
        });
      }
      if (u.pathname === "/get") {
        if (!cache.has(key)) return new Response("", { status: 404 });
        return new Response(cache.get(key));
      }
      if (u.pathname === "/put") {
        const req = new Request("https://do/put", { method: "PUT", body: init.body });
        cache.set(key, new Uint8Array(await req.arrayBuffer()));
        return Response.json({ stored: 1 });
      }
      if (u.pathname === "/stats") {
        const bytes = [...cache.values()].reduce((sum, body) => sum + body.length, 0);
        return Response.json({ rows: cache.size, bytes, hit: 0, miss: 0 });
      }
      return new Response("not found", { status: 404 });
    },
  };
  return { cache, env: { SEGMENTS: { idFromName: (name) => name, get: () => stub } } };
}

function makeCtx() {
  const tasks = [];
  return {
    waitUntil(promise) { tasks.push(Promise.resolve(promise)); },
    async settle() { await Promise.all(tasks); },
  };
}

function mediaRequest(method = "GET", headers = {}) {
  return new Request(MEDIA_URL, { method, headers });
}

function fullResponse() {
  return new Response(CONTENT, {
    status: 200,
    headers: {
      "content-type": "video/MP2T",
      "content-length": String(CONTENT.byteLength),
      "accept-ranges": "bytes",
    },
  });
}

test("cold segment streams before upstream completes and caches the full body", async () => {
  const { env, cache } = makeEnv();
  const ctx = makeCtx();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(CONTENT.slice(0, 1000));
        await gate;
        controller.enqueue(CONTENT.slice(1000));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "video/MP2T", "content-length": String(CONTENT.byteLength) },
    });
  };
  const res = await worker.fetch(mediaRequest(), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cache"), "MISS");
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(first.value.byteLength, 1000);
  release();
  const chunks = [first.value];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  assert.equal(total, CONTENT.byteLength);
  await ctx.settle();
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);
  assert.deepEqual([...cache.values()][0], CONTENT);
});

test("cached segment serves Range and HEAD without hitting upstream", async () => {
  const { env } = makeEnv();
  const ctx = makeCtx();
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return fullResponse(); };
  const seed = await worker.fetch(mediaRequest(), env, ctx);
  await seed.arrayBuffer();
  await ctx.settle();
  calls = 0;

  const parsed = await worker.fetch(mediaRequest("GET", { range: "bytes=0-3" }), env, ctx);
  assert.equal(parsed.status, 206);
  assert.equal(parsed.headers.get("x-cache"), "HIT");
  assert.equal(parsed.headers.get("content-range"), `bytes 0-3/${CONTENT.byteLength}`);
  assert.deepEqual(new Uint8Array(await parsed.arrayBuffer()), CONTENT.slice(0, 4));

  const suffix = await worker.fetch(mediaRequest("GET", { range: "bytes=-5" }), env, ctx);
  assert.equal(suffix.status, 206);
  assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), CONTENT.slice(-5));

  const invalid = await worker.fetch(mediaRequest("GET", { range: "bytes=999999-" }), env, ctx);
  assert.equal(invalid.status, 416);

  const head = await worker.fetch(mediaRequest("HEAD"), env, ctx);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("x-cache"), "HIT");
  assert.equal(head.headers.get("content-length"), String(CONTENT.byteLength));
  assert.equal(await head.text(), "");
  assert.equal(calls, 0);
});

test("cold Range bytes=0- returns 206 and caches; tiny probes stay passthrough", async () => {
  const { env, cache } = makeEnv();
  const ctx = makeCtx();
  const seenRanges = [];
  globalThis.fetch = async (_url, init = {}) => {
    seenRanges.push(init.headers?.range || "");
    return fullResponse();
  };
  const full = await worker.fetch(mediaRequest("GET", { range: "bytes=0-" }), env, ctx);
  assert.equal(full.status, 206);
  assert.equal(full.headers.get("x-cache"), "MISS");
  assert.equal(full.headers.get("content-range"), `bytes 0-${CONTENT.byteLength - 1}/${CONTENT.byteLength}`);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), CONTENT);
  await ctx.settle();
  assert.equal(cache.size, 1);
  assert.equal(seenRanges[0], "");

  const probeEnv = makeEnv();
  const probeCtx = makeCtx();
  seenRanges.length = 0;
  globalThis.fetch = async (_url, init = {}) => {
    seenRanges.push(init.headers?.range || "");
    return new Response(CONTENT.slice(0, 2), {
      status: 206,
      headers: {
        "content-type": "video/MP2T",
        "content-range": `bytes 0-1/${CONTENT.byteLength}`,
        "content-length": "2",
      },
    });
  };
  const probe = await worker.fetch(mediaRequest("GET", { range: "bytes=0-1" }), probeEnv.env, probeCtx);
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get("x-cache"), "BYPASS");
  assert.deepEqual(new Uint8Array(await probe.arrayBuffer()), CONTENT.slice(0, 2));
  assert.equal(seenRanges[0], "bytes=0-1");
  await probeCtx.settle();
  assert.equal(probeEnv.cache.size, 0);
});

test("large closed Range caches the full body and serves slices from cache", async () => {
  const { env, cache } = makeEnv();
  const ctx = makeCtx();
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return fullResponse(); };
  const first = await worker.fetch(mediaRequest("GET", { range: "bytes=0-5000" }), env, ctx);
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-range"), `bytes 0-5000/${CONTENT.byteLength}`);
  assert.deepEqual(new Uint8Array(await first.arrayBuffer()), CONTENT.slice(0, 5001));
  await ctx.settle();
  assert.equal(cache.size, 1);
  calls = 0;
  const second = await worker.fetch(mediaRequest("GET", { range: "bytes=5000-9000" }), env, ctx);
  assert.equal(second.status, 206);
  assert.equal(second.headers.get("x-cache"), "HIT");
  assert.deepEqual(new Uint8Array(await second.arrayBuffer()), CONTENT.slice(5000, 9001));
  assert.equal(calls, 0);
});

test("cold HEAD asks upstream with HEAD and does not cache", async () => {
  const { env, cache } = makeEnv();
  const ctx = makeCtx();
  let seenMethod = "";
  globalThis.fetch = async (_url, init = {}) => {
    seenMethod = init.method || "GET";
    return new Response(null, {
      status: 200,
      headers: { "content-type": "video/MP2T", "content-length": "12000", "accept-ranges": "bytes" },
    });
  };
  const res = await worker.fetch(mediaRequest("HEAD"), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "12000");
  assert.equal(res.headers.get("x-cache"), "MISS");
  assert.equal(await res.text(), "");
  assert.equal(seenMethod, "HEAD");
  assert.equal(cache.size, 0);
});

test("五个分区共享 4.8 GB 预算，分片跨域名和 Range 稳定复用", async () => {
  const shards = new Map();
  const SEGMENTS = {
    idFromName: (name) => name,
    get(name) {
      if (!shards.has(name)) shards.set(name, makeEnv());
      return shards.get(name).env.SEGMENTS.get();
    },
  };
  const env = { SEGMENTS };
  const ctx = makeCtx();
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return fullResponse(); };
  for (let i = 1; i <= 50; i += 1) {
    const url = MEDIA_URL.replace("seg-1-", `seg-${i}-`);
    const first = await worker.fetch(new Request(url), env, ctx);
    await first.arrayBuffer();
    await ctx.settle();
    const second = await worker.fetch(new Request(url.replace("cf-media.", "cf-media-v6."), {
      headers: { range: "bytes=42-99" },
    }), env, ctx);
    assert.equal(second.headers.get("x-cache"), "HIT");
    assert.deepEqual(new Uint8Array(await second.arrayBuffer()), CONTENT.slice(42, 100));
  }
  assert.equal(calls, 50);
  assert.equal(shards.size, 5);
  const res = await worker.fetch(new Request("https://cf-media.jiongka.dpdns.org/stats"), env, ctx);
  assert.deepEqual(await res.json(), {
    rows: 50, bytes: 50 * CONTENT.length, hit: 0, miss: 0, maxEntries: 3500, maxBytes: 4_800_000_000,
  });
});

test("测速只读共享缓存，三个入口共用同一份分片并跳过协议不匹配的请求", async () => {
  const { env, cache } = makeEnv();
  const ctx = makeCtx();
  let calls = 0;
  const body = new Uint8Array(256 * 1024).fill(47);
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(body, { headers: { "content-type": "video/mp2t" } });
  };
  const probe = (suffix, ip) => worker.fetch(new Request(
    MEDIA_URL.replace("cf-media.", `cf-media${suffix}.`) + "&probe=1",
    { headers: { range: "bytes=0-196607", "cf-connecting-ip": ip } },
  ), env, ctx);
  assert.equal((await probe("-v4", "192.0.2.1")).status, 204);
  assert.equal(calls, 0);
  await (await worker.fetch(mediaRequest(), env, ctx)).arrayBuffer();
  await ctx.settle();
  const skipped = await probe("-v4", "2001:db8::1");
  assert.equal(skipped.status, 204);
  assert.equal(skipped.headers.get("x-media-ip"), "6");
  assert.equal(skipped.body, null);
  for (const [suffix, ip, family] of [["", "2001:db8::1", "6"], ["-v4", "192.0.2.1", "4"], ["-v6", "2001:db8::2", "6"]]) {
    const res = await probe(suffix, ip);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("x-media-ip"), family);
    assert.equal(res.headers.get("x-cache"), "HIT");
    assert.equal(res.headers.get("content-range"), "bytes 0-196607/262144");
    assert.equal((await res.arrayBuffer()).byteLength, 192 * 1024);
  }
  assert.equal(cache.size, 1);
  assert.equal(calls, 1);
});

test("选择备用入口后，子清单、分片和密钥沿用该入口", async () => {
  const { env } = makeEnv();
  globalThis.fetch = async () => new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nchild.m3u8\nseg.ts\n');
  const url = MEDIA_URL.replace("cf-media.", "cf-media-v4.").replace("seg-1-v1-a1.ts", "master.m3u8");
  const response = await worker.fetch(new Request(url), env, makeCtx());
  const text = await response.text();
  for (const name of ["key", "child.m3u8", "seg.ts"]) {
    assert.ok(text.includes(`https://cf-media-v4.jiongka.dpdns.org/media?url=${encodeURIComponent(new URL(name, SEG).href)}&proxy=1`));
  }
});

test("speed 探测端点返回指定大小且无缓存的数据", async () => {
  const env = {};
  const ctx = makeCtx();
  const response = await worker.fetch(
    new Request("https://cf-media.jiongka.dpdns.org/speed?bytes=4096"),
    env,
    ctx,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "4096");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.arrayBuffer()).byteLength, 4096);

  const head = await worker.fetch(
    new Request("https://cf-media.jiongka.dpdns.org/speed?bytes=4096", { method: "HEAD" }),
    env,
    ctx,
  );
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "4096");
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const clamped = await worker.fetch(
    new Request("https://cf-media.jiongka.dpdns.org/speed?bytes=99999999", { method: "HEAD" }),
    env,
    ctx,
  );
  assert.equal(clamped.headers.get("content-length"), String(1024 * 1024));
});

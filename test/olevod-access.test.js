import assert from "node:assert/strict";
import test from "node:test";
import {
  filterSiteSearchSites,
  hasEnoughOlevodBandwidth,
  isOlevodAccessAllowed,
  isOlevodVideoUrl,
  measureOlevodAccess,
  resetOlevodAccessCache,
} from "../public/olevod-access.js";

test("欧乐带宽判断按字节与耗时计算并拒绝无效值", () => {
  assert.equal(hasEnoughOlevodBandwidth(384 * 1024, 1000, 280 * 1024), true);
  assert.equal(hasEnoughOlevodBandwidth(128 * 1024, 1000, 280 * 1024), false);
  assert.equal(hasEnoughOlevodBandwidth(0, 1000, 0), false);
  assert.equal(hasEnoughOlevodBandwidth(1000, 0, 0), false);
  assert.equal(hasEnoughOlevodBandwidth(NaN, 100, 0), false);
});

test("欧乐探测请求 /speed 并按实测速度决定是否可用", async () => {
  const calls = [];
  let clock = 1000;
  const visible = await measureOlevodAccess({
    bytes: 2048,
    minBytesPerSec: 1000,
    fetchFn: async (url, init) => {
      calls.push([url, init]);
      clock = 1200;
      return new Response(new Uint8Array(2048));
    },
    now: () => clock,
  });
  assert.equal(visible, true);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0][0]).origin, "https://cf-media.jiongka.dpdns.org");
  assert.equal(new URL(calls[0][0]).pathname, "/speed");
  assert.equal(new URL(calls[0][0]).searchParams.get("bytes"), "2048");
  assert.equal(calls[0][1].cache, "no-store");
  assert.equal(calls[0][1].credentials, "omit");

  const slow = await measureOlevodAccess({
    bytes: 2048,
    minBytesPerSec: 10_000,
    fetchFn: async () => new Response(new Uint8Array(2048)),
    now: () => 1000,
  });
  assert.equal(slow, false);

  const failed = await measureOlevodAccess({
    bytes: 2048,
    fetchFn: async () => new Response("", { status: 503 }),
  });
  assert.equal(failed, false);
  const thrown = await measureOlevodAccess({
    bytes: 2048,
    fetchFn: async () => { throw new Error("offline"); },
  });
  assert.equal(thrown, false);
  const short = await measureOlevodAccess({
    bytes: 2048,
    minBytesPerSec: 0,
    fetchFn: async () => new Response(new Uint8Array(100)),
  });
  assert.equal(short, false);
});

test("网络不满足时隐藏欧乐站点，其余站点保持顺序", () => {
  const sites = [
    { id: "youku", name: "优酷", items: [{ title: "A" }] },
    { id: "olevod", name: "欧乐影院", items: [{ title: "B" }] },
    { id: "qq", name: "腾讯视频", items: [{ title: "C" }] },
  ];
  assert.deepEqual(filterSiteSearchSites(sites, true), sites);
  assert.deepEqual(filterSiteSearchSites(sites, false).map((site) => site.id), ["youku", "qq"]);
  assert.deepEqual(filterSiteSearchSites(null, false), []);
  assert.deepEqual(filterSiteSearchSites([null, { id: "olevod" }], false), [null]);
});

test("欧乐访问探测结果按 TTL 缓存", async () => {
  resetOlevodAccessCache();
  let requests = 0;
  const fetchFn = async () => {
    requests += 1;
    return new Response(new Uint8Array(2048));
  };
  let clock = 0;
  const first = await isOlevodAccessAllowed({
    fetchFn, bytes: 2048, minBytesPerSec: 0, nowMs: 1000, ttlMs: 30_000,
    now: () => { clock += 1000; return clock; },
  });
  assert.equal(first, true);
  const cachedMiss = await isOlevodAccessAllowed({ fetchFn, bytes: 2048, minBytesPerSec: 1_000_000, nowMs: 2000, ttlMs: 30_000 });
  assert.equal(cachedMiss, true);
  assert.equal(requests, 1);
  resetOlevodAccessCache();
});

test("识别欧乐播放页地址，避免历史记录或直链绕过网络门槛", () => {
  assert.equal(isOlevodVideoUrl("https://www.olevod.com/player/vod/2-88683-13.html"), true);
  assert.equal(isOlevodVideoUrl("https://olevod.com/player/vod/2-88683-13.html"), true);
  assert.equal(isOlevodVideoUrl("https://m.olevod.com/player/vod/2-88683-13.html?x=1"), true);
  assert.equal(isOlevodVideoUrl("https://evil-olevod.com/player/vod/1-2-3.html"), false);
  assert.equal(isOlevodVideoUrl("https://www.olevod.com.evil.example/player/vod/2-88683-13.html"), false);
  assert.equal(isOlevodVideoUrl("https://v.qq.com/x/cover/a/b.html"), false);
  assert.equal(isOlevodVideoUrl(""), false);
  assert.equal(isOlevodVideoUrl(null), false);
});

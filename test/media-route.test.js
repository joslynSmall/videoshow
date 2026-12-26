import assert from "node:assert/strict";
import test from "node:test";
import { CF_MEDIA_BASE } from "../public/media-loader.js";
import {
  clearMediaPreference, createMediaRoute, preferredMediaBase, probeMediaRoutes, rankMediaRoutes,
} from "../public/media-route.js";

const snapshot = "https://video.example.test/api/snapshot?s=demo&l=L1";
const v4 = CF_MEDIA_BASE.replace("cf-media.", "cf-media-v4.");
const v6 = CF_MEDIA_BASE.replace("cf-media.", "cf-media-v6.");
const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3200000\nhttps://cloud.yuntongclouds.com/index.m3u8";
const playlist = "#EXTM3U\n#EXTINF:10,\nhttps://cloud.yuntongclouds.com/seg-1.ts";

function hit(family, headers = {}, body = new Uint8Array(196608).fill(0x47)) {
  return new Response(body, {
    status: 206,
    headers: {
      "content-range": "bytes 0-196607/3000000", "content-length": "196608",
      "content-type": "video/mp2t", "x-cache": "HIT", "x-media-ip": family, ...headers,
    },
  });
}

test("手机按分片速度选择入口，考虑倍速、20% 余量、同协议去重与轻微波动", () => {
  const current = { base: CF_MEDIA_BASE, family: "6", required: 400000, bytesPerSecond: 81000 };
  const ipv4 = { ...current, base: v4, family: "4", bytesPerSecond: 600000 };
  const ipv6 = { ...current, base: v6, bytesPerSecond: 490000 };
  const samples = [current, ipv4, ipv6];
  assert.equal(rankMediaRoutes(samples, CF_MEDIA_BASE, 1).alternative, ipv4);
  assert.equal(rankMediaRoutes(samples, CF_MEDIA_BASE, 1.5).preferred, undefined);
  current.bytesPerSecond = 510000;
  assert.equal(rankMediaRoutes(samples, CF_MEDIA_BASE, 1).preferred, current);
  ipv6.bytesPerSecond = 900000;
  assert.equal(rankMediaRoutes(samples, v4, 1).alternative, ipv6);
  assert.equal(rankMediaRoutes([current, ipv6], CF_MEDIA_BASE, 1).alternative, undefined);
});

test("三入口测速读取同一分片，只有通过校验的线路能被采用，失败后进入本站兜底", async () => {
  clearMediaPreference();
  const probes = [];
  async function fetchFn(input, options) {
    const url = new URL(input);
    if (url.href === snapshot) return new Response(master);
    if (!url.searchParams.has("probe")) return new Response(playlist);
    probes.push([url.hostname, url.searchParams.get("url"), options.headers.Range]);
    if (url.href.startsWith(v4)) return hit("4");
    if (url.href.startsWith(v6)) return hit("4");
    return new Response(null, { status: 204 });
  }
  let route;
  const decision = await new Promise((resolve) => {
    route = createMediaRoute(snapshot, { playbackRate: 1 }, resolve, fetchFn);
  });
  assert.equal(probes.length, 3);
  assert.deepEqual(probes.map(([host]) => host), [CF_MEDIA_BASE, v4, v6].map((url) => new URL(url).hostname));
  for (const [, url, range] of probes) {
    assert.equal(url, "https://cloud.yuntongclouds.com/seg-1.ts");
    assert.equal(range, "bytes=0-196607");
  }
  assert.equal(decision.results.length, 1);
  assert.equal(decision.preferred.required, 400000);
  assert.equal(preferredMediaBase(), v4);
  assert.equal(route.advance(), v4);
  assert.equal(route.advance(), null);
  assert.equal(preferredMediaBase(), CF_MEDIA_BASE);
});

test("首段尚未缓存时首帧后补测一次，后续播放和切集不再重复触发", async () => {
  clearMediaPreference();
  const video = Object.assign(new EventTarget(), { readyState: 0, playbackRate: 1 });
  let count = 0;
  const fetchFn = async (url) => {
    if (String(url) === snapshot) return new Response(playlist);
    count += 1;
    return new Response(null, { status: 204 });
  };
  const done = new Promise((resolve) => createMediaRoute(snapshot, video, resolve, fetchFn));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count, 3);
  video.readyState = 2;
  video.dispatchEvent(new Event("loadeddata"));
  assert.equal((await done).cold, true);
  video.dispatchEvent(new Event("loadeddata"));
  assert.equal(count, 6);
  video.readyState = 0;
  const cancelled = createMediaRoute(snapshot, video, () => assert.fail("旧视频已取消"), fetchFn);
  await new Promise((resolve) => setImmediate(resolve));
  cancelled.cancel();
  video.dispatchEvent(new Event("loadeddata"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count, 9);
});

test("错误页、截断响应、错误范围、冷缓存和 DNS 失败均不参与择优", async () => {
  for (const mock of [
    () => hit("4", { "content-type": "text/html" }),
    () => hit("4", {}, new Uint8Array(196608)),
    () => hit("4", {}, new Uint8Array(128)),
    () => hit("4", { "content-range": "bytes 1-196608/3000000" }),
    () => hit("4", { "x-cache": "MISS" }),
    () => { throw new TypeError("fetch failed"); },
  ]) {
    const result = await probeMediaRoutes(snapshot, CF_MEDIA_BASE, 1, new AbortController().signal,
      async (url) => String(url) === snapshot ? new Response(playlist) : mock());
    assert.deepEqual(result.results, []);
    assert.equal(result.alternative, undefined);
  }
});

test("切集取消未完成的测速，旧请求不能覆盖新一集的选择", async () => {
  const controller = new AbortController();
  let probes = 0;
  const pending = probeMediaRoutes(snapshot, CF_MEDIA_BASE, 1, controller.signal, async (input, { signal }) => {
    if (String(input) === snapshot) return new Response(playlist);
    probes += 1;
    if (probes === 3) queueMicrotask(() => controller.abort());
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  assert.equal(await pending, null);
  assert.equal(probes, 3);
});

test("非欧乐地址和按字节分段的清单只读取一次，跳过测速", async () => {
  for (const text of [playlist.replace("cloud.yuntongclouds.com", "other.test"), playlist + "\n#EXT-X-BYTERANGE:20"]) {
    let calls = 0;
    const result = await probeMediaRoutes(snapshot, CF_MEDIA_BASE, 1, new AbortController().signal, async () => {
      calls += 1;
      return new Response(text);
    });
    assert.equal(result, null);
    assert.equal(calls, 1);
  }
});

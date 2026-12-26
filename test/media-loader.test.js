import test from "node:test";
import assert from "node:assert/strict";
import {
  CF_MEDIA_BASE,
  cloudflareMediaUrl,
  createMediaLoaderClass,
  isOuleCdnHost,
  retryNativeRelay,
  shouldRetryWithHkRelay,
} from "../public/media-loader.js";

test("原生中转加载新清单后恢复播放位置和倍速，仅恢复一次", () => {
  const video = Object.assign(new EventTarget(), {
    currentTime: 125.5,
    playbackRate: 1.5,
    paused: false,
    load() { this.paused = true; this.currentTime = 0; this.playbackRate = 1; },
    play() { this.paused = false; },
  });
  const fallback = "https://video.example.test/api/snapshot?s=abc&l=L1&proxy=1";
  retryNativeRelay(video, fallback);
  assert.equal(video.src, fallback);
  assert.equal(video.paused, false);
  video.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(video.currentTime, 125.5);
  assert.equal(video.playbackRate, 1.5);
  video.currentTime = 160;
  video.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(video.currentTime, 160);
});

test("取消原生中转后，迟到的清单不能改动新视频的播放位置", () => {
  const video = Object.assign(new EventTarget(), {
    currentTime: 32, playbackRate: 1, paused: true,
    load() { this.currentTime = 0; },
    play() { assert.fail("暂停时不应自动播放"); },
  });
  const cancel = retryNativeRelay(video, "https://video.example.test/api/snapshot?proxy=1");
  cancel();
  video.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(video.currentTime, 0);
});

function makeHarness({ preferHk = false, mobileSegment } = {}) {
  const calls = [];
  const state = { preferHk, progress: 0, relayHosts: new Map(), ttl: 300000 };
  class FakeBaseLoader {
    constructor(config) {
      this.stats = { loading: {}, loaded: 0, total: 0 };
      this.loaderOptions = config;
      this.currentCall = null;
    }
    load(context, config, callbacks) {
      this.currentCall = { loader: this, url: context.url, context, config, callbacks };
      calls.push(this.currentCall);
    }
    abortInternal() {
      this.abortInternalCalled = true;
    }
    abort() {
      this.abortCalled = true;
      this.currentCall?.callbacks.onAbort?.({}, this.currentCall.context, null);
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const MediaLoader = createMediaLoaderClass({
    BaseLoader: FakeBaseLoader,
    locationOrigin: "https://video.example.test",
    directFirstByteMs: 12000,
    directLoadMs: 30000,
    proxyRelayHosts: state.relayHosts,
    proxyRelayTtlMs: state.ttl,
    adFilterEnabled: () => false,
    filterPlaylistResponse: (response) => response,
    getPreferHkRelay: () => state.preferHk,
    mobileSegment,
    getMediaBase: () => state.base,
    nextMediaBase: () => state.alternative,
    onProgress: () => {
      state.progress += 1;
    },
  });
  return { MediaLoader, calls, state };
}

function loadContext(url = "https://cloud.yuntongclouds.com/ts6/20261216/x/seg-1-v1-a1.ts") {
  return { url, headers: {}, responseType: "arraybuffer" };
}

function loaderConfig() {
  return {
    loadPolicy: {
      maxTimeToFirstByteMs: 20000,
      maxLoadTimeMs: 90000,
      timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
    },
    timeout: 90000,
    maxRetry: 0,
    retryDelay: 0,
    maxRetryDelay: 0,
    highWaterMark: 131072,
  };
}

function startMobileSegment({ seeking = false } = {}) {
  const results = [];
  const { calls, MediaLoader } = makeHarness({
    mobileSegment: (original) => ({
      seeking,
      primary: cloudflareMediaUrl(original),
      backup: () => "https://video.example.test/api/media?url=" + encodeURIComponent(original),
      onStart() {},
      onEnd() {},
      needsBackup: () => false,
      onResult: (result) => results.push(result.first ? "primary" : "backup"),
    }),
  });
  const loader = new MediaLoader({});
  const context = { ...loadContext(), frag: { duration: 10 } };
  loader.load(context, loaderConfig(), {
    onProgress: () => results.push("progress"),
    onSuccess: () => results.push("success"),
    onAbort: () => results.push("abort"),
    onError: () => results.push("error"),
    onTimeout: () => results.push("timeout"),
  });
  const complete = (index, valid = true) => {
    const call = calls[index];
    const data = new Uint8Array(188 * 5).fill(valid ? 0x47 : 0).buffer;
    call.callbacks.onSuccess({ code: 200, data }, call.loader.stats, call.context);
  };
  return { loader, calls, complete, results };
}

test("手机连续拖动只下载最后停留的分片，取消或销毁后不发迟到的请求", (t) => {
  const pending = new Map();
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    pending.set(fn, delay);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => pending.delete(id));
  const first = startMobileSegment({ seeking: true });
  first.loader.abort();
  const second = startMobileSegment({ seeking: true });
  second.loader.destroy();
  const last = startMobileSegment({ seeking: true });
  try {
    assert.equal(pending.size, 1);
    assert.equal(last.calls.length, 0);
    for (const [fn, delay] of pending) {
      assert.ok(delay > 0 && delay <= 350);
      fn();
    }
    assert.deepEqual(first.results, ["abort"]);
    assert.equal(first.calls.length + second.calls.length, 0);
    assert.equal(last.calls.length, 1);
    last.complete(0);
    assert.deepEqual(last.results, ["primary", "progress", "success"]);
  } finally {
    last.loader.destroy();
  }
});

test("手机主请求持续下载时不会另起备用请求抢带宽", (t) => {
  let tick;
  let now = 0;
  t.mock.method(globalThis, "setInterval", (fn) => { tick = fn; return 1; });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(performance, "now", () => now);
  const { loader, calls, complete, results } = startMobileSegment();
  now = 1000;
  calls[0].loader.stats.loaded = 300000;
  tick();
  now = 3000;
  calls[0].loader.stats.loaded = 600000;
  tick();
  loader.segment.startBackup();
  loader.segment.startBackup();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].loader.destroyed, undefined);
  complete(0);
  assert.deepEqual(results, ["primary", "progress", "success"]);
  loader.destroy();
});

test("手机分片持续下载仍使用首字节与整段限时配置", () => {
  const { loader, calls, complete, results } = startMobileSegment();
  for (const { config } of calls) {
    assert.equal(config.loadPolicy.maxTimeToFirstByteMs, 12000);
    assert.equal(config.loadPolicy.maxLoadTimeMs, 90000);
    assert.equal(config.loadPolicy.timeoutRetry.maxNumRetry, 0);
  }
  complete(0);
  assert.deepEqual(results, ["primary", "progress", "success"]);
  loader.destroy();
});

test("手机主请求停传后中止它并切换到备用线路", (t) => {
  let tick;
  let now = 0;
  t.mock.method(globalThis, "setInterval", (fn) => { tick = fn; return 1; });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(performance, "now", () => now);
  const { loader, calls, complete, results } = startMobileSegment();
  now = 3000;
  assert.equal(loader.segment.startBackup(), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].loader.destroyed, true);
  assert.notEqual(calls[0].context, calls[1].context);
  assert.equal(calls[1].config.loadPolicy.maxLoadTimeMs, 90000);
  now = 4000;
  calls[1].loader.stats.loaded = 700000;
  tick();
  assert.equal(loader.stats.loaded, 700000);
  complete(1);
  assert.deepEqual(results, ["backup", "progress", "success"]);
  assert.equal(calls[1].loader.destroyed, true);
});

test("手机分片错误页回退到备用线路，切集取消请求，双失败只上报一次", () => {
  const bad = startMobileSegment();
  bad.complete(0, false);
  assert.equal(bad.calls.length, 2);
  assert.equal(bad.calls[0].loader.destroyed, true);
  bad.complete(1);
  assert.deepEqual(bad.results, ["backup", "progress", "success"]);
  const cancelled = startMobileSegment();
  cancelled.loader.abort();
  cancelled.complete(0);
  assert.equal(cancelled.calls.length, 1);
  assert.equal(cancelled.calls[0].loader.destroyed, true);
  assert.deepEqual(cancelled.results, ["abort"]);
  const fail = startMobileSegment();
  fail.calls[0].callbacks.onTimeout();
  fail.calls[1].callbacks.onError();
  fail.calls[0].callbacks.onTimeout();
  assert.deepEqual(fail.results, ["error"]);
});

test("手机 hls.js 优先重试实测可用的缓存入口，迟到的响应不会再次交付", () => {
  const { MediaLoader, calls, state } = makeHarness();
  state.base = CF_MEDIA_BASE.replace("cf-media.", "cf-media-v6.");
  state.alternative = CF_MEDIA_BASE.replace("cf-media.", "cf-media-v4.");
  const loader = new MediaLoader({});
  const received = [];
  loader.load(loadContext(), loaderConfig(), { onSuccess: (data) => received.push(data) });
  assert.ok(calls[0].url.startsWith(state.base));
  calls[0].callbacks.onTimeout();
  assert.ok(calls[1].url.startsWith(state.alternative));
  calls[0].callbacks.onSuccess("迟到的分片");
  calls[0].callbacks.onError();
  calls[1].callbacks.onSuccess("备用分片");
  assert.deepEqual(received, ["备用分片"]);
  assert.equal(calls.length, 2);
});

test("两个缓存入口均超时才请求香港，取消下载后不再重试", () => {
  for (const abort of [true, false]) {
    const { MediaLoader, calls, state } = makeHarness();
    state.alternative = CF_MEDIA_BASE.replace("cf-media.", "cf-media-v4.");
    const loader = new MediaLoader({});
    let aborted = 0;
    loader.load(loadContext(), loaderConfig(), { onAbort: () => { aborted += 1; } });
    calls[0].callbacks.onTimeout();
    if (abort) loader.abort();
    calls[1].callbacks.onTimeout();
    assert.equal(aborted, abort ? 1 : 0);
    assert.equal(calls.length, abort ? 2 : 3);
    if (!abort) assert.equal(new URL(calls[2].url).pathname, "/api/media");
  }
});

test("欧乐 Worker HTTP Error 0 回退到 /api/media", () => {
  const { MediaLoader, calls, state } = makeHarness();
  const loader = new MediaLoader({});
  const raw = { onSuccess: () => {}, onError: () => {}, onAbort: () => {} };
  const original = "https://cloud.yuntongclouds.com/ts6/20261216/x/seg-1-v1-a1.ts";
  loader.load(loadContext(original), loaderConfig(), raw);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, cloudflareMediaUrl(original));
  assert.ok(calls[0].url.startsWith(CF_MEDIA_BASE + "?url="));

  let success = 0;
  let error = 0;
  raw.onSuccess = () => {
    success += 1;
  };
  raw.onError = () => {
    error += 1;
  };
  // Simulate hls.js FetchLoader reporting HTTP Error 0 (network failure / empty message).
  calls[0].callbacks.onError({ code: 0, text: "" }, calls[0].context, null, {});

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://video.example.test/api/media?url=" + encodeURIComponent(original));
  assert.equal(state.relayHosts.size, 0, "欧乐回退不应写入 5 分钟粘滞");

  calls[1].callbacks.onSuccess({ code: 200, data: new ArrayBuffer(1) }, {}, calls[1].context, null);
  assert.equal(success, 1);
  assert.equal(error, 0);
  assert.equal(state.progress, 1);
});

test("欧乐 Worker 超时同样回退到 /api/media", () => {
  const { MediaLoader, calls } = makeHarness();
  const loader = new MediaLoader({});
  loader.load(loadContext(), loaderConfig(), { onSuccess: () => {}, onError: () => {}, onTimeout: () => {}, onAbort: () => {} });
  calls[0].callbacks.onTimeout({}, calls[0].context, null);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.startsWith("https://video.example.test/api/media?url="));
});

test("Worker 成功时不回退并保留进度计数", () => {
  const { MediaLoader, calls, state } = makeHarness();
  const loader = new MediaLoader({});
  let success = 0;
  const raw = { onSuccess: () => { success += 1; }, onError: () => {}, onAbort: () => {} };
  loader.load(loadContext(), loaderConfig(), raw);
  calls[0].callbacks.onSuccess({ code: 200, data: new ArrayBuffer(1) }, {}, calls[0].context, null);
  assert.equal(calls.length, 1);
  assert.equal(success, 1);
  assert.equal(state.progress, 1);
});

test("回退请求也失败时只上报一次 hls 错误", () => {
  const { MediaLoader, calls } = makeHarness();
  const loader = new MediaLoader({});
  let error = 0;
  const raw = { onSuccess: () => {}, onError: () => { error += 1; }, onAbort: () => {} };
  loader.load(loadContext(), loaderConfig(), raw);
  calls[0].callbacks.onError({ code: 0, text: "" }, calls[0].context, null, {});
  assert.equal(calls.length, 2);
  calls[1].callbacks.onError({ code: 0, text: "" }, calls[1].context, null, {});
  assert.equal(calls.length, 2);
  assert.equal(error, 1);
});

test("欧乐 abort 回调会转发给 hls.js", () => {
  const { MediaLoader, calls } = makeHarness();
  const loader = new MediaLoader({});
  let aborted = 0;
  const raw = { onSuccess: () => {}, onError: () => {}, onAbort: () => { aborted += 1; } };
  loader.load(loadContext(), loaderConfig(), raw);
  loader.abort();
  assert.equal(calls[0].loader.abortCalled, true);
  assert.equal(aborted, 1);
});

test("强制 HK 中转标记生效时欧乐直接走 /api/media", () => {
  const { MediaLoader, calls } = makeHarness({ preferHk: true });
  const loader = new MediaLoader({});
  const original = "https://cloud.yuntongclouds.com/ts6/20261216/x/seg-1-v1-a1.ts";
  loader.load(loadContext(original), loaderConfig(), { onSuccess: () => {}, onError: () => {}, onAbort: () => {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://video.example.test/api/media?url=" + encodeURIComponent(original));
});

test("仅欧乐 fatal networkError 触发一次 HK 重试", () => {
  const detail = { fatal: true, type: "networkError", details: "fragLoadError", error: { message: "HTTP Error 0 " } };
  assert.equal(shouldRetryWithHkRelay(detail, "olevod", false), true);
  assert.equal(shouldRetryWithHkRelay(detail, "olevod", true), false);
  assert.equal(shouldRetryWithHkRelay(detail, "qilin", false), false);
  assert.equal(shouldRetryWithHkRelay({ ...detail, fatal: false }, "olevod", false), false);
  assert.equal(shouldRetryWithHkRelay({ ...detail, type: "mediaError" }, "olevod", false), false);
});

test("欧乐 CDN 域名识别", () => {
  assert.equal(isOuleCdnHost("cloud.yuntongclouds.com"), true);
  assert.equal(isOuleCdnHost("dubo.oulehdtv.tv"), true);
  assert.equal(isOuleCdnHost("cdn.oulehdtv.com"), true);
  assert.equal(isOuleCdnHost("evil-yuntongclouds.com"), false);
  assert.equal(isOuleCdnHost("example.com"), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  CF_MEDIA_BASE,
  cloudflareMediaUrl,
  createMediaLoaderClass,
  isOuleCdnHost,
  shouldRetryWithHkRelay,
} from "../public/media-loader.js";

function makeHarness({ preferHk = false } = {}) {
  const calls = [];
  const state = { preferHk, progress: 0, relayHosts: new Map(), ttl: 300000 };
  class FakeBaseLoader {
    constructor(config) {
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

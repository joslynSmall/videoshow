// 欧乐 CDN 经 Cloudflare Worker + Durable Object 中转；失败时回退到本站 /api/media。
export const CF_MEDIA_BASE = "https://cf-media.jiongka.dpdns.org/media";
export const OULE_CDN_HOST = /(^|\.)(oulehdtv\.tv|oulehdtv\.com|yuntongclouds\.com)$/i;

export function isOuleCdnHost(host) {
  return OULE_CDN_HOST.test(String(host || ""));
}

export function cloudflareMediaUrl(original, base = CF_MEDIA_BASE) {
  return `${base}?url=${encodeURIComponent(original)}`;
}

// 原生 HLS 由浏览器自行下载分片，换中转时需要重新加载清单并恢复播放位置。
export function retryNativeRelay(video, fallback, onBlocked, position = video.currentTime) {
  const rate = video.playbackRate;
  const resume = !video.paused || Boolean(video.error && video.autoplay);
  const restore = () => {
    if (video.src !== fallback) return;
    if (position > 0) video.currentTime = position;
    video.playbackRate = rate;
  };
  const cancel = () => video.removeEventListener("loadedmetadata", restore);
  video.addEventListener("loadedmetadata", restore, { once: true });
  try {
    video.src = fallback;
    video.load();
    if (resume) {
      video.play()?.catch((err) => {
        if (err.name === "NotAllowedError" && video.src === fallback) onBlocked();
      });
    }
  } catch (err) {
    cancel();
    throw err;
  }
  return cancel;
}

// 只有欧乐线路、且是本次播放实例第一次遇到 fatal 网络错误时，才强制改走本站中转重试一次。
export function shouldRetryWithHkRelay(detail, provider, alreadyRetried) {
  if (alreadyRetried) return false;
  if (provider !== "olevod") return false;
  if (!detail?.fatal) return false;
  return detail?.type === "networkError";
}

// 只用于完整、未加密的 TS。两个加载器使用各自的请求上下文，胜出前不向解码器交付数据。
function loadMobileSegment(owner, BaseLoader, context, config, callbacks, options) {
  const { primary, backup, needsBackup, onResult } = options;
  const started = performance.now();
  const pending = new Map();
  // 移动网络下主备同时下载只是在同一条链路上互相抢带宽，慢速但仍在下载的主请求
  // 应继续跑完；只有真正停止收数据时才中止主请求并改用备用线路。
  const idleMs = Math.min(Number(config.loadPolicy?.maxTimeToFirstByteMs) || 12000, 5000);
  const switchIdleMs = 2000;
  let seekTimer;
  let timer;
  let finished = false;
  let backupAfterMs = null;

  function stop() {
    if (finished) return;
    finished = true;
    clearTimeout(seekTimer);
    clearInterval(timer);
    options.onEnd(owner.segment);
    for (const loader of pending.keys()) loader.destroy();
    pending.clear();
  }

  function start(url, first) {
    const loader = new BaseLoader(owner.loaderOptions);
    const request = { ...context, url };
    function failed(method, args) {
      if (finished || !pending.delete(loader)) return;
      loader.destroy();
      if (backupAfterMs === null) return startBackup();
      if (pending.size) return;
      stop();
      callbacks[method]?.(...args);
    }
    // 每条线路独立检查停传。收到响应头后，仍可能长时间没有正文。
    const entry = {
      loaded: 0,
      lastProgress: performance.now(),
      check(now) {
        const stats = loader.stats;
        if (stats.loaded > entry.loaded) {
          entry.loaded = stats.loaded;
          entry.lastProgress = now;
          options.onDownload?.();
        } else if (idleMs > 0 && now - entry.lastProgress >= idleMs) {
          failed("onTimeout", [stats, request, null]);
          return;
        }
        if (entry.loaded > owner.stats.loaded) {
          owner.stats.loaded = entry.loaded;
          owner.stats.total = stats.total;
        }
      },
    };
    pending.set(loader, entry);
    loader.load(request, { ...config }, {
      onSuccess(response, stats, ctx, network) {
        if (finished || !pending.has(loader)) return;
        const bytes = new Uint8Array(response.data);
        const contentLength = Number(network?.getResponseHeader?.("content-length"));
        const sync = bytes.subarray(0, 188).some((value, index) =>
          value === 0x47 && bytes[index + 188] === 0x47 && bytes[index + 376] === 0x47);
        if (!sync || (contentLength > 0 && bytes.length !== contentLength)) {
          failed("onError", [{ code: response.code, text: "分片内容无效" }, ctx, network, stats]);
          return;
        }
        pending.delete(loader);
        stop();
        const elapsedMs = Math.round(performance.now() - started);
        Object.assign(owner.stats, stats);
        owner.stats.loading.start = started;
        context.url = url;
        onResult({ url, first, elapsedMs, bytes: bytes.length, backupStarted: backupAfterMs !== null, backupAfterMs });
        try {
          callbacks.onProgress?.(owner.stats, context, response.data, network);
          if (!owner.cancelled) callbacks.onSuccess?.(response, owner.stats, context, network);
        } finally {
          loader.destroy();
        }
      },
      onError: (...args) => failed("onError", args),
      onTimeout: (...args) => failed("onTimeout", args),
    });
    return loader;
  }

  function startBackup() {
    if (finished || backupAfterMs !== null || seekTimer !== undefined) return false;
    const now = performance.now();
    if (pending.size) {
      for (const [loader, entry] of pending) {
        const current = Number(loader.stats?.loaded) || 0;
        if (current > entry.loaded) {
          entry.loaded = current;
          entry.lastProgress = now;
        }
      }
      const progressing = [...pending.values()].some((entry) =>
        entry.loaded > 0 && now - entry.lastProgress < switchIdleMs);
      if (progressing || now - started < switchIdleMs) return false;
      for (const loader of [...pending.keys()]) {
        pending.delete(loader);
        loader.destroy();
      }
    }
    backupAfterMs = Math.round(now - started);
    start(backup(), false);
    return true;
  }

  function startPrimary() {
    if (finished) return;
    seekTimer = undefined;
    const requestStart = performance.now();
    const main = start(primary, true);
    if (finished) return;
    timer = setInterval(() => {
      const now = performance.now();
      for (const entry of [...pending.values()]) entry.check(now);
      if (!finished && backupAfterMs === null && needsBackup(main.stats, context.frag.duration, now - requestStart)) {
        startBackup();
      }
    }, 500);
  }

  owner.segment = {
    stop,
    startBackup,
    abort() {
      if (finished) return;
      stop();
      owner.stats.aborted = true;
      callbacks.onAbort?.(owner.stats, context, null);
    },
  };
  owner.context = context;
  options.onStart(owner.segment);
  owner.stats.loading.start = started;
  // 快速拖动时 hls.js 会取消沿途的加载器，短暂等待让这些请求在发出前被取消。
  if (options.seeking) seekTimer = setTimeout(startPrimary, 250);
  else startPrimary();
}

export function createMediaLoaderClass({
  BaseLoader,
  locationOrigin,
  directFirstByteMs,
  directLoadMs,
  proxyRelayHosts,
  proxyRelayTtlMs,
  adFilterEnabled,
  filterPlaylistResponse,
  getPreferHkRelay,
  getMediaBase,
  nextMediaBase,
  mobileSegment,
  onProgress,
}) {
  return class MediaLoader extends BaseLoader {
    constructor(config) {
      super(config);
      this.loaderOptions = config;
      this.fallback = null;
    }

    load(context, config, rawCallbacks) {
      const original = context?.url;
      const progress = () => onProgress?.();
      const tracked = {
        ...rawCallbacks,
        onProgress: (...args) => {
          progress();
          rawCallbacks.onProgress?.(...args);
        },
        onSuccess: (...args) => {
          progress();
          rawCallbacks.onSuccess?.(...args);
        },
      };
      // 播放列表在交给 hls.js 之前先去掉拼接广告；分片响应不是文本，原样放行。
      const callbacks = adFilterEnabled()
        ? {
            ...tracked,
            onSuccess: (response, ...rest) =>
              tracked.onSuccess?.(filterPlaylistResponse(response, original), ...rest),
          }
        : tracked;
      let crossOrigin = false;
      let originalHost = "";
      try {
        if (typeof original === "string" && /^https?:\/\//i.test(original)) {
          const parsed = new URL(original);
          crossOrigin = parsed.origin !== locationOrigin;
          originalHost = parsed.host;
        }
      } catch {
        crossOrigin = false;
      }
      if (!crossOrigin) {
        super.load(context, config, callbacks);
        return;
      }

      let settled = false;
      const useProxy = (sticky = true) => {
        if (settled) return;
        settled = true;
        try {
          this.abortInternal();
        } catch {
          // 直连已经结束时忽略。
        }
        context.url = `${locationOrigin}/api/media?url=${encodeURIComponent(original)}`;
        const next = new BaseLoader(this.loaderOptions);
        this.fallback = next;
        next.load(context, config, {
          ...callbacks,
          onSuccess: (...args) => {
            if (sticky && originalHost) proxyRelayHosts.set(originalHost, Date.now() + proxyRelayTtlMs);
            callbacks.onSuccess?.(...args);
          },
        });
      };
      const policy = config?.loadPolicy;
      const directConfig = policy
        ? {
            ...config,
            timeout: directFirstByteMs,
            loadPolicy: {
              ...policy,
              maxTimeToFirstByteMs: directFirstByteMs,
              maxLoadTimeMs: directLoadMs,
              timeoutRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
            },
          }
        : config;
      const onAbort = (...args) => callbacks.onAbort?.(...args);

      // 欧乐 CDN：优先走 Cloudflare Worker + DO 缓存；Worker 失败时回退本站 /api/media，但不做 5 分钟粘滞。
      if (/^https?:\/\//i.test(original || "") && isOuleCdnHost(originalHost)) {
        if (mobileSegment && context.frag?.duration > 0 && !context.part && !context.rangeEnd &&
            !context.frag.encrypted && context.responseType === "arraybuffer" && /\.ts(?:[?#]|$)/i.test(original)) {
          // 首字节沿用快速失败策略，整段使用播放器的分片预算，避免慢速下载每 30 秒从头重来。
          const segmentConfig = policy ? {
            ...directConfig,
            loadPolicy: { ...directConfig.loadPolicy, maxLoadTimeMs: policy.maxLoadTimeMs },
          } : config;
          loadMobileSegment(this, BaseLoader, context, segmentConfig, callbacks, {
            ...mobileSegment(original, context.frag), onDownload: progress,
          });
          return;
        }
        if (getPreferHkRelay?.()) {
          context.url = `${locationOrigin}/api/media?url=${encodeURIComponent(original)}`;
          super.load(context, config, callbacks);
          return;
        }
        const initial = getMediaBase?.() || CF_MEDIA_BASE;
        const workerCallbacks = (loader) => {
          // 旧请求超时后可能仍有回调，只有当前请求可以继续切换或交付分片。
          const active = () => !settled && !this.cancelled && loader === (this.fallback || this);
          const retry = () => {
            if (!active()) return;
            const nextBase = loader === this && nextMediaBase?.(initial);
            if (!nextBase) {
              if (loader !== this) loader.destroy();
              useProxy(false);
              return;
            }
            const next = new BaseLoader(this.loaderOptions);
            this.fallback = next;
            this.abortInternal();
            context.url = cloudflareMediaUrl(original, nextBase);
            next.load(context, directConfig, workerCallbacks(next));
          };
          return {
            onSuccess: (...args) => {
              if (!active()) return;
              settled = true;
              callbacks.onSuccess?.(...args);
            },
            onProgress: (...args) => { if (active()) callbacks.onProgress?.(...args); },
            onError: retry,
            onTimeout: retry,
            onAbort,
          };
        };
        context.url = cloudflareMediaUrl(original, initial);
        super.load(context, directConfig, workerCallbacks(this));
        return;
      }

      const relayUntil = originalHost ? proxyRelayHosts.get(originalHost) || 0 : 0;
      if (relayUntil > Date.now()) {
        context.url = `${locationOrigin}/api/media?url=${encodeURIComponent(original)}`;
        super.load(context, config, callbacks);
        return;
      }
      if (relayUntil) proxyRelayHosts.delete(originalHost);

      // 浏览器到源站通常是通的。先直连，超时或失败再交给本站中转。
      super.load(context, directConfig, {
        onSuccess: (...args) => {
          settled = true;
          callbacks.onSuccess?.(...args);
        },
        onProgress: (...args) => callbacks.onProgress?.(...args),
        onError: () => useProxy(),
        onTimeout: () => useProxy(),
        onAbort,
      });
    }

    abort() {
      this.cancelled = true;
      if (this.segment) return this.segment.abort();
      if (this.fallback) this.fallback.abort();
      else super.abort();
    }

    destroy() {
      this.cancelled = true;
      this.segment?.stop();
      this.fallback?.destroy();
      super.destroy();
    }
  };
}

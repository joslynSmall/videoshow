// 欧乐 CDN 经 Cloudflare Worker + Durable Object 中转；失败时回退到本站 /api/media。
export const CF_MEDIA_BASE = "https://cf-media.jiongka.dpdns.org/media";
export const OULE_CDN_HOST = /(^|\.)(oulehdtv\.tv|oulehdtv\.com|yuntongclouds\.com)$/i;

export function isOuleCdnHost(host) {
  return OULE_CDN_HOST.test(String(host || ""));
}

export function cloudflareMediaUrl(original) {
  return `${CF_MEDIA_BASE}?url=${encodeURIComponent(original)}`;
}

// 只有欧乐线路、且是本次播放实例第一次遇到 fatal 网络错误时，才强制改走本站中转重试一次。
export function shouldRetryWithHkRelay(detail, provider, alreadyRetried) {
  if (alreadyRetried) return false;
  if (provider !== "olevod") return false;
  if (!detail?.fatal) return false;
  return detail?.type === "networkError";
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
        if (getPreferHkRelay?.()) {
          context.url = `${locationOrigin}/api/media?url=${encodeURIComponent(original)}`;
          super.load(context, config, callbacks);
          return;
        }
        context.url = cloudflareMediaUrl(original);
        super.load(context, directConfig, {
          onSuccess: (...args) => {
            settled = true;
            callbacks.onSuccess?.(...args);
          },
          onProgress: (...args) => callbacks.onProgress?.(...args),
          onError: () => useProxy(false),
          onTimeout: () => useProxy(false),
          onAbort,
        });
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
      this.fallback?.abort();
      super.abort();
    }

    destroy() {
      this.fallback?.destroy();
      super.destroy();
    }
  };
}

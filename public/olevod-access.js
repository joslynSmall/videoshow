import { CF_MEDIA_BASE } from "./media-loader.js";

export const OLEVOD_MIN_BYTES_PER_SEC = 280 * 1024;
export const OLEVOD_PROBE_BYTES = 384 * 1024;
export const OLEVOD_PROBE_TTL_MS = 30_000;

let cached = null;

export function resetOlevodAccessCache() {
  cached = null;
}

export function hasEnoughOlevodBandwidth(bytes, elapsedMs, minBytesPerSec = OLEVOD_MIN_BYTES_PER_SEC) {
  if (!Number.isFinite(bytes) || bytes <= 0) return false;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return false;
  return (bytes * 1000) / elapsedMs >= minBytesPerSec;
}

export function filterSiteSearchSites(sites, olevodAvailable) {
  const list = Array.isArray(sites) ? sites : [];
  if (olevodAvailable) return list;
  return list.filter((site) => site?.id !== "olevod");
}

export function isOlevodVideoUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const host = new URL(rawUrl, "https://www.olevod.com").hostname.toLowerCase();
    return host === "olevod.com" || host.endsWith(".olevod.com");
  } catch {
    return false;
  }
}

export async function measureOlevodAccess({
  fetchFn = (...args) => fetch(...args),
  base = CF_MEDIA_BASE,
  bytes = OLEVOD_PROBE_BYTES,
  timeoutMs = 3000,
  minBytesPerSec = OLEVOD_MIN_BYTES_PER_SEC,
  now = () => performance.now(),
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = now();
  try {
    const url = new URL(base);
    url.pathname = "/speed";
    url.search = `?bytes=${bytes}`;
    const response = await fetchFn(url.toString(), {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response?.ok) return false;
    const body = await response.arrayBuffer();
    if (body.byteLength < bytes) return false;
    return hasEnoughOlevodBandwidth(body.byteLength, now() - started, minBytesPerSec);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 搜索结果渲染前复用短时缓存，避免每次搜索都重复探测。
export async function isOlevodAccessAllowed(options = {}) {
  const ttlMs = options.ttlMs ?? OLEVOD_PROBE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  if (cached && nowMs < cached.until) return cached.allowed;
  const allowed = await measureOlevodAccess(options);
  cached = { allowed, until: nowMs + ttlMs };
  return allowed;
}

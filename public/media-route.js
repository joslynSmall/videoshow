import { CF_MEDIA_BASE, cloudflareMediaUrl, isOuleCdnHost } from "./media-loader.js";

// 固定 HTTPS 入口由同一 Worker 提供，浏览器只向这些入口发送分片地址。
const routes = [
  { base: CF_MEDIA_BASE, family: "" },
  { base: "https://cf-media-v4.jiongka.dpdns.org/media", family: "4" },
  { base: "https://cf-media-v6.jiongka.dpdns.org/media", family: "6" },
];
const SAMPLE_BYTES = 192 * 1024;
const ROUTE_TTL_MS = 5 * 60_000;
let preferred = null;

export function preferredMediaBase() {
  return preferred && Date.now() < preferred.until ? preferred.base : CF_MEDIA_BASE;
}

export function clearMediaPreference() {
  preferred = null;
}

// 仅解析已校验的欧乐快照。子清单由 Worker 返回绝对地址，最多再读两层。
async function findSample(snapshot, current, signal, fetchFn) {
  let url = new URL(snapshot);
  if (url.pathname !== "/api/snapshot") return null;
  let bandwidth = 0;
  for (let depth = 0; depth < 3; depth += 1) {
    const response = await fetchFn(url, { signal, redirect: "error" });
    if (!response.ok) return null;
    const text = (await response.text()).trim();
    if (!text.startsWith("#EXTM3U") || /#EXT-X-(BYTERANGE|KEY|MAP)\b/i.test(text)) return null;
    const lines = text.split(/\r?\n/).map((line) => line.trim());
    const index = lines.findIndex((line) => line && !line.startsWith("#"));
    if (index < 1) return null;
    const target = new URL(lines[index]);
    if (target.protocol !== "https:" || !isOuleCdnHost(target.host) || target.username || target.password) return null;
    if (/\.m3u8$/i.test(target.pathname)) {
      bandwidth = Number(lines[index - 1].match(/(?:[:,])BANDWIDTH=(\d+)/i)?.[1]) || bandwidth;
      url = cloudflareMediaUrl(target.href, current);
      continue;
    }
    const duration = Number.parseFloat(text.match(/#EXTINF:([\d.]+)/)?.[1]);
    if (duration > 0 && Number.isFinite(duration)) return { url: target.href, duration, bandwidth };
    return null;
  }
  return null;
}

async function measure(route, sample, signal, fetchFn) {
  const started = performance.now();
  const response = await fetchFn(cloudflareMediaUrl(sample.url, route.base) + "&probe=1", {
    signal, redirect: "error", credentials: "omit",
    headers: { Range: `bytes=0-${SAMPLE_BYTES - 1}` },
  });
  const family = response.headers.get("x-media-ip");
  if (response.status === 204) return family ? null : { cold: true };
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") || "");
  const total = Number(range?.[2]);
  if (response.status !== 206 || response.headers.get("x-cache") !== "HIT" ||
      !["4", "6"].includes(family) || (route.family && family !== route.family) ||
      Number(range?.[1]) !== SAMPLE_BYTES - 1 || !(total >= SAMPLE_BYTES) ||
      Number(response.headers.get("content-length")) !== SAMPLE_BYTES ||
      !/^video\/mp2t\b/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    return null;
  }
  const body = new Uint8Array(await response.arrayBuffer());
  if (body.byteLength !== SAMPLE_BYTES) return null;
  if (body[0] !== 0x47 || body[188] !== 0x47 || body[376] !== 0x47) return null;
  const elapsed = Math.max(1, performance.now() - started);
  const bytesPerSecond = SAMPLE_BYTES * 1000 / elapsed;
  const required = Math.max(total / sample.duration, sample.bandwidth / 8);
  return { base: route.base, family, bytesPerSecond, required };
}

// 同一手机、同一分片的下载速度才可比较。主线路健康时避免仅因微小差异而切换。
export function rankMediaRoutes(results, current, rate) {
  const usable = results.filter((r) => r.bytesPerSecond >= r.required * rate * 1.2);
  usable.sort((a, b) => b.bytesPerSecond - a.bytesPerSecond);
  const active = usable.find((r) => r.base === current);
  const family = results.find((r) => r.base === current)?.family || routes.find((r) => r.base === current)?.family;
  const alternative = usable.find((r) => r.base !== current && r.family !== family);
  const preferred = active && (!alternative || alternative.bytesPerSecond < active.bytesPerSecond * 1.25)
    ? active : alternative;
  return { preferred, alternative, active };
}

export async function probeMediaRoutes(snapshot, current, rate, signal, fetchFn = fetch) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal.aborted) return null;
  signal.addEventListener("abort", cancel, { once: true });
  let deadline = setTimeout(cancel, 6000);
  try {
    const sample = await findSample(snapshot, current, controller.signal, fetchFn);
    if (!sample || controller.signal.aborted) return null;
    // 子清单可能耗掉数秒，分片测速单独计时。整个过程与播放并行。
    clearTimeout(deadline);
    deadline = setTimeout(cancel, 6000);
    const settled = await Promise.allSettled(routes.map((route) =>
      measure(route, sample, controller.signal, fetchFn)));
    if (signal.aborted) return null;
    const cold = settled.some((r) => r.status === "fulfilled" && r.value?.cold);
    const results = settled.flatMap((r) => r.status === "fulfilled" && r.value && !r.value.cold ? [r.value] : []);
    const ranked = rankMediaRoutes(results, current, rate);
    const timedOut = controller.signal.aborted;
    return { ...ranked, results, cold, timedOut };
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", cancel);
  }
}

// 一次播放只尝试一个测速通过的备用入口，随后交给本站中转。
export function createMediaRoute(snapshot, video, onMeasured, fetchFn = fetch) {
  const controller = new AbortController();
  const initial = preferredMediaBase();
  const route = {
    base: initial,
    alternative: null,
    cancel() {
      controller.abort();
      route.alternative = null;
    },
    advance() {
      route.base = route.alternative;
      route.cancel();
      preferred = route.base ? { base: route.base, until: Date.now() + ROUTE_TTL_MS } : null;
      return route.base;
    },
  };
  async function measureRoutes(retryCold) {
    const rate = video.playbackRate || 1;
    const decision = await probeMediaRoutes(snapshot, initial, rate, controller.signal, fetchFn);
    if (controller.signal.aborted || !decision) return;
    // 首次观看可能先查缓存、后写入。首帧到达后只补测一次，切集时一起取消。
    if (retryCold && decision.cold && !decision.results.length) {
      if (video.readyState >= 2) return measureRoutes(false);
      video.addEventListener("loadeddata", () => measureRoutes(false), { once: true, signal: controller.signal });
      return;
    }
    route.alternative = decision.alternative?.base || null;
    preferred = decision.preferred ? { base: decision.preferred.base, until: Date.now() + ROUTE_TTL_MS } : null;
    onMeasured(decision);
  }
  void measureRoutes(true);
  return route;
}

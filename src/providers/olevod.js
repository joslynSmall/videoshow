import { createHash } from "node:crypto";
import { config } from "../config.js";
import { normalizeColor } from "../danmaku.js";
import { AppError } from "../errors.js";
import { fetchJson } from "../http.js";

const PAGE_PATH = /^\/player\/vod\/\d+-(\d+)-(\d+)\.html\/?$/;
export const OLEVOD_SITE_ORIGIN = "https://www.olevod.com";
export const OLEVOD_STATIC_ORIGIN = "https://static.olelive.com";
export const OLEVOD_SEARCH_LIMIT = 12;
const OLEVOD_REFERER = `${OLEVOD_SITE_ORIGIN}/`;
const OLEVOD_ORIGIN = OLEVOD_SITE_ORIGIN;

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function olevodCoverUrl(item) {
  const raw = typeof item?.picThumb === "string" && item.picThumb.trim()
    ? item.picThumb.trim()
    : (typeof item?.pic === "string" ? item.pic.trim() : "");
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${OLEVOD_STATIC_ORIGIN}/${raw.replace(/^\/+/, "")}`;
}

function isOlevodHost(hostname) {
  const host = hostname.toLowerCase();
  return host === "olevod.com" || host.endsWith(".olevod.com");
}

// 仅识别形如 /player/vod/2-88282-1.html 的播放页：第 2 段是站点视频 id，第 3 段是集号。
export function parseOlevodPageUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isOlevodHost(parsed.hostname)) return null;
  const match = PAGE_PATH.exec(parsed.pathname);
  if (!match) return null;
  const id = match[1];
  const episode = Number(match[2]);
  if (!id || !Number.isSafeInteger(episode) || episode < 1) return null;
  return { id, episode };
}

export function isOlevodPageUrl(rawUrl) {
  return parseOlevodPageUrl(rawUrl) !== null;
}

// 站点 axios 拦截器给每个请求加 _vv：秒级时间戳的 MD5，按固定位置插入由时间戳字符二进制位
// 重排得到的 4 组 3 位十六进制片段（与站点 tv-pc-main bundle 中的 fe() 等价）。
export function olevodSignature(unixSeconds) {
  const text = String(unixSeconds);
  const bitGroups = ["", "", "", ""];
  for (const ch of text) {
    const binary = ch.charCodeAt(0).toString(2);
    bitGroups[0] += binary.slice(2, 3);
    bitGroups[1] += binary.slice(3, 4);
    bitGroups[2] += binary.slice(4, 5);
    bitGroups[3] += binary.slice(5);
  }
  const parts = bitGroups.map((bits) =>
    parseInt(bits, 2).toString(16).padStart(3, "0"),
  );
  const hash = createHash("md5").update(text).digest("hex");
  return (
    hash.slice(0, 3) +
    parts[0] +
    hash.slice(6, 11) +
    parts[1] +
    hash.slice(14, 19) +
    parts[2] +
    hash.slice(22, 27) +
    parts[3] +
    hash.slice(30)
  );
}

export function buildOlevodDetailUrl(id, unixSeconds, apiBase = config.olevodApiBase) {
  return `${apiBase}/v1/pub/vod/detail/${encodeURIComponent(String(id))}/true?_vv=${olevodSignature(unixSeconds)}`;
}

export function buildOlevodPlayerUrl(typeId1, id, episode) {
  const type = positiveInt(typeId1);
  const vod = positiveInt(id);
  const index = positiveInt(episode);
  if (!type || !vod || !index) return "";
  return `${OLEVOD_SITE_ORIGIN}/player/vod/${type}-${vod}-${index}.html`;
}

export function buildOlevodSearchUrl(keyword, unixSeconds, apiBase = config.olevodApiBase) {
  const kw = typeof keyword === "string" ? keyword.trim() : "";
  if (!kw) return "";
  return `${apiBase}/v1/pub/index/search/${encodeURIComponent(kw)}/vod/0/1/${OLEVOD_SEARCH_LIMIT}?_vv=${olevodSignature(unixSeconds)}`;
}

export function mapOlevodSearch(payload) {
  if (!payload || typeof payload !== "object" || payload.code !== 0) return [];
  const groups = payload?.data?.data;
  if (!Array.isArray(groups)) return [];
  const group = groups.find((entry) => entry?.type === "vod");
  const rows = Array.isArray(group?.list) ? group.list : [];
  const seen = new Set();
  const items = [];
  for (const row of rows) {
    const title = cleanText(row?.name);
    const id = positiveInt(row?.id);
    const typeId1 = positiveInt(row?.typeId1);
    if (!title || !id || !typeId1) continue;
    const pageUrl = buildOlevodPlayerUrl(typeId1, id, 1);
    if (!pageUrl || seen.has(pageUrl)) continue;
    seen.add(pageUrl);
    const remarks = [cleanText(row?.remarks), cleanText(row?.year), cleanText(row?.area)]
      .filter(Boolean)
      .join(" · ");
    items.push({
      title,
      pageUrl,
      cover: olevodCoverUrl(row),
      remarks,
      desc: cleanText(row?.blurb),
    });
    if (items.length >= OLEVOD_SEARCH_LIMIT) break;
  }
  return items;
}

export async function searchOlevod(keyword, ctx = {}) {
  const url = buildOlevodSearchUrl(
    keyword,
    Math.floor((ctx.now || Date.now)() / 1000),
    ctx.apiBase || config.olevodApiBase,
  );
  if (!url) return [];
  const payload = await (ctx.fetchJsonFn || fetchJson)(url, {
    accept: "application/json",
    timeoutMs: ctx.timeoutMs || config.searchTimeoutMs,
    headers: { referer: OLEVOD_REFERER, origin: OLEVOD_ORIGIN },
  });
  return mapOlevodSearch(payload);
}

export function mapOlevodEpisodes(payload, pageUrl) {
  if (!payload || typeof payload !== "object" || payload.code !== 0) return [];
  const urls = payload?.data?.urls;
  if (!Array.isArray(urls) || urls.length === 0) return [];
  const parsed = parseOlevodPageUrl(pageUrl);
  if (!parsed) return [];
  let pathMatch = null;
  try {
    pathMatch = /^\/player\/vod\/(\d+)-(\d+)-(\d+)\.html\/?$/.exec(new URL(pageUrl).pathname);
  } catch {
    pathMatch = null;
  }
  const typeId1 = positiveInt(payload?.data?.typeId1) || (pathMatch ? positiveInt(pathMatch[1]) : null);
  const id = positiveInt(payload?.data?.id) || (pathMatch ? positiveInt(pathMatch[2]) : null) || positiveInt(parsed.id);
  if (!typeId1 || !id) return [];
  const episodes = [];
  const seen = new Set();
  for (const item of urls) {
    const index = positiveInt(item?.index);
    if (!index) continue;
    const episodePage = buildOlevodPlayerUrl(typeId1, id, index);
    if (!episodePage || seen.has(episodePage)) continue;
    seen.add(episodePage);
    const title = cleanText(item?.title);
    episodes.push({ index, name: title || `第${index}集`, pageUrl: episodePage });
  }
  episodes.sort((left, right) => left.index - right.index);
  return episodes.map(({ name, pageUrl: episodePage }) => ({ name, pageUrl: episodePage }));
}

export async function loadOlevodEpisodes(pageUrl, ctx = {}) {
  const parsed = parseOlevodPageUrl(pageUrl);
  if (!parsed) return [];
  const detailUrl = buildOlevodDetailUrl(
    parsed.id,
    Math.floor((ctx.now || Date.now)() / 1000),
    ctx.apiBase || config.olevodApiBase,
  );
  const payload = await (ctx.fetchJsonFn || fetchJson)(detailUrl, {
    accept: "application/json",
    timeoutMs: ctx.timeoutMs || config.searchTimeoutMs,
    headers: { referer: OLEVOD_REFERER, origin: OLEVOD_ORIGIN },
  });
  return mapOlevodEpisodes(payload, pageUrl);
}

export function pickOlevodPlayUrl(payload, episode) {
  if (!payload || typeof payload !== "object" || payload.code !== 0) {
    throw new AppError("PARSE_FAILED", 502, "Olevod 接口未返回可用数据");
  }
  const urls = payload?.data?.urls;
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new AppError("PARSE_FAILED", 502, "Olevod 接口未返回剧集列表");
  }
  const wanted = Number(episode);
  let item = urls.find((entry) => entry && Number(entry.index) === wanted);
  if (!item) {
    const hasIndex = urls.some(
      (entry) => entry && entry.index !== undefined && entry.index !== null,
    );
    if (!hasIndex && Number.isInteger(wanted) && wanted >= 1 && wanted <= urls.length) {
      item = urls[wanted - 1];
    }
  }
  if (!item) throw new AppError("PARSE_FAILED", 502, "未找到该集播放地址");

  const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError("PARSE_FAILED", 502, "播放地址格式不正确");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new AppError("PARSE_FAILED", 502, "播放地址格式不正确");
  }
  const playUrl = parsed.toString();
  const type = /\.mp4(\?|$)/i.test(playUrl) ? "mp4" : "m3u8";
  return { playUrl, type };
}

export async function resolveOlevod(
  sourceUrl,
  {
    now = Date.now,
    timeoutMs = config.requestTimeoutMs,
    apiBase = config.olevodApiBase,
    fetchJsonFn = fetchJson,
  } = {},
) {
  const parsed = parseOlevodPageUrl(sourceUrl);
  if (!parsed) {
    throw new AppError("PARSE_FAILED", 502, "不是可解析的 Olevod 播放页");
  }
  const detailUrl = buildOlevodDetailUrl(parsed.id, Math.floor(now() / 1000), apiBase);
  let payload;
  try {
    payload = await fetchJsonFn(detailUrl, {
      accept: "application/json",
      timeoutMs,
      headers: { referer: OLEVOD_REFERER, origin: OLEVOD_ORIGIN },
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("UPSTREAM_ERROR", 502, "Olevod 解析服务暂不可用", { cause: err });
  }
  const { playUrl, type } = pickOlevodPlayUrl(payload, parsed.episode);
  return {
    sourceUrl,
    playUrl,
    provider: "olevod",
    type,
    shortLived: false,
  };
}


export async function loadOlevodLookup(pageUrl, ctx = {}) {
  const parsed = parseOlevodPageUrl(pageUrl);
  if (!parsed) return null;
  const detailUrl = buildOlevodDetailUrl(
    parsed.id,
    Math.floor((ctx.now || Date.now)() / 1000),
    ctx.apiBase || config.olevodApiBase,
  );
  let payload;
  try {
    payload = await (ctx.fetchJsonFn || fetchJson)(detailUrl, {
      accept: "application/json",
      timeoutMs: ctx.timeoutMs || config.searchTimeoutMs,
      headers: { referer: OLEVOD_REFERER, origin: OLEVOD_ORIGIN },
    });
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || payload.code !== 0) return null;
  const title = cleanText(payload?.data?.name);
  if (!title) return null;
  const year = Number(payload?.data?.year);
  return {
    title,
    episode: parsed.episode,
    ...(Number.isInteger(year) && year > 1900 ? { year } : {}),
  };
}
export function buildOlevodDanmakuUrl(id, episode, unixSeconds, apiBase = config.olevodApiBase) {
  const roomId = positiveInt(id);
  const ep = positiveInt(episode);
  if (!roomId || !ep) return "";
  return `${apiBase}/v1/danmaku/list?episode=${ep}&roomId=${roomId}&roomType=vod&_vv=${olevodSignature(unixSeconds)}`;
}

export function normalizeOlevodDanmaku(payload) {
  if (!payload || typeof payload !== "object" || payload.code !== 0) {
    throw new AppError("DANMAKU_UPSTREAM_ERROR", 502, "弹幕服务返回异常");
  }
  const list = Array.isArray(payload?.data?.list) ? payload.data.list : [];
  const items = [];
  for (const entry of list) {
    const time = Number(entry?.duration);
    const text = typeof entry?.content === "string" ? entry.content.trim() : "";
    if (!Number.isFinite(time) || time < 0 || !text) continue;
    const position = typeof entry?.position === "string" ? entry.position.toLowerCase() : "";
    const mode = position === "top" ? 1 : position === "bottom" ? 2 : 0;
    items.push({
      time,
      mode,
      color: normalizeColor(entry?.color),
      text,
    });
  }
  items.sort((left, right) => left.time - right.time);
  return { provider: "olevod", count: items.length, items };
}

export async function loadOlevodDanmaku(pageUrl, ctx = {}) {
  // 原生弹幕为空时仍可由通用匹配层按剧名/集号补齐，此处只返回官方弹幕结果。
  const parsed = parseOlevodPageUrl(pageUrl);
  if (!parsed) return { provider: "olevod", count: 0, items: [] };
  const url = buildOlevodDanmakuUrl(
    parsed.id,
    parsed.episode,
    Math.floor((ctx.now || Date.now)() / 1000),
    ctx.apiBase || config.olevodApiBase,
  );
  let payload;
  try {
    payload = await (ctx.fetchJsonFn || fetchJson)(url, {
      accept: "application/json",
      timeoutMs: ctx.timeoutMs || config.danmakuTimeoutMs,
      headers: { referer: OLEVOD_REFERER, origin: OLEVOD_ORIGIN },
    });
  } catch (err) {
    if (err instanceof AppError && err.code === "DANMAKU_UPSTREAM_ERROR") throw err;
    throw new AppError("DANMAKU_UPSTREAM_ERROR", 502, "弹幕服务暂不可用，请稍后重试", { cause: err });
  }
  return normalizeOlevodDanmaku(payload);
}

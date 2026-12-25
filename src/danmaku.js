import { config } from "./config.js";
import { AppError } from "./errors.js";
import { fetchJson, fetchText } from "./http.js";

export function normalizeColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value)
    ? value.toUpperCase()
    : "#FFFFFF";
}

export function normalizeDmkuResponse(payload) {
  const raw = Array.isArray(payload?.danmuku) ? payload.danmuku : [];

  const items = raw
    .filter(
      (item) =>
        Array.isArray(item) &&
        typeof item[0] === "number" &&
        Number.isFinite(item[0]) &&
        typeof item[4] === "string" &&
        item[4].trim() !== "",
    )
    .map((item) => ({
      time: item[0],
      mode: item[1] === "top" ? 1 : item[1] === "bottom" ? 2 : 0,
      color: normalizeColor(item[2]),
      text: item[4].trim(),
    }))
    .sort((a, b) => a.time - b.time);

  return { provider: "dmku", count: items.length, items };
}

export async function fetchDmkuDanmaku(sourceUrl) {
  const endpoint = new URL(config.danmakuBaseUrl);
  endpoint.searchParams.set("url", sourceUrl);

  let text;
  try {
    text = await fetchText(endpoint.toString(), {
      accept: "application/json",
      timeoutMs: config.danmakuTimeoutMs,
    });
  } catch (err) {
    throw new AppError("DANMAKU_UPSTREAM_ERROR", 502, "弹幕服务暂不可用，请稍后重试", {
      cause: err,
    });
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    throw new AppError("DANMAKU_UPSTREAM_ERROR", 502, "弹幕服务返回异常", {
      cause: err,
    });
  }

  return normalizeDmkuResponse(payload);
}

const DANMU_API_ANIME_TITLE = /^(.*?)\s*[（(]\s*(\d{4})\s*[)）]/;

export function normalizeTitleKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s·:：\-—_,，.。!！?？'"“”‘’()（）【】\[\]《》<>]/g, "");
}

export function parseDanmuApiAnimeTitle(value) {
  const text = String(value ?? "").trim();
  const match = DANMU_API_ANIME_TITLE.exec(text);
  if (!match) return { baseTitle: text, year: null };
  const year = Number(match[2]);
  return { baseTitle: match[1].trim(), year: Number.isInteger(year) ? year : null };
}

export function selectDanmuApiCandidate(payload, { title, year } = {}) {
  const animes = Array.isArray(payload?.animes) ? payload.animes : [];
  const wantedKey = normalizeTitleKey(title);
  if (!wantedKey) return null;
  const wantedYear = Number.isInteger(Number(year)) && Number(year) > 1900 ? Number(year) : null;
  const scored = [];
  for (const anime of animes) {
    if (!anime || !Array.isArray(anime.episodes) || !anime.episodes.length) continue;
    const parsed = parseDanmuApiAnimeTitle(anime.animeTitle);
    if (normalizeTitleKey(parsed.baseTitle) !== wantedKey) continue;
    for (const episode of anime.episodes) {
      if (episode?.episodeId === undefined || episode?.episodeId === null || !String(episode.episodeId).trim()) continue;
      let score = 100;
      if (wantedYear && parsed.year === wantedYear) score += 50;
      else if (wantedYear && parsed.year) score -= 30;
      scored.push({
        score,
        order: scored.length,
        animeTitle: anime.animeTitle,
        episodeId: episode.episodeId,
        episodeTitle: episode.episodeTitle || "",
        url: episode.url || "",
        year: parsed.year,
      });
    }
  }
  if (!scored.length) return null;
  scored.sort((left, right) => right.score - left.score || left.order - right.order);
  return scored[0];
}

function danmuApiColor(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 0xffffff) return "#FFFFFF";
  return `#${number.toString(16).padStart(6, "0").toUpperCase()}`;
}

export function normalizeDanmuApiComments(payload, { maxItems = config.danmakuMaxItems } = {}) {
  const comments = Array.isArray(payload?.comments) ? payload.comments : [];
  const items = [];
  for (const item of comments) {
    const text = typeof item?.m === "string" ? item.m.trim() : "";
    if (!text) continue;
    const parts = String(item?.p ?? "").split(",");
    const time = Number(parts[0]);
    if (!Number.isFinite(time) || time < 0) continue;
    const rawMode = Number(parts[1]);
    const mode = rawMode === 5 ? 1 : rawMode === 4 ? 2 : 0;
    items.push({ time, mode, color: danmuApiColor(parts[2]), text });
  }
  items.sort((left, right) => left.time - right.time);
  let capped = items;
  if (Number.isInteger(maxItems) && maxItems > 0 && items.length > maxItems) {
    capped = Array.from({ length: maxItems }, (_, index) => items[Math.floor((index * items.length) / maxItems)]);
  }
  return { provider: "danmu-api", count: capped.length, items: capped };
}

export async function fetchMatchedDanmaku({ title, episode, year } = {}, {
  baseUrl = config.danmakuMatchBaseUrl,
  fetchJsonFn = fetchJson,
  timeoutMs = config.danmakuMatchTimeoutMs,
  searchTimeoutMs = config.searchTimeoutMs,
  maxItems = config.danmakuMaxItems,
} = {}) {
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  const episodeNumber = Number(episode);
  if (!baseUrl || !cleanTitle || !Number.isInteger(episodeNumber) || episodeNumber < 1) return null;
  let searchPayload;
  try {
    const searchUrl = `${baseUrl}/api/v2/search/episodes?anime=${encodeURIComponent(cleanTitle)}&episode=${encodeURIComponent(String(episodeNumber))}`;
    searchPayload = await fetchJsonFn(searchUrl, {
      accept: "application/json",
      timeoutMs: Math.min(timeoutMs, Math.max(searchTimeoutMs, 15000)),
    });
  } catch {
    return null;
  }
  const candidate = selectDanmuApiCandidate(searchPayload, { title: cleanTitle, year });
  if (!candidate) return null;
  let commentPayload;
  try {
    const commentUrl = `${baseUrl}/api/v2/comment/${encodeURIComponent(String(candidate.episodeId))}?format=json`;
    commentPayload = await fetchJsonFn(commentUrl, { accept: "application/json", timeoutMs });
  } catch {
    return null;
  }
  const result = normalizeDanmuApiComments(commentPayload, { maxItems });
  return result.count > 0 ? result : null;
}

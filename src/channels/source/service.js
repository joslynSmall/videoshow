import { AppError } from "../../errors.js";
import { config } from "../../config.js";
import { fetchJson } from "../../http.js";
import { channelForPage, listChannels } from "./contract.js";

function requestContext(options = {}) {
  return {
    fetchJsonFn: options.fetchJsonFn || fetchJson,
    fetchTextFn: options.fetchTextFn,
    renderPage: options.renderPage,
    timeoutMs: options.timeoutMs || config.searchTimeoutMs,
    now: options.now || Date.now,
  };
}

export async function searchChannels(keyword, options = {}) {
  const kw = typeof keyword === "string" ? keyword.trim() : "";
  if (!kw) throw new AppError("INVALID_KEYWORD", 400, "搜索关键词不能为空");
  const channels = options.channels || listChannels();
  const searchable = channels.filter((channel) => channel?.hasSearch && typeof channel.search === "function");
  const ctx = requestContext(options);
  const buckets = new Map(searchable.map((channel) => [channel.id, []]));
  const seen = new Set();

  const push = (channelId, item) => {
    if (!channelId || !buckets.has(channelId)) return;
    const title = typeof item?.title === "string" ? item.title.trim() : "";
    const pageUrl = typeof item?.pageUrl === "string" ? item.pageUrl.trim() : "";
    if (!title || !pageUrl) return;
    const key = `${channelId}:${pageUrl}`;
    if (seen.has(key)) return;
    seen.add(key);
    buckets.get(channelId).push(title === item.title && pageUrl === item.pageUrl ? item : { ...item, title, pageUrl });
  };

  await Promise.all(
    searchable.map(async (channel) => {
      try {
        const items = await channel.search(kw, ctx);
        for (const item of items || []) {
          const owner = channelForPage(item?.pageUrl, channels);
          if (!owner) continue;
          if (owner.id === channel.id) {
            push(channel.id, item);
          } else if (owner.hasSearch && buckets.has(owner.id)) {
            push(owner.id, item);
          }
        }
      } catch {
        // 单个来源渠道失败时留下其他渠道的结果。
      }
    }),
  );

  return searchable
    .map((channel) => ({ id: channel.id, name: channel.name, items: buckets.get(channel.id) || [] }))
    .filter((group) => group.items.length > 0);
}

export async function loadPageEpisodes(pageUrl, options = {}) {
  if (typeof pageUrl !== "string" || !pageUrl.trim()) return [];
  const channels = options.channels || listChannels();
  const channel = channelForPage(pageUrl, channels);
  if (!channel || !channel.hasEpisodes || typeof channel.episodes !== "function") return [];
  try {
    const episodes = await channel.episodes(pageUrl, requestContext(options));
    if (!Array.isArray(episodes)) return [];
    return episodes.filter(
      (episode) =>
        episode &&
        typeof episode.name === "string" && episode.name.trim() &&
        typeof episode.pageUrl === "string" && episode.pageUrl.trim(),
    );
  } catch {
    return [];
  }
}

export async function loadPageDanmaku(pageUrl, options = {}) {
  if (typeof pageUrl !== "string" || !pageUrl.trim()) return null;
  const channels = options.channels || listChannels();
  const channel = channelForPage(pageUrl, channels);
  if (!channel || !channel.hasDanmaku || typeof channel.danmaku !== "function") return null;
  return channel.danmaku(pageUrl, requestContext(options));
}

export async function loadPageLookup(pageUrl, options = {}) {
  if (typeof pageUrl !== "string" || !pageUrl.trim()) return null;
  const channels = options.channels || listChannels();
  const channel = channelForPage(pageUrl, channels);
  if (!channel || !channel.hasLookup || typeof channel.lookup !== "function") return null;
  try {
    const info = await channel.lookup(pageUrl, requestContext(options));
    if (!info || typeof info !== "object") return null;
    const title = typeof info.title === "string" ? info.title.trim() : "";
    if (!title) return null;
    const episode = Number.isInteger(Number(info.episode)) && Number(info.episode) > 0 ? Number(info.episode) : null;
    const year = Number.isInteger(Number(info.year)) && Number(info.year) > 1900 ? Number(info.year) : null;
    return { title, ...(episode ? { episode } : {}), ...(year ? { year } : {}) };
  } catch {
    return null;
  }
}

export function directChannelsForPage(pageUrl, options = {}) {
  const channels = options.channels || listChannels();
  return channels.filter(
    (channel) => channel?.hasResolve && typeof channel.resolve === "function" && channel.owns(pageUrl),
  );
}

export function directResolverIds(options = {}) {
  const channels = options.channels || listChannels();
  return channels
    .filter((channel) => channel?.hasResolve && typeof channel.resolve === "function")
    .map((channel) => channel.id);
}

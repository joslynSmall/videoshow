// 来源渠道端口：每个站点/内容源在同一份定义里声明元数据、页面归属和 search/episodes/resolve 能力。
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const registry = new Map();

function hostOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function hostMatchesDomain(hostname, domains) {
  const host = String(hostname || "").toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!host) return false;
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function defineChannel(spec) {
  if (!spec || typeof spec !== "object") throw new TypeError("渠道定义无效");
  const {
    id, name, domains = [], matchPageUrl = null,
    search, episodes, resolve, danmaku, lookup, resolveKind = "api",
    eagerLine = false, directOnly = false,
  } = spec;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new Error(`渠道 id 无效: ${String(id)}`);
  if (registry.has(id)) throw new Error(`渠道 id 重复: ${id}`);
  const displayName = typeof name === "string" ? name.trim() : "";
  if (!displayName) throw new Error(`渠道 ${id} 缺少名称`);
  if (!Array.isArray(domains)) throw new Error(`渠道 ${id} 的 domains 必须是数组`);
  const domainList = Object.freeze(
    domains.map((domain) => String(domain).toLowerCase().trim()).filter(Boolean),
  );
  for (const [capability, handler] of Object.entries({ search, episodes, resolve, danmaku, lookup })) {
    if (handler !== undefined && typeof handler !== "function") {
      throw new Error(`渠道 ${id} 的 ${capability} 必须是函数`);
    }
  }
  if (matchPageUrl !== null && matchPageUrl !== undefined && typeof matchPageUrl !== "function") {
    throw new Error(`渠道 ${id} 的 matchPageUrl 必须是函数或 null`);
  }
  if (typeof eagerLine !== "boolean") throw new Error(`渠道 ${id} 的 eagerLine 必须是布尔值`);
  if (typeof directOnly !== "boolean") throw new Error(`渠道 ${id} 的 directOnly 必须是布尔值`);
  const hasSearch = typeof search === "function";
  const hasEpisodes = typeof episodes === "function";
  const hasResolve = typeof resolve === "function";
  const hasDanmaku = typeof danmaku === "function";
  const hasLookup = typeof lookup === "function";
  if (!hasSearch && !hasEpisodes && !hasResolve && !hasDanmaku && !hasLookup) {
    throw new Error(`渠道 ${id} 至少需要 search、episodes、resolve、danmaku、lookup 之一`);
  }
  if (hasResolve && !matchPageUrl && domainList.length === 0) {
    throw new Error(`渠道 ${id} 提供 resolve 时必须声明 domains 或 matchPageUrl`);
  }
  const owns = (rawUrl) => {
    if (matchPageUrl) {
      try {
        return Boolean(matchPageUrl(rawUrl));
      } catch {
        return false;
      }
    }
    return hostMatchesDomain(hostOf(rawUrl), domainList);
  };
  const channel = Object.freeze({
    id,
    name: displayName,
    domains: domainList,
    matchPageUrl: matchPageUrl || null,
    resolveKind: typeof resolveKind === "string" && resolveKind ? resolveKind : "api",
    eagerLine: eagerLine === true,
    directOnly: directOnly === true,
    hasSearch,
    hasEpisodes,
    hasResolve,
    hasDanmaku,
    hasLookup,
    search: hasSearch ? search : null,
    episodes: hasEpisodes ? episodes : null,
    resolve: hasResolve ? resolve : null,
    danmaku: hasDanmaku ? danmaku : null,
    lookup: hasLookup ? lookup : null,
    owns,
  });
  registry.set(id, channel);
  return channel;
}

export function listChannels() {
  return [...registry.values()];
}

export function getChannel(id) {
  return registry.get(id) || null;
}

export function channelForPage(rawUrl, channels = listChannels()) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  return channels.find((channel) => channel?.owns?.(rawUrl)) || null;
}

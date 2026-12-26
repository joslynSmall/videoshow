import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../src/errors.js";
import {
  channelForPage,
  defineChannel,
  getChannel,
  listChannels,
} from "../src/channels/source/contract.js";
import {
  directChannelsForPage,
  directResolverIds,
  loadPageDanmaku,
  loadPageEpisodes,
  loadPageLookup,
  searchChannels,
} from "../src/channels/source/service.js";
import "../src/channels/source/index.js";

const OLEVOD_PAGE = "https://www.olevod.com/player/vod/2-88282-1.html";

test("source channels register in stable order", () => {
  assert.deepEqual(
    listChannels().map((channel) => channel.id),
    ["qiyi", "qq", "youku", "mgtv", "bilibili", "olevod"],
  );
});

test("channelForPage resolves ownership by domains or matchPageUrl", () => {
  assert.equal(channelForPage("https://www.iqiyi.com/v_1.html")?.id, "qiyi");
  assert.equal(channelForPage("https://v.qq.com/x/cover/a.html")?.id, "qq");
  assert.equal(channelForPage("https://v.youku.com/v_show/id_1.html")?.id, "youku");
  assert.equal(channelForPage("https://www.mgtv.com/b/1/2.html")?.id, "mgtv");
  assert.equal(channelForPage("https://www.bilibili.com/video/BV1.html")?.id, "bilibili");
  assert.equal(channelForPage(OLEVOD_PAGE)?.id, "olevod");
  assert.equal(channelForPage("https://www.olevod.com/details-2-88282.html"), null);
  assert.equal(channelForPage("https://www.olevod.com/search?q=x"), null);
  assert.equal(channelForPage("https://www.example.com/x"), null);
  assert.equal(channelForPage(""), null);
  assert.equal(getChannel("olevod").eagerLine, true);
  assert.equal(getChannel("olevod").directOnly, true);
});

test("defineChannel validates capabilities and ownership", () => {
  const good = { id: "test-valid", name: "测试", domains: ["test.example"], search: async () => [] };
  assert.throws(() => defineChannel({ ...good, id: "Bad Id" }), /渠道 id 无效/);
  assert.throws(() => defineChannel({ ...good, name: "" }), /缺少名称/);
  assert.throws(() => defineChannel({ id: "test-empty", name: "空", domains: ["test.example"] }), /至少需要/);
  assert.throws(() => defineChannel({ ...good, search: "nope" }), /必须是函数/);
  assert.throws(() => defineChannel({ ...good, danmaku: "nope" }), /必须是函数/);
  assert.throws(() => defineChannel({ id: "test-resolve", name: "无归属", resolve: async () => ({}) }), /必须声明/);
  assert.throws(() => defineChannel({ ...good, domains: "test.example" }), /domains 必须是数组/);

  const channel = defineChannel(good);
  assert.equal(channel.hasSearch, true);
  assert.equal(channel.hasEpisodes, false);
  assert.equal(channel.hasResolve, false);
  assert.equal(channel.hasDanmaku, false);
  assert.equal(channel.hasLookup, false);
  assert.equal(channel.resolveKind, "api");
  assert.equal(channel.eagerLine, false);
  assert.equal(channel.directOnly, false);
  assert.throws(() => defineChannel({ ...good, id: "test-bad-eager", eagerLine: "yes" }), /eagerLine 必须是布尔值/);
  assert.throws(() => defineChannel({ ...good, id: "test-bad-direct", directOnly: 1 }), /directOnly 必须是布尔值/);
  const eager = defineChannel({ ...good, id: "test-eager", eagerLine: true, directOnly: true });
  assert.equal(eager.eagerLine, true);
  assert.equal(eager.directOnly, true);
  assert.equal(getChannel("test-valid"), channel);
  assert.equal(channel.owns("https://www.test.example/video/1"), true);
  assert.equal(channel.owns("https://test.example/video/1"), true);
  assert.equal(channel.owns("https://nottest.example/video/1"), false);
  assert.equal(channel.owns("https://test.example.evil.com/video/1"), false);
  assert.throws(() => defineChannel(good), /重复/);

  const exact = defineChannel({
    id: "test-exact",
    name: "精确归属",
    domains: ["exact.example"],
    matchPageUrl: (url) => /\/play\/\d+$/.test(String(url)),
    resolve: async () => ({}),
  });
  assert.equal(exact.owns("https://exact.example/play/1"), true);
  assert.equal(exact.owns("https://exact.example/detail/1"), false);
});

test("searchChannels isolates failures, re-files cross-site items and drops unknown hosts", async () => {
  const alpha = defineChannel({
    id: "test-alpha",
    name: "Alpha",
    domains: ["alpha.example"],
    search: async () => [
      { title: "Alpha 自有", pageUrl: "https://www.alpha.example/video/1", cover: "https://img.example/a.jpg", remarks: "更新", desc: "简介" },
      { title: "Beta 命中", pageUrl: "https://beta.example/video/2", cover: "", remarks: "", desc: "" },
      { title: "未知站点", pageUrl: "https://unknown.example/video/3" },
      { title: "自有但无集数能力所有者的页面", pageUrl: "https://nosearch.example/video/4" },
      { title: "", pageUrl: "https://alpha.example/video/5" },
    ],
  });
  const beta = defineChannel({
    id: "test-beta",
    name: "Beta",
    domains: ["beta.example"],
    search: async () => [],
  });
  const noSearch = defineChannel({
    id: "test-no-search",
    name: "只选集",
    domains: ["nosearch.example"],
    episodes: async () => [],
  });
  const broken = defineChannel({
    id: "test-broken",
    name: "坏渠道",
    domains: ["broken.example"],
    search: async () => {
      throw new Error("down");
    },
  });
  const groups = await searchChannels("剧名", {
    channels: [alpha, beta, noSearch, broken],
    fetchJsonFn: async () => ({}),
  });
  assert.deepEqual(groups, [
    {
      id: "test-alpha",
      name: "Alpha",
      items: [{ title: "Alpha 自有", pageUrl: "https://www.alpha.example/video/1", cover: "https://img.example/a.jpg", remarks: "更新", desc: "简介" }],
    },
    {
      id: "test-beta",
      name: "Beta",
      items: [{ title: "Beta 命中", pageUrl: "https://beta.example/video/2", cover: "", remarks: "", desc: "" }],
    },
  ]);

  await assert.rejects(
    searchChannels("  ", { channels: [alpha] }),
    (err) => err instanceof AppError && err.code === "INVALID_KEYWORD",
  );
});

test("loadPageEpisodes dispatches through ownership and swallows channel failures", async () => {
  const listed = defineChannel({
    id: "test-listed",
    name: "有选集",
    domains: ["listed.example"],
    episodes: async (pageUrl) => [
      { name: "第1集", pageUrl: `${pageUrl}?ep=1` },
      { name: "无地址" },
    ],
  });
  const failing = defineChannel({
    id: "test-episodes-fail",
    name: "选集失败",
    domains: ["fail.example"],
    episodes: async () => {
      throw new Error("down");
    },
  });
  const channels = [listed, failing];
  assert.deepEqual(
    await loadPageEpisodes("https://listed.example/video/1", { channels }),
    [{ name: "第1集", pageUrl: "https://listed.example/video/1?ep=1" }],
  );
  assert.deepEqual(await loadPageEpisodes("https://fail.example/video/1", { channels }), []);
  assert.deepEqual(await loadPageEpisodes("https://unknown.example/video/1", { channels }), []);
  assert.deepEqual(await loadPageEpisodes("", { channels }), []);
});

test("Olevod search and episodes work through the source channel contract", async () => {
  const olevod = getChannel("olevod");
  assert.ok(olevod);
  assert.equal(olevod.hasSearch, true);
  assert.equal(olevod.hasEpisodes, true);
  assert.equal(olevod.hasResolve, true);
  assert.equal(olevod.hasDanmaku, true);
  assert.equal(olevod.hasLookup, true);
  assert.equal(olevod.resolveKind, "api");

  const searchCalls = [];
  const searchGroups = await searchChannels("信号 第二季", {
    channels: [olevod],
    now: () => 1798173626_000,
    fetchJsonFn: async (url, options) => {
      searchCalls.push({ url, options });
      return {
        code: 0,
        data: {
          data: [
            {
              type: "vod",
              list: [
                {
                  id: 88282,
                  typeId1: 2,
                  name: "信号 第二季",
                  picThumb: "upload/vod/20261207-1/a.jpg_384x560.jpg",
                  remarks: "更新至第07集",
                  year: "2026",
                  area: "韩国",
                  blurb: "简介",
                },
              ],
            },
          ],
        },
      };
    },
  });
  assert.equal(searchCalls.length, 1);
  assert.match(searchCalls[0].url, /\/v1\/pub\/index\/search\/.+\/vod\/0\/1\/12\?_vv=[0-9a-f]{32}$/);
  assert.deepEqual(searchGroups.map((group) => group.id), ["olevod"]);
  assert.equal(searchGroups[0].name, "欧乐影院");
  assert.deepEqual(searchGroups[0].items, [
    {
      title: "信号 第二季",
      pageUrl: OLEVOD_PAGE,
      cover: "https://static.olelive.com/upload/vod/20261207-1/a.jpg_384x560.jpg",
      remarks: "更新至第07集 · 2026 · 韩国",
      desc: "简介",
    },
  ]);

  const episodeCalls = [];
  const episodes = await loadPageEpisodes(OLEVOD_PAGE, {
    channels: [olevod],
    now: () => 1798173626_000,
    fetchJsonFn: async (url, options) => {
      episodeCalls.push({ url, options });
      return {
        code: 0,
        data: {
          id: 88282,
          typeId1: 2,
          urls: [
            { index: 1, title: "第01集" },
            { index: 2, title: "第02集" },
          ],
        },
      };
    },
  });
  assert.equal(episodeCalls.length, 1);
  assert.match(episodeCalls[0].url, /\/v1\/pub\/vod\/detail\/88282\/true\?_vv=[0-9a-f]{32}$/);
  assert.deepEqual(episodes, [
    { name: "第01集", pageUrl: "https://www.olevod.com/player/vod/2-88282-1.html" },
    { name: "第02集", pageUrl: "https://www.olevod.com/player/vod/2-88282-2.html" },
  ]);

  const danmakuCalls = [];
  const danmaku = await loadPageDanmaku(OLEVOD_PAGE, {
    channels: [olevod],
    now: () => 1798173626_000,
    timeoutMs: 4321,
    fetchJsonFn: async (url, options) => {
      danmakuCalls.push({ url, options });
      return {
        code: 0,
        data: { list: [{ content: "顶部", color: "#FF0000", duration: 15, position: "top" }] },
      };
    },
  });
  assert.equal(danmakuCalls.length, 1);
  assert.match(danmakuCalls[0].url, /\/v1\/danmaku\/list\?episode=1&roomId=88282&roomType=vod&_vv=[0-9a-f]{32}$/);
  assert.equal(danmakuCalls[0].options.timeoutMs, 4321);
  assert.deepEqual(danmaku, {
    provider: "olevod",
    count: 1,
    items: [{ time: 15, mode: 1, color: "#FF0000", text: "顶部" }],
  });
  assert.equal(await loadPageDanmaku("https://www.iqiyi.com/v_1.html", { channels: [olevod] }), null);

  const lookup = await loadPageLookup(OLEVOD_PAGE, {
    channels: [olevod],
    now: () => 1798173626_000,
    fetchJsonFn: async (url) => ({
      code: 0,
      data: { id: 88282, name: "信号 第二季", year: "2026" },
    }),
  });
  assert.deepEqual(lookup, { title: "信号 第二季", episode: 1, year: 2026 });
  assert.equal(await loadPageLookup("https://www.iqiyi.com/v_1.html", { channels: [olevod] }), null);
});

test("directChannelsForPage and directResolverIds derive from resolve capability", () => {
  assert.deepEqual(directChannelsForPage(OLEVOD_PAGE).map((channel) => channel.id), ["olevod"]);
  assert.deepEqual(directChannelsForPage("https://www.iqiyi.com/v_1.html").map((channel) => channel.id), []);
  assert.ok(directResolverIds().includes("olevod"));
  assert.equal(directResolverIds().includes("qiyi"), false);

  const dummy = defineChannel({
    id: "test-direct",
    name: "直连测试",
    domains: ["direct.example"],
    resolve: async (sourceUrl) => ({
      sourceUrl,
      playUrl: "https://cdn.example/direct.m3u8",
      provider: "test-direct",
      type: "m3u8",
      shortLived: false,
    }),
  });
  assert.deepEqual(
    directChannelsForPage("https://www.direct.example/player/1", { channels: [dummy] }).map((channel) => channel.id),
    ["test-direct"],
  );
  assert.deepEqual(directResolverIds({ channels: [dummy] }), ["test-direct"]);
  assert.equal(getChannel("test-direct"), dummy);
});

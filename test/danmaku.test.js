import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchMatchedDanmaku,
  normalizeDanmuApiComments,
  normalizeDmkuResponse,
  parseDanmuApiAnimeTitle,
  selectDanmuApiCandidate,
} from "../src/danmaku.js";
import { splitDanmakuText } from "../public/danmaku-text.js";

test("normalizeDmkuResponse filters dirty items and maps modes", () => {
  const result = normalizeDmkuResponse({
    code: 23,
    danmuku: [
      [2, "right", "#ffffff", "", ""],
      [],
      [5, "top", "#FF0000", "", "顶部弹幕"],
      ["bad", "right", "#fff", "", "invalid time"],
      [1, "right", "#fff", "", "   "],
      [3, "bottom", "#00ff00", "", "底部弹幕"],
      [1, "right", "not-a-color", "", "普通弹幕"],
    ],
  });

  assert.equal(result.provider, "dmku");
  assert.equal(result.count, 3);
  assert.deepEqual(
    result.items.map((item) => item.text),
    ["普通弹幕", "底部弹幕", "顶部弹幕"],
  );
  assert.equal(result.items[0].mode, 0);
  assert.equal(result.items[0].color, "#FFFFFF");
  assert.equal(result.items[1].mode, 2);
  assert.equal(result.items[2].mode, 1);
  assert.equal(result.items[2].color, "#FF0000");
});

test("splitDanmakuText turns image markup into image parts", () => {
  const parts = splitDanmakuText(
    '好图<img src="https://img.example/a.png" width="20">[img]https://img.example/b.webp[/img]',
  );
  assert.deepEqual(parts, [
    { type: "text", value: "好图" },
    { type: "image", src: "https://img.example/a.png" },
    { type: "image", src: "https://img.example/b.webp" },
  ]);
});

test("splitDanmakuText drops non-https image sources", () => {
  const parts = splitDanmakuText(
    '<img src="javascript:alert(1)"><img src="http://img.example/a.png">普通',
  );
  assert.deepEqual(parts, [{ type: "text", value: "普通" }]);
});

test("normalizeDmkuResponse returns an empty collection for no data", () => {
  assert.deepEqual(normalizeDmkuResponse({}), {
    provider: "dmku",
    count: 0,
    items: [],
  });
});

test("selectDanmuApiCandidate requires exact title match and prefers the known year", () => {
  assert.deepEqual(parseDanmuApiAnimeTitle("新聊斋(2026)【国产剧】from tencent"), {
    baseTitle: "新聊斋",
    year: 2026,
  });
  assert.deepEqual(parseDanmuApiAnimeTitle("信号 第二季（2026）"), {
    baseTitle: "信号 第二季",
    year: 2026,
  });

  const payload = {
    animes: [
      { animeTitle: "心动的信号 第二季(2019)【综艺】from tencent", episodes: [{ episodeId: 10102 }] },
      { animeTitle: "信号(2014)【电影】from 360", episodes: [{ episodeId: 10113 }] },
      { animeTitle: "信号 第二季(2026)【电视剧】from renren", episodes: [{ episodeId: 10075, episodeTitle: "【renren】 第01集" }] },
    ],
  };
  assert.equal(
    selectDanmuApiCandidate(payload, { title: "信号 第二季", episode: 1, year: 2026 })?.episodeId,
    10075,
  );
  assert.equal(
    selectDanmuApiCandidate(payload, { title: "信号 第二季" })?.episodeId,
    10075,
  );
  assert.equal(selectDanmuApiCandidate(payload, { title: "信号 第二季 特别篇" }), null, "不允许被近似标题误匹配");

  const sameTitle = {
    animes: [
      { animeTitle: "新聊斋(2005)【电视剧】from 360", episodes: [{ episodeId: 1 }] },
      { animeTitle: "新聊斋(2026)【国产剧】from tencent", episodes: [{ episodeId: 2 }] },
    ],
  };
  assert.equal(selectDanmuApiCandidate(sameTitle, { title: "新聊斋", year: 2026 })?.episodeId, 2);
  assert.equal(selectDanmuApiCandidate(sameTitle, { title: "新聊斋" })?.episodeId, 1);
  assert.equal(selectDanmuApiCandidate({ animes: [] }, { title: "新聊斋" }), null);
});

test("normalizeDanmuApiComments parses p fields and caps with uniform sampling", () => {
  const result = normalizeDanmuApiComments({
    comments: [
      { p: "0.00,1,16777215,[qq]", m: "普通" },
      { p: "12.50,5,16711680,[qq]", m: "顶部" },
      { p: "3.25,4,255,[qq]", m: "底部" },
      { p: "bad,1,1,[qq]", m: "坏时间" },
      { p: "1,1,1,[qq]", m: "   " },
    ],
  });
  assert.equal(result.provider, "danmu-api");
  assert.equal(result.count, 3);
  assert.deepEqual(result.items, [
    { time: 0, mode: 0, color: "#FFFFFF", text: "普通" },
    { time: 3.25, mode: 2, color: "#0000FF", text: "底部" },
    { time: 12.5, mode: 1, color: "#FF0000", text: "顶部" },
  ]);

  const sampled = normalizeDanmuApiComments(
    {
      comments: [0, 1, 2, 3, 4].map((time) => ({ p: `${time},1,16777215,[q]`, m: `弹${time}` })),
    },
    { maxItems: 2 },
  );
  assert.equal(sampled.count, 2);
  assert.deepEqual(sampled.items.map((item) => item.time), [0, 2]);
});

test("fetchMatchedDanmaku searches by title+episode then fetches matched comments", async () => {
  const calls = [];
  const result = await fetchMatchedDanmaku(
    { title: "新聊斋", episode: 1, year: 2026 },
    {
      baseUrl: "http://127.0.0.1:19321",
      timeoutMs: 25000,
      searchTimeoutMs: 8000,
      fetchJsonFn: async (url, options) => {
        calls.push({ url, options });
        if (url.includes("/api/v2/search/episodes")) {
          return {
            animes: [
              { animeTitle: "新聊斋志异(2005)【电视剧】from 360", episodes: [{ episodeId: 10002 }] },
              { animeTitle: "新聊斋(2026)【国产剧】from tencent", episodes: [{ episodeId: 10042, episodeTitle: "【qq】 01" }] },
            ],
          };
        }
        return {
          comments: [{ p: "5.00,1,16777215,[qq]", m: "匹配到弹幕" }],
        };
      },
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    "http://127.0.0.1:19321/api/v2/search/episodes?anime=%E6%96%B0%E8%81%8A%E6%96%8B&episode=1",
  );
  assert.equal(calls[0].options.accept, "application/json");
  assert.equal(calls[0].options.timeoutMs, 15000);
  assert.equal(calls[1].url, "http://127.0.0.1:19321/api/v2/comment/10042?format=json");
  assert.equal(calls[1].options.timeoutMs, 25000);
  assert.deepEqual(result, {
    provider: "danmu-api",
    count: 1,
    items: [{ time: 5, mode: 0, color: "#FFFFFF", text: "匹配到弹幕" }],
  });

  let noCalls = 0;
  const fetchJsonFn = async () => {
    noCalls += 1;
    throw new Error("down");
  };
  assert.equal(await fetchMatchedDanmaku({ title: "新聊斋", episode: 1 }, { baseUrl: "", fetchJsonFn }), null);
  assert.equal(await fetchMatchedDanmaku({ title: "", episode: 1 }, { baseUrl: "http://x", fetchJsonFn }), null);
  assert.equal(await fetchMatchedDanmaku({ title: "新聊斋", episode: 0 }, { baseUrl: "http://x", fetchJsonFn }), null);
  assert.equal(noCalls, 0);
  assert.equal(await fetchMatchedDanmaku({ title: "新聊斋", episode: 1 }, { baseUrl: "http://x", fetchJsonFn }), null);
  assert.equal(noCalls, 1, "上游失败时返回 null 让调用方回退");
});

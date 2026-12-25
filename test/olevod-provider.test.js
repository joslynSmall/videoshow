import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../src/errors.js";
import {
  buildOlevodDanmakuUrl,
  buildOlevodDetailUrl,
  buildOlevodPlayerUrl,
  buildOlevodSearchUrl,
  isOlevodPageUrl,
  loadOlevodDanmaku,
  loadOlevodEpisodes,
  loadOlevodLookup,
  mapOlevodEpisodes,
  mapOlevodSearch,
  normalizeOlevodDanmaku,
  olevodSignature,
  parseOlevodPageUrl,
  pickOlevodPlayUrl,
  resolveOlevod,
  searchOlevod,
} from "../src/providers/olevod.js";

const SAMPLE_PAGE = "https://www.olevod.com/player/vod/2-88282-1.html";
const EP1 = "https://dubo.oulehdtv.tv/ts6/20261207/l5jzDXTH/mp4/l5jzDXTH.mp4/master.m3u8";
const EP2 = "https://dubo.oulehdtv.tv/ts6/20261207/GemmOfw7/mp4/GemmOfw7.mp4/master.m3u8";

const detailPayload = {
  code: 0,
  msg: "ok",
  data: {
    id: 88282,
    name: "信号 第二季",
    urls: [
      { index: 1, title: "第01集", url: EP1, vip: false },
      { index: 2, title: "第02集", url: EP2, vip: false },
      { index: 7, title: "第07集", url: "https://dubo.oulehdtv.tv/ts6/20261222/FCbh49PL/mp4/FCbh49PL.mp4/master.m3u8" },
    ],
  },
};

test("olevodSignature matches observed _vv tokens", () => {
  assert.equal(olevodSignature(1700000000), "249000ecf8310060b801007a28e300c1");
  assert.equal(olevodSignature(1798173626), "f8a0c09d83d115f87d511f0e8183b866");
  assert.equal(olevodSignature(1798173890), "31e0c6dcf361106183f1181ed513ba0d");
  assert.equal(olevodSignature(1800000000), "323100b5a4d00093db40000e1ca200b7");
  for (const seconds of [1700000000, 1798173626]) {
    assert.match(olevodSignature(seconds), /^[0-9a-f]{32}$/);
  }
});

test("parseOlevodPageUrl recognises only olevod player pages", () => {
  assert.deepEqual(parseOlevodPageUrl(SAMPLE_PAGE), { id: "88282", episode: 1 });
  assert.deepEqual(
    parseOlevodPageUrl("https://olevod.com/player/vod/2-88282-2.html?from=home#top"),
    { id: "88282", episode: 2 },
  );
  assert.deepEqual(
    parseOlevodPageUrl("https://m.olevod.com/player/vod/2-88282-7.html/"),
    { id: "88282", episode: 7 },
  );
  assert.equal(isOlevodPageUrl(SAMPLE_PAGE), true);
  for (const bad of [
    "https://www.olevod.com/vod/88282.html",
    "https://www.olevod.com/player/vod/x-88282-1.html",
    "https://www.olevod.com/player/vod/2-88282-0.html",
    "https://www.olevod.com/player/vod/2-88282.html",
    "https://olevod.com.evil.example/player/vod/2-88282-1.html",
    "https://www.example.com/player/vod/2-88282-1.html",
    "ftp://www.olevod.com/player/vod/2-88282-1.html",
    "not a url",
    "",
    null,
  ]) {
    assert.equal(parseOlevodPageUrl(bad), null, String(bad));
    assert.equal(isOlevodPageUrl(bad), false, String(bad));
  }
});

test("buildOlevodDetailUrl embeds the computed signature for the given second", () => {
  assert.equal(
    buildOlevodDetailUrl("88282", 1798173626, "https://api.olelive.com"),
    "https://api.olelive.com/v1/pub/vod/detail/88282/true?_vv=f8a0c09d83d115f87d511f0e8183b866",
  );
  assert.equal(
    buildOlevodDetailUrl("88282", 1798173890, "https://api.example.test"),
    "https://api.example.test/v1/pub/vod/detail/88282/true?_vv=31e0c6dcf361106183f1181ed513ba0d",
  );
});

test("pickOlevodPlayUrl selects the episode by index and falls back to ordinal order only without index", () => {
  assert.deepEqual(pickOlevodPlayUrl(detailPayload, 1), { playUrl: EP1, type: "m3u8" });
  assert.deepEqual(pickOlevodPlayUrl(detailPayload, 2), { playUrl: EP2, type: "m3u8" });

  const withoutIndex = { code: 0, data: { urls: [{ url: EP1 }, { url: EP2 }] } };
  assert.deepEqual(pickOlevodPlayUrl(withoutIndex, 2), { playUrl: EP2, type: "m3u8" });

  const withIndexNoMatch = { code: 0, data: { urls: [{ index: 3, url: EP1 }] } };
  assert.throws(() => pickOlevodPlayUrl(withIndexNoMatch, 1), (err) => {
    assert.ok(err instanceof AppError);
    assert.equal(err.code, "PARSE_FAILED");
    return true;
  });

  const mp4 = pickOlevodPlayUrl({ code: 0, data: { urls: [{ index: 1, url: "https://cdn.example/video.mp4" }] } }, 1);
  assert.deepEqual(mp4, { playUrl: "https://cdn.example/video.mp4", type: "mp4" });
});

test("pickOlevodPlayUrl rejects unusable payloads with PARSE_FAILED", () => {
  const cases = [
    null,
    {},
    { code: 401, msg: "用户签名错误" },
    { code: 0, data: {} },
    { code: 0, data: { urls: [] } },
    { code: 0, data: { urls: [{ index: 2, url: EP2 }] } },
    { code: 0, data: { urls: [{ index: 1, url: "" }] } },
    { code: 0, data: { urls: [{ index: 1, url: "/relative.m3u8" }] } },
    { code: 0, data: { urls: [{ index: 1, url: "javascript:alert(1)" }] } },
  ];
  for (const payload of cases) {
    assert.throws(() => pickOlevodPlayUrl(payload, 1), (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "PARSE_FAILED");
      return true;
    });
  }
});

test("resolveOlevod calls the detail API once and returns a normal m3u8 line", async () => {
  const calls = [];
  const result = await resolveOlevod(SAMPLE_PAGE, {
    now: () => 1798173626_000,
    timeoutMs: 4321,
    apiBase: "https://api.example.test",
    fetchJsonFn: async (url, options) => {
      calls.push({ url, options });
      return detailPayload;
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://api.example.test/v1/pub/vod/detail/88282/true?_vv=f8a0c09d83d115f87d511f0e8183b866",
  );
  assert.equal(calls[0].options.accept, "application/json");
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(calls[0].options.headers, {
    referer: "https://www.olevod.com/",
    origin: "https://www.olevod.com",
  });
  assert.deepEqual(result, {
    sourceUrl: SAMPLE_PAGE,
    playUrl: EP1,
    provider: "olevod",
    type: "m3u8",
    shortLived: false,
  });
});

test("resolveOlevod propagates upstream errors and rejects non-olevod pages before network access", async () => {
  const timeout = new AppError("UPSTREAM_TIMEOUT", 504, "远端请求超时");
  await assert.rejects(
    resolveOlevod(SAMPLE_PAGE, {
      fetchJsonFn: async () => {
        throw timeout;
      },
    }),
    (err) => err === timeout,
  );

  await assert.rejects(
    resolveOlevod(SAMPLE_PAGE, {
      fetchJsonFn: async () => {
        throw new TypeError("socket failed");
      },
    }),
    (err) => err instanceof AppError && err.code === "UPSTREAM_ERROR",
  );

  let called = 0;
  await assert.rejects(
    resolveOlevod("https://www.example.com/player/vod/2-88282-1.html", {
      fetchJsonFn: async () => {
        called += 1;
        return detailPayload;
      },
    }),
    (err) => err instanceof AppError && err.code === "PARSE_FAILED",
  );
  assert.equal(called, 0);
});

const searchPayload = {
  code: 0,
  msg: "ok",
  data: {
    total: 1,
    data: [
      {
        type: "vod",
        total: 1,
        page: 1,
        pageSize: 4,
        list: [
          {
            id: 88282,
            typeId: 204,
            typeId1: 2,
            name: "信号 第二季",
            pic: "upload/vod/20261207-1/54c102e3e7b0f027f5fd4bab11b1dc74.jpg",
            picThumb: "upload/vod/20261207-1/54c102e3e7b0f027f5fd4bab11b1dc74.jpg_384x560.jpg",
            remarks: "更新至第07集",
            blurb: "延续无线电跨时空联手破案设定",
            year: "2026",
            area: "韩国",
            vip: false,
          },
        ],
      },
      { type: "tv", list: null, total: 0, page: 0, pageSize: 0 },
      { type: "live", list: null, total: 0, page: 0, pageSize: 0 },
      { type: "overseas", list: null, total: 0, page: 0, pageSize: 0 },
    ],
  },
};

test("buildOlevodPlayerUrl formats validated player page URLs", () => {
  assert.equal(buildOlevodPlayerUrl(2, 88282, 1), "https://www.olevod.com/player/vod/2-88282-1.html");
  assert.equal(buildOlevodPlayerUrl(1, "42762", "2"), "https://www.olevod.com/player/vod/1-42762-2.html");
  for (const args of [[0, 1, 1], [1, "x", 1], [1, 1, 0], [null, 1, 1]]) {
    assert.equal(buildOlevodPlayerUrl(...args), "");
  }
});

test("buildOlevodSearchUrl encodes keyword and embeds the signature", () => {
  assert.equal(
    buildOlevodSearchUrl("信号 第二季", 1798173626, "https://api.olelive.com"),
    "https://api.olelive.com/v1/pub/index/search/%E4%BF%A1%E5%8F%B7%20%E7%AC%AC%E4%BA%8C%E5%AD%A3/vod/0/1/12?_vv=f8a0c09d83d115f87d511f0e8183b866",
  );
  assert.equal(buildOlevodSearchUrl("   ", 1798173626, "https://api.olelive.com"), "");
});

test("mapOlevodSearch maps vod results and ignores non-vod groups", () => {
  const items = mapOlevodSearch(searchPayload);
  assert.deepEqual(items, [
    {
      title: "信号 第二季",
      pageUrl: "https://www.olevod.com/player/vod/2-88282-1.html",
      cover: "https://static.olelive.com/upload/vod/20261207-1/54c102e3e7b0f027f5fd4bab11b1dc74.jpg_384x560.jpg",
      remarks: "更新至第07集 · 2026 · 韩国",
      desc: "延续无线电跨时空联手破案设定",
    },
  ]);

  const mixed = mapOlevodSearch({
    code: 0,
    data: {
      data: [
        {
          type: "vod",
          list: [
            { id: 46008, typeId1: 6, name: "流浪地球2", pic: "upload/a.jpg", remarks: "超清", year: "2023", area: "" },
            { id: 42762, typeId1: 1, name: "流浪地球2", picThumb: "https://img.example/b.jpg", remarks: "高清" },
            { id: "bad", typeId1: 1, name: "缺 id" },
            { id: 3, typeId1: 1, name: "" },
            { id: 4, name: "缺 typeId1" },
          ],
        },
        { type: "tv", list: [{ id: 1, typeId1: 1, name: "不是视频" }] },
      ],
    },
  });
  assert.deepEqual(mixed.map((item) => item.pageUrl), [
    "https://www.olevod.com/player/vod/6-46008-1.html",
    "https://www.olevod.com/player/vod/1-42762-1.html",
  ]);

  for (const payload of [null, {}, { code: 1 }, { code: 0, data: {} }, { code: 0, data: { data: [] } }, { code: 0, data: { data: [{ type: "tv", list: [] }] } }]) {
    assert.deepEqual(mapOlevodSearch(payload), []);
  }
});

test("searchOlevod requests the fixed search endpoint with fetcher context", async () => {
  const calls = [];
  const items = await searchOlevod("信号 第二季", {
    now: () => 1798173626_000,
    timeoutMs: 4321,
    apiBase: "https://api.example.test",
    fetchJsonFn: async (url, options) => {
      calls.push({ url, options });
      return searchPayload;
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, buildOlevodSearchUrl("信号 第二季", 1798173626, "https://api.example.test"));
  assert.equal(calls[0].options.accept, "application/json");
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(calls[0].options.headers, {
    referer: "https://www.olevod.com/",
    origin: "https://www.olevod.com",
  });
  assert.equal(items[0].pageUrl, "https://www.olevod.com/player/vod/2-88282-1.html");
});

test("mapOlevodEpisodes maps every episode to its player page URL", () => {
  const payload = {
    code: 0,
    data: {
      id: 88282,
      typeId1: 2,
      urls: [
        { index: 2, title: "第02集", url: EP2 },
        { index: 1, title: "第01集", url: EP1 },
        { index: 3, title: "" },
        { index: 0, title: "无效" },
      ],
    },
  };
  const episodes = mapOlevodEpisodes(payload, SAMPLE_PAGE);
  assert.deepEqual(episodes, [
    { name: "第01集", pageUrl: "https://www.olevod.com/player/vod/2-88282-1.html" },
    { name: "第02集", pageUrl: "https://www.olevod.com/player/vod/2-88282-2.html" },
    { name: "第3集", pageUrl: "https://www.olevod.com/player/vod/2-88282-3.html" },
  ]);

  const fromPathType = mapOlevodEpisodes(
    { code: 0, data: { urls: [{ index: 1, title: "正片" }] } },
    "https://www.olevod.com/player/vod/1-42762-1.html",
  );
  assert.deepEqual(fromPathType, [
    { name: "正片", pageUrl: "https://www.olevod.com/player/vod/1-42762-1.html" },
  ]);

  for (const [body, page] of [
    [{ code: 1, data: { urls: [{ index: 1 }] } }, SAMPLE_PAGE],
    [{ code: 0, data: { urls: [] } }, SAMPLE_PAGE],
    [{ code: 0, data: { urls: [{ index: 1 }] } }, "https://www.olevod.com/details-2-88282.html"],
    [{ code: 0, data: { urls: [{ index: 1 }] } }, "https://www.example.com/player/vod/2-88282-1.html"],
  ]) {
    assert.deepEqual(mapOlevodEpisodes(body, page), []);
  }
});

test("loadOlevodEpisodes fetches detail once with the signed URL", async () => {
  const calls = [];
  const episodes = await loadOlevodEpisodes(SAMPLE_PAGE, {
    now: () => 1798173626_000,
    timeoutMs: 4321,
    apiBase: "https://api.example.test",
    fetchJsonFn: async (url, options) => {
      calls.push({ url, options });
      return {
        code: 0,
        data: {
          id: 88282,
          typeId1: 2,
          urls: [
            { index: 1, title: "第01集", url: EP1 },
            { index: 2, title: "第02集", url: EP2 },
          ],
        },
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    buildOlevodDetailUrl("88282", 1798173626, "https://api.example.test"),
  );
  assert.equal(calls[0].options.accept, "application/json");
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(episodes, [
    { name: "第01集", pageUrl: "https://www.olevod.com/player/vod/2-88282-1.html" },
    { name: "第02集", pageUrl: "https://www.olevod.com/player/vod/2-88282-2.html" },
  ]);
  assert.deepEqual(await loadOlevodEpisodes("https://www.example.com/a.html", { fetchJsonFn: async () => { throw new Error("must not fetch"); } }), []);
});

test("buildOlevodDanmakuUrl builds the signed native danmaku endpoint", () => {
  assert.equal(
    buildOlevodDanmakuUrl("88282", 2, 1798173626, "https://api.olelive.com"),
    "https://api.olelive.com/v1/danmaku/list?episode=2&roomId=88282&roomType=vod&_vv=f8a0c09d83d115f87d511f0e8183b866",
  );
  assert.equal(buildOlevodDanmakuUrl("", 1, 1798173626, "https://api.olelive.com"), "");
  assert.equal(buildOlevodDanmakuUrl("88282", 0, 1798173626, "https://api.olelive.com"), "");
});

test("normalizeOlevodDanmaku maps native items and sorts by time", () => {
  const result = normalizeOlevodDanmaku({
    code: 0,
    data: {
      afterTotal: 0,
      total: 4,
      list: [
        { id: 1, content: "ni", color: "#FFFFFF", duration: 587, position: "top", msgType: "text" },
        { id: 2, content: "底部", color: "#00ff00", duration: 12, position: "bottom", msgType: "text" },
        { id: 3, content: "普通", color: "not-a-color", duration: 3, position: "right", msgType: "text" },
        { id: 4, content: "   ", duration: 5, position: "top" },
        { id: 5, content: "坏时间", duration: "bad", position: "top" },
      ],
    },
  });
  assert.equal(result.provider, "olevod");
  assert.equal(result.count, 3);
  assert.deepEqual(result.items, [
    { time: 3, mode: 0, color: "#FFFFFF", text: "普通" },
    { time: 12, mode: 2, color: "#00FF00", text: "底部" },
    { time: 587, mode: 1, color: "#FFFFFF", text: "ni" },
  ]);

  assert.deepEqual(normalizeOlevodDanmaku({ code: 0, data: { list: [] } }), {
    provider: "olevod",
    count: 0,
    items: [],
  });
  assert.deepEqual(normalizeOlevodDanmaku({ code: 0, data: {} }), {
    provider: "olevod",
    count: 0,
    items: [],
  });
  for (const bad of [null, {}, { code: 1 }]) {
    assert.throws(() => normalizeOlevodDanmaku(bad), (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "DANMAKU_UPSTREAM_ERROR");
      return true;
    });
  }
});

test("loadOlevodDanmaku requests the native endpoint and normalizes the result", async () => {
  const page = "https://www.olevod.com/player/vod/2-88282-2.html";
  const calls = [];
  const result = await loadOlevodDanmaku(page, {
    now: () => 1798173626_000,
    timeoutMs: 4321,
    apiBase: "https://api.example.test",
    fetchJsonFn: async (url, options) => {
      calls.push({ url, options });
      return {
        code: 0,
        data: {
          list: [{ id: 1, content: "弹幕", color: "#FFFFFF", duration: 42, position: "top" }],
        },
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, buildOlevodDanmakuUrl("88282", 2, 1798173626, "https://api.example.test"));
  assert.equal(calls[0].options.accept, "application/json");
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(calls[0].options.headers, {
    referer: "https://www.olevod.com/",
    origin: "https://www.olevod.com",
  });
  assert.deepEqual(result, {
    provider: "olevod",
    count: 1,
    items: [{ time: 42, mode: 1, color: "#FFFFFF", text: "弹幕" }],
  });

  await assert.rejects(
    loadOlevodDanmaku(page, {
      fetchJsonFn: async () => {
        throw new TypeError("socket failed");
      },
    }),
    (err) => err instanceof AppError && err.code === "DANMAKU_UPSTREAM_ERROR",
  );
  assert.deepEqual(
    await loadOlevodDanmaku("https://www.example.com/video.html", {
      fetchJsonFn: async () => {
        throw new Error("must not fetch");
      },
    }),
    { provider: "olevod", count: 0, items: [] },
  );
});

test("loadOlevodLookup reads title, year and episode for generic danmaku matching", async () => {
  const calls = [];
  const info = await loadOlevodLookup(SAMPLE_PAGE, {
    now: () => 1798173626_000,
    timeoutMs: 4321,
    apiBase: "https://api.example.test",
    fetchJsonFn: async (url, options) => {
      calls.push({ url, options });
      return { code: 0, data: { id: 88282, name: "信号 第二季", year: "2026" } };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, buildOlevodDetailUrl("88282", 1798173626, "https://api.example.test"));
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.deepEqual(info, { title: "信号 第二季", episode: 1, year: 2026 });
  assert.equal(
    await loadOlevodLookup("https://www.example.com/video.html", {
      fetchJsonFn: async () => {
        throw new Error("must not fetch");
      },
    }),
    null,
  );
  assert.equal(
    await loadOlevodLookup(SAMPLE_PAGE, {
      fetchJsonFn: async () => {
        throw new Error("down");
      },
    }),
    null,
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  HTTP_CHANNELS,
  createHttpChannel,
  enabledHttpChannels,
  extractHttpPlayUrl,
  resolveHttpChannel,
} from "../src/providers/http.js";

const SOURCE = "https://www.iqiyi.com/v_demo.html?from=a&v=1";
const MEDIA = "https://cdn.example/video.m3u8";

test("all configured HTTP entrances are enabled by default and can be filtered", () => {
  assert.deepEqual(
    enabledHttpChannels(null).map((item) => item.id),
    HTTP_CHANNELS.map((item) => item.id),
  );
  assert.deepEqual(HTTP_CHANNELS.map((item) => item.id), ["lx", "qilin"]);
  assert.deepEqual(enabledHttpChannels([]), []);
  assert.deepEqual(enabledHttpChannels(["qilin", "lx"]).map((item) => item.id), ["lx", "qilin"]);
  assert.throws(() => enabledHttpChannels(["qige"]), /Unknown HTTP channel/);
  assert.throws(() => enabledHttpChannels(["txnq"]), /Unknown HTTP channel/);
  assert.throws(() => enabledHttpChannels(["unknown"]), /Unknown HTTP channel/);
});

// 短时效线路的清单地址几秒就过期，解析层没有可靠的过期时间可报：
// 不再按“单次签名”估一个几分钟的有效期，线路的有效期由服务端解析会话决定。
test("short-lived links report no expiry of their own", async () => {
  const channel = createHttpChannel({
    id: "short-lived-test",
    name: "短时效测试",
    endpoint: "https://short.example.com/?url=",
    shortLived: true,
  });
  const expires = Math.floor(Date.now() / 1000) + 600;
  const result = await resolveHttpChannel(channel, SOURCE, {
    request: async () => ({
      text: JSON.stringify({ url: `https://cdn.example/video.mp4?x-expires=${expires}` }),
    }),
  });
  assert.equal(result.shortLived, true);
  assert.equal("expiresAtMs" in result, false);
  assert.equal("singleUse" in result, false);
});

test("extractor accepts structured JSON, embedded player config, and a direct video tag", () => {
  assert.equal(extractHttpPlayUrl(JSON.stringify({ url: MEDIA })), MEDIA);
  assert.equal(
    extractHttpPlayUrl(`var player_aaaa={"encrypt":1,"url":"${Buffer.from(MEDIA).toString("base64")}"};`),
    MEDIA,
  );
  assert.equal(extractHttpPlayUrl(`<video controls src="${MEDIA}"></video>`), MEDIA);
  assert.equal(extractHttpPlayUrl('{"url":"javascript:alert(1)"}'), "");
  assert.equal(extractHttpPlayUrl("<script>eval('location.href=evil')</script>"), "");
});

test("LX follows public.php into the shared player config resolver", async () => {
  const channel = HTTP_CHANNELS.find((item) => item.id === "lx");
  const calls = [];
  const playerPage = `https://player.example/?url=${encodeURIComponent(SOURCE)}`;
  const request = async (url, _timeoutMs, options = {}) => {
    calls.push({ url, options });
    if (calls.length === 1) return { text: '<div data-code="qq"></div>' };
    if (calls.length === 2) {
      return { text: JSON.stringify({ success: true, url: playerPage, format: "web" }) };
    }
    if (calls.length === 3) {
      return { text: '<script>const playerConfig = { apiToken: "synthetic-token" };</script>' };
    }
    return { text: JSON.stringify({ code: 200, url: MEDIA, type: "m3u8" }) };
  };

  const result = await resolveHttpChannel(channel, SOURCE, { request });
  assert.equal(result.playUrl, MEDIA);
  assert.equal(result.provider, "lx");
  assert.equal(result.shortLived, true);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].url, "https://jx.lxyy.club/public.php");
  assert.equal(calls[1].options.method, "POST");
  const body = JSON.parse(calls[1].options.body);
  assert.equal(body.url, SOURCE);
  assert.equal(body.code, "qq");
  assert.match(body.browser, /^[a-f0-9]{32}$/);
  assert.equal(calls[2].url, playerPage);
  const api = new URL(calls[3].url);
  assert.equal(api.origin + api.pathname, "https://player.example/api/resolve.php");
  assert.deepEqual([...api.searchParams], [["token", "synthetic-token"]]);
});

test("HTML without a verifiable media URL does not become a candidate", async () => {
  const channel = createHttpChannel({
    id: "generic-test",
    name: "通用测试",
    endpoint: "https://generic.example.com/?url=",
  });
  await assert.rejects(
    resolveHttpChannel(channel, SOURCE, {
      request: async () => ({ text: "<html><body>no media</body></html>" }),
    }),
    { code: "PARSE_FAILED" },
  );
  await assert.rejects(
    resolveHttpChannel(channel, SOURCE, { request: async () => { throw new Error("timeout"); } }),
    { code: "UPSTREAM_ERROR" },
  );
});

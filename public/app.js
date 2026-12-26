import { stripAdBlocks } from "/ad-filter.js";
import { splitDanmakuText } from "/danmaku-text.js";
import { createLineBook, shouldPreemptLine } from "/line-book.js";
import { readResolveStream } from "/resolve-stream.js";
import { createStallMonitor, needsBackupSegment } from "/stall-monitor.js";
import { cloudflareMediaUrl, createMediaLoaderClass, retryNativeRelay, shouldRetryWithHkRelay } from "/media-loader.js";
import { clearMediaPreference, createMediaRoute } from "/media-route.js";
import { filterSiteSearchSites, isOlevodAccessAllowed, isOlevodVideoUrl } from "/olevod-access.js";

window.renderArtDanmaku = function renderArtDanmaku(item) {
  const el = item?.$ref;
  if (!el) return;
  const parts = splitDanmakuText(item.text);
  if (!parts.some((part) => part.type === "image")) {
    el.textContent = item.text || "";
    return;
  }
  el.replaceChildren();
  for (const part of parts) {
    if (part.type === "text") {
      if (part.value) el.append(document.createTextNode(part.value));
      continue;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.referrerPolicy = "no-referrer";
    img.src = part.src;
    img.style.cssText = "height:1.4em;width:1.4em;object-fit:contain;vertical-align:middle;";
    el.append(img);
  }
};

(() => {
  const form = document.querySelector("#parse-form");
  const brandLink = document.querySelector(".brand");
  const input = document.querySelector("#url-input");
  const clearInputBtn = document.querySelector("#clear-input-button");
  const submit = document.querySelector("#submit-button");
  const status = document.querySelector("#status");
  const result = document.querySelector("#result");
  const player = document.querySelector("#player");
  const videoTitle = document.querySelector("#video-title");
  const expiry = document.querySelector("#expiry");

  // 新增界面元素
  const homeStage = document.querySelector("#home-stage");
  const recentWatchList = document.querySelector("#recent-watch-list");
  const homeOpenHistoryBtn = document.querySelector("#home-open-history");
  const historyToggleBtn = document.querySelector("#history-toggle-button");
  const historyModal = document.querySelector("#history-modal");
  const closeHistoryBtn = document.querySelector("#close-history-button");
  const clearHistoryBtn = document.querySelector("#clear-history-button");
  const historyList = document.querySelector("#history-list");

  const searchHistory = document.querySelector("#search-history");
  const searchHistoryList = document.querySelector("#search-history-list");
  const clearSearchHistoryBtn = document.querySelector("#clear-search-history");

  const searchSection = document.querySelector("#search-section");
  const searchGrid = document.querySelector("#search-grid");
  const searchChannelSelect = document.querySelector("#search-channel");
  const SEARCH_CHANNEL_KEY = "videoshow_search_channel_v1";
  const SITE_SEARCH_CACHE_KEY = "videoshow_site_search_cache_v1";
  const SITE_SEARCH_CACHE_LIMIT = 8;
  const searchCount = document.querySelector("#search-count");
  const siteSearchPage = document.querySelector("#site-search-page");
  const siteSearchHeading = document.querySelector("#site-search-heading");
  const siteSearchSummary = document.querySelector("#site-search-summary");
  const siteSearchTabs = document.querySelector("#site-search-tabs");
  const siteSearchList = document.querySelector("#site-search-list");
  const closeSiteSearchBtn = document.querySelector("#close-site-search");
  const resultBackSearchBtn = document.querySelector("#result-back-search");

  const loadingOverlay = document.querySelector("#loading-overlay");
  const loadingText = document.querySelector("#loading-text");
  const episodesBar = document.querySelector("#episodes-bar");
  const platformBar = document.querySelector("#platform-bar");
  const episodesScroll = document.querySelector("#episodes-scroll");
  const currentEpisodeText = document.querySelector("#current-episode-text");
  const allEpisodesBtn = document.querySelector("#all-episodes-button");
  const episodesModal = document.querySelector("#episodes-modal");
  const closeEpisodesBtn = document.querySelector("#close-episodes-button");
  const episodesGrid = document.querySelector("#episodes-grid");
  const episodesModalTitle = document.querySelector("#episodes-modal-title");
  const PLAYBACK_RATES = [0.5, 0.8, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2, 2.5, 3];
  // 播放器上的快进/快退按钮步长，与 Artplayer 默认键盘 SEEK_STEP(5s) 区分开。
  const SEEK_BUTTON_STEP = 10;
  // 手机端与电脑端两套播放器及弹幕配置：手机端收起画中画以保住网页全屏/全屏按钮空间，并缩小弹幕默认字号。
  const PLAYER_PRESETS = {
    desktop: {
      pip: true,
      seekIconSize: 22,
      danmakuFontSize: 20,
      danmakuFullscreenFontSize: 20,
      danmakuSpeed: 7.5,
      danmakuMargin: [10, "25%"],
      danmakuOpacity: 1,
      danmakuMount: undefined,
    },
    mobile: {
      pip: false,
      seekIconSize: 18,
      danmakuFontSize: 13,
      danmakuFullscreenFontSize: 17,
      danmakuSpeed: 7.5,
      danmakuMargin: [6, "25%"],
      danmakuOpacity: 0.92,
      danmakuMount: "#danmaku-mount",
    },
  };

  function isMobilePlayback() {
    try {
      if (window.Artplayer?.utils?.isMobile) return true;
      if (navigator.userAgentData?.mobile) return true;
      return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
    } catch {
      return false;
    }
  }

  function currentPlayerPreset() {
    const narrow = window.matchMedia?.("(max-width: 640px)")?.matches;
    return narrow || isMobilePlayback() ? PLAYER_PRESETS.mobile : PLAYER_PRESETS.desktop;
  }

  function isQuarkBrowser() {
    try {
      return /Quark\//i.test(navigator.userAgent || "");
    } catch {
      return false;
    }
  }

  // Artplayer 默认只设置 playsInline / webkit-playsinline 属性，
  // 夸克、UC 等接管原生视频的内核还会读取原始 HTML 属性（尤其 X5 同层播放属性）。
  // 在 set 播放地址之前补齐，尽量让弹幕层留在视频上层。
  function applyInlineVideoAttrs(video) {
    if (!video || typeof video.setAttribute !== "function") return;
    const attrs = {
      playsinline: "true",
      "webkit-playsinline": "true",
    };
    if (isQuarkBrowser()) {
      attrs["x5-playsinline"] = "true";
      attrs["x5-video-player-type"] = "h5";
      attrs["x5-video-orientation"] = "portrait";
    }
    for (const [name, value] of Object.entries(attrs)) {
      try {
        video.setAttribute(name, value);
      } catch {}
    }
  }
  const autoplayNextInput = document.querySelector("#autoplay-next");
  const autoplayToggle = autoplayNextInput?.closest(".autoplay-toggle");
  const AUTOPLAY_NEXT_KEY = "videoshow_autoplay_next_v1";

  let art = null;
  let currentMedia = null; // 当前播放的完整上下文信息
  let progressSaveTimer = 0;
  let stallTimer = 0;
  let switchingLine = false;
  // 当前播放器的看门狗重启函数：换线成功后对新线路重新计时（起播阶段重新开始）。
  let resumeWatchdog = null;
  // 换线中新线路出现致命错误时，用它让本次尝试立即失败并进入下一个候选，否则会一直等下去。
  let rejectSwitch = null;
  // 新线路连续这么久没有任何数据进展（清单、分片都没有动静）就视为本次换线失败；
  // 有数据在下载时放宽到上限，慢但健康的线路不会被误杀。
  const SWITCH_IDLE_MS = 12000;
  const SWITCH_MAX_MS = 24000;
  // 一直没有线路到达时，这么久之后提示用户仍在继续尝试（不终止解析）。
  const SLOW_RESOLVE_HINT_MS = 30000;
  // 换线时解析仍在进行，最多等这么久新线路。
  const LATE_LINE_WAIT_MS = 30000;
  // 当前解析会话：线路簿、事件流游标、标题等；换集或重新解析时关闭。
  let activeSession = null;
  // 视图栈：home / api / site / player。site 搜索结果按关键词缓存在 sessionStorage，返回时直接恢复。
  const siteSearchCaches = new Map();
  let currentView = "home";
  let activeSiteSearchKeyword = "";
  let navigationEpoch = 0;
  let loadingRequestId = 0;

  const devModal = document.querySelector("#dev-modal");
  const devConsoleToggle = document.querySelector("#dev-console-toggle");
  const closeDevModalBtn = document.querySelector("#close-dev-modal");
  const devAuthGate = document.querySelector("#dev-auth-gate");
  const devAuthForm = document.querySelector("#dev-auth-form");
  const devPasswordInput = document.querySelector("#dev-password-input");
  const devAuthError = document.querySelector("#dev-auth-error");
  const devConsoleBody = document.querySelector("#dev-console-body");

  const devTabPlayback = document.querySelector("#dev-tab-playback");
  const devTabHealth = document.querySelector("#dev-tab-health");
  const devTabManage = document.querySelector("#dev-tab-manage");
  const devPanelPlayback = document.querySelector("#dev-panel-playback");
  const devPanelHealth = document.querySelector("#dev-panel-health");
  const devPanelManage = document.querySelector("#dev-panel-manage");

  const devRefreshHealthBtn = document.querySelector("#dev-refresh-health");
  const devSyncRemoteBtn = document.querySelector("#dev-sync-remote");
  const devHealthSummary = document.querySelector("#dev-health-summary");
  const devHealthList = document.querySelector("#dev-health-list");

  const devChannelAddForm = document.querySelector("#dev-channel-add-form");
  const devChannelItems = document.querySelector("#dev-channel-items");
  const channelFormTip = document.querySelector("#channel-form-tip");

  const DEV_AUTH_SESSION_KEY = "videoshow_dev_authed_v1";
  const DEV_AUTH_PWD_KEY = "videoshow_dev_pwd_v1";
  const DEFAULT_DEV_PASSWORD = "adminysdev";

  function getDevPassword() {
    try {
      return sessionStorage.getItem(DEV_AUTH_PWD_KEY) || DEFAULT_DEV_PASSWORD;
    } catch {
      return DEFAULT_DEV_PASSWORD;
    }
  }

  function escapeHtml(raw) {
    return String(raw ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const devlogList = document.querySelector("#devlog-list");
  const devlogCount = document.querySelector("#devlog-count");
  const devlogClear = document.querySelector("#devlog-clear");
  const DEVLOG_LIMIT = 200;
  const devlogEntries = [];

  function devlogValue(value) {
    if (value === null || value === undefined || value === "") return "-";
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "-";
    if (typeof value === "boolean") return value ? "yes" : "no";
    if (Array.isArray(value)) return value.map(devlogValue).join(",");
    if (typeof value === "object") {
      return Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => `${key}=${devlogValue(item)}`)
        .join(" ");
    }
    return String(value);
  }

  function renderDevlog() {
    if (!devlogList) return;
    const fragment = document.createDocumentFragment();
    for (const entry of devlogEntries) {
      const item = document.createElement("li");
      item.className = `devlog-item${entry.level === "warn" ? " is-warn" : entry.level === "error" ? " is-error" : ""}`;
      const time = document.createElement("span");
      time.className = "t";
      time.textContent = entry.time;
      const event = document.createElement("span");
      event.className = "e";
      event.textContent = entry.event;
      const detail = document.createElement("span");
      detail.className = "d";
      detail.textContent = entry.detail ? ` ${entry.detail}` : "";
      item.append(time, event, detail);
      fragment.append(item);
    }
    devlogList.replaceChildren(fragment);
    if (devlogCount) {
      devlogCount.textContent = String(devlogEntries.length);
      devlogCount.hidden = devlogEntries.length === 0;
    }
  }

  function devlog(event, detail = "", level = "info") {
    devlogEntries.push({
      time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      event,
      detail: typeof detail === "string" ? detail : devlogValue(detail),
      level,
    });
    if (devlogEntries.length > DEVLOG_LIMIT) devlogEntries.shift();
    renderDevlog();
  }

  function formatReason(line) {
    if (!line) return "首选可用";
    const parts = [];
    if (line.snapshot) parts.push("短时效线路，已取得清单快照");
    if (line.verified === false) parts.push("服务端未校验");
    if (typeof line.ttfbMs === "number" && Number.isFinite(line.ttfbMs)) {
      parts.push(`首包 ${Math.round(line.ttfbMs)}ms`);
    } else if (line.unmeasured) {
      parts.push("测速未完成");
    }
    return parts.length ? `最先到达的可用线路（${parts.join("，")}）` : "最先到达的可用线路";
  }

  function devlogSelection(data) {
    const line = data.line;
    const provider = line?.provider || data.provider || "未知";
    const host = line?.host || hostOf(data.playUrl);
    devlog("已选择线路", `【${provider}】(主机: ${host || "-"} | 原因: ${formatReason(line)})`, "info");
  }

  if (devlogClear) {
    devlogClear.addEventListener("click", () => {
      devlogEntries.length = 0;
      renderDevlog();
    });
  }

  /* =========================================================================
     Channel Console (控制台、密码鉴权、Tab 切换与渠道维护)
     ========================================================================= */
  let devConsoleAuthed = false;
  try {
    devConsoleAuthed = sessionStorage.getItem(DEV_AUTH_SESSION_KEY) === "1";
  } catch {}

  function openDevConsole() {
    if (!devModal) return;
    devModal.hidden = false;
    if (devConsoleAuthed) {
      devAuthGate.hidden = true;
      devConsoleBody.hidden = false;
      renderHealthTab();
      renderManageTab();
    } else {
      devAuthGate.hidden = false;
      devConsoleBody.hidden = true;
      devPasswordInput.value = "";
      devAuthError.hidden = true;
      setTimeout(() => devPasswordInput.focus(), 50);
    }
  }

  function closeDevConsole() {
    if (devModal) devModal.hidden = true;
  }

  devConsoleToggle?.addEventListener("click", openDevConsole);
  closeDevModalBtn?.addEventListener("click", closeDevConsole);
  devModal?.addEventListener("click", (e) => {
    if (e.target === devModal) closeDevConsole();
  });

  devAuthForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwd = devPasswordInput.value.trim();
    // 双重校验：优先走后端验证，若离线/服务异常则本地校验兜底
    let verified = false;
    try {
      const res = await fetch("/api/dev/auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: pwd })
      });
      const data = await res.json();
      verified = res.ok && data?.ok === true;
    } catch {
      verified = pwd === DEFAULT_DEV_PASSWORD;
    }

    if (verified) {
      devConsoleAuthed = true;
      try {
        sessionStorage.setItem(DEV_AUTH_SESSION_KEY, "1");
        sessionStorage.setItem(DEV_AUTH_PWD_KEY, pwd);
      } catch {}
      devAuthError.hidden = true;
      devAuthGate.hidden = true;
      devConsoleBody.hidden = false;
      renderHealthTab();
      renderManageTab();
    } else {
      devAuthError.hidden = false;
      devPasswordInput.select();
    }
  });

  function switchDevTab(activeTab) {
    const tabs = [
      { tab: devTabPlayback, panel: devPanelPlayback },
      { tab: devTabHealth, panel: devPanelHealth },
      { tab: devTabManage, panel: devPanelManage },
    ];
    for (const item of tabs) {
      const match = item.tab === activeTab;
      item.tab?.classList.toggle("is-active", match);
      if (item.panel) item.panel.hidden = !match;
    }
    if (activeTab === devTabHealth) renderHealthTab();
    if (activeTab === devTabManage) renderManageTab();
  }

  devTabPlayback?.addEventListener("click", () => switchDevTab(devTabPlayback));
  devTabHealth?.addEventListener("click", () => switchDevTab(devTabHealth));
  devTabManage?.addEventListener("click", () => switchDevTab(devTabManage));

  async function fetchChannelsStatus() {
    const res = await fetch("/api/channels");
    const json = await res.json();
    return json?.data || { channels: [] };
  }

  async function renderHealthTab() {
    if (!devHealthList || !devHealthSummary) return;
    devHealthList.innerHTML = '<p class="status loading">正在加载渠道健康账本…</p>';
    try {
      const data = await fetchChannelsStatus();
      const channels = data.channels || [];
      const activeCount = channels.filter(c => c.state === "active").length;
      const removedCount = channels.filter(c => c.state === "removed").length;
      const totalAttempts = channels.reduce((sum, c) => sum + (c.today?.attempts || 0), 0);
      const totalSuccesses = channels.reduce((sum, c) => sum + (c.today?.successes || 0), 0);

      devHealthSummary.innerHTML = `
        <div class="health-stat-card">
          <div class="health-stat-label">活跃渠道数</div>
          <div class="health-stat-value">${activeCount} <span class="health-stat-sub">/ ${channels.length}</span></div>
        </div>
        <div class="health-stat-card">
          <div class="health-stat-label">今日总调用 / 成功</div>
          <div class="health-stat-value">${totalAttempts} <span class="health-stat-sub is-accent">/ ${totalSuccesses}</span></div>
        </div>
        <div class="health-stat-card">
          <div class="health-stat-label">已熔断清理渠道</div>
          <div class="health-stat-value is-danger">${removedCount}</div>
        </div>
      `;

      if (!channels.length) {
        devHealthList.innerHTML = '<p class="status">暂无任何渠道记录</p>';
        return;
      }

      devHealthList.innerHTML = channels.map(c => {
        const stateClass = c.state === "active" ? "is-active" : c.state === "removed" ? "is-removed" : "is-disabled";
        const stateText = c.state === "active" ? "正常运行" : c.state === "removed" ? "已熔断剔除" : "已停用";
        const unavailDays = (c.unavailableDays || []).join(", ") || "无";
        return `
          <div class="channel-item-row">
            <div class="channel-item-main">
              <div class="channel-item-title">
                <span>${escapeHtml(c.name)}</span>
                <span class="channel-type-badge">${escapeHtml(c.id)}</span>
                <span class="channel-state-badge ${stateClass}">${stateText}</span>
              </div>
              <div class="channel-item-endpoint">
                今日调用: ${c.today?.attempts || 0}次 (成功 ${c.today?.successes || 0}次) · 不可用自然日: ${escapeHtml(unavailDays)} ${c.reason ? `· 原因: ${escapeHtml(c.reason)}` : ""}
              </div>
            </div>
          </div>
        `;
      }).join("");
    } catch (err) {
      devHealthList.innerHTML = `<p class="status error">加载失败: ${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`;
    }
  }

  devRefreshHealthBtn?.addEventListener("click", renderHealthTab);

  devSyncRemoteBtn?.addEventListener("click", async () => {
    devSyncRemoteBtn.disabled = true;
    devSyncRemoteBtn.textContent = "同步中…";
    try {
      const res = await fetch("/api/channels/sync", {
        method: "POST",
        headers: { "x-dev-password": getDevPassword() },
      });
      const json = await res.json();
      if (!json?.ok) throw new Error(json?.error?.message || "同步失败");
      await renderHealthTab();
      await renderManageTab();
      alert(json.data?.refreshed ? "源头已同步并更新渠道" : "源头同步完成（无配置地址或已是最新）");
    } catch (err) {
      alert(`同步失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      devSyncRemoteBtn.disabled = false;
      devSyncRemoteBtn.textContent = "手动同步源头";
    }
  });

  async function renderManageTab() {
    if (!devChannelItems) return;
    devChannelItems.innerHTML = '<p class="status loading">正在加载渠道配置…</p>';
    try {
      const data = await fetchChannelsStatus();
      const channels = data.channels || [];
      if (!channels.length) {
        devChannelItems.innerHTML = '<p class="status">暂无渠道配置</p>';
        return;
      }
      devChannelItems.innerHTML = channels.map(c => {
        const stateClass = c.state === "active" ? "is-active" : c.state === "removed" ? "is-removed" : "is-disabled";
        const stateText = c.state === "active" ? "启用中" : c.state === "removed" ? "已熔断" : "已停用";
        const safeId = escapeHtml(c.id);
        return `
          <div class="channel-item-row" data-channel-id="${safeId}">
            <div class="channel-item-main">
              <div class="channel-item-title">
                <span>${escapeHtml(c.name)}</span>
                <span class="channel-type-badge">${safeId}</span>
                <span class="channel-state-badge ${stateClass}">${stateText}</span>
              </div>
            </div>
            <div class="channel-item-actions">
              ${c.state === "active"
                ? `<button type="button" class="ghost-button mini-button danger-ghost channel-disable-btn" data-id="${safeId}">禁用</button>`
                : `<button type="button" class="ghost-button mini-button channel-enable-btn" data-id="${safeId}">启用</button>`
              }
              ${c.custom
                ? `<button type="button" class="ghost-button mini-button danger-ghost channel-delete-btn" data-id="${safeId}">删除</button>`
                : ""
              }
            </div>
          </div>
        `;
      }).join("");

      devChannelItems.querySelectorAll(".channel-disable-btn").forEach(btn => {
        btn.addEventListener("click", () => toggleChannel(btn.dataset.id, false));
      });
      devChannelItems.querySelectorAll(".channel-enable-btn").forEach(btn => {
        btn.addEventListener("click", () => toggleChannel(btn.dataset.id, true));
      });
      devChannelItems.querySelectorAll(".channel-delete-btn").forEach(btn => {
        btn.addEventListener("click", () => deleteChannel(btn.dataset.id));
      });
    } catch (err) {
      devChannelItems.innerHTML = `<p class="status error">加载失败: ${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`;
    }
  }

  async function toggleChannel(channelId, enable) {
    try {
      const res = await fetch("/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dev-password": getDevPassword(),
        },
        body: JSON.stringify({
          channels: [{ id: channelId, enabled: enable }]
        })
      });
      const json = await res.json();
      if (!json?.ok) throw new Error(json?.error?.message || "操作失败");
      renderManageTab();
      renderHealthTab();
    } catch (err) {
      alert(`更新渠道状态失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function deleteChannel(channelId) {
    try {
      const res = await fetch("/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dev-password": getDevPassword(),
        },
        body: JSON.stringify({
          channels: [{ id: channelId, deleted: true }]
        })
      });
      const json = await res.json();
      if (!json?.ok) throw new Error(json?.error?.message || "删除失败");
      renderManageTab();
      renderHealthTab();
    } catch (err) {
      alert(`删除渠道失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  devChannelAddForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.querySelector("#new-channel-id")?.value.trim().toLowerCase();
    const name = document.querySelector("#new-channel-name")?.value.trim();
    const type = document.querySelector("#new-channel-type")?.value;
    const endpoint = document.querySelector("#new-channel-endpoint")?.value.trim();

    channelFormTip.textContent = "正在提交…";
    channelFormTip.className = "channel-form-tip";

    try {
      const res = await fetch("/api/channels", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dev-password": getDevPassword(),
        },
        body: JSON.stringify({
          channels: [{ id, name, type, endpoint, enabled: true }]
        })
      });
      const json = await res.json();
      if (!json?.ok || json?.data?.rejected?.length) {
        const reason = json?.data?.rejected?.[0]?.reason || json?.error?.message || "添加失败";
        throw new Error(reason);
      }
      channelFormTip.textContent = "添加成功";
      channelFormTip.className = "channel-form-tip is-success";
      devChannelAddForm.reset();
      renderManageTab();
      renderHealthTab();
    } catch (err) {
      channelFormTip.textContent = `失败: ${err instanceof Error ? err.message : String(err)}`;
      channelFormTip.className = "channel-form-tip is-error";
    }
  });

  devlog("初始化", "选择规则：可用优先 > 已验证优先 > score 高 > TTFB 低；冰豆仅在无可用主线路时回退");

  if (autoplayNextInput) {
    try {
      autoplayNextInput.checked = localStorage.getItem(AUTOPLAY_NEXT_KEY) !== "0";
    } catch {
      autoplayNextInput.checked = true;
    }
    autoplayNextInput.addEventListener("change", () => {
      try {
        localStorage.setItem(AUTOPLAY_NEXT_KEY, autoplayNextInput.checked ? "1" : "0");
      } catch {}
      devlog("自动下一集", { enabled: autoplayNextInput.checked }, "info");
    });
  }

  const channelButtons = Array.from(document.querySelectorAll(".channel-option"));
  function syncChannelButtons(value) {
    for (const btn of channelButtons) {
      const active = btn.dataset.channel === value;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }

  function reflectSearchChannel(channel) {
    if (!searchChannelSelect) return;
    const value = channel === "api" ? "api" : "sites";
    searchChannelSelect.value = value;
    syncChannelButtons(value);
  }

  if (searchChannelSelect) {
    try {
      searchChannelSelect.value = localStorage.getItem(SEARCH_CHANNEL_KEY) === "api" ? "api" : "sites";
    } catch {
      searchChannelSelect.value = "sites";
    }
    syncChannelButtons(searchChannelSelect.value);

    for (const btn of channelButtons) {
      btn.addEventListener("click", () => {
        const next = btn.dataset.channel === "api" ? "api" : "sites";
        if (searchChannelSelect.value === next) return;
        searchChannelSelect.value = next;
        searchChannelSelect.dispatchEvent(new Event("change"));
      });
    }

    searchChannelSelect.addEventListener("change", () => {
      const channel = searchChannelSelect.value === "api" ? "api" : "sites";
      syncChannelButtons(channel);
      try {
        localStorage.setItem(SEARCH_CHANNEL_KEY, channel);
      } catch {}
      devlog("搜索渠道", { channel: channel === "sites" ? "视频网站" : "API 渠道" }, "info");
    });
  }

  function clearStallTimer() {
    if (!stallTimer) return;
    // 同一个句柄既可能是 timeout（换线前的守卫）也可能是 interval（播放看门狗），两种都要清。
    window.clearTimeout(stallTimer);
    window.clearInterval(stallTimer);
    stallTimer = 0;
  }

  // 播放器上的快进/快退按钮。手机上没有物理键盘，默认的方向键快进不可用，
  // 所以在控制区追加两个可点按钮，每次跳转 SEEK_BUTTON_STEP 秒。
  // 使用与 Artplayer 控制栏一致的 SVG 图标与样式。
  function seekButton(name, step, label, svgPaths, index, iconSize = 22) {
    return {
      name,
      position: "right",
      index,
      tooltip: label,
      html: `<i class="art-icon art-icon-${name} seek-icon-wrap"><svg viewBox="0 0 24 24" width="${iconSize}" height="${iconSize}" fill="currentColor">${svgPaths}</svg></i>`,
      click: () => {
        if (!art || switchingLine) return;
        const duration = Number(art.duration);
        const current = Number(art.currentTime) || 0;
        // 跳转目标夹在 [0, duration]，避免快退到负值或快进越过片尾。
        const target = Math.min(
          Number.isFinite(duration) && duration > 0 ? duration : Infinity,
          Math.max(0, current + step),
        );
        art.currentTime = target;
        art.notice.show = `${label} ${formatTime(Math.abs(target - current))}`;
        devlog("快进快退", { action: label, from: Math.round(current), to: Math.round(target) }, "info");
      },
    };
  }

  // 弹幕插件的渲染循环门控在 art.playing 上，而 Artplayer 的 playing 定义要求
  // readyState > 2（HAVE_FUTURE_DATA）。缓冲一耗尽，art.playing 变为 false，
  // 插件立即停止推进与渲染，屏幕上最后一条弹幕也会一起消失。
  // 这里接管 art.playing：只要用户确实想看（已播放过且未暂停未结束）就视为正在播放，
  // 让画面卡顿时弹幕保持静止显示，而不是整层不见。
  function keepDanmakuVisibleDuringStall(instance) {
    if (!instance) return;
    let startedPlaying = false;
    instance.on("video:playing", () => {
      startedPlaying = true;
    });
    // Artplayer 把 playing 定义为不可配置的 getter（defineProperty 会抛
    // "Cannot redefine property"），所以不能直接覆盖；改为拦截原型链上的读取。
    const proto = Object.getPrototypeOf(instance);
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, "playing");
    if (!descriptor || typeof descriptor.get !== "function") return;
    Object.defineProperty(proto, "playing", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const value = descriptor.get.call(this);
        if (value) return true;
        // 原判定为 false 时再判断是否只是卡顿：用户确实想看且没暂停，就仍然算正在播放。
        const video = this.template?.$video;
        if (!video) return false;
        if (video.paused || video.ended) return false;
        return startedPlaying || video.currentTime > 0;
      },
    });
  }

  /* =========================================================================
     1. 播放历史与断点持久化 Store
     ========================================================================= */
  const HISTORY_KEY = "videoshow_playback_history_v1";
  const ACTIVE_PLAYBACK_KEY = "videoshow_active_playback_v1";
  const SEARCH_HISTORY_KEY = "videoshow_search_history_v1";
  const MAX_HISTORY_ITEMS = 50;
  const MAX_SEARCH_HISTORY = 16;

  const ActivePlayback = {
    getId() {
      try {
        return localStorage.getItem(ACTIVE_PLAYBACK_KEY) || "";
      } catch {
        return "";
      }
    },
    setId(id) {
      if (!id) return;
      try {
        localStorage.setItem(ACTIVE_PLAYBACK_KEY, id);
      } catch {}
    },
    clear() {
      try {
        localStorage.removeItem(ACTIVE_PLAYBACK_KEY);
      } catch {}
    },
  };

  const HistoryStore = {
    getAll() {
      try {
        const raw = localStorage.getItem(HISTORY_KEY);
        if (!raw) return [];
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    },
    get(id) {
      if (!id) return null;
      return this.getAll().find((item) => item.id === id) || null;
    },
    save(item) {
      if (!item?.id) return;
      try {
        let list = this.getAll();
        const now = Date.now();
        const existingIndex = list.findIndex((x) => x.id === item.id);
        const previous = existingIndex >= 0 ? list[existingIndex] : null;
        const progress = { ...(previous?.progress || {}) };
        if (previous && !previous.progress && Number.isFinite(previous.currentTime)) {
          progress[progressKey(previous)] = {
            currentTime: previous.currentTime || 0,
            duration: previous.duration || 0,
          };
        }
        const key = progressKey(item);
        const existingSlot = progress[key];
        const hasValidProgress = Number.isFinite(item.duration) && item.duration > 0;
        const currentTime = hasValidProgress
          ? Math.floor(item.currentTime || 0)
          : (existingSlot?.currentTime || 0);
        const duration = hasValidProgress
          ? Math.floor(item.duration || 0)
          : (existingSlot?.duration || 0);
        progress[key] = { currentTime, duration };
        const record = {
          id: item.id,
          cat: item.cat ?? previous?.cat,
          titleId: item.titleId ?? previous?.titleId,
          baseTitle: cleanBaseTitle(item.baseTitle || previous?.baseTitle || item.title, item.episodeName),
          title: item.title || "未知视频",
          cover: item.cover || "",
          sourceUrl: item.sourceUrl || "",
          playUrl: item.playUrl || "",
          type: item.type || "m3u8",
          episodeName: item.episodeName || "",
          episodeIndex: typeof item.episodeIndex === "number" ? item.episodeIndex : 0,
          platforms: Array.isArray(item.platforms) ? item.platforms : (previous?.platforms || []),
          platformId: item.platformId ?? previous?.platformId ?? "",
          currentTime,
          duration,
          episodes: Array.isArray(item.episodes) ? item.episodes : [],
          progress,
          updatedAt: now,
        };

        if (existingIndex >= 0) {
          list[existingIndex] = { ...list[existingIndex], ...record, updatedAt: now };
        } else {
          list.unshift(record);
        }

        list.sort((a, b) => b.updatedAt - a.updatedAt);
        if (list.length > MAX_HISTORY_ITEMS) {
          list = list.slice(0, MAX_HISTORY_ITEMS);
        }
        localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
      } catch (err) {
        console.warn("保存播放历史失败", err);
      }
    },
    clear() {
      try {
        localStorage.removeItem(HISTORY_KEY);
      } catch {}
      ActivePlayback.clear();
    },
  };

  const SearchHistory = {
    getAll() {
      try {
        const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
        if (!raw) return [];
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list.filter((item) => typeof item === "string" && item.trim()) : [];
      } catch {
        return [];
      }
    },
    save(query) {
      const value = typeof query === "string" ? query.trim() : "";
      if (!value) return;
      try {
        const list = this.getAll().filter((item) => item !== value);
        list.unshift(value);
        localStorage.setItem(
          SEARCH_HISTORY_KEY,
          JSON.stringify(list.slice(0, MAX_SEARCH_HISTORY)),
        );
      } catch (err) {
        console.warn("保存搜索历史失败", err);
      }
    },
    remove(query) {
      try {
        const list = this.getAll().filter((item) => item !== query);
        localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list));
      } catch {}
    },
    clear() {
      try {
        localStorage.removeItem(SEARCH_HISTORY_KEY);
      } catch {}
    },
  };

  function progressKey(item) {
    const index = typeof item?.episodeIndex === "number" ? item.episodeIndex : 0;
    const episode = Array.isArray(item?.episodes) ? item.episodes[index] : null;
    return episode?.pageUrl || `index:${index}`;
  }

  function resumeTimeFor(record, item) {
    if (!record) return 0;
    const slot = record.progress?.[progressKey(item)]
      || (!record.progress && record.episodeIndex === (item.episodeIndex ?? 0)
        ? { currentTime: record.currentTime || 0, duration: record.duration || 0 }
        : null);
    if (!slot) return 0;
    if (slot.currentTime > 5 && slot.duration - slot.currentTime > 10) return slot.currentTime;
    return 0;
  }

  function renderSearchHistory() {
    if (!searchHistory || !searchHistoryList) return;
    const keyword = input.value.trim().toLowerCase();
    const items = SearchHistory.getAll().filter((item) =>
      keyword ? item.toLowerCase().includes(keyword) : true,
    );
    searchHistoryList.innerHTML = "";
    if (!items.length) {
      searchHistory.hidden = true;
      return;
    }
    for (const query of items) {
      const row = document.createElement("div");
      row.className = "search-history-item";

      const button = document.createElement("button");
      button.type = "button";
      button.className = "search-history-query";
      button.textContent = query;
      button.title = query;
      button.addEventListener("click", () => {
        input.value = query;
        if (clearInputBtn) clearInputBtn.hidden = false;
        searchHistory.hidden = true;
        form.requestSubmit();
      });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "search-history-remove";
      remove.setAttribute("aria-label", `删除 ${query}`);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        SearchHistory.remove(query);
        renderSearchHistory();
        input.focus();
      });

      row.append(button, remove);
      searchHistoryList.appendChild(row);
    }
    searchHistory.hidden = false;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
    const sec = Math.floor(seconds);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    if (h > 0) {
      return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function setStatus(message, kind = "") {
    status.textContent = message;
    status.className = kind ? `status ${kind}` : "status";
  }

  function setLoading(loading, message = "") {
    submit.disabled = loading;
    submit.textContent = loading ? "解析中…" : "搜索 / 解析";
    form.setAttribute("aria-busy", String(loading));
    if (loadingOverlay) {
      loadingOverlay.classList.remove("loading-preview");
      if (loading) {
        if (loadingText && message) loadingText.textContent = message;
        loadingOverlay.hidden = false;
      } else {
        loadingOverlay.hidden = true;
      }
    }
  }

  // 每个异步流程持有自己的 loading id：旧请求晚到不能把新请求的遮罩关掉。
  function beginLoading(message) {
    const id = ++loadingRequestId;
    setLoading(true, message);
    return id;
  }

  function endLoading(id) {
    if (id !== loadingRequestId) return;
    loadingRequestId += 1;
    setLoading(false);
  }

  function cancelLoading() {
    clearSubmitPreview();
    loadingRequestId += 1;
    setLoading(false);
  }

  // 移动端浏览器/输入法可能延迟 submit 事件；在按下按钮的 pointerdown 阶段就先给出
  // 遮罩与按钮反馈，同时保持按钮可点击（预览层 pointer-events:none），避免点击被遮罩吞掉。
  let submitPreviewActive = false;
  let submitPreviewTimer = 0;

  function searchLoadingMessage(query) {
    if (isUrl(query)) return "正在解析视频链接，请稍候…";
    const channel = searchChannelSelect?.value === "api" ? "api" : "sites";
    return channel === "sites"
      ? `正在通过视频网站搜索《${query}》，请稍候…`
      : `正在通过 API 渠道搜索《${query}》，请稍候…`;
  }

  function clearSubmitPreview() {
    submitPreviewActive = false;
    if (submitPreviewTimer) {
      window.clearTimeout(submitPreviewTimer);
      submitPreviewTimer = 0;
    }
  }

  function cancelSubmitPreview() {
    if (!submitPreviewActive) return;
    clearSubmitPreview();
    if (!submit.disabled) {
      submit.textContent = "搜索 / 解析";
      form.setAttribute("aria-busy", "false");
      if (loadingOverlay) {
        loadingOverlay.classList.remove("loading-preview");
        loadingOverlay.hidden = true;
      }
    }
  }

  function previewSubmitLoading() {
    if (submitPreviewActive || submit.disabled) return;
    const query = input.value.trim();
    if (!query) return;
    submitPreviewActive = true;
    submit.textContent = "解析中…";
    form.setAttribute("aria-busy", "true");
    if (loadingOverlay) {
      loadingOverlay.classList.add("loading-preview");
      if (loadingText) loadingText.textContent = searchLoadingMessage(query);
      loadingOverlay.hidden = false;
    }
    if (submitPreviewTimer) window.clearTimeout(submitPreviewTimer);
    submitPreviewTimer = window.setTimeout(cancelSubmitPreview, 5000);
  }

  function formatExpiry(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const formatted = new Intl.DateTimeFormat("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
    return `有效期至 ${formatted}`;
  }

  function destroyPlayer() {
    if (art) {
      if (art.fullscreenWeb) {
        art.fullscreenWeb = false;
      }
      art.destroy(false);
      art = null;
    }
    const danmakuMountEl = document.querySelector("#danmaku-mount");
    if (danmakuMountEl) danmakuMountEl.replaceChildren();
    document.body.classList.remove("is-web-fullscreen");
  }

  // 出现误判时可在控制台执行 localStorage.setItem("videoshow.adFilter", "off") 关闭。
  function adFilterEnabled() {
    try {
      return localStorage.getItem("videoshow.adFilter") !== "off";
    } catch {
      return true;
    }
  }

  function filterPlaylistResponse(response, playlistUrl) {
    if (typeof response?.data !== "string") return response;
    try {
      const { text, removed } = stripAdBlocks(response.data, playlistUrl);
      if (!removed.length) return response;
      devlog("广告片段已移除", {
        blocks: removed.length,
        seconds: removed.reduce((sum, item) => sum + item.seconds, 0).toFixed(1),
        at: removed.map((item) => formatTime(item.at)).join(","),
        host: removed.map((item) => item.family).join(","),
        playHost: hostOf(playlistUrl),
      }, "warn");
      return { ...response, data: text };
    } catch {
      return response;
    }
  }

  // hls.js 的错误详情整理成换线记账用的证据，分级规则见 line-book.js 的 classifyFailure。
  function hlsEvidence(detail) {
    const text = String(detail?.details || "");
    const timeout = /TimeOut/i.test(text);
    const status = Number.isFinite(detail?.response?.code) ? detail.response.code : 0;
    if (/manifestLoad|levelLoad|playlistLoad/i.test(text)) {
      return { kind: "manifest", status, timeout };
    }
    if (/fragLoad/i.test(text)) {
      return {
        kind: "fragment",
        status,
        timeout,
        host: hostOf(detail?.frag?.url || detail?.response?.url || detail?.url),
      };
    }
    return { kind: "media" };
  }

  const proxyRelayHosts = new Map();
  const PROXY_RELAY_TTL_MS = 5 * 60 * 1000;
  let networkType = navigator.connection?.type;
  navigator.connection?.addEventListener?.("change", () => {
    if (networkType === navigator.connection.type) return;
    networkType = navigator.connection.type;
    clearMediaPreference();
    art?.mediaRoute?.cancel();
  });

  // 无 MSE 的设备只能走原生 HLS；欧乐 CDN 在大陆直连会 403。
  // 优先走 Cloudflare Worker 的 proxy 模式（与 MSE 路径同一边缘缓存），
  // 起播超时、持续断流或媒体错误时，同一线路可回退到本站中转一次。
  function nativePlaybackPlan(original, line, base) {
    if (line?.provider !== "olevod") return { primary: original, fallback: "" };
    let fallback = "";
    if (line.relayUrl?.startsWith("/api/media?")) {
      fallback = location.origin + line.relayUrl;
    } else {
      // 兼容仅下发快照地址的旧解析会话。
      const parsed = new URL(original, location.origin);
      if (parsed.origin === location.origin && parsed.pathname === "/api/snapshot") {
        parsed.searchParams.set("proxy", "1");
        fallback = parsed.toString();
      }
    }
    if (!fallback) {
      fallback = `${location.origin}/api/media?url=${encodeURIComponent(original)}&proxy=1`;
    }
    return { primary: `${cloudflareMediaUrl(original, base)}&proxy=1`, fallback };
  }

  function playM3u8(video, url, artInstance, line, onFatal, onAttached) {
    // Artplayer 在媒体错误后会延迟重连原地址，避免覆盖已启动的备用中转。
    if (artInstance.nativeRelay?.original === url && artInstance.nativeRelay.retried) return;
    artInstance.nativeRelay?.cancel?.();
    artInstance.nativeRelay = null;
    artInstance.mediaRoute?.cancel();
    artInstance.mediaRoute = null;
    artInstance.retryHlsRoute = null;
    const mobile = isMobilePlayback();
    const retry = mobile
      ? { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1500 }
      : { maxNumRetry: 2, retryDelayMs: 300, maxRetryDelayMs: 1000 };
    const directFirstByteMs = mobile ? 12000 : 4000;
    const directLoadMs = mobile ? 30000 : 8000;
    artInstance.activeHlsUrl = url;
    artInstance.hls?.destroy();
    artInstance.hls = null;
    // 下载进展计数：看门狗据此区分“一直没有数据”和“慢但在下载”。
    artInstance.loadCounter = 0;
    artInstance.manifestLoaded = false;
    onAttached?.();
    if (mobile && line?.provider === "olevod" && line.snapshot && line.verified &&
        url.startsWith(location.origin + "/api/snapshot?")) {
      artInstance.mediaRoute = createMediaRoute(url, video, (decision) => {
        if (art !== artInstance || artInstance.activeHlsUrl !== url) return;
        reportPlayback("playback.route", {
          provider: line.provider,
          episode: currentMedia?.episodeName || "",
          fromHost: hostOf(route.base),
          toHost: hostOf(decision.preferred?.base),
          reason: decision.timedOut ? "probe-timeout" : decision.results.length ? "measured" : "no-sample",
          samples: decision.results.map((r) => ({
            host: hostOf(r.base), family: r.family, speedKBps: Math.round(r.bytesPerSecond / 1024),
          })),
        });
        // hls.js 从下一个分片开始走优选入口。原生播放已出画面时等待实际断流再换清单。
        if (!decision.alternative || decision.preferred !== decision.alternative) return;
        if (artInstance.hls) {
          route.advance();
        } else if (!decision.active && video.readyState < 2 && !video.seeking && !video.paused) {
          artInstance.tryNativeRelay?.(video, "slow-download");
        }
      });
    }
    const route = artInstance.mediaRoute;
    if (!window.Hls?.isSupported()) {
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        const plan = nativePlaybackPlan(url, line, route?.base);
        if (plan.fallback) artInstance.nativeRelay = { original: url, ...plan, retried: false, usingHk: false };
        video.src = plan.primary;
        return;
      }
      onFatal?.("fatal", { kind: "media" });
      return;
    }

    // 备用中转只优先一段时间：本站到国内手机通常更慢，固定粘滞会把播放一直拖在慢线路上。
    const HK_RELAY_STICKY_MS = 30_000;
    let preferHkRelay = false;
    let preferHkUntil = 0;
    let cfFallbackRetried = false;
    const hkRelayPreferred = () => preferHkRelay && Date.now() < preferHkUntil;
    const setHkRelayPreferred = (value) => {
      preferHkRelay = Boolean(value);
      preferHkUntil = preferHkRelay ? Date.now() + HK_RELAY_STICKY_MS : 0;
    };
    const mobileSegment = (original, fragment) => {
      const cfUrl = cloudflareMediaUrl(original, route.base || undefined);
      const hkUrl = `${location.origin}/api/media?url=${encodeURIComponent(original)}`;
      const primary = hkRelayPreferred() ? hkUrl : cfUrl;
      return {
        primary,
        seeking: video.seeking && video.readyState < 2,
        onStart(segment) {
          artInstance.pendingSegment = segment;
        },
        onEnd(segment) {
          if (artInstance.pendingSegment === segment) artInstance.pendingSegment = null;
        },
        backup() {
          if (primary === hkUrl) return cfUrl;
          if (route.base && cloudflareMediaUrl(original, route.base) !== primary) {
            return cloudflareMediaUrl(original, route.base);
          }
          return route.alternative ? cloudflareMediaUrl(original, route.alternative) : hkUrl;
        },
        needsBackup: (stats, duration, elapsed) =>
          navigator.onLine !== false && needsBackupSegment(video, stats, duration, elapsed, fragment?.start),
        onResult({ url: winner, first, elapsedMs, bytes, backupStarted, backupAfterMs }) {
          if (!backupStarted || art !== artInstance || artInstance.activeHlsUrl !== url) return;
          if (!first) {
            setHkRelayPreferred(winner === hkUrl);
            if (route.alternative && winner === cloudflareMediaUrl(original, route.alternative)) route.advance();
          }
          reportPlayback("playback.recover", {
            provider: line.provider, episode: currentMedia?.episodeName || "",
            reason: first ? "segment-primary" : "segment-backup",
            fromHost: hostOf(primary), toHost: hostOf(winner),
            loaded: bytes, currentTime: video.currentTime,
            details: `segmentMs=${elapsedMs} backupAfterMs=${backupAfterMs}`,
          });
        },
      };
    };
    const BaseLoader = window.Hls.DefaultConfig?.loader;
    const MediaLoader = BaseLoader
      ? createMediaLoaderClass({
          BaseLoader,
          locationOrigin: location.origin,
          directFirstByteMs,
          directLoadMs,
          proxyRelayHosts,
          proxyRelayTtlMs: PROXY_RELAY_TTL_MS,
          adFilterEnabled,
          filterPlaylistResponse,
          getPreferHkRelay: () => hkRelayPreferred(),
          getMediaBase: () => route?.base,
          mobileSegment: route ? mobileSegment : null,
          nextMediaBase: (initial) => {
            if (!route?.base) return null;
            if (route.base !== initial) return route.base;
            return route.alternative && route.advance();
          },
          onProgress: () => {
            artInstance.loadCounter = (artInstance.loadCounter || 0) + 1;
          },
        })
      : null;
    const loader = MediaLoader || undefined;
    // 播放列表是起播的前提：域名不通时尽快报错，交给换线逻辑，而不是等 hls.js 默认的长超时与重试。
    const playlistPolicy = {
      default: {
        maxTimeToFirstByteMs: mobile ? 15000 : 6000,
        maxLoadTimeMs: mobile ? 30000 : 10000,
        timeoutRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 1, retryDelayMs: 300, maxRetryDelayMs: 1000 },
      },
    };
    const hls = new window.Hls({
      enableWorker: false,
      manifestLoadPolicy: playlistPolicy,
      playlistLoadPolicy: playlistPolicy,
      ...(loader ? { loader } : {}),
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: mobile ? 20000 : 8000,
          maxLoadTimeMs: mobile ? 90000 : 20000,
          timeoutRetry: retry,
          errorRetry: retry,
        },
      },
    });
    artInstance.hls = hls;
    if (route) {
      artInstance.retryHlsRoute = (reason) => {
        const segment = artInstance.pendingSegment;
        if (segment && (reason === "hard" || reason === "startup")) {
          segment.startBackup();
          return true;
        }
        if (hkRelayPreferred() || artInstance.hls !== hls) return false;
        const fromHost = hostOf(route.base);
        const next = route.advance();
        setHkRelayPreferred(!next);
        cfFallbackRetried = !next;
        const continueAt = video.currentTime || 0;
        try {
          hls.stopLoad();
          hls.startLoad(continueAt || -1);
        } catch {
          return false;
        }
        reportPlayback("playback.recover", {
          provider: line.provider, episode: currentMedia?.episodeName || "", reason, continueAt,
          fromHost, toHost: next ? hostOf(next) : location.host,
        });
        return true;
      };
    }
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      artInstance.manifestLoaded = true;
    });
    const hlsErrorCounts = new Map();
    const reportHlsError = (detail, evidence = null) => {
      const errorType = String(detail?.type || "");
      const details = String(detail?.details || "");
      const key = `${errorType}:${details}`;
      const count = hlsErrorCounts.get(key) || 0;
      if (count >= 3 || (hlsErrorCounts.size >= 20 && !hlsErrorCounts.has(key))) return;
      hlsErrorCounts.set(key, count + 1);
      const currentVideo = video;
      reportPlayback("playback.hls_error", {
        pageHost: hostOf(currentMedia?.sourceUrl || ""),
        playHost: playHostOf(url),
        provider: currentMedia?.provider || "",
        episode: currentMedia?.episodeName || "",
        errorType,
        details,
        fatal: Boolean(detail?.fatal),
        status: Number.isFinite(detail?.response?.code) ? detail.response.code : 0,
        errorMessage: String(detail?.error?.message || detail?.reason || "").slice(0, 160),
        host: evidence?.host || playHostOf(url),
        segmentHost: evidence?.host || "",
        readyState: currentVideo?.readyState ?? 0,
        paused: Boolean(currentVideo?.paused),
        currentTime: Number.isFinite(currentVideo?.currentTime) ? currentVideo.currentTime : 0,
      });
    };
    hls.on(window.Hls.Events.ERROR, (_event, detail) => {
      if (artInstance.hls !== hls || artInstance.activeHlsUrl !== url) return;
      if (!detail?.fatal) {
        // hls.js 微调播放位置时会短暂进入 seeking，已确认的缓冲耗尽可直接启动备用请求。
        if (detail?.details === "bufferStalledError" && !video.paused && !video.seeking &&
            !video.ended && navigator.onLine !== false) {
          artInstance.pendingSegment?.startBackup();
        }
        if (detail?.type === "networkError") {
          devlog("HLS 网络错误", {
            details: detail.details,
            status: detail.response?.code ?? 0,
            host: playHostOf(url),
          }, "warn");
        }
        reportHlsError(detail);
        return;
      }
      const evidence = hlsEvidence(detail);
      devlog("HLS 致命错误", {
        type: detail.type,
        details: detail.details,
        status: evidence.status ?? 0,
        host: playHostOf(url),
        ...(evidence.host ? { segmentHost: evidence.host } : {}),
      }, "error");
      reportHlsError(detail, evidence);
      if (detail.type === "networkError" && artInstance.retryHlsRoute?.("network-error")) {
        resumeWatchdog?.();
        return;
      }
      if (shouldRetryWithHkRelay(detail, currentMedia?.provider, cfFallbackRetried)) {
        cfFallbackRetried = true;
        setHkRelayPreferred(true);
        devlog("欧乐 Cloudflare 线路失败，改用本站中转重试", {
          details: detail.details,
          status: evidence.status ?? 0,
          host: playHostOf(url),
        }, "warn");
        const resumeAt = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : -1;
        try {
          hls.startLoad(resumeAt);
          return;
        } catch {
          // startLoad 失败时继续走原有的换线/失败处理。
        }
      }
      hls.destroy();
      artInstance.hls = null;
      // 播放列表（manifest/level）都取不到记为 unreachable，其余记为 fatal；
      // 具体该排除这条线路还是整个域名，由 evidence 决定。
      onFatal?.(evidence.kind === "manifest" ? "unreachable" : "fatal", evidence);
    });
  }

  function danmakuRequestEndpoint(endpoint) {
    if (!endpoint) return "";
    try {
      const url = new URL(endpoint, location.origin);
      const title = String(currentMedia?.baseTitle || "").trim();
      if (title && title !== "视频") url.searchParams.set("title", title);
      const episodes = Array.isArray(currentMedia?.episodes) ? currentMedia.episodes : [];
      let episode = null;
      const matched = /第\s*0*(\d+)\s*集/.exec(String(currentMedia?.episodeName || ""));
      if (matched) episode = Number(matched[1]);
      else if (episodes.length > 0 && Number.isInteger(currentMedia?.episodeIndex)) episode = currentMedia.episodeIndex + 1;
      if (Number.isInteger(episode) && episode >= 1 && episode <= 9999) {
        url.searchParams.set("episode", String(episode));
      }
      return `${url.pathname}${url.search}`;
    } catch {
      return endpoint;
    }
  }

  async function loadDanmaku(endpoint) {
    if (!endpoint) return [];
    const response = await fetch(endpoint, {
      headers: { accept: "application/json" },
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (err) {
      console.warn("danmaku response was not JSON", err);
    }
    if (!response.ok || !payload?.ok) {
      throw new Error(payload?.error?.message || "弹幕加载失败");
    }
    return payload.data.items || [];
  }

  function cleanBaseTitle(title, episodeName = "") {
    if (!title) return "视频";
    let cleaned = title.replace(/(\s+第\d+集|\s+全集|\s+正片)+/gi, "").trim();
    if (episodeName && cleaned.endsWith(` ${episodeName}`)) {
      cleaned = cleaned.slice(0, -episodeName.length - 1).trim();
    }
    return cleaned || title;
  }

  /* =========================================================================
     解析会话：读取 /api/resolve 事件流，线路陆续到达线路簿，第一条到达即可起播
     ========================================================================= */
  // 快照线路的 playUrl 是本站路径，播放器需要绝对地址；日志里要显示的是线路原始域名。
  const lineHosts = new Map();

  function playHostOf(url) {
    return lineHosts.get(url) || hostOf(url);
  }

  function normalizeLine(raw) {
    const playUrl = typeof raw.playUrl === "string" && raw.playUrl.startsWith("/")
      ? `${location.origin}${raw.playUrl}`
      : raw.playUrl;
    const line = { ...raw, playUrl };
    if (line.host) lineHosts.set(playUrl, line.host);
    return line;
  }

  function closeSession() {
    if (!activeSession) return;
    activeSession.closed = true;
    activeSession.controller.abort();
    activeSession.refreshController?.abort();
    activeSession = null;
  }

  function buildSessionData(session, line) {
    return {
      sourceUrl: session.url,
      playUrl: line.playUrl,
      type: line.type,
      provider: line.provider,
      line,
      session,
      title: session.meta?.title ?? null,
      cover: session.meta?.cover ?? null,
      expiresAt: Number.isFinite(line.expiresAtMs) ? new Date(line.expiresAtMs).toISOString() : null,
      danmaku: session.danmaku,
    };
  }

  // 一次事件的处理，初次解析和追加一轮共用。
  function handleSessionEvent(session, event) {
    session.cursor = event.id || session.cursor;
    const data = event.data || {};
    switch (event.type) {
      case "session":
        session.danmaku = data.danmaku || null;
        break;
      case "line": {
        const line = normalizeLine(data);
        if (!session.book.add(line)) break;
        devlog("收到线路", {
          provider: line.provider,
          host: line.host,
          segmentHost: line.segmentHost,
          snapshot: line.snapshot ? "yes" : "no",
          verified: line.verified ? "yes" : "no",
          ttfbMs: Number.isFinite(line.ttfbMs) ? Math.round(line.ttfbMs) : "-",
          round: line.round,
        }, "info");
        session.onLine?.(line);
        break;
      }
      case "meta":
        session.meta = data;
        session.onMeta?.(data);
        break;
      case "diagnostic":
        devlog("渠道诊断", {
          provider: data.provider,
          status: data.status,
          ms: data.ms,
          ...(data.playHost ? { host: data.playHost } : {}),
          ...(data.code ? { code: data.code } : {}),
          ...(data.message ? { message: data.message } : {}),
        }, data.status === "rejected" || data.status === "benchmark-rejected" ? "warn" : "info");
        break;
      case "round":
        devlog("解析轮次", { round: data.round }, "info");
        break;
      case "done":
        devlog("解析完成", { round: data.round, lines: data.lines, newLines: data.newLines, ms: data.ms }, "info");
        break;
      case "failed":
        session.failure = data;
        devlog("解析失败", { code: data.code, message: data.message }, "error");
        break;
      default:
        break;
    }
  }

  // 打开解析会话。第一条线路到达就返回可起播的 data，事件流继续在后台接收其余线路；
  // 全部渠道都失败才抛出错误。onSlow 在长时间没有线路时调用，只提示，不终止解析。
  function openSession(url, { onSlow } = {}) {
    closeSession();
    const controller = new AbortController();
    const session = {
      url,
      controller,
      book: createLineBook(),
      cursor: "",
      ended: false,
      failure: null,
      meta: null,
      danmaku: null,
      refreshing: null,
      refreshController: null,
      waiters: new Set(),
      onLine: null,
      onMeta: null,
      closed: false,
    };
    activeSession = session;
    devlog("解析请求", { host: hostOf(url) }, "info");
    return new Promise((resolve, reject) => {
      let settled = false;
      let pickScheduled = false;
      const slowTimer = window.setTimeout(() => {
        if (settled || session.closed) return;
        devlog("解析较慢", "30 秒内没有可用线路，继续等待…", "warn");
        onSlow?.();
      }, SLOW_RESOLVE_HINT_MS);
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(slowTimer);
        fn(value);
      };
      const pickBestLine = () => {
        pickScheduled = false;
        if (settled || session.closed) return;
        const best = session.book.next();
        if (best) settle(resolve, buildSessionData(session, best));
      };
      session.onLine = () => {
        for (const wake of [...session.waiters]) wake();
        // 等同一批 SSE 数据块里的所有线路都进入 line-book 后再选最优（对实时到达的线路无额外等待）。
        if (!settled && !pickScheduled) {
          pickScheduled = true;
          queueMicrotask(pickBestLine);
        }
      };
      readResolveStream({
        url,
        signal: controller.signal,
        onEvent: (event) => handleSessionEvent(session, event),
      })
        .then((outcome) => {
          session.ended = true;
          for (const wake of [...session.waiters]) wake();
          // 被新的解析取代（换集、重新提交）：调用方的加载状态已经由新请求接管，
          // 这个旧请求既不成功也不报错，保持挂起即可。
          if (outcome?.aborted) return;
          const best = session.book.next();
          if (best) {
            settle(resolve, buildSessionData(session, best));
            return;
          }
          settle(reject, new Error(session.failure?.message || "解析失败，请稍后重试。"));
        })
        .catch((err) => {
          session.ended = true;
          for (const wake of [...session.waiters]) wake();
          devlog("解析连接中断", err instanceof Error ? err.message : String(err), "error");
          const best = session.book.next();
          if (best) {
            settle(resolve, buildSessionData(session, best));
            return;
          }
          settle(reject, err instanceof Error ? err : new Error("解析失败，请稍后重试。"));
        });
    });
  }

  async function resolveLines(url) {
    if (isOlevodVideoUrl(url) && !(await isOlevodAccessAllowed())) {
      throw new Error("当前网络速度不足，欧乐线路无法流畅播放，请切换 Wi-Fi 或代理后重试。");
    }
    return openSession(url, {
      onSlow: () => {
        if (loadingText) loadingText.textContent = "暂未找到可用线路，仍在继续尝试，请稍候…";
      },
    });
  }

  // 等待会话里出现新线路或解析结束，最多等 timeoutMs。
  function waitForSessionActivity(session, timeoutMs) {
    return new Promise((resolve) => {
      let timer = 0;
      const wake = () => {
        window.clearTimeout(timer);
        session.waiters.delete(wake);
        resolve();
      };
      timer = window.setTimeout(wake, timeoutMs);
      session.waiters.add(wake);
    });
  }

  // 在原会话上追加一轮解析：服务端对同一页面的追加有最小间隔，被限流时不会产出新线路。
  function refreshSession(session) {
    if (session.refreshing) return session.refreshing;
    const controller = new AbortController();
    session.refreshController = controller;
    session.ended = false;
    session.failure = null;
    session.refreshing = readResolveStream({
      url: session.url,
      refresh: true,
      after: session.cursor,
      signal: controller.signal,
      onEvent: (event) => {
        handleSessionEvent(session, event);
        if (event.type === "line") for (const wake of [...session.waiters]) wake();
      },
    })
      .catch((err) => {
        devlog("追加解析失败", err instanceof Error ? err.message : String(err), "error");
      })
      .finally(() => {
        session.ended = true;
        session.refreshing = null;
        session.refreshController = null;
        for (const wake of [...session.waiters]) wake();
      });
    return session.refreshing;
  }

  // 选出下一条线路：线路簿里没有可用的但解析仍在进行时，先等后到的线路；
  // 仍然没有，再在原会话上追加一轮（每次换线最多一轮）。
  async function pickNextLine(session, state) {
    let chosen = session.book.next();
    if (!chosen && !session.ended) {
      devlog("等待后台线路", "解析仍在进行，等待新线路…", "warn");
      await waitForSessionActivity(session, LATE_LINE_WAIT_MS);
      chosen = session.book.next();
    }
    if (!chosen && !state.refreshed && !session.closed) {
      state.refreshed = true;
      devlog("候选已耗尽", "请求在原解析会话上追加一轮…", "warn");
      await refreshSession(session);
      chosen = session.book.next();
    }
    return chosen;
  }

  // 新线路要出数据才算换线成功：连续 SWITCH_IDLE_MS 没有下载进展，或总计超过 SWITCH_MAX_MS 就判失败。
  function watchSwitchProgress(instance) {
    let poll = 0;
    const promise = new Promise((_, reject) => {
      const startedAt = Date.now();
      let last = instance.loadCounter || 0;
      let idleSince = startedAt;
      poll = window.setInterval(() => {
        const current = instance.loadCounter || 0;
        const now = Date.now();
        if (current !== last) {
          last = current;
          idleSince = now;
        }
        if (now - idleSince >= SWITCH_IDLE_MS || now - startedAt >= SWITCH_MAX_MS) {
          reject(Object.assign(
            new Error(`新线路 ${Math.round((now - idleSince) / 1000)} 秒内没有加载出数据`),
            { evidence: { kind: "startup", manifestLoaded: instance.manifestLoaded === true } },
          ));
        }
      }, 500);
    });
    return { promise, stop: () => window.clearInterval(poll) };
  }

  async function switchToSmootherSource(data, reason = "", evidence = null, options = {}) {
    if (switchingLine || !art) {
      devlog("换线跳过", switchingLine ? "已有换线进行中" : "播放器不存在", "warn");
      return;
    }
    const instance = art;
    const session = data.session;
    const preemptLine = options.preemptLine || null;
    const continueAt = Number.isFinite(instance.currentTime) ? instance.currentTime : 0;
    if (!session?.book) {
      setStatus("暂时播不了，请稍后再试。", "error");
      return;
    }
    if (preemptLine) {
      switchingLine = true;
      clearStallTimer();
      setStatus("发现更快线路，正在切换…", "loading");
      devlog("抢先切线", {
        from: data.provider || "-",
        fromHost: data.line?.host || hostOf(data.playUrl),
        fromScore: data.line?.score ?? 0,
        to: preemptLine.provider || "-",
        toHost: preemptLine.host || hostOf(preemptLine.playUrl),
        toScore: preemptLine.score ?? 0,
      }, "info");
    } else {
      // 失败只按证据的范围记账：线路级问题只排除这一条，域名级问题才累计到域名。
      const defaultKind = reason === "startup" ? "startup" : reason === "hard" ? "stall" : "media";
      const charged = session.book.fail(data.line, {
        ...(evidence || { kind: defaultKind }),
        manifestLoaded: instance.manifestLoaded === true,
      });
      switchingLine = true;
      clearStallTimer();
      setStatus("播放不够流畅，正在更换线路…", "loading");
      devlog("触发换线", {
        reason: reason || "-",
        from: data.provider || "-",
        fromHost: data.line?.host || hostOf(data.playUrl),
        continueAt: Math.round(continueAt),
        evidence: evidence?.kind || defaultKind,
        ...(charged.length ? { hostStrikes: charged.map((item) => `${item.host}+${item.weight}`).join(",") } : {}),
      }, "warn");
    }

    const state = { refreshed: false, pendingPreempt: preemptLine };
    try {
      while (true) {
        let chosen;
        if (state.pendingPreempt) {
          chosen = state.pendingPreempt;
          state.pendingPreempt = null;
        } else {
          chosen = await pickNextLine(session, state);
        }
        if (art !== instance) return;

        if (!chosen?.playUrl) {
          devlog("切源结束", "所有可用备选线路均已尝试完毕", "warn");
          break;
        }

        const fromProvider = data.provider || "未知";
        const toProvider = chosen.provider || "未知";
        const toHost = chosen.host || hostOf(chosen.playUrl);
        const switchReasonText =
          reason === "preempt" ? "起播阶段发现更快线路" :
          reason === "startup" ? "原源起播超时" :
          reason === "hard" ? "原源播放连续断流(>5s)" :
          reason === "unreachable" ? "原源播放列表无法访问" : (reason || "播放异常");

        devlog("切换线路", `【${fromProvider} -> ${toProvider}】(新主机: ${toHost || "-"} | 原因: ${switchReasonText})`, reason === "preempt" ? "info" : "warn");

        let watcher = null;
        try {
          // 不能在这里先销毁旧 hls：hls.destroy() 会 detachMedia（移除 src 并 load()），
          // video.currentTime 随即归零；而 Artplayer 的 switchQuality 正是用调用瞬间的
          // currentTime 作为换源后要恢复的位置，提前销毁会让换线后从 0 重新开始。
          // 旧实例由 playM3u8 在切到新地址时销毁；这里只置空 activeHlsUrl，
          // 让旧实例在切换窗口内的致命错误不再被当成新线路的失败。
          instance.activeHlsUrl = null;
          instance.type = chosen.type;
          watcher = watchSwitchProgress(instance);
          await Promise.race([
            instance.switchQuality(chosen.playUrl),
            new Promise((_, reject) => { rejectSwitch = reject; }),
            watcher.promise,
          ]);
          if (art !== instance) return;
          reportPlayback("playback.switch", {
            fromHost: data.line?.host || hostOf(data.playUrl),
            toHost,
            episode: data.episodeName || "",
            continueAt,
          });
          devlog("换线成功", `【已切至: ${toProvider}】(继续播放位置: ${Math.round(continueAt)}s)`, "info");
          data.playUrl = chosen.playUrl;
          data.type = chosen.type;
          data.provider = chosen.provider;
          data.line = chosen;
          if (currentMedia) {
            currentMedia.playUrl = chosen.playUrl;
            currentMedia.type = chosen.type;
          }
          options.onSwitched?.();
          const activeVideo = instance.video || player.querySelector("video");
          setStatus(activeVideo?.paused ? "线路已切换，请点击播放继续。" : "", "");
          resumeWatchdog?.();
          return;
        } catch (err) {
          const failure = err?.evidence || { kind: "startup", manifestLoaded: instance.manifestLoaded === true };
          const failureCharged = session.book.fail(chosen, failure);
          devlog("换线失败", {
            provider: toProvider,
            host: toHost,
            message: err instanceof Error ? err.message : String(err),
            evidence: failure.kind,
            ...(failureCharged.length
              ? { hostStrikes: failureCharged.map((item) => `${item.host}+${item.weight}`).join(",") }
              : {}),
          }, "error");
          console.warn("线路切换失败", err);
        } finally {
          watcher?.stop();
          rejectSwitch = null;
        }
      }
      reportPlayback("playback.failed", {
        playHost: data.line?.host || hostOf(data.playUrl),
        episode: data.episodeName || "",
        reason: "no-alternative",
      });
      devlog("换线结束", "没有可用备用线路", "error");
      setStatus("暂时播不了，请稍后再试。", "error");
    } finally {
      switchingLine = false;
    }
  }

  function hostOf(value) {
    try {
      return new URL(value).host;
    } catch {
      return "";
    }
  }

  // 已缓冲到的最远位置（秒），没有缓冲时为 0。
  function bufferedEnd(video) {
    try {
      const ranges = video.buffered;
      return ranges.length ? ranges.end(ranges.length - 1) : 0;
    } catch {
      return 0;
    }
  }

  function collectClientCapabilities() {
    let mseSupported = false;
    let managedMseSupported = false;
    let hlsSupported = false;
    let mseH264 = false;
    let mseH264Baseline = false;
    let nativeHls = "";
    let hlsVersion = "";
    try {
      const ms = window.MediaSource;
      mseSupported = Boolean(ms);
      if (ms?.isTypeSupported) {
        mseH264 = Boolean(ms.isTypeSupported('video/mp4; codecs="avc1.4d401f,mp4a.40.2"'));
        mseH264Baseline = Boolean(ms.isTypeSupported('video/mp4; codecs="avc1.42E01E,mp4a.40.2"'));
      }
    } catch {}
    try { managedMseSupported = Boolean(window.ManagedMediaSource); } catch {}
    try { hlsSupported = Boolean(window.Hls?.isSupported?.()); } catch {}
    try { nativeHls = String(document.createElement("video").canPlayType("application/vnd.apple.mpegurl") || "").slice(0, 16); } catch {}
    try { hlsVersion = typeof window.Hls?.version === "string" ? window.Hls.version.slice(0, 20) : ""; } catch {}
    return { mseSupported, managedMseSupported, hlsSupported, mseH264, mseH264Baseline, nativeHls, hlsVersion };
  }

  function reportPlayback(event, fields) {
    devlog("播放事件", { event, ...fields }, event === "playback.failed" ? "error" : "info");
    fetch("/api/client-log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, ...fields }),
    }).catch(() => {});
  }

  let pendingResultShow = null;
  let playerAssetsTimer = 0;

  function playerAssetsReady() {
    return Boolean(window.Artplayer && window.artplayerPluginDanmuku && window.Hls);
  }

  // 应用初始化不再等待 hls.js/Artplayer 下载；真正播放前再等待这些播放器库就绪。
  function showResult(data, options = {}) {
    if (playerAssetsReady()) {
      pendingResultShow = null;
      renderResultNow(data, options);
      return;
    }
    const requestEpoch = navigationEpoch;
    pendingResultShow = { data, options, epoch: requestEpoch };
    beginLoading("正在加载播放器组件，请稍候…");
    if (playerAssetsTimer) return;
    const startedAt = Date.now();
    playerAssetsTimer = window.setInterval(() => {
      const pending = pendingResultShow;
      if (!pending || pending.epoch !== navigationEpoch) {
        pendingResultShow = null;
        window.clearInterval(playerAssetsTimer);
        playerAssetsTimer = 0;
        return;
      }
      const ready = playerAssetsReady();
      const timedOut = Date.now() - startedAt > 12000;
      if (!ready && !timedOut) return;
      window.clearInterval(playerAssetsTimer);
      playerAssetsTimer = 0;
      pendingResultShow = null;
      if (!ready) {
        cancelLoading();
        setStatus("播放器资源加载失败，请刷新页面。", "error");
        return;
      }
      renderResultNow(pending.data, pending.options);
    }, 50);
  }

  function renderResultNow(data, options = {}) {
    const previousView = currentView;
    const previousHistory = normalizeHistoryState(history.state);
    clearStallTimer();
    devlogSelection(data);
    const baseTitle = cleanBaseTitle(data.baseTitle || currentMedia?.baseTitle || data.title, data.episodeName);
    const displayTitle = data.episodeName ? `${baseTitle} ${data.episodeName}` : (data.title || baseTitle);

    videoTitle.textContent = displayTitle;
    expiry.textContent = formatExpiry(data.expiresAt);
    document.title = `${displayTitle} · videoshow`;
    reportPlayback("playback.start", {
      pageHost: hostOf(data.sourceUrl),
      playHost: data.line?.host || hostOf(data.playUrl),
      provider: data.provider || "",
      episode: data.episodeName || "",
    });
    reportPlayback("playback.capabilities", {
      pageHost: hostOf(data.sourceUrl),
      provider: data.provider || "",
      episode: data.episodeName || "",
      ...collectClientCapabilities(),
    });

    const wasFullscreenWeb = Boolean(art?.fullscreenWeb);
    destroyPlayer();
    setActiveView("player");
    if (resultBackSearchBtn) resultBackSearchBtn.hidden = true;

    if (!window.Artplayer || !window.artplayerPluginDanmuku) {
      setStatus("播放器资源加载失败，请刷新页面。", "error");
      return;
    }

    const catalogPlayback = Boolean(data.episodeName) || Array.isArray(data.episodes);
    // 记录当前媒体上下文，固化 baseTitle 避免切集累加
    currentMedia = {
      id: catalogPlayback && currentMedia?.id ? currentMedia.id : (data.sourceUrl || data.playUrl),
      cat: catalogPlayback ? currentMedia?.cat : undefined,
      titleId: catalogPlayback ? currentMedia?.titleId : undefined,
      baseTitle,
      title: displayTitle,
      cover: data.cover || (catalogPlayback ? currentMedia?.cover : "") || "",
      sourceUrl: data.sourceUrl || input.value.trim(),
      playUrl: data.playUrl,
      type: data.type,
      provider: data.provider || "",
      episodeName: data.episodeName || "",
      episodeIndex: typeof data.episodeIndex === "number" ? data.episodeIndex : 0,
      platforms: catalogPlayback ? (currentMedia?.platforms || []) : [],
      platformId: catalogPlayback ? (currentMedia?.platformId || "") : "",
      episodes: Array.isArray(data.episodes) ? data.episodes : (catalogPlayback ? (currentMedia?.episodes || []) : []),
    };

    // 只有从视频网站搜索结果页进入播放器时才建立可返回的结果页历史栈；
    // 切集/自动下一集仍停留在同一个播放器条目，只更新 URL，不新增返回层级。
    let playerHistoryState = null;
    let replacePlayerHistory = false;
    if (options.replaceHistory && previousHistory?.view === "player") {
      playerHistoryState = { ...previousHistory, sourceUrl: currentMedia.sourceUrl };
      replacePlayerHistory = true;
    } else if (previousView === "site") {
      playerHistoryState = { view: "player", sourceUrl: currentMedia.sourceUrl, from: "site" };
    } else if (previousView === "player" && previousHistory?.view === "player") {
      playerHistoryState = { ...previousHistory, sourceUrl: currentMedia.sourceUrl };
      replacePlayerHistory = true;
    }
    if (playerHistoryState) {
      writeHistory(playerHistoryState, { replace: replacePlayerHistory });
    }
    const returnFrom = playerHistoryState?.from || (previousHistory?.view === "player" ? previousHistory.from : "");
    if (resultBackSearchBtn) resultBackSearchBtn.hidden = returnFrom !== "site";

    // 标题和封面不阻塞起播：事件流里的 meta 事件可能晚于第一条线路，到达后再补。
    const applyMeta = (meta) => {
      if (!meta || currentMedia?.sourceUrl !== data.sourceUrl) return;
      let changed = false;
      // 目录播放自带标题，不被页面标题覆盖。
      if (meta.title && !data.episodeName && !data.baseTitle) {
        currentMedia.baseTitle = cleanBaseTitle(meta.title);
        currentMedia.title = meta.title;
        videoTitle.textContent = meta.title;
        document.title = `${meta.title} · videoshow`;
        changed = true;
      }
      if (meta.cover && !currentMedia.cover) {
        currentMedia.cover = meta.cover;
        changed = true;
      }
      if (changed) HistoryStore.save(currentMedia);
    };
    if (data.session) {
      data.session.onMeta = applyMeta;
      if (data.session.meta) applyMeta(data.session.meta);
    }

    // 手动换线时沿用当前进度；否则只恢复这一集自己的进度。
    const savedRecord = HistoryStore.get(currentMedia.id);
    ActivePlayback.setId(currentMedia.id);
    HistoryStore.save(currentMedia);
    const resumeTime = Number.isFinite(data.continueAt)
      ? data.continueAt
      : resumeTimeFor(savedRecord, currentMedia);

    const danmakuEndpoint = data.danmaku?.endpoint || "";
    let playbackFailed = false;
    let sourceAttached = data.type !== "m3u8";
    let hasFirstFrame = false;
    let pendingResumeTime = resumeTime;
    const applyPendingResume = (instance) => {
      if (pendingResumeTime <= 0 || !instance || art !== instance) return;
      const target = pendingResumeTime;
      pendingResumeTime = 0;
      instance.currentTime = target;
      instance.notice.show = `已自动恢复至上次进度 ${formatTime(target)}`;
    };
    const failPlayback = (force = false, reason = "", evidence = null) => {
      if (playbackFailed) {
        // 已在换线：说明是新线路也出了致命错误，立即结束本次尝试，由换线循环换下一个候选。
        if (switchingLine) {
          rejectSwitch?.(Object.assign(new Error("新线路播放失败"), { evidence }));
        }
        return;
      }
      if (!sourceAttached && !force) return;
      playbackFailed = true;
      clearStallTimer();
      switchToSmootherSource(data, reason, evidence, {
        onSwitched: () => applyPendingResume(activeArt),
      });
    };

    const preset = currentPlayerPreset();
    const accentTheme = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#e0a33a";
    const danmakuMountEl = preset.danmakuMount ? document.querySelector(preset.danmakuMount) : null;
    if (danmakuMountEl) danmakuMountEl.replaceChildren();
    window.Artplayer.PLAYBACK_RATE = PLAYBACK_RATES;
    art = new window.Artplayer({
      container: player,
      url: data.playUrl,
      type: data.type,
      poster: data.cover || "",
      title: data.title || "视频",
      autoplay: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      fullscreen: true,
      fullscreenWeb: true,
      pip: preset.pip,
      hotkey: true,
      controls: [
        seekButton(
          "seek-back",
          -SEEK_BUTTON_STEP,
          "快退10秒",
          '<path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z"/>',
          11,
          preset.seekIconSize,
        ),
        seekButton(
          "seek-forward",
          SEEK_BUTTON_STEP,
          "快进10秒",
          '<path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/>',
          12,
          preset.seekIconSize,
        ),
      ],
      autoSize: false,
      theme: accentTheme,
      customType: {
        m3u8: (video, url, artInstance) => {
          const line = data.session?.book.lines.find((item) => item.playUrl === url) || data.line;
          playM3u8(video, url, artInstance, line, (reason, evidence) => failPlayback(true, reason, evidence), () => {
            sourceAttached = true;
          });
        },
      },
      plugins: [
        window.artplayerPluginDanmuku({
          danmuku: () => loadDanmaku(danmakuRequestEndpoint(danmakuEndpoint)),
          emitter: false,
          theme: "dark",
          fontSize: preset.danmakuFontSize,
          speed: preset.danmakuSpeed,
          margin: preset.danmakuMargin,
          opacity: preset.danmakuOpacity,
          mount: danmakuMountEl || undefined,
          antiOverlap: true,
        }),
      ],
    });
    applyInlineVideoAttrs(art?.video);

    // 欧乐有同源备用中转，使用常规起播和断流窗口。
    const hasMediaRelay = data.type === "m3u8" && data.provider === "olevod";
    const monitor = createStallMonitor({ mobile: isMobilePlayback(), hasMediaRelay });
    const activeArt = art;
    activeArt.tryNativeRelay = (video, reason) => {
      const relay = activeArt.nativeRelay;
      if (!relay || relay.usingHk || art !== activeArt || switchingLine || playbackFailed) return false;
      if (video.src !== relay.primary) return false;
      const fromHost = hostOf(relay.primary);
      const next = activeArt.mediaRoute?.advance();
      const target = next ? `${cloudflareMediaUrl(relay.original, next)}&proxy=1` : relay.fallback;
      relay.retried = true;
      relay.usingHk = !next;
      relay.primary = target;
      relay.cancel?.();
      const continueAt = video.currentTime || relay.continueAt || 0;
      relay.continueAt = continueAt;
      try {
        relay.cancel = retryNativeRelay(video, target, () => {
          if (art === activeArt) setStatus("已切换中转，请点击播放继续。", "");
        }, continueAt);
      } catch {
        return false;
      }
      resumeWatchdog();
      setStatus(next ? "正在切换到更快的缓存线路…" : "正在切换到本站中转…", "loading");
      reportPlayback("playback.recover", {
        provider: data.provider, episode: data.episodeName || "", reason, continueAt,
        fromHost, toHost: hostOf(target),
      });
      return true;
    };
    const stopWatchdog = () => {
      if (stallTimer) {
        window.clearInterval(stallTimer);
        stallTimer = 0;
      }
    };
    const armWatchdog = () => {
      if (stallTimer || playbackFailed) return;
      stallTimer = window.setInterval(() => {
        if (playbackFailed || switchingLine || art !== activeArt) return;
        const current = activeArt.video || player.querySelector("video");
        if (!current) return;
        const decision = monitor.tick({
          paused: current.paused,
          seeking: current.seeking,
          ended: current.ended,
          readyState: current.readyState,
          currentTime: current.currentTime,
          online: navigator.onLine !== false,
          // 下载进展：hls.js 的清单/分片回调计数 + 已缓冲时长，用来区分“没有数据”和“慢但在下载”。
          loaded: (activeArt.loadCounter || 0) + Math.round(bufferedEnd(current) * 10),
        }, Date.now());
        if (decision.action !== "switch") return;
        devlog("卡顿超时", {
          reason: decision.reason,
          currentTime: Math.round(current.currentTime * 10) / 10,
          readyState: current.readyState,
          paused: current.paused,
          stalledSeconds: Math.round((decision.stalledMs ?? decision.blockedMs ?? 0) / 100) / 10,
        }, "warn");
        reportPlayback("playback.watchdog", {
          pageHost: hostOf(data.sourceUrl),
          playHost: hostOf(activeArt.activeHlsUrl || data.playUrl || ""),
          provider: data.provider || "",
          episode: data.episodeName || "",
          reason: decision.reason,
          readyState: current.readyState,
          paused: Boolean(current.paused),
          currentTime: Number.isFinite(current.currentTime) ? current.currentTime : 0,
          ...(Number.isFinite(decision.stalledMs) ? { stalledMs: decision.stalledMs } : {}),
          ...(Number.isFinite(decision.blockedMs) ? { blockedMs: decision.blockedMs } : {}),
          ...(Number.isFinite(decision.idleMs) ? { idleMs: decision.idleMs } : {}),
          loaded: Math.round((activeArt.loadCounter || 0) + bufferedEnd(current) * 10),
        });
        if (activeArt.tryNativeRelay(current, decision.reason)) return;
        if (activeArt.retryHlsRoute?.(decision.reason)) {
          resumeWatchdog();
          return;
        }
        stopWatchdog();
        failPlayback(true, decision.reason);
      }, monitor.tickMs);
    };
    resumeWatchdog = () => {
      playbackFailed = false;
      monitor.reset();
      armWatchdog();
    };
    monitor.reset();
    armWatchdog();
    // 弹幕在卡顿时消失的修复：
    // 弹幕插件的渲染循环门控在 art.playing 上，而 Artplayer 的 playing 定义要求
    // readyState > 2（HAVE_FUTURE_DATA）。缓冲一耗尽，art.playing 立刻变 false，
    // 插件就停止推进和渲染，画面上最后一条弹幕也会消失。
    // 这里的判定改成"用户是否想看"：只要没暂停、没结束、确实播放过，就继续渲染，
    // 画面停在某一帧时弹幕保持静止，而不是整层消失。
    keepDanmakuVisibleDuringStall(activeArt);
    const onLateLine = () => {
      if (art !== activeArt || hasFirstFrame || switchingLine || playbackFailed) return;
      const activeVideo = activeArt.video || player.querySelector("video");
      if (activeVideo && activeVideo.readyState >= 2) {
        hasFirstFrame = true;
        return;
      }
      const best = data.session?.book?.next();
      if (!best || !shouldPreemptLine(data.line, best)) return;
      playbackFailed = true;
      clearStallTimer();
      switchToSmootherSource(data, "preempt", null, {
        preemptLine: best,
        onSwitched: () => applyPendingResume(activeArt),
      });
    };
    if (data.session) {
      data.session.onLine = onLateLine;
    }
    art.on("video:loadeddata", () => {
      hasFirstFrame = true;
    });
    art.on("video:playing", () => {
      hasFirstFrame = true;
      playbackFailed = false;
      armWatchdog();
      if (status.classList.contains("loading")) setStatus("", "");
    });
    art.on("destroy", () => {
      if (data.session?.onLine === onLateLine) data.session.onLine = null;
      stopWatchdog();
      activeArt.nativeRelay?.cancel?.();
      activeArt.mediaRoute?.cancel();
      activeArt.hls?.destroy();
    });

    const syncDanmakuPresetSize = () => {
      if (preset.danmakuFullscreenFontSize === preset.danmakuFontSize) return;
      const expanded = Boolean(activeArt.fullscreen || activeArt.fullscreenWeb);
      activeArt.plugins?.artplayerPluginDanmuku?.config?.({
        fontSize: expanded ? preset.danmakuFullscreenFontSize : preset.danmakuFontSize,
      });
    };

    art.on("fullscreen", () => {
      syncDanmakuPresetSize();
    });

    art.on("fullscreenWeb", (state) => {
      document.body.classList.toggle("is-web-fullscreen", Boolean(state));
      syncDanmakuPresetSize();
      devlog("网页全屏", { enabled: Boolean(state) }, "info");
    });

    art.on("ready", () => {
      applyPendingResume(activeArt);
    });

    // 节流保存播放进度
    art.on("video:timeupdate", () => {
      const now = Date.now();
      if (now - progressSaveTimer < 3000) return;
      progressSaveTimer = now;
      saveCurrentProgress();
    });

    art.on("video:pause", () => {
      saveCurrentProgress();
    });

    art.on("artplayerPluginDanmuku:loaded", (items) => {
      if (!items?.length) setStatus("本视频暂无弹幕。", "");
    });
    art.on("artplayerPluginDanmuku:error", () => {
      setStatus("弹幕加载失败，播放不受影响。", "error");
    });
    art.on("video:error", () => {
      if (art !== activeArt) return;
      const currentVideo = activeArt?.video || player.querySelector("video");
      if (currentVideo && activeArt.tryNativeRelay(currentVideo, "video-error")) return;
      reportPlayback("playback.video_error", {
        pageHost: hostOf(data.sourceUrl),
        playHost: data.line?.host || hostOf(data.playUrl),
        provider: data.provider || "",
        episode: data.episodeName || "",
        videoCode: currentVideo?.error?.code ?? 0,
        videoMessage: String(currentVideo?.error?.message || "").slice(0, 160),
        readyState: currentVideo?.readyState ?? 0,
        networkState: currentVideo?.networkState ?? 0,
        paused: Boolean(currentVideo?.paused),
        currentTime: Number.isFinite(currentVideo?.currentTime) ? currentVideo.currentTime : 0,
      });
      failPlayback(true, "video-error");
    });

    art.on("video:ended", () => {
      if (art !== activeArt) return;
      saveCurrentProgress();
      playNextEpisode();
    });

    // 渲染选集栏
    renderEpisodes(currentMedia.episodes, currentMedia.episodeIndex);

    centerPlayer();
    if (wasFullscreenWeb) {
      art.fullscreenWeb = true;
    }
  }

  function scrollBehavior() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  }

  function centerPlayer() {
    player?.scrollIntoView({
      behavior: scrollBehavior(),
      block: "center",
      inline: "nearest",
    });
  }

  function placeActiveEpisode(activeIndex) {
    const capsule = episodesScroll?.children[activeIndex];
    if (!capsule) return;
    if (episodesScroll.scrollHeight > episodesScroll.clientHeight + 4) {
      const top = capsule.offsetTop - episodesScroll.clientHeight * 0.36 + capsule.offsetHeight / 2;
      episodesScroll.scrollTo({
        top: Math.max(0, top),
        behavior: scrollBehavior(),
      });
      return;
    }
    const left = capsule.offsetLeft - episodesScroll.clientWidth * 0.36 + capsule.offsetWidth / 2;
    episodesScroll.scrollTo({
      left: Math.max(0, left),
      behavior: scrollBehavior(),
    });
  }

  /* =========================================================================
     2. 选集渲染与切集切换
     ========================================================================= */
  function renderPlatforms(platforms, activeId) {
    if (!platformBar) return;
    platformBar.innerHTML = "";
    if (!Array.isArray(platforms) || platforms.length < 2) {
      platformBar.hidden = true;
      return;
    }
    platformBar.hidden = false;
    for (const platform of platforms) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "episode-btn" + (platform.id === activeId ? " is-active" : "");
      button.textContent = platform.name || platform.id;
      button.addEventListener("click", () => switchPlatform(platform));
      platformBar.appendChild(button);
    }
  }

  async function switchPlatform(platform) {
    if (!platform || !currentMedia || platform.id === currentMedia.platformId) return;
    if (!Array.isArray(platform.episodes) || !platform.episodes.length) {
      setStatus(`${platform.name || "该平台"}暂时没有可解析的分集页面。`, "error");
      return;
    }
    const nextIndex = Math.min(currentMedia.episodeIndex || 0, platform.episodes.length - 1);
    currentMedia.platformId = platform.id;
    currentMedia.episodes = platform.episodes;
    await selectEpisode(platform.episodes[nextIndex], nextIndex);
  }

  function renderEpisodes(episodes, activeIndex = 0) {
    const platforms = currentMedia?.platforms || [];
    const showEpisodes = Array.isArray(episodes) && episodes.length > 1;
    const showPlatforms = platforms.length > 1;
    if (!showEpisodes && !showPlatforms) {
      episodesBar.hidden = true;
      return;
    }

    episodesBar.hidden = false;
    if (autoplayToggle) autoplayToggle.hidden = !showEpisodes;
    renderPlatforms(platforms, currentMedia?.platformId);
    currentEpisodeText.textContent = episodes?.[activeIndex]?.name || `第 ${activeIndex + 1} 集`;
    if (!showEpisodes) {
      episodesScroll.innerHTML = "";
      episodesGrid.innerHTML = "";
      if (allEpisodesBtn) allEpisodesBtn.hidden = true;
      return;
    }
    if (allEpisodesBtn) allEpisodesBtn.hidden = false;
    episodesScroll.innerHTML = "";
    episodesGrid.innerHTML = "";
    episodesModalTitle.textContent = `${currentMedia?.title || "剧集"} · 全集列表`;

    episodes.forEach((ep, idx) => {
      // 1. 横向滚动胶囊按钮
      const capsule = document.createElement("button");
      capsule.type = "button";
      capsule.className = "episode-btn" + (idx === activeIndex ? " is-active" : "");
      capsule.textContent = ep.name || `${idx + 1}`;
      capsule.addEventListener("click", () => selectEpisode(ep, idx));
      episodesScroll.appendChild(capsule);

      // 2. 全集弹窗网格按钮
      const gridBtn = document.createElement("button");
      gridBtn.type = "button";
      gridBtn.className = "episode-btn" + (idx === activeIndex ? " is-active" : "");
      const gridLabel = document.createElement("span");
      gridLabel.className = "episode-btn-label";
      gridLabel.textContent = ep.name || `${idx + 1}`;
      gridBtn.appendChild(gridLabel);
      gridBtn.addEventListener("click", () => {
        episodesModal.hidden = true;
        selectEpisode(ep, idx);
      });
      episodesGrid.appendChild(gridBtn);
    });

    requestAnimationFrame(() => placeActiveEpisode(activeIndex));
  }

  let autoNextPending = false;

  function playNextEpisode() {
    if (!autoplayNextInput?.checked || autoNextPending || switchingLine) return;
    const episodes = currentMedia?.episodes;
    const index = currentMedia?.episodeIndex;
    if (!Array.isArray(episodes) || !Number.isInteger(index)) return;
    const next = episodes[index + 1];
    if (!next?.pageUrl) return;

    autoNextPending = true;
    devlog("自动下一集", {
      from: currentMedia.episodeName || `第 ${index + 1} 集`,
      to: next.name || `第 ${index + 2} 集`,
    }, "info");
    setStatus(`播放结束，正在自动播放${next.name || "下一集"}…`, "loading");
    selectEpisode(next, index + 1)
      .catch((err) => {
        setStatus(err instanceof Error ? err.message : "解析失败，请稍后重试。", "error");
      })
      .finally(() => {
        autoNextPending = false;
      });
  }

  async function selectEpisode(episode, index) {
    const pageUrl = episode?.pageUrl;
    if (!pageUrl) {
      setStatus("这一集没有可解析的平台页面，请重新搜索。", "error");
      return;
    }
    const msg = `正在解析${episode.name || "该集"}…`;
    // 解析进度由 loading 遮罩层承载，状态栏只负责清空旧提示
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    setStatus("", "");

    try {
      const data = await resolveLines(pageUrl);
      if (requestEpoch !== navigationEpoch) return;
      const base = cleanBaseTitle(currentMedia?.baseTitle || currentMedia?.title, episode.name);
      showResult({
        ...data,
        baseTitle: base,
        cover: data.cover || currentMedia?.cover || "",
        episodeName: episode.name,
        episodeIndex: index,
        episodes: currentMedia?.episodes,
      });
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      if (art?.fullscreenWeb) {
        art.fullscreenWeb = false;
      }
      setStatus(err instanceof Error ? err.message : "解析失败，请稍后重试。", "error");
    } finally {
      endLoading(loadingId);
    }
  }

  function saveCurrentProgress() {
    if (art && currentMedia && Number.isFinite(art.duration) && art.duration > 0) {
      HistoryStore.save({
        ...currentMedia,
        currentTime: art.currentTime,
        duration: art.duration,
      });
    }
  }

  function resumePlaybackItem(item) {
    if (!item) return;
    if (item.episodes?.some((episode) => episode.pageUrl)) {
      const episodeIndex = Math.min(Math.max(item.episodeIndex || 0, 0), item.episodes.length - 1);
      const epName = item.episodes[episodeIndex]?.name || item.episodeName || "";
      const base = cleanBaseTitle(item.baseTitle || item.title, epName);
      currentMedia = {
        id: item.id,
        cat: item.cat,
        titleId: item.titleId,
        baseTitle: base,
        title: base,
        cover: item.cover,
        platforms: item.platforms || [],
        platformId: item.platformId || "",
        episodes: item.episodes,
      };
      selectEpisode(item.episodes[episodeIndex], episodeIndex);
    } else if (item.cat && item.titleId) {
      const base = cleanBaseTitle(item.baseTitle || item.title, item.episodeName);
      openTitle({ cat: item.cat, id: item.titleId, title: base, cover: item.cover }, item.episodeIndex || 0);
    } else if (item.sourceUrl) {
      input.value = item.sourceUrl;
      if (clearInputBtn) clearInputBtn.hidden = false;
      parseVideoUrl(item.sourceUrl);
    } else if (item.playUrl) {
      showResult(item);
    }
  }

  /* =========================================================================
     3. 视图切换、网站搜索缓存与播放历史渲染
     ========================================================================= */
  function readSessionCache(key) {
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function writeSessionCache(key, value) {
    try {
      if (value == null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function normalizeSiteSearchEntry(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.keyword !== "string" || !Array.isArray(raw.sites)) {
      return null;
    }
    const activeIndex = Number.isInteger(raw.activeIndex) ? raw.activeIndex : 0;
    const maxIndex = Math.max(raw.sites.length - 1, 0);
    return {
      keyword: raw.keyword,
      sites: raw.sites,
      activeIndex: Math.min(Math.max(activeIndex, 0), maxIndex),
      scrollY: Number.isFinite(raw.scrollY) ? Math.max(0, raw.scrollY) : 0,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    };
  }

  function loadSiteSearchCaches() {
    const list = readSessionCache(SITE_SEARCH_CACHE_KEY);
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const entry = normalizeSiteSearchEntry(raw);
      if (entry) siteSearchCaches.set(entry.keyword, entry);
    }
  }

  function persistSiteSearchCaches() {
    const entries = [...siteSearchCaches.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, SITE_SEARCH_CACHE_LIMIT);
    siteSearchCaches.clear();
    for (const entry of entries) siteSearchCaches.set(entry.keyword, entry);
    writeSessionCache(SITE_SEARCH_CACHE_KEY, entries);
  }

  function getSiteSearchCache(keyword) {
    return siteSearchCaches.get(String(keyword || "")) || null;
  }

  function saveSiteSearchCache(raw) {
    const entry = normalizeSiteSearchEntry(raw);
    if (!entry) return null;
    siteSearchCaches.set(entry.keyword, entry);
    persistSiteSearchCaches();
    return entry;
  }

  function updateSiteSearchCache(keyword, patch) {
    const existing = getSiteSearchCache(keyword);
    if (!existing) return null;
    return saveSiteSearchCache({ ...existing, ...patch, keyword: existing.keyword, updatedAt: Date.now() });
  }

  function persistActiveSiteSearchView() {
    if (!activeSiteSearchKeyword) return;
    updateSiteSearchCache(activeSiteSearchKeyword, { scrollY: window.scrollY || 0 });
  }

  function historyUrlForState(state) {
    const path = window.location.pathname || "/";
    if (state?.view === "player" && state.sourceUrl) {
      return `${path}?url=${encodeURIComponent(state.sourceUrl)}`;
    }
    if (state?.view === "site" && state.keyword) {
      const params = new URLSearchParams();
      params.set("q", state.keyword);
      params.set("channel", "sites");
      return `${path}?${params.toString()}`;
    }
    return path;
  }

  function writeHistory(state, { replace = false } = {}) {
    try {
      const method = replace ? "replaceState" : "pushState";
      history[method](state, "", historyUrlForState(state));
    } catch {}
  }

  function normalizeHistoryState(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (raw.view === "site" && typeof raw.keyword === "string") {
      return { view: "site", keyword: raw.keyword, fromApp: Boolean(raw.fromApp) };
    }
    if (raw.view === "player" && typeof raw.sourceUrl === "string") {
      return { view: "player", sourceUrl: raw.sourceUrl, from: raw.from === "site" ? "site" : "" };
    }
    if (raw.view === "home") return { view: "home" };
    return null;
  }

  function stateFromLocation() {
    const params = new URLSearchParams(window.location.search);
    const keyword = params.get("q") || "";
    if (keyword && params.get("channel") === "sites") {
      return { view: "site", keyword, fromApp: false };
    }
    const pageUrl = params.get("url") || "";
    if (pageUrl && isVideoPageUrl(pageUrl)) return { view: "player", sourceUrl: pageUrl, from: "" };
    if (pageUrl) return { view: "home", legacyKeyword: pageUrl };
    return { view: "home" };
  }

  function setActiveView(view) {
    if (currentView === "player" && view !== "player") {
      saveCurrentProgress();
      try {
        if (art && art.video && !art.video.paused) art.pause?.();
      } catch {}
      destroyPlayer();
    }
    const changed = currentView !== view;
    currentView = view;
    navigationEpoch += 1;
    cancelLoading();
    if (homeStage) homeStage.hidden = view !== "home";
    if (searchSection) searchSection.hidden = view !== "api";
    if (siteSearchPage) siteSearchPage.hidden = view !== "site";
    if (result) result.hidden = view !== "player";
    if (view === "home") renderHomeRecent();
    if (view !== "player") {
      document.title = "videoshow · 视频解析";
      if (resultBackSearchBtn) resultBackSearchBtn.hidden = true;
    }
    return changed;
  }

  function renderHomeRecent() {
    if (!recentWatchList) return;
    const list = HistoryStore.getAll().slice(0, 5);
    if (homeOpenHistoryBtn) homeOpenHistoryBtn.hidden = list.length === 0;
    recentWatchList.replaceChildren();

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "recent-empty";
      empty.textContent = "暂无最近观看记录。在上方输入剧名搜索或粘贴播放链接即可开始。";
      recentWatchList.append(empty);
      return;
    }

    for (const item of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "recent-item";

      const main = document.createElement("div");
      main.className = "recent-item-main";

      const title = document.createElement("div");
      title.className = "recent-item-title";
      title.textContent = item.title || "未命名视频";

      const meta = document.createElement("div");
      meta.className = "recent-item-meta";
      if (item.episodeName) {
        const ep = document.createElement("span");
        ep.className = "recent-item-ep";
        ep.textContent = item.episodeName;
        meta.append(ep);
      }
      const progressText = document.createElement("span");
      const progressPercent = item.duration > 0 ? Math.min(100, Math.round((item.currentTime / item.duration) * 100)) : 0;
      progressText.textContent = item.duration > 0
        ? `${formatTime(item.currentTime)} / ${formatTime(item.duration)} (${progressPercent}%)`
        : "已记录，点击续播";
      meta.append(progressText);

      main.append(title, meta);

      if (item.duration > 0) {
        const track = document.createElement("div");
        track.className = "recent-progress-track";
        const fill = document.createElement("div");
        fill.className = "recent-progress-fill";
        fill.style.width = `${progressPercent}%`;
        track.append(fill);
        main.append(track);
      }

      const action = document.createElement("span");
      action.className = "recent-item-action";
      action.textContent = "继续";

      btn.append(main, action);
      btn.addEventListener("click", () => {
        resumePlaybackItem(item);
      });
      recentWatchList.append(btn);
    }
  }

  function renderHistory() {
    const list = HistoryStore.getAll();
    historyList.innerHTML = "";

    if (!list.length) {
      historyList.innerHTML = '<div class="history-empty">暂无播放历史记录</div>';
      return;
    }

    list.forEach((item) => {
      const el = document.createElement("div");
      el.className = "history-item";
      const progressPercent = item.duration > 0 ? Math.min(100, Math.round((item.currentTime / item.duration) * 100)) : 0;

      el.innerHTML = `
        <div class="history-meta">
          <div class="history-title">${escapeHtml(item.title)}</div>
          <div class="history-details">
            ${item.episodeName ? `<span class="history-episode">${escapeHtml(item.episodeName)}</span>` : ""}
            <span>进度 ${formatTime(item.currentTime)} / ${formatTime(item.duration)} (${progressPercent}%)</span>
          </div>
        </div>
        <button type="button" class="ghost-button mini-button">继续播放</button>
      `;

      el.addEventListener("click", () => {
        historyModal.hidden = true;
        resumePlaybackItem(item);
      });

      historyList.appendChild(el);
    });
  }

  /* =========================================================================
     4. 双轨网络请求：搜索与单集解析
     ========================================================================= */
  function isUrl(str) {
    return /^https?:\/\//i.test(str.trim());
  }

  // ?url= 既承载视频页面链接，也可能是旧前端原生 GET 提交带进来的搜索关键词；
  // 只有看起来像域名/URL 的值才按播放页解析，其余交给搜索恢复。
  function isVideoPageUrl(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || /\s/.test(text)) return false;
    if (/^https?:\/\//i.test(text)) return true;
    return /^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(text);
  }

  async function search(keyword) {
    const response = await fetch(`/api/search?kw=${encodeURIComponent(keyword)}`, {
      headers: { accept: "application/json" },
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (err) {
      console.warn("search response was not JSON", err);
    }
    if (!response.ok || !payload || payload.ok !== true) {
      throw new Error(payload?.error?.message || "搜索请求失败");
    }
    return payload.data?.items || [];
  }

  async function searchSites(keyword) {
    const response = await fetch(`/api/site-search?kw=${encodeURIComponent(keyword)}`, {
      headers: { accept: "application/json" },
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (err) {
      console.warn("site search response was not JSON", err);
    }
    if (!response.ok || !payload || payload.ok !== true) return [];
    return Array.isArray(payload.data?.sites) ? payload.data.sites : [];
  }

  async function loadEpisodes(pageUrl) {
    const response = await fetch(`/api/episodes?url=${encodeURIComponent(pageUrl)}`, {
      headers: { accept: "application/json" },
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch (err) {
      console.warn("episodes response was not JSON", err);
    }
    if (!response.ok || !payload?.ok || !Array.isArray(payload.data?.episodes)) return [];
    return payload.data.episodes;
  }

  function samePage(left, right) {
    try {
      const a = new URL(left);
      const b = new URL(right);
      return a.host === b.host && a.pathname === b.pathname;
    } catch {
      return false;
    }
  }

  // 选集列表和线路并行获取：第一条线路一到就能起播，不必先等选集。
  // 选集列表失败不影响播放，只是不显示选集栏。dataPromise 失败则整体失败。
  async function withEpisodes(pageUrl, dataPromise, fallback = []) {
    const known = Array.isArray(fallback) && fallback.length > 1 ? fallback : [];
    const episodesPromise = known.length ? Promise.resolve(known) : loadEpisodes(pageUrl).catch(() => []);
    const [data, episodes] = await Promise.all([dataPromise, episodesPromise]);
    if (episodes.length < 2) return data;
    const episodeIndex = Math.max(0, episodes.findIndex((episode) => samePage(episode.pageUrl, pageUrl)));
    return {
      ...data,
      episodes,
      episodeIndex,
      episodeName: episodes[episodeIndex]?.name || data.episodeName || "",
    };
  }

  function renderSiteResults(site) {
    if (!siteSearchList) return;
    siteSearchList.replaceChildren();
    const items = Array.isArray(site?.items) ? site.items : [];
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "site-search-empty";
      empty.textContent = site?.name
        ? `《${site.name}》暂无匹配结果，可切换其他站点查看。`
        : "该站点暂无匹配结果。";
      siteSearchList.append(empty);
      return;
    }
    for (const item of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "site-result";
      const img = document.createElement("img");
      img.alt = "";
      img.src = item.cover || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 54 72'%3E%3Crect width='54' height='72' fill='%231c1a18'/%3E%3C/svg%3E";
      const copy = document.createElement("div");
      const title = document.createElement("h4");
      title.textContent = item.title || "未命名";
      const meta = document.createElement("p");
      meta.textContent = [item.remarks, item.desc].filter(Boolean).join(" · ");
      copy.append(title, meta);
      button.append(img, copy);
      button.addEventListener("click", () => {
        playSiteItem(item);
      });
      siteSearchList.append(button);
    }
  }

  function selectSiteSearchTab(index) {
    const entry = getSiteSearchCache(activeSiteSearchKeyword);
    const sites = Array.isArray(entry?.sites) ? entry.sites : [];
    const safeIndex = Math.min(Math.max(index, 0), Math.max(sites.length - 1, 0));
    updateSiteSearchCache(activeSiteSearchKeyword, { activeIndex: safeIndex, scrollY: window.scrollY || 0 });
    for (const [tabIndex, node] of Array.from(siteSearchTabs?.querySelectorAll(".site-tab") || []).entries()) {
      node.classList.toggle("is-active", tabIndex === safeIndex);
      node.setAttribute("aria-pressed", String(tabIndex === safeIndex));
    }
    if (sites[safeIndex]) renderSiteResults(sites[safeIndex]);
  }

  function showSiteSearchPage(cache, { restoreScroll = false } = {}) {
    if (!siteSearchPage || !siteSearchTabs || !siteSearchList) return;
    const entry = normalizeSiteSearchEntry(cache);
    if (!entry) return;
    activeSiteSearchKeyword = entry.keyword;
    siteSearchCaches.set(entry.keyword, entry);
    reflectSearchChannel("sites");
    if (entry.keyword) {
      input.value = entry.keyword;
      if (clearInputBtn) clearInputBtn.hidden = false;
    }

    const total = entry.sites.reduce(
      (sum, site) => sum + (Array.isArray(site?.items) ? site.items.length : 0),
      0,
    );
    if (siteSearchHeading) {
      siteSearchHeading.textContent = entry.keyword
        ? `《${entry.keyword}》的视频网站搜索结果`
        : "视频网站搜索结果";
    }
    if (siteSearchSummary) {
      siteSearchSummary.textContent = entry.sites.length
        ? `共 ${entry.sites.length} 个站点 · ${total} 条结果`
        : "未找到相关资源";
    }

    siteSearchTabs.replaceChildren();
    if (!entry.sites.length) {
      siteSearchTabs.hidden = true;
      siteSearchList.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "site-search-empty";
      empty.textContent = "未找到相关视频网站结果，请换个关键词再试。";
      siteSearchList.append(empty);
    } else {
      siteSearchTabs.hidden = false;
      entry.sites.forEach((site, index) => {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = `site-tab${index === entry.activeIndex ? " is-active" : ""}`;
        tab.setAttribute("aria-pressed", String(index === entry.activeIndex));
        tab.textContent = site.name || "未命名站点";
        tab.addEventListener("click", () => selectSiteSearchTab(index));
        siteSearchTabs.append(tab);
      });
      renderSiteResults(entry.sites[entry.activeIndex]);
    }

    setActiveView("site");
    if (restoreScroll) {
      const top = Math.max(0, Number(entry.scrollY) || 0);
      requestAnimationFrame(() => window.scrollTo({ top, behavior: "auto" }));
    } else {
      siteSearchPage.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    }
  }

  function restoreViewFromHistory(rawState) {
    const state = normalizeHistoryState(rawState) || { view: "home" };
    if (state.view === "site") {
      const cache = getSiteSearchCache(state.keyword);
      if (cache) {
        showSiteSearchPage(cache, { restoreScroll: true });
        setStatus("已返回缓存的视频网站搜索结果。", "");
      } else {
        input.value = state.keyword;
        if (clearInputBtn) clearInputBtn.hidden = false;
        reflectSearchChannel("sites");
        runSiteSearch(state.keyword, { replaceHistory: true });
      }
      return;
    }
    if (state.view === "player") {
      if (state.sourceUrl) {
        parseVideoUrl(state.sourceUrl, { replaceHistory: true });
      } else {
        setActiveView("home");
      }
      return;
    }
    setActiveView("home");
    setStatus("", "");
  }

  async function playSiteItem(item) {
    const episodes = Array.isArray(item?.episodes) ? item.episodes : [];
    const pageUrl = episodes[0]?.pageUrl || item?.pageUrl;
    if (!pageUrl) return;
    const msg = "正在解析视频链接，请稍候…";
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    persistActiveSiteSearchView();
    setStatus("");
    input.value = pageUrl;
    if (clearInputBtn) clearInputBtn.hidden = false;
    currentMedia = {
      id: item.pageUrl || pageUrl,
      baseTitle: item.title,
      title: item.title,
      cover: item.cover || "",
      sourceUrl: pageUrl,
      episodeName: episodes[0]?.name || "",
      episodeIndex: 0,
      platforms: [],
      platformId: "",
      episodes,
    };
    try {
      const data = await withEpisodes(pageUrl, resolveLines(pageUrl), episodes);
      if (requestEpoch !== navigationEpoch) return;
      const episodeIndex = data.episodeIndex || 0;
      showResult({
        ...data,
        title: item.title,
        baseTitle: item.title,
        cover: item.cover || data.cover || "",
        episodeName: data.episodeName || episodes[episodeIndex]?.name || "",
        episodeIndex,
        episodes: data.episodes,
      });
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      setStatus(err instanceof Error ? err.message : "解析失败，请稍后重试。", "error");
    } finally {
      endLoading(loadingId);
    }
  }

  async function loadTitle(cat, id) {
    const response = await fetch(
      `/api/title?cat=${encodeURIComponent(cat)}&id=${encodeURIComponent(id)}`,
      { headers: { accept: "application/json" } },
    );
    let payload = null;
    try {
      payload = await response.json();
    } catch (err) {
      console.warn("title response was not JSON", err);
    }
    if (!response.ok || !payload || payload.ok !== true) {
      throw new Error(payload?.error?.message || "剧目信息加载失败");
    }
    return payload.data;
  }

  function preferredPlatform(platforms) {
    const rank = ["qiyi", "qq", "youku", "imgo", "mgtv", "bilibili", "bilibili1"];
    const list = Array.isArray(platforms) ? platforms : [];
    for (const id of rank) {
      const found = list.find((item) => item.id === id && item.episodes?.length);
      if (found) return found;
    }
    return list.find((item) => item.episodes?.length) || null;
  }

  async function openTitle(item, episodeIndex) {
    const msg = `正在读取《${item.title || "该剧"}》的播放平台…`;
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    setStatus("", "");
    try {
      const detail = await loadTitle(item.cat, item.id);
      if (requestEpoch !== navigationEpoch) return;
      const platform = preferredPlatform(detail?.platforms);
      if (!platform) {
        setStatus("这部剧暂时没有可用的平台页面。", "error");
        return;
      }
      const episodes = platform.episodes;
      const history = HistoryStore.get(`media_${detail.cat}_${detail.id}`);
      const savedIndex = typeof episodeIndex === "number"
        ? episodeIndex
        : (typeof history?.episodeIndex === "number" ? history.episodeIndex : 0);
      const targetIndex = Math.min(Math.max(savedIndex, 0), episodes.length - 1);
      currentMedia = {
        id: `media_${detail.cat}_${detail.id}`,
        cat: detail.cat,
        titleId: detail.id,
        baseTitle: detail.title || item.title,
        title: detail.title || item.title,
        cover: detail.cover || item.cover || "",
        platforms: detail.platforms,
        platformId: platform.id,
        episodes,
      };
      await selectEpisode(episodes[targetIndex], targetIndex);
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      setStatus(err instanceof Error ? err.message : "剧目信息加载失败", "error");
    } finally {
      endLoading(loadingId);
    }
  }

  function renderSearchResults(items) {
    searchGrid.innerHTML = "";
    if (!items.length) {
      searchCount.textContent = "未找到相关影视资源";
      setActiveView("api");
      searchSection.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      return;
    }

    searchCount.textContent = `找到 ${items.length} 部相关作品`;
    setActiveView("api");

    items.forEach((item) => {
      const card = document.createElement("div");
      card.className = "search-card";
      const safeTitle = escapeHtml(item.title);
      const safeCover = escapeHtml(item.cover || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 72 96'%3E%3Crect width='72' height='96' fill='%2312110f'/%3E%3C/svg%3E");
      const remarks = escapeHtml(item.remarks || (item.platforms?.map((platform) => platform.name).join(" / ") || "点击查看播放平台"));
      const desc = escapeHtml(item.desc || "点击展开选集并播放");
      card.innerHTML = `
        <img class="search-card-poster" src="${safeCover}" alt="${safeTitle}" loading="lazy" />
        <div class="search-card-info">
          <div>
            <h4 class="search-card-title" title="${safeTitle}">${safeTitle}</h4>
            <div class="search-card-remarks">${remarks}</div>
          </div>
          <p class="search-card-desc">${desc}</p>
        </div>
      `;

      card.addEventListener("click", () => {
        openTitle(item);
      });

      searchGrid.appendChild(card);
    });

    searchSection.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  }

  async function runSiteSearch(keyword, options = {}) {
    const previousView = currentView;
    const msg = `正在通过视频网站搜索《${keyword}》，请稍候…`;
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    setStatus("", "");
    try {
      const [sites, olevodAllowed] = await Promise.all([searchSites(keyword), isOlevodAccessAllowed()]);
      if (requestEpoch !== navigationEpoch) return;
      const visibleSites = filterSiteSearchSites(sites, olevodAllowed);
      const entry = saveSiteSearchCache({ keyword, sites: visibleSites, activeIndex: 0, scrollY: 0 });
      if (!entry) return;
      showSiteSearchPage(entry, { restoreScroll: false });
      const replace = options.replaceHistory === true || previousView === "site";
      const prevHistory = normalizeHistoryState(history.state);
      const fromApp = replace ? Boolean(prevHistory?.fromApp) : true;
      writeHistory({ view: "site", keyword, fromApp }, { replace });
      if (visibleSites.length) setStatus("视频网站搜索完成，请选择结果。", "");
      else setStatus("视频网站未找到相关资源。", "");
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      setStatus(
        err instanceof Error ? err.message : "视频网站搜索失败，请稍后重试。",
        "error",
      );
    } finally {
      endLoading(loadingId);
    }
  }

  async function runApiSearch(keyword) {
    const msg = `正在通过 API 渠道搜索《${keyword}》，请稍候…`;
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    setStatus("", "");
    try {
      const items = await search(keyword);
      if (requestEpoch !== navigationEpoch) return;
      const state = normalizeHistoryState(history.state);
      if (state?.view === "site" || state?.view === "player") {
        writeHistory({ view: "home" }, { replace: true });
      }
      renderSearchResults(items);
      if (items.length) {
        setStatus("搜索完成，请选择剧目观看。", "");
      } else {
        setStatus("API 渠道未找到相关作品，可切换到“视频网站”再试。", "");
      }
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      setStatus(
        err instanceof Error ? err.message : "API 渠道搜索失败，请稍后重试。",
        "error",
      );
    } finally {
      endLoading(loadingId);
    }
  }

  async function parseVideoUrl(pageUrl, options = {}) {
    const msg = "正在解析视频链接，请稍候…";
    const loadingId = beginLoading(msg);
    const requestEpoch = navigationEpoch;
    setStatus("", "");
    try {
      const data = await withEpisodes(pageUrl, resolveLines(pageUrl));
      if (requestEpoch !== navigationEpoch) return;
      showResult(data, { replaceHistory: options.replaceHistory === true });
    } catch (err) {
      if (requestEpoch !== navigationEpoch) return;
      setStatus(
        err instanceof Error ? err.message : "解析失败，请稍后重试。",
        "error",
      );
    } finally {
      endLoading(loadingId);
    }
  }

  /* =========================================================================
     5. 表单提交与事件监听
     ========================================================================= */
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearSubmitPreview();
    const query = input.value.trim();

    if (!query) {
      setStatus("请输入剧名或视频链接。", "error");
      input.focus();
      return;
    }

    SearchHistory.save(query);
    if (searchHistory) searchHistory.hidden = true;
    const channel = searchChannelSelect?.value === "api" ? "api" : "sites";
    if (isUrl(query)) {
      // 轨道 A：直接 URL 单集解析
      await parseVideoUrl(query);
    } else if (channel === "sites") {
      // 轨道 B：视频网站分组搜索，结果进入可返回的页面视图
      await runSiteSearch(query);
    } else {
      // 轨道 C：API 渠道聚合搜索
      await runApiSearch(query);
    }
  });

  // 按钮使用 type="button"：即使 JS 尚未就绪，也不会触发原生 GET 把关键词写进 ?url=。
  submit.addEventListener("click", (event) => {
    event.preventDefault();
    form.requestSubmit();
  });
  submit.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    previewSubmitLoading();
  });
  window.addEventListener("pointerup", () => {
    if (!submitPreviewActive) return;
    if (submitPreviewTimer) window.clearTimeout(submitPreviewTimer);
    submitPreviewTimer = window.setTimeout(cancelSubmitPreview, 700);
  });
  window.addEventListener("pointercancel", cancelSubmitPreview);

  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });

  // 输入框清空按钮控制
  input.addEventListener("input", () => {
    if (clearInputBtn) {
      clearInputBtn.hidden = !input.value.trim();
    }
    if (document.activeElement === input) renderSearchHistory();
  });

  input.addEventListener("focus", () => {
    renderSearchHistory();
  });

  input.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (!searchHistory?.contains(document.activeElement)) {
        if (searchHistory) searchHistory.hidden = true;
      }
    }, 120);
  });

  searchHistory?.addEventListener("mousedown", (event) => {
    event.preventDefault();
  });

  clearSearchHistoryBtn?.addEventListener("click", () => {
    SearchHistory.clear();
    renderSearchHistory();
  });

  if (clearInputBtn) {
    clearInputBtn.addEventListener("click", () => {
      input.value = "";
      clearInputBtn.hidden = true;
      input.focus();
    });
  }

  // 历史记录弹窗事件
  const openHistoryModal = () => {
    renderHistory();
    historyModal.hidden = false;
  };
  if (historyToggleBtn) {
    historyToggleBtn.addEventListener("click", openHistoryModal);
  }
  homeOpenHistoryBtn?.addEventListener("click", openHistoryModal);

  if (closeHistoryBtn) {
    closeHistoryBtn.addEventListener("click", () => {
      historyModal.hidden = true;
    });
  }

  closeSiteSearchBtn?.addEventListener("click", () => {
    const state = normalizeHistoryState(history.state);
    if (state?.view === "site" && state.fromApp) {
      history.back();
      return;
    }
    setActiveView("home");
    writeHistory({ view: "home" }, { replace: true });
    setStatus("", "");
  });

  resultBackSearchBtn?.addEventListener("click", () => {
    const state = normalizeHistoryState(history.state);
    if (state?.view === "player" && state.from === "site") {
      history.back();
    }
  });

  window.addEventListener("popstate", (event) => {
    restoreViewFromHistory(event.state);
  });

  if (clearHistoryBtn) {
    clearHistoryBtn.addEventListener("click", () => {
      if (confirm("确定要清空全部播放历史记录吗？")) {
        HistoryStore.clear();
        renderHistory();
        renderHomeRecent();
        setStatus("播放历史已清空。", "");
      }
    });
  }

  // 全集选集弹窗事件
  if (allEpisodesBtn) {
    allEpisodesBtn.addEventListener("click", () => {
      episodesModal.hidden = false;
    });
  }

  if (closeEpisodesBtn) {
    closeEpisodesBtn.addEventListener("click", () => {
      episodesModal.hidden = true;
    });
  }

  // 点击遮罩关闭弹窗
  window.addEventListener("click", (e) => {
    if (e.target === historyModal) historyModal.hidden = true;
    if (e.target === episodesModal) episodesModal.hidden = true;
  });

  // 未聚焦播放器时（例如跨集自动续播继承了网页全屏），也确保按 Escape 可以退出网页全屏
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && art?.fullscreenWeb) {
      art.fullscreenWeb = false;
    }
  });

  brandLink?.addEventListener("click", () => {
    ActivePlayback.clear();
  });

  window.addEventListener("pagehide", saveCurrentProgress);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveCurrentProgress();
  });

  loadSiteSearchCaches();
  const locationState = stateFromLocation();
  const existingHistory = normalizeHistoryState(history.state);
  if (locationState.view === "site") {
    const initialState = existingHistory?.view === "site" && existingHistory.keyword === locationState.keyword
      ? existingHistory
      : { ...locationState, fromApp: false };
    try {
      history.replaceState(initialState, "", window.location.href);
    } catch {}
    currentView = "site";
    input.value = locationState.keyword;
    if (clearInputBtn) clearInputBtn.hidden = false;
    const cached = getSiteSearchCache(locationState.keyword);
    if (cached) {
      showSiteSearchPage(cached, { restoreScroll: true });
      setStatus("已恢复缓存的视频网站搜索结果。", "");
    } else {
      reflectSearchChannel("sites");
      runSiteSearch(locationState.keyword, { replaceHistory: true });
    }
  } else if (locationState.view === "player") {
    const keepPlayerHistory = existingHistory?.view === "player" && existingHistory.sourceUrl === locationState.sourceUrl;
    currentView = keepPlayerHistory ? "player" : "home";
    try {
      history.replaceState(keepPlayerHistory ? existingHistory : { view: "home" }, "", window.location.href);
    } catch {}
    input.value = locationState.sourceUrl;
    if (clearInputBtn) clearInputBtn.hidden = false;
    parseVideoUrl(locationState.sourceUrl);
  } else {
    const legacyKeyword = locationState.legacyKeyword || "";
    if (legacyKeyword) {
      // 旧版在脚本就绪前原生提交会把关键词写成 ?url=关键词，这里收拢为正常搜索。
      try {
        history.replaceState({ view: "home" }, "", window.location.pathname);
      } catch {}
      currentView = "home";
      input.value = legacyKeyword;
      if (clearInputBtn) clearInputBtn.hidden = false;
      SearchHistory.save(legacyKeyword);
      if (searchChannelSelect?.value === "api") {
        runApiSearch(legacyKeyword);
      } else {
        reflectSearchChannel("sites");
        runSiteSearch(legacyKeyword);
      }
    } else {
      try {
        history.replaceState({ view: "home" }, "", window.location.href);
      } catch {}
      currentView = "home";
      const activeId = ActivePlayback.getId();
      const activeRecord = activeId ? HistoryStore.get(activeId) : null;
      if (activeRecord) {
        resumePlaybackItem(activeRecord);
      } else {
        setActiveView("home");
      }
    }
  }

  // 返回顶部浮动按钮逻辑
  const backToTopBtn = document.querySelector("#back-to-top");
  if (backToTopBtn) {
    window.addEventListener(
      "scroll",
      () => {
        backToTopBtn.hidden = window.scrollY < 300;
      },
      { passive: true },
    );
    backToTopBtn.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }
})();

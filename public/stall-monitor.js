// 播放卡顿判定：纯状态机，不碰 DOM 和计时器，由调用方定时采样后传入 tick。
//
// 仅保留明确可靠的双重判定：
//   1. 起播失败：新线路连续 startupTimeoutMs 没有任何数据进展；有数据在下载（调用方传入递增的 sample.loaded）
//      时放宽到 startupMaxMs，慢但健康的线路不会被误判；没有进展信号时等价于固定的 startupTimeoutMs；
//   2. 播放硬卡死：播放中连续断流超过 hardStallMs。
export const STALL_DEFAULTS = Object.freeze({
  tickMs: 500,
  startupTimeoutMs: 10_000,
  startupMaxMs: 20_000,
  hardStallMs: 5_000,
  advanceEpsilon: 0.05,
  maxTickGapMs: 2_000,
  seekGraceMs: 3_000,
});

const NONE = Object.freeze({ action: "none" });

// 续播可能从分片末尾开始。用当前连续缓冲决定备用请求最晚何时发出。
export function needsBackupSegment(video, stats, duration, elapsedMs, fragmentStart) {
  // 跳到未缓冲处时，目标分片到达前 seeking 可能一直为真，播放器也可能暂时暂停。
  const waitingForSeek = video.seeking && video.readyState < 2 && Number.isFinite(fragmentStart) &&
    video.currentTime >= fragmentStart && video.currentTime < fragmentStart + duration;
  if (video.ended || (video.seeking && !waitingForSeek)) return false;
  // Artplayer 首帧之前尚未调用 play()，此时 paused 也可能为真。
  if (video.paused && video.readyState !== 0 && !waitingForSeek) return false;
  const rate = video.playbackRate || 1;
  const ranges = video.buffered;
  let remaining = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    if (ranges.start(i) <= video.currentTime && ranges.end(i) >= video.currentTime) {
      remaining = (ranges.end(i) - video.currentTime) / rate;
      break;
    }
  }
  if (remaining > 5) return false;
  const delay = waitingForSeek || (remaining <= 2.5 && video.readyState > 0)
    ? 1500 : Math.min(5000, duration * 500 / rate);
  if (elapsedMs < delay) return false;
  if (stats?.loaded > 0 && stats.total > stats.loaded) {
    const eta = elapsedMs * (stats.total - stats.loaded) / stats.loaded;
    if (eta < remaining * 800 && elapsedMs < duration * 1000 / rate) return false;
  }
  // 快下完时保留带宽给当前请求。
  return elapsedMs >= duration * 1000 / rate || !(stats?.total > 0 && stats.loaded >= stats.total * 0.85);
}

export function createStallMonitor({ mobile = false, hasMediaRelay = false, ...overrides } = {}) {
  const mobileTimeouts = mobile && !hasMediaRelay
    ? { startupTimeoutMs: 45_000, startupMaxMs: 180_000, hardStallMs: 12_000 }
    : {};
  const cfg = { ...STALL_DEFAULTS, ...mobileTimeouts, ...overrides };
  let state;

  function reset() {
    state = {
      played: false,
      blockedSince: null,
      progressAt: null,
      lastLoaded: null,
      lastTime: null,
      lastTickAt: null,
      stallStartAt: null,
      graceUntil: 0,
    };
  }

  function startupTick(sample, now, dt, advanced, online) {
    if (!online) {
      if (state.blockedSince !== null) {
        state.blockedSince += dt;
        state.progressAt += dt;
      }
      return NONE;
    }
    if (sample.seeking) {
      state.blockedSince = null;
      return NONE;
    }
    if (!sample.paused && advanced) {
      state.played = true;
      state.blockedSince = null;
      return NONE;
    }
    const blocked = sample.paused ? sample.readyState < 1 : sample.readyState < 3;
    if (!blocked) {
      state.blockedSince = null;
      return NONE;
    }
    if (state.blockedSince === null) {
      state.blockedSince = now;
      state.progressAt = now;
      state.lastLoaded = null;
    }
    const loaded = Number.isFinite(sample.loaded) ? sample.loaded : null;
    if (loaded !== null && state.lastLoaded !== null && loaded > state.lastLoaded) state.progressAt = now;
    if (loaded !== null) state.lastLoaded = loaded;
    const blockedMs = now - state.blockedSince;
    const idleMs = now - state.progressAt;
    if (idleMs >= cfg.startupTimeoutMs || blockedMs >= cfg.startupMaxMs) {
      return { action: "switch", reason: "startup", blockedMs, idleMs };
    }
    return NONE;
  }

  function playingTick(sample, now, _dt, advanced, online) {
    const active =
      online && !sample.paused && !sample.ended && !sample.seeking && now >= state.graceUntil;
    const stalledNow = active && sample.readyState < 3 && !advanced;

    if (!active) {
      state.stallStartAt = null;
      return NONE;
    }
    if (!stalledNow) {
      state.stallStartAt = null;
      return NONE;
    }

    if (state.stallStartAt === null) state.stallStartAt = now;
    const stalledMs = now - state.stallStartAt;
    if (stalledMs >= cfg.hardStallMs) {
      state.stallStartAt = null;
      return { action: "switch", reason: "hard", stalledMs };
    }
    return NONE;
  }

  function tick(sample, now) {
    const dt =
      state.lastTickAt === null ? 0 : Math.min(Math.max(now - state.lastTickAt, 0), cfg.maxTickGapMs);
    const advanced =
      state.lastTime !== null && Math.abs(sample.currentTime - state.lastTime) >= cfg.advanceEpsilon;
    state.lastTickAt = now;
    state.lastTime = sample.currentTime;
    if (sample.seeking) state.graceUntil = now + cfg.seekGraceMs;
    const online = sample.online !== false;
    return state.played
      ? playingTick(sample, now, dt, advanced, online)
      : startupTick(sample, now, dt, advanced, online);
  }

  reset(0);
  return { tickMs: cfg.tickMs, reset, tick };
}

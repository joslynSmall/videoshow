# videoshow 生产部署（当前）

- 生产地址：https://video.jiongka.dpdns.org
- Vercel：https://videoshow-six.vercel.app（仅 HTTP 解析渠道；无 Chrome）
- 当前主运行节点：hk `165.154.3.166`

## 拓扑

```text
浏览器
  │  https://video.jiongka.dpdns.org
  ▼
hk (165.154.3.166) nginx：video.jiongka.dpdns.org
  │  443 SSL（Let's Encrypt，2027-02-10 到期，certbot webroot 自动续期）
  │  proxy_pass http://127.0.0.1:3010（/api/media 与 / 均 proxy_buffering off，超时 120s）
  ▼
hk videoshow.service
  WorkingDirectory /opt/videoshow（User=ubuntu）
  /opt/node-v20.19.6-linux-x64/bin/node --experimental-websocket src/server.js
  HOST=127.0.0.1 PORT=3010 ENABLE_BROWSER_PROVIDER=true
  DANMU_MATCH_BASE_URL=http://127.0.0.1:19321
       │ 127.0.0.1:19321
       ▼
hk danmu-api.service（通用弹幕匹配 sidecar，User=ubuntu）
  WorkingDirectory /opt/danmu-api
  /opt/node-v20.19.6-linux-x64/bin/node danmu_api/server.js
  DANMU_API_PORT=19321（仅 127.0.0.1）；内置代理端口 5321（仅 127.0.0.1）
```

- 2026-12-25 起主服务部署在 hk，原因是 jd 出口访问 `api.olelive.com` / `*.oulehdtv.tv` 返回 403，而 hk 出口返回 200。
- hk 系统自带的 Node 是 v18，项目要求 Node 20+；videoshow 专用 Node 20.19.6 解压在 `/opt/node-v20.19.6-linux-x64`，不要替换系统 `/usr/bin/node`。
- hk 上 `videoshow.service` 的三个 drop-in：
  - `/etc/systemd/system/videoshow.service.d/dev-password.conf`（`DEV_PASSWORD`，与 jd 一致）
  - `/etc/systemd/system/videoshow.service.d/benchmark.conf`（`BENCHMARK_TIMEOUT_MS=10000`；hk 到 Olevod CDN 取变体清单与首个分片约 3 秒，默认 3000ms 会测速 aborted）
  - `/etc/systemd/system/videoshow.service.d/danmaku-match.conf`（`DANMU_MATCH_BASE_URL=http://127.0.0.1:19321`、`DANMU_MATCH_TIMEOUT_MS=25000`）
- hk 内存约 1.9G、另有 4G swap；已实测 Chrome 浏览器渠道可正常拉起并回收，但仍需留意可用内存。
- jd（`36.150.237.90`）仍保留旧版 `/opt/videoshow`、`videoshow.service` 和反向隧道 `ssh-videoshow-tunnel.service`（`127.0.0.1:8611`），仅作回滚；当前 hk nginx 已不指向 8611。

## 发布 hk（当前生产）

1. 备份：hk 上 `sudo cp -a /opt/videoshow /opt/videoshow.backup-<时间戳>`。
2. rsync 同步代码到 `hk:/opt/videoshow/`（保留服务器 `data/`，不覆盖 `.env.local`）：
   ```bash
   rsync -az --exclude '.git' --exclude '.env.local' --exclude 'data/' --exclude 'graphify-out/' --exclude 'node_modules/' ./ hk:/opt/videoshow/
   ```
3. 在 hk 上用专用 Node 20 跑离线测试：
   ```bash
   ssh hk 'cd /opt/videoshow && PATH=/opt/node-v20.19.6-linux-x64/bin:$PATH node --test'
   ```
4. 重启：`ssh hk 'sudo systemctl restart videoshow && systemctl is-active videoshow'`。
5. 按下面验证清单验证；nginx 配置无需随每次代码发布改动。

## 通用弹幕 sidecar（danmu-api）

videoshow 保持零运行时依赖；通用弹幕匹配依赖独立的 danmu_api 兼容服务，部署在 hk 本机回环端口。

- 代码目录：`/opt/danmu-api`（属主 `ubuntu:ubuntu`），入口 `danmu_api/server.js`，缓存目录 `/opt/danmu-api/.cache`。
- 来源与版本：2026-12-25 从 `https://github.com/huangxd-/danmu_api.git` 浅克隆（commit `43b0ef0`），在目录内执行 `npm install --omit=dev` 安装生产依赖（约 74MB）。
- **仅回环监听补丁**：danmu_api 默认监听所有网卡，必须把 `danmu_api/server.js` 中的 `listenOnAllInterfaces(mainServer, mainPort, ...)` 替换为
  `mainServer.listen(mainPort, '127.0.0.1', ...)`；内置代理端口 5321 上游已绑定 `127.0.0.1`。升级 danmu_api 会覆盖该补丁，必须重打并用
  `ss -ltnp | grep -E '19321|5321'`（或 `ss -ltn`）确认只监听 `127.0.0.1`，绝不能暴露到公网。
- systemd 单元 `/etc/systemd/system/danmu-api.service`：
  ```ini
  [Unit]
  Description=danmu_api sidecar for videoshow
  After=network-online.target
  Wants=network-online.target

  [Service]
  Type=simple
  User=ubuntu
  Group=ubuntu
  WorkingDirectory=/opt/danmu-api
  Environment=DANMU_API_PORT=19321
  Environment=RATE_LIMIT_MAX_REQUESTS=0
  Environment=TOKEN=<danmu_api 默认值，与上游默认一致>
  Environment=SOURCE_ORDER=tencent,youku,iqiyi,imgo,bilibili,migu,renren,hanjutv,360,douban
  ExecStart=/opt/node-v20.19.6-linux-x64/bin/node danmu_api/server.js
  Restart=always
  RestartSec=2
  NoNewPrivileges=true

  [Install]
  WantedBy=multi-user.target
  ```
  `RATE_LIMIT_MAX_REQUESTS=0` 必须保留：默认限流会在本地反复匹配时返回 429；`SOURCE_ORDER` 决定跨平台搜索顺序。
- videoshow 通过 drop-in `/etc/systemd/system/videoshow.service.d/danmaku-match.conf` 接入：
  ```ini
  [Service]
  Environment=DANMU_MATCH_BASE_URL=http://127.0.0.1:19321
  Environment=DANMU_MATCH_TIMEOUT_MS=25000
  ```
  修改 drop-in 后执行 `sudo systemctl daemon-reload && sudo systemctl restart videoshow`。
- 常用操作：
  ```bash
  ssh hk 'systemctl status danmu-api --no-pager'
  ssh hk 'journalctl -u danmu-api -n 100 --no-pager'
  ssh hk 'sudo systemctl restart danmu-api'
  ```
- sidecar 冒烟（在 hk 上）：
  ```bash
  ssh hk 'curl -sS --get --data-urlencode "anime=新聊斋" --data-urlencode "episode=1" http://127.0.0.1:19321/api/v2/search/episodes'
  ```
  返回 `success: true` 且 `animes[].episodes[]` 非空即正常。
- 升级 danmu_api：先备份 `/opt/danmu-api`，拉取新版本并 `npm install --omit=dev`，重打仅回环监听补丁，重启 `danmu-api`，确认端口只绑定回环并跑上面的搜索冒烟及公网 `/api/danmaku` 验证。
- 停用/回滚：停止并禁用 `danmu-api.service`，同时移除 `danmaku-match.conf`（或把 `DANMU_MATCH_BASE_URL` 设为空）后 `daemon-reload`、重启 `videoshow`；通用匹配会自动跳过，回退渠道原生弹幕与 dmku，不影响播放。

## 发布 Vercel

- `vercel --prod --yes`；项目未开启 Git 自动部署。
- 回滚：回退上一部署。

## 回滚

- **回滚 hk 代码**：恢复 `/opt/videoshow.backup-<时间戳>` 到 `/opt/videoshow` 并 `sudo systemctl restart videoshow`。
- **回滚通用弹幕**：见上面“停用/回滚”，停用 `danmu-api.service` 并移除 `danmaku-match.conf` 后重启 videoshow；不影响视频解析与播放。
- **切回 jd 旧链路**：hk 恢复本次 nginx 备份并 reload 即可（jd 服务与隧道保持运行）：
  ```bash
  ssh hk 'sudo cp -a /etc/nginx/sites-available/video.jiongka.dpdns.org.bak-20261225-133718 /etc/nginx/sites-available/video.jiongka.dpdns.org && sudo nginx -t && sudo systemctl reload nginx'
  ```
- 切换 nginx 指向时，`video.jiongka.dpdns.org` 配置里有两处 `proxy_pass http://127.0.0.1:3010;`（`/api/media` 和 `/`），改来改去时两处要一起改。
- jd 旧部署的回滚方式仍是恢复 `/opt/videoshow.backup-*` 并 `systemctl restart videoshow`；只回滚代码修不好隧道/证书问题。

## 验证清单（发布后必做）

- hk：`systemctl is-active videoshow danmu-api nginx` 均为 active；`ss -ltn` 确认 `19321`/`5321` 只监听 `127.0.0.1`；`curl http://127.0.0.1:3010/api/health` 返回 `{"ok":true,...}`。
- 公网：`curl https://video.jiongka.dpdns.org/api/health` 返回 200；打开首页能看到 videoshow 播放页。
- Olevod 冒烟：`curl -N --max-time 20 'https://video.jiongka.dpdns.org/api/resolve?url=https%3A%2F%2Fwww.olevod.com%2Fplayer%2Fvod%2F2-88282-2.html'` 应出现 `event: line`，`provider: "olevod"`、`verified: true`、`playUrl` 指向 `GemmOfw7...master.m3u8`；第 1 集对应 `l5jzDXTH`。
- 媒体代理：`/api/media?url=...master.m3u8` 返回 200 清单，分片带 `Range: bytes=0-1023` 返回 206。
- 弹幕冒烟：
  - 通用匹配（Olevod 页面，不传 title/episode，走后端 lookup）：`curl -s 'https://video.jiongka.dpdns.org/api/danmaku?url=https%3A%2F%2Fwww.olevod.com%2Fplayer%2Fvod%2F2-88683-1.html'` 应返回 `provider: "danmu-api"` 且 `count > 0`；显式传 `title=新聊斋&episode=1` 也应命中。
  - 回退路径：腾讯页面（如 `url=https%3A%2F%2Fv.qq.com%2Fx%2Fcover%2Fmzc0020098xcllx%2Fe4102s0t1jg.html&ptag=iqiyi`）应返回 `provider: "dmku"` 且 `count > 0`。
  - 弹幕接口慢或失败时查 `journalctl -u danmu-api -n 100 --no-pager` 与 `journalctl -u videoshow.service -n 100 --no-pager`；`DANMU_MATCH_TIMEOUT_MS` 默认 25s，部分上游（如咪咕）单次可能接近 20s。
- 常规站点样例（如 B 站）仍能产出线路；失败时查 `journalctl -u videoshow.service -n 100 --no-pager`。
- 失败定位：公网 502 → 先看 hk `videoshow` 是否 active、`127.0.0.1:3010` 是否监听；nginx 错误查 hk nginx 错误日志；若切回 jd 链路，8611 不通要查 jd 隧道 `ssh-videoshow-tunnel.service`。

## 证书与 DNS

- hk 上 `/etc/letsencrypt/live/video.jiongka.dpdns.org/`，签发方式 webroot（`/var/www/certbot`），ECDSA，到期 2027-02-10，certbot 已设自动续期。
- 域名 DNS 在 Cloudflare：`video.jiongka.dpdns.org` A 记录 → `165.154.3.166`，仅 DNS（灰色云朵），不要切回橙色代理，SSE 长连接会被 Cloudflare 缓冲/截断。

## 遗留说明

- 旧域名 `https://videoshow.jiongka.online` 已失效：`jiongka.online` 于 2026-11-12 前过期，DNSPod 清掉了全部记录（NXDOMAIN，主域名被停放）。jd 上 `/etc/nginx/sites-available/videoshow` 那个旧站点配置已失效，尚未删除，仅作遗留记录。
- 不要用 frp 接 jd：jd 的 frpc（0.39.1）登录成功，但每次请求都报 `work connection closed before response StartWorkConn message: EOF`，8611 时有时无；`frpc-videoshow.service` 已禁用。hk 的 frps 本身正常（本地 muse2api 的 8610 在用），问题只出在 jd 这条 frp 链路上。

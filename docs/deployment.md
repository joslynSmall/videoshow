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
```

- 2026-12-25 起主服务部署在 hk，原因是 jd 出口访问 `api.olelive.com` / `*.oulehdtv.tv` 返回 403，而 hk 出口返回 200。
- hk 系统自带的 Node 是 v18，项目要求 Node 20+；videoshow 专用 Node 20.19.6 解压在 `/opt/node-v20.19.6-linux-x64`，不要替换系统 `/usr/bin/node`。
- hk 上 `videoshow.service` 的两个 drop-in：
  - `/etc/systemd/system/videoshow.service.d/dev-password.conf`（`DEV_PASSWORD`，与 jd 一致）
  - `/etc/systemd/system/videoshow.service.d/benchmark.conf`（`BENCHMARK_TIMEOUT_MS=10000`；hk 到 Olevod CDN 取变体清单与首个分片约 3 秒，默认 3000ms 会测速 aborted）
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

## 发布 Vercel

- `vercel --prod --yes`；项目未开启 Git 自动部署。
- 回滚：回退上一部署。

## 回滚

- **回滚 hk 代码**：恢复 `/opt/videoshow.backup-<时间戳>` 到 `/opt/videoshow` 并 `sudo systemctl restart videoshow`。
- **切回 jd 旧链路**：hk 恢复本次 nginx 备份并 reload 即可（jd 服务与隧道保持运行）：
  ```bash
  ssh hk 'sudo cp -a /etc/nginx/sites-available/video.jiongka.dpdns.org.bak-20261225-133718 /etc/nginx/sites-available/video.jiongka.dpdns.org && sudo nginx -t && sudo systemctl reload nginx'
  ```
- 切换 nginx 指向时，`video.jiongka.dpdns.org` 配置里有两处 `proxy_pass http://127.0.0.1:3010;`（`/api/media` 和 `/`），改来改去时两处要一起改。
- jd 旧部署的回滚方式仍是恢复 `/opt/videoshow.backup-*` 并 `systemctl restart videoshow`；只回滚代码修不好隧道/证书问题。

## 验证清单（发布后必做）

- hk：`systemctl is-active videoshow nginx` 均为 active；`curl http://127.0.0.1:3010/api/health` 返回 `{"ok":true,...}`。
- 公网：`curl https://video.jiongka.dpdns.org/api/health` 返回 200；打开首页能看到 videoshow 播放页。
- Olevod 冒烟：`curl -N --max-time 20 'https://video.jiongka.dpdns.org/api/resolve?url=https%3A%2F%2Fwww.olevod.com%2Fplayer%2Fvod%2F2-88282-2.html'` 应出现 `event: line`，`provider: "olevod"`、`verified: true`、`playUrl` 指向 `GemmOfw7...master.m3u8`；第 1 集对应 `l5jzDXTH`。
- 媒体代理：`/api/media?url=...master.m3u8` 返回 200 清单，分片带 `Range: bytes=0-1023` 返回 206。
- 常规站点样例（如 B 站）仍能产出线路；失败时查 `journalctl -u videoshow.service -n 100 --no-pager`。
- 失败定位：公网 502 → 先看 hk `videoshow` 是否 active、`127.0.0.1:3010` 是否监听；nginx 错误查 hk nginx 错误日志；若切回 jd 链路，8611 不通要查 jd 隧道 `ssh-videoshow-tunnel.service`。

## 证书与 DNS

- hk 上 `/etc/letsencrypt/live/video.jiongka.dpdns.org/`，签发方式 webroot（`/var/www/certbot`），ECDSA，到期 2027-02-10，certbot 已设自动续期。
- 域名 DNS 在 Cloudflare：`video.jiongka.dpdns.org` A 记录 → `165.154.3.166`，仅 DNS（灰色云朵），不要切回橙色代理，SSE 长连接会被 Cloudflare 缓冲/截断。

## 遗留说明

- 旧域名 `https://videoshow.jiongka.online` 已失效：`jiongka.online` 于 2026-11-12 前过期，DNSPod 清掉了全部记录（NXDOMAIN，主域名被停放）。jd 上 `/etc/nginx/sites-available/videoshow` 那个旧站点配置已失效，尚未删除，仅作遗留记录。
- 不要用 frp 接 jd：jd 的 frpc（0.39.1）登录成功，但每次请求都报 `work connection closed before response StartWorkConn message: EOF`，8611 时有时无；`frpc-videoshow.service` 已禁用。hk 的 frps 本身正常（本地 muse2api 的 8610 在用），问题只出在 jd 这条 frp 链路上。

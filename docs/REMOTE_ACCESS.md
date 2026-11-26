# 远程访问与访客沙箱指南 (Remote Access & Guest Sandbox)

**我的AI小队** 默认仅监听 `127.0.0.1:18980`，绝不主动暴露到公网。当你需要在外出时用手机浏览器或 [Android 15 原生客户端](ANDROID_BUILD.md) 连接家中电脑，或需要临时邀请外部协作者进入隔离群聊时，请按本指南配置 HTTPS 远程访问。

> **安全原则**：远程访问请务必全程走 **HTTPS (TLS)**，并在网关侧开启 **隧道加固模式（`-Tunnel`）** 与 **域名白名单（`MY_AI_TEAM_ALLOWED_HOSTS`）**。下文统一使用 `team.example.com` 作为示例域名，请替换为你自己的域名。

---

## 1. 启动网关的远程加固模式

在接入任何公网反向代理或内网穿透隧道之前，推荐以加固参数启动本地网关（保持网关仅监听 `127.0.0.1:18980`，由同机代理转发流量）：

**Windows PowerShell：**
```powershell
$env:MY_AI_TEAM_PUBLIC_URL = 'https://team.example.com'
.\start-team.ps1 -Background -Tunnel -AllowedHosts 'team.example.com'
```

**Linux / macOS：**
```bash
export MY_AI_TEAM_PUBLIC_URL="https://team.example.com"
export MY_AI_TEAM_ALLOWED_HOSTS="team.example.com"
export MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN="1"
export MY_AI_TEAM_FORCE_REMOTE_REDACTION="1"
node server.mjs
```

`-Tunnel` 会自动开启两项硬防御：
1. `MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN=1`：即使穿透代理从 `127.0.0.1` 转发请求，网关也绝不自动免密登录，且严禁在 URL 中使用 `?token=`。
2. `MY_AI_TEAM_FORCE_REMOTE_REDACTION=1`：所有经网关返回的消息、流式预览与状态均强制经过 `lib/private-path.mjs` 出站隐私与密钥脱敏。

> **热更新域名白名单**：除环境变量外，网关还会自动监听 `data/tmp-runs/allowed-hosts.json`（可通过 `MY_AI_TEAM_ALLOWED_HOSTS_FILE` 自定义）。写入合法 FQDN JSON 数组（如 `["team.example.com"]`）后无需重启即可生效。

---

## 2. 方案一：Cloudflare Named Tunnel（推荐，无需公网 IP）

Cloudflare Tunnel 可在不开放家庭路由器入站端口的情况下，为本机 `127.0.0.1:18980` 提供全自动 HTTPS 证书与固定域名。

### 步骤
1. 安装 `cloudflared` 并登录 Cloudflare 账号：
   ```bash
   cloudflared tunnel login
   ```
2. 创建 Named Tunnel 并绑定 DNS 记录：
   ```bash
   cloudflared tunnel create my-ai-team
   cloudflared tunnel route dns my-ai-team team.example.com
   ```
3. 编写 `~/.cloudflared/config.yml`（将 `<TUNNEL_UUID>` 替换为上一步生成的 ID）：
   ```yaml
   tunnel: <TUNNEL_UUID>
   credentials-file: /path/to/.cloudflared/<TUNNEL_UUID>.json

   ingress:
     - hostname: team.example.com
       service: http://127.0.0.1:18980
       originRequest:
         noHappyEyeballs: true
         keepAliveTimeout: 90s
     - service: http_status:404
   ```
4. 启动隧道：
   ```bash
   cloudflared tunnel run my-ai-team
   ```

### SSE 实时推送注意事项
- 网关已对 `/api/events` 自动下发 `Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`，并对静态页面下发 `Cloudflare-CDN-Cache-Control: no-store`。
- 建议在 Cloudflare 控制台为 `team.example.com` 关闭可能重写 HTML 的功能（如 Rocket Loader / Email Obfuscation），确保严格 CSP（`script-src 'self'`）与 SSE 实时流不被干扰。

---

## 3. 方案二：Caddy / Nginx 反向代理

如果你已有公网 VPS、专线反代或内网隧道（如 WireGuard / Tailscale 转发），可使用 Caddy 或 Nginx 终结 TLS 并转发至 `127.0.0.1:18980`。

### 3.1 Caddy（自动签发 HTTPS 证书，配置最简洁）

```caddyfile
team.example.com {
    reverse_proxy 127.0.0.1:18980 {
        flush_interval -1
        header_up Host {host}
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-For {remote_host}
    }
}
```

> `flush_interval -1` 用于禁用响应缓冲，确保 SSE（`/api/events`）的 AI 流式输出实时送达手机和浏览器。

### 3.2 Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name team.example.com;

    ssl_certificate     /etc/letsencrypt/live/team.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/team.example.com/privkey.pem;

    client_max_body_size 520m;

    # SSE 实时事件流：关闭缓冲并保持长连接
    location = /api/events {
        proxy_pass http://127.0.0.1:18980;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        chunked_transfer_encoding off;
    }

    # 常规 API、媒体 Range 流式传输与静态页面
    location / {
        proxy_pass http://127.0.0.1:18980;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

> **受信任代理 IP（跨主机反代）**：推荐将反向代理与网关部署在同一台主机并通过 `127.0.0.1:18980` 回环转发（本机回环代理默认受信任）。如果反代部署在另一台主机上，需要：（1）将 `MY_AI_TEAM_HOST` 绑定到仅限内网/隧道可达的特定私有网卡地址（因默认 `127.0.0.1` 仅接受本机回环连接），并用本机防火墙仅放行反代源 IP 访问 `18980`；（2）通过 `MY_AI_TEAM_TRUSTED_PROXIES`（或 `start-team.ps1 -TrustedProxies "<REVERSE_PROXY_IP>"`，例如文档示例 `198.51.100.2`）将反代源 IP 加入受信任列表，使网关能正确识别 `X-Forwarded-Proto: https`（签发 `Secure` Cookie）与真实客户端 IP（登录防爆破限流）。

---

## 4. 局域网临时调试（`-Lan` 模式）

仅限在**完全受信任的家庭局域网**中使用手机或平板**浏览器**临时调试：

```powershell
# Windows
.\start-team.ps1 -Lan
```

```bash
# Linux / macOS
MY_AI_TEAM_ALLOW_LAN=1 node server.mjs
```

- 启用后网关会监听 `0.0.0.0:18980` 并放行 RFC1918 内网 IP（`10.x.x.x`、`172.16-31.x.x`、`192.168.x.x`）的 `Host` 请求头，但所有远程设备仍必须输入 `data/session.token` 登录。
- **重要限制**：
  - `-Lan` 为**明文 HTTP**，切勿在公共 Wi-Fi 或不信任网络开启。
  - **Android 原生客户端强制 HTTPS**，会直接拒绝 `http://192.168.x.x:18980`；若仅需用 USB 联调 Android 客户端，请使用 `adb reverse tcp:18980 tcp:18980` 并在 App 设置中勾选「允许本机调试 HTTP」（仅放行 `127.0.0.1` / `localhost`）。

---

## 5. 手机遗失或口令疑似泄露的应急处置

如果你的手机遗失、被盗，或怀疑主人口令已泄露，请先确认目标网关已停止，再轮换口令：

1. **停止目标网关**。手动前台启动的网关请在原终端按 `Ctrl+C`。Windows 后台网关使用以下命令；若启动时自定义了 `-Port` 或 `-DataDir`，须传入相同的值：
   ```powershell
   .\start-team.ps1 -Stop
   ```
   - 仅在确认目标进程已退出、原端口已无监听后继续。`Already stopped` 本身不能证明选对了实例。
   - 若停止命令返回非零状态或报告 `Ownership unknown`，**不要更换口令或重启**。核对原启动端口和规范化数据目录；对照该目录的 `tmp-runs/server.pid`，核实监听 PID、进程启动时间，以及进程命令行是否指向本安装的 `server.mjs`。用核实后的参数重试 `-Stop`；仍无法确认则中止，不要删除 PID 记录或按端口强杀进程。
2. **删除或替换目标数据目录下的主人口令文件**。以下命令仅适用于默认目录；若自定义了 `MY_AI_TEAM_DATA_DIR` 或 `-DataDir`，请使用该目录下的 `session.token`：
   ```powershell
   Remove-Item .\data\session.token -Force
   ```
   > 网关下次启动时会自动生成全新的 24 字节随机 `base64url` 口令（32 个字符）；你也可以手动写入自定义高熵随机字符串（≥ 32 字符）。
3. **按原有加固参数重启网关**（如有自定义 `-DataDir` / `-Port` / `-TrustedProxies` 请一并传入）：
   ```powershell
   .\start-team.ps1 -Background -Tunnel -AllowedHosts 'team.example.com'
   ```
   - 重启后，使用旧主人口令的请求（包括旧 `my_ai_team_token` Cookie 或移动端 Bearer Token）将被拒绝（`401`）。
4. **单独吊销访客访问**：停服会断开 SSE 连接，但轮换主人口令不会吊销访客链接或访客会话。用新主人口令登录，在「**访客沙箱**」中吊销受影响的链接；每次吊销都会使该链接关联的会话失效并断开其活跃 SSE 连接。
5. **在可信设备上重新配对**：将新的 `data/session.token` 更新到你的新手机或浏览器。

---

## 6. 限时访客沙箱工作流（链接 + 6 位数字口令）

当你需要让朋友或外部协作者临时体验 AI 小队讨论，但绝不想暴露你的任何私有群聊、本地知识库、笔记或电脑文件时，可使用内置的 **限时访客沙箱**。访客会话在邀请设定的到期时间失效。

### 6.1 主人签发访客链接
在 Web 控制台点击左侧「**访客沙箱**」抽屉（或调用 `POST /api/guest-links`）：
- **自定义参数**：
  - 群名称（`label`，默认 `访客协助群`）
  - 有效期（`ttlHours`，默认 `24` 小时，须大于 `0` 且不超过 `168` 小时）
  - 每日对话轮数上限（`dailyTurnLimit`，默认 `20` 轮，范围 `1–200`）
- **生成结果**：系统会创建一个全新的隔离沙箱群（`guest_<id>`）及空工作目录 `data/guest-sandboxes/<roomId>`，并一次性返回：
  1. **访客专属链接**：`https://team.example.com/guest#guest=<linkToken>`（令牌位于 URL `#` 锚点中，不会发往代理访问日志）。
  2. **6 位数字口令**：例如 `482910`（服务端仅保存加盐 `scrypt` 哈希）。

> **最佳实践**：将链接与 6 位数字口令通过不同渠道分别发给访客（例如链接发聊天软件、口令口头告知或发短信）。

### 6.2 访客登录与体验
1. 访客在浏览器打开链接后，前端会自动读取锚点中的链接令牌并立即通过 `history.replaceState` 清除地址栏中的 `#guest=...` 片段（避免令牌残留在浏览器历史记录中），同时切换至「**访客协助登录**」。
2. 输入 6 位数字口令即可进入专属访客群；服务端签发独立 Cookie `my_ai_team_guest_session`（`HttpOnly; SameSite=Strict`，HTTPS 下自动带 `Secure`）。
3. **自动防爆破销毁**：连续输错 **5 次** 6 位口令后，该访客链接会被服务端原子性永久销毁并断开关联连接。

### 6.3 访客隔离边界与一键吊销
- **严密隔离**：访客仅能看到自己的单个隔离群；`kbAccess: "none"`（零知识库与记忆读取权限）；仅限无工具模式（禁用全部文件读写、命令执行与 MCP）；自动排除高成本/需授权后端（如 `codex` / `opus` / `fable`）；每群累计上传上限 `25 MB`（最多 2 并发）、单轮串行问答、禁止 `/remember` / `/swap-master` / `/pause`。
- **随时吊销**：主人随时可在「访客沙箱」面板点击「吊销」（或调用 `POST /api/guest-links/:linkId/revoke` / `DELETE /api/guest-links/:linkId`），服务端会立刻断开该访客的所有活跃 SSE 连接并使会话立即失效。

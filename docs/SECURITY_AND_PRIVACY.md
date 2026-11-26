# 安全与隐私架构 (Security & Privacy)

**我的AI小队 (My AI Team)** 面向“本机掌控全部数据与订阅 CLI、可选经 HTTPS 远程随身使用、支持临时访客协作”的个人和小型团队场景设计。本文档说明系统的威胁模型、内置纵深防御机制以及部署前的安全自检清单。

---

## 1. 威胁模型与设计原则

系统在代码层面强制落实以下五条安全底线：
1. **本地优先、默认最小暴露**：默认仅绑定 `127.0.0.1:18980`，外部知识源与跨工具聊天归纳默认关闭（Opt-in）。
2. **失败关闭（Fail-Closed）**：路径校验异常、域名不在白名单、证书校验失败或游戏进程探测异常时一律拒绝放行或延后任务，不降级妥协。
3. **默认拒绝的租户隔离**：访客会话通过独立白名单路由与独立隔离空目录运行，无法跨群、无法访问主人知识库。
4. **纵深出站脱敏**：模型输出和历史日志中的文本在发往远程客户端或访客前，会按规则遮罩可识别的密钥、本机路径与私密信息。这项保护不改写附件内容。
5. **计费与执行安全**：聊天默认只读沙箱、拉起 CLI 前清洗按量 API Key、严格禁止失败自动重试。

---

## 2. 严格 HTTP 安全头与 CSP

### 2.1 主页面静态资源（`server.mjs`）
所有 HTML 页面均下发以下响应头，彻底封堵内联脚本注入、点击劫持与代理缓存泄露：

```http
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
X-Frame-Options: DENY
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Cache-Control: no-cache
CDN-Cache-Control: no-store
Cloudflare-CDN-Cache-Control: no-store
```

### 2.2 用户上传文档与推送产物下载隔离
通过 `/api/artifacts/:id`、`/api/uploads/docs/:id`、`/api/uploads/:id` 提供文件时，附加隔离安全头：
- `Content-Security-Policy: default-src 'none'; sandbox`
- `X-Content-Type-Options: nosniff`
- `Cross-Origin-Resource-Policy: same-origin`
- `Cache-Control: private, no-store, no-transform`（上传位图使用 `private, max-age=3600`）
- 所有非媒体文档及 `?download=1` 请求强制下发 `Content-Disposition: attachment`（RFC 5987 编码与危险字符清洗），防止浏览器将上传文件当作可执行页面渲染。

文档预览和传给模型的文档正文都来自提取后的文本：先遮罩可识别的密钥与私密路径，再按长度截断。此处理不改写原文档，也不遮盖通过图片参数传给模型的画面。获准下载文档或媒体的接收方取得的是文件字节（或请求的字节范围），不是脱敏文本；上述安全头不会移除文件中的信息。请在上传或发布前检查正文、画面、音频及元数据中是否含有不宜分享的内容。

---

## 3. 本机回环与远程访问分层鉴权（`lib/auth.mjs` & `server.mjs`）

### 请求入口五道门禁
1. **`Host` 白名单校验（防 DNS Rebinding）**：在解析 URL 之前优先校验 `Host` 头；默认仅放行 `127.0.0.1`、`localhost`、`[::1]`（且端口匹配），远程域名必须显式配置在 `MY_AI_TEAM_ALLOWED_HOSTS` 或动态白名单文件 `data/tmp-runs/allowed-hosts.json` 中，否则直接返回 `403`。
2. **跨源 `Origin` 校验（防 CSRF / CSWSH）**：所有写请求（非 `GET`/`HEAD`）以及实时事件流 `GET /api/events` 若携带 `Origin` 头，必须与当前 `Host`、端口及 HTTPS 协议严格同源，否则返回 `403`。
3. **本机回环 vs 远程请求判定（`isRemoteRequest`）**：
   - 满足以下任一条件即视为**远程请求**：启用 `MY_AI_TEAM_FORCE_REMOTE_REDACTION=1`、携带 `X-Client-Scope: remote`、Socket 来源非回环、`Host` 非回环，或存在任何代理头（`X-Forwarded-*`、`CF-*`、`Forwarded`、`Via`、`X-Real-IP` 等）。
   - **本机回环默认模式**：直接访问 `http://127.0.0.1:18980/` 时自动签发 `my_ai_team_token` Cookie（`HttpOnly; SameSite=Strict`）。
   - **远程或 `-Tunnel` 加固模式**：禁用自动登录，**严格拒绝在 URL 查询参数中传入 `?token=`**（返回 `401`），必须经 `POST /api/auth/login` 签发 Cookie（HTTPS 时自动附加 `Secure` 属性）或通过 `Authorization: Bearer <token>` 认证。
4. **恒定时间口令比对与防爆破限流**：
   - 口令校验统一经 SHA-256 摘要后调用 `crypto.timingSafeEqual`（`safeTokenEquals`），防范时序侧信道。
   - 登录接口内置内存滑动窗口限流器（`createLoginRateLimiter`）：单 IP 60 秒内最多失败 8 次、全局 60 秒内最多失败 20 次，触发后锁定 60 秒并返回 `429` 与 `Retry-After`。主人登录与访客登录使用相互独立的限流器。
5. **高敏感桌面接口仅限物理本机回环**：
   - `POST /api/artifacts/publish`（发布本机投放箱文件）
   - `GET /api/desktop/console-status`（读取本机硬件/服务状态）
   - `POST /api/desktop/push-file`（电脑控制台拖拽推送文件）
   - 以上 3 个端点均通过 `isLoopbackPublishRequest` 强制校验物理回环 IP、无任何代理头、回环 Host 与合法 Origin/Referer。**即便攻击者窃取了有效主人 Token，也无法经公网或代理远程调用这些接口**（直接返回 `403`）。

---

## 4. `O_NOFOLLOW` 与 fd 绑定媒体/文件流式传输（`lib/media-artifacts.mjs`）

在向手机或网页提供本地文件时，系统针对路径穿越、符号链接逃逸、硬链接窃密与 TOCTOU（检查时到使用时竞态替换）采用以下防护措施：

- **路径净化与目录收容（Containment）**：
  - 投放箱拒绝含空字符 `\0` 的路径和 Windows 盘符相对路径，并拒绝规范化后的路径片段中的 NTFS 备用数据流（ADS `:`）。`openContainedArtifactFile` 只接受不含路径分隔符、`..` 或 `\0` 的单个文件名。
  - 投放箱对根目录内的路径逐段执行 `lstatSync`；`openContainedArtifactFile` 检查指定根目录及其直接子文件。两者均拒绝检查到的符号链接或 NTFS 联接，要求目标为普通文件且 `nlink === 1`，并通过 `realpathSync.native` 与 `isWithinDir` 复核目标真实路径位于各自根目录内。
- **危险扩展名与魔数双校验**：
  - 拦截脚本与可执行扩展名（`DANGEROUS_ARTIFACT_EXT_RE`：如 `.html/.htm/.svg/.xml/.js/.mjs/.exe/.bat/.cmd/.ps1/.sh/.vbs/.dll/.msi/.lnk/.php/.py` 等）。
  - 图片上传与发布严格校验二进制文件头魔数（PNG / JPEG / WebP / GIF），音频识别严格校验音频容器魔数（WebM / Ogg / WAV / FLAC / MP4 / MP3 / AAC / AMR）。
- **`O_NOFOLLOW` + 文件描述符（fd）身份绑定与 Range 流式输出**：
  - `copyDropboxFileViaFd`、`openContainedArtifactFile` 以及按 `filePath` 调用的 `serveFdWithRange` 先预检路径，再以 `O_RDONLY | O_NOFOLLOW` 打开文件（平台未提供 `O_NOFOLLOW` 时该位为 `0`）。`serveFdWithRange` 的路径分支本身不做根目录收容校验。路径预检与 `fh.stat({ bigint: true })` 均须确认是普通文件且 `nlink === 1n`；两份快照的 `ino` 须相同且大于零，`size` 和 `mtimeNs` 也须分别一致。打开后的文件不得为空或超过大小上限。
  - 路径与句柄的 `dev` 均须为非负 BigInt，且通常必须相等。仅当 Windows 路径预检得到 `dev === 0n` 时，才改用见证句柄：原句柄须有非零 `dev` 并保持打开；按已校验的规范路径打开见证句柄，要求两个句柄的 `dev` 和上述文件快照一致。再次 `lstatSync` 所得快照也须一致，其 `dev` 只能为 `0n` 或原句柄值；复核前后均须确认该路径仍解析为自身。无法完成校验或结果不符即拒绝读取。
  - 产物、海报和文档路由向 `serveFdWithRange` 传入已校验的 `fh` 时，不再按路径打开文件。函数复核该句柄指向普通文件、`nlink === 1n` 且大小大于零并未超过上限；需要发送文件内容时，直接用同一 `fh.createReadStream()` 传输全部或指定字节范围，支持 RFC 7233 Range（`206 Partial Content` / `416` / `If-Range` / 强 `ETag`）。

---

## 5. `lib/private-path.mjs` 私密拦截与出站脱敏

`lib/private-path.mjs` 在零磁盘写入的前提下承担**入站拦截**与**出站脱敏**两道防线：

- **私密路径黑名单（`isPrivatePath`）**：
  - 拦截密钥与敏感凭据目录/文件：`_secrets`、`.secrets`、`.sandbox-secrets`、`private`、`.ssh`、`.aws`、`credentials`、`.env`（放行 `.env.example`/`.sample`/`.template`）、`*.pem`、`*.key`、`*.pfx`、`*.p12`、`*.kdbx`、`*.dpapi`、`auth.json`、`oauth_creds.json`、`session.token`、`daemon.token`、`.cursor/mcp.json`。
  - 拦截常见个人隐私路径与关键词（个人/家庭、医疗/病历/体检/用药、房租等），同时通过上下文感知规则避免误伤技术术语（如 `系统健康检查` / `health-check`）；如需追加本机专属排除词，可通过 `MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS` 环境变量在本地注入，无需修改仓库代码。
  - 适用于只读知识库同步、投放箱文件校验、CLI 读拒绝规则与附件上传。
- **运行时秘密注册与实时出站清洗**：
  - 网关启动时调用 `registerRuntimeSecret(token)`，将当前 `session.token` 纳入出站文本脱敏规则。
  - 对发往远程客户端或访客的 REST JSON 响应（包括 Bootstrap、增量同步、待确认卡与报错信息）及 SSE 事件中的文本值执行递归清洗（`sanitizeRemoteSummary` / `sanitizeObjectValues`），遮罩可识别的 API Key、JWT、Bearer 口令、私密路径与个人信息。文件下载的字节流不经过这项清洗。
  - **流式预览尾部防截断泄露**：SSE `stream_delta` 对累积缓冲区整段清洗，并对流末尾尚未输出完的敏感前缀（如 `sk-`、`AIza`、`ghp_`、`eyJ`、`Bearer `）通过 `TRAILING_STREAM_SECRET_PREFIX_RE` 提前替换为 `[REDACTED_SECRET]`。
  - **远程搜索反探测（Anti-Oracle）**：远程调用 `GET /api/rooms/:id/messages?q=...` 时，服务端先对候选消息完成出站脱敏再在脱敏后的文本上匹配关键词，防止攻击者通过搜索关键字探测被遮罩的敏感内容。
- **本地聊天归纳整轮丢弃策略（Opt-in）**：
  - 仅在用户显式初始化 `local-chat-intake` 后生效；`lib/local-chat-intake.mjs` 对命中联系方式、地址、医疗、金融、密码或“不要记录 / private / confidential”等意图的单条消息执行**整轮直接丢弃**（而非局部打码），防止脱敏改变原意或误入自动记忆。

---

## 6. 限时访客沙箱路由白名单与隔离机制

访客会话随邀请到期（邀请有效期默认 24 小时，须大于 0 且不超过 168 小时）。访客会话在主人认证流程之前独立解析，采用**默认拒绝（Default-Deny）**策略：

- **凭证存储与防爆破**：
  - 链接 Token 仅存储 SHA-256 哈希，6 位数字口令采用随机 16 字节盐 + `scryptSync` 存储，明文仅在创建响应时返回一次。
  - 连续 5 次输入错误口令会原子性地将链接标记为 `burned`（永久销毁）并断开关联 SSE。
  - 轮换主人 `session.token` 不会吊销访客凭证。要更换访客凭证，主人须吊销旧链接，再按需创建新链接和口令。吊销操作在同一事务中将该链接及其仍活动的会话标为已吊销，提交后即断开该链接的 SSE 连接；不影响主人凭证或其他访客链接。
- **路由白名单（`isGuestRouteAllowed`）**：
  - `GET` 仅允许：`/api/health`、`/api/guest/session`、`/api/bootstrap`、`/api/sync`、`/api/events`、`/api/messages/:seq/full`、`/api/rooms/:id/messages`。
  - `POST` 仅允许：`/api/guest/login`、`/api/guest/auth`、`/api/guest/logout`、`/api/uploads`、`/api/uploads/docs`、`/api/rooms/:id/messages`。
  - `GET`/`HEAD` 附件仅允许：`/api/uploads/:id`、`/api/uploads/docs/:id`、`/api/artifacts/:id`、`/api/artifacts/:id/poster`（全部强制校验归属当前访客 `roomId`）。
  - 其余所有端点（`/api/memory/*`、`/api/routines/*`、`/api/tasks`、`/api/obligations*`、`/api/guest-links*`、`/api/desktop/*`、`/api/pause`、`/api/roles/*`、`/api/actions/*` 等）一律返回 `403`。
- **执行与资源隔离**：
  - 访客群绑定独立空目录 `data/guest-sandboxes/<roomId>`（经多重 `realpath` 校验严防逃逸至项目源码、工作区或笔记目录）。
  - `kbAccess: 'none'`（零知识库/记忆注入）、`maxDebateRounds: 0`、强制无工具模式（`mcp(*)`、`command(*)` 及全部文件工具禁用）、自动排除 `codex` / `opus` / `fable` 及需授权的高成本配额池。
  - 禁止发送 `/remember`、`/swap-master`、`/pause`；限额：默认每日 20 轮对话、每群累计上传 25 MB（最多 2 并发）、单群串行处理（防并发刷额）、单链接最多 4 路 SSE（全局访客最多 24 路 SSE）；过期或被吊销后，SSE 心跳会自动检测并切断连接。

---

## 7. 0-VRAM 架构与游戏/GPU 保护护栏

- **核心全链路 0 MB 显存**：
  - SQLite FTS5 影子知识库与分词检索完全基于 CPU。
  - 可选本地离线语音识别（`scripts/stt-worker.py`）锁定 `device="cpu"`、`compute_type="int8"`、`local_files_only=True` 与 `HF_HUB_OFFLINE=1`，空闲 10 分钟后自动退出。
  - 媒体元信息探测与封面抽取（`lib/media-artifacts.mjs`）通过 `FORBIDDEN_GPU_FLAG_RE` 明确禁止向 `ffmpeg`/`ffprobe` 传递任何 GPU/硬件编解码参数（`cuda`、`nvdec`、`nvenc`、`cuvid`、`qsv`、`d3d11va`、`d3d12va`、`dxva2`、`vulkan`、`opencl`、`vaapi`、`amf`）。
- **失败关闭的 200ms 游戏显存护栏（`lib/game-guard.mjs`，Windows 可选）**：
  - 在 Windows 平台上，当你通过 `MY_AI_TEAM_GAME_GUARD_PROCESSES` 配置受保护的进程名列表（非商业源码可用版默认留空，非 Windows 平台自动跳过）后，后台媒体探测与睡眠期记忆归并执行期间会由 `createGameGuardMonitor` 按 200ms 间隔轮询 `tasklist.exe` 进程快照。
  - 一旦检测到已配置的受保护进程正在运行，**或者进程探测本身出错/超时/输出格式异常（Fail-Closed）**，护栏立即触发 `AbortController` 中止后台重型任务并将任务安全延后至空闲时段自动重试，避免游戏期间争抢 CPU/显存资源。

---

## 8. 计费安全、只读默认与零自动重试

- **零自动重试（`noAutoRetry: true`）**：模型超时、返回错误或触发额度上限时，编排器绝不自动循环重发请求；同时校验结构化终态与非空输出，不轻信退出码 0。
- **环境变量 API Key 主动清洗（`lib/cli-runner.mjs`）**：启动订阅 CLI 子进程前，`buildScrubbedEnv` 会显式清空 `OPENAI_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`、`ANTHROPIC_API_KEY`、`XAI_API_KEY`、`GROK_API_KEY`、`CURSOR_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL` 及所有匹配 `*_API_KEY` / `*_AUTH_TOKEN` / `*_ACCESS_TOKEN` / `*_SECRET_KEY` 的环境变量，防止宿主机环境变量中的按量 API Key 被子进程继承（各 CLI 自身的本地登录态与计费方式仍由对应 CLI 自身配置决定）。
- **默认只读聊天沙箱**：
  - `codex` 默认在隔离沙箱目录中使用 `-s read-only`，限制本机写入，但不等于禁用所有命令；关闭只读聊天时使用 `-s workspace-write`。
  - `agy` 使用 `--mode plan` 并加载会话设置。默认只读设置禁用写入与命令执行工具，并通过 `read_file` 拒绝表限制读取 `data/`、用户主目录敏感配置（`.ssh`、`.aws`、`.codex`、`.gemini`、`.grok`、`.cursor`）以及密钥文件。
  - `grok` 固定使用 `--permission-mode plan`，禁用 `Read`、`Grep`、`Glob`、`LS`、`Bash`、`Edit`、`Write`；关闭 `readOnlyChat` 也不会放开这些工具。无工具模式还禁用 MCP、`WebFetch` 和 `WebSearch`。
- **人工确认的配额池顶班**：任一配额池触发限额后进入冷却，系统推送带 `expectedEpoch` CAS 校验的顶班审批卡，需用户点击批准后才切换后端并补发，避免并发或过期操作导致重复扣费。

---

## 9. 部署安全自检清单

在将你的实例接入公网或长期运行前，请逐项确认：
- [ ] 已确认 `data/`、`data/session.token`、签名证书 `.jks` 及私有配置均未纳入 Git 跟踪。
- [ ] 远程访问全程通过 HTTPS（Cloudflare Tunnel 或有效 TLS 证书的 Caddy/Nginx），未直接将 `18980` 端口暴露在公网。
- [ ] 远程部署时已启用 `-Tunnel`（或同时设置 `MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN=1` 与 `MY_AI_TEAM_FORCE_REMOTE_REDACTION=1`）并配置精确的 `MY_AI_TEAM_ALLOWED_HOSTS`。
- [ ] 如开启了只读 Obsidian/Markdown 同步，已在 `config/team.json` 中使用最小化的 `obsidianAllowedSubdirs` 白名单，且未将存放密码或私密文件的目录加入白名单。
- [ ] Android 客户端仅在开发 USB 联调时才开启「允许本机调试 HTTP」，日常使用保持关闭。
- [ ] 定期或设备变更时按 [远程访问指南](REMOTE_ACCESS.md#5-手机遗失或口令疑似泄露的应急处置) 轮换 `data/session.token`。

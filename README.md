<p align="center">
  <img src="public/app-icon.png" alt="My AI Team" width="96" />
</p>

<h1 align="center">我的AI小队 · My AI Team</h1>

<p align="center">
  <strong>本地优先、零第三方 npm 依赖的多 AI CLI 直连群聊网关、0 显存影子知识库与跨端协作套件</strong>
</p>

<p align="center">
  Node.js 22.16+ (SQLite FTS5) · Zero Runtime Dependencies · SQLite FTS5 (0-VRAM) · Android 15 WebView Shell (v1.4.4) · <a href="LICENSE">非商用可魔改协议 (Non-Commercial)</a>
</p>

> [!IMPORTANT]
> **使用与魔改声明**：本项目源码公开，允许**个人以非商业目的学习、自用与自由魔改**；未经作者事先书面授权，**严禁用于任何商业用途**（含商用部署、收费转卖、套壳 SaaS、付费捆绑等）。详见 [`LICENSE`](LICENSE)。

---

## English Overview

**My AI Team** is a local-first, zero-dependency Node.js 22.16+ (with built-in `node:sqlite` + FTS5) multi-AI group chat gateway and personal orchestration hub. This edition is [source available for noncommercial use](LICENSE); commercial use requires the author's prior written permission. The gateway stores chat history, the shadow knowledge base, uploads, and its access token on your machine by default. For ordinary chat, it invokes a locally installed subscription CLI (`codex`, `agy`, or `grok`). The CLI can send the assembled prompt to the selected model provider, including your message, selected chat history and knowledge-base context, and the names and extracted, redacted text of attached documents. An image-capable backend can also receive images supplied for that turn. The default read-only sandbox limits local writes; it does not imply offline inference.

The gateway brings four customizable AI teammates into one Web, Desktop, and Android 15 workspace:

- **Customizable AI Squad**: Four built-in personas (**协调员** Chief of Staff, **构建员** Lead Advisor, **复核员** Independent Reviewer, **规划员** Deep Strategist) with decoupled model backends, configurable in [`config/team.json`](config/team.json).
- **Controlled Multi-Agent Collaboration**: Three per-room reply modes (`chief_only`, `smart`, `all`), bounded 2-round `@全员商量` cross-family review, instant `/pause` emergency stop, and human-confirmed quota failover with **zero auto-retry**.
- **0-VRAM Local Shadow Knowledge Base**: Powered by built-in `node:sqlite` + FTS5 on CPU (0 MB VRAM), supporting opt-in read-only Markdown/Obsidian folder sync, `/remember` memory promotion cards, and opt-in local chat intake. Unlike ordinary chat, automatic chat distillation (`autoChatDistill`) is off by default: memory settlement handles `/remember` candidates locally without scanning ordinary chat or calling a model. If you explicitly enable distillation, eligible chat messages (original text) and eligible active claims from non-episode sources that pass local privacy screening can be sent to the provider of a backend selected from `preferredBackends`. Pending `/remember` records are excluded from the distillation prompt.
- **PC Desktop Console & Media Delivery**: One-click Windows Edge `--app` console (`launch-desktop-console.ps1`) with drag-and-drop PC-to-phone file pushing and RFC 7233 range streaming.
- **Hardened Remote Access & Time-Limited Guest Sandbox**: Built-in reverse-proxy hardening, outbound secret/privacy redaction, guest sandbox links with 6-digit passcodes and configurable lifetimes (24 hours by default, up to 168 hours), and a native Android 15 WebView shell (`v1.4.4`, `compileSdk/targetSdk 35`, `minSdk 26`).

> **Primary documentation is written in Simplified Chinese below.** See the [Documentation Index](#文档导航) for setup, configuration, HTTPS remote access, Android builds, and security architecture.

---

## 核心特性

- **多 CLI 本地直连群聊（4 位可定制 AI 队友）**
  - 内置 4 位分工明确、带专属头像的 AI 队友，角色与底层模型完全解耦，可在 [`config/team.json`](config/team.json) 中自由修改人设、别名与默认后端：
    | 角色 ID | 默认昵称 | 定位 | 默认主后端 | 职责特点 |
    | :--- | :--- | :--- | :--- | :--- |
    | `chief` | **协调员** | 幕僚长 | `codex-high`（支持识图） | 统筹拆解、抓重点、给结论与清晰选项 |
    | `builder` | **构建员** | 主力顾问 | `agy-neon` | 方案梳理、根因排查、结合本地知识库给步骤 |
    | `reviewer` | **复核员** | 独立把关 | `grok-main` | 跨模型家族独立复核、挑漏洞、核对事实边界 |
    | `strategist` | **规划员** | 深度参谋 | `agy-opus` | 疑难权衡、架构取舍、长内容与创意节奏把关 |
  - 默认提供 `main`（总群 · 团队大厅）、`dev`（开发协作）、`creative`（创意工坊）三个频道，亦可在配置中仅保留自定义频道或按需启用外部只读通知镜像角色。

- **3 种回复模式 + 跨家族把关 + 一键急停**
  - 每个群聊可独立切换 **`仅主控`**（`chief_only`）、**`智能点名`**（`smart`）、**`全员`**（`all`）三种回复规则。
  - 发送 **`@全员商量`** 触发有界 2 轮多 AI 讨论，自动启用异族独立复核（`sameFamilyNotFinalReview`），避免同一模型家族自说自话。
  - 随时输入 **`/pause`** 或点击顶栏「暂停全部」，立即中止当前群聊所有进行中进程并作废旧待办。

- **配额池断额顶班与零自动重试（计费安全）**
  - 严格执行 `noAutoRetry: true`：任一模型超时、报错或配额耗尽时绝不静默重试。
  - 自动标记配额池冷却，并向群聊推送「模型额度切换确认卡」（受 Epoch CAS 防串台保护），人工点击确认后无缝顶班；拉起 CLI 前自动清洗 API Key 环境变量，避免误扣按量 API 费用。

- **0 显存 SQLite FTS5 本地影子知识库**
  - 基于 Node.js 22.16+ 原生 `node:sqlite`（含 FTS5）构建，**零显存占用**、零外部数据库服务。
  - 支持可选只读同步本地 Obsidian / Markdown 目录（严禁修改原件、自动跳过私密目录）、群内 **`/remember`** 写入候选确认卡、后台睡眠期记忆归并，以及需显式初始化（Opt-in）的本地聊天记录归纳。

- **PC 电脑控制台与 PC → 手机媒体/文件投递**
  - Windows 运行 `launch-desktop-console.ps1` 自动生成高清多帧 `.ico` 图标与桌面/开始菜单快捷方式，以独立 Microsoft Edge `--app` 窗口打开，自动拉起网关。
  - 内置电脑控制台面板（仅本机回环可见）：支持拖拽本地视频、音频、图片、PDF 或文档直接推送到手机与网页群聊，支持投放箱目录监听与 `scripts/send-file.mjs` 命令行发布，提供 RFC 7233 Range（`206`）分段播放。

- **限时访客沙箱隔离**
  - 一键生成带可配置有效期（默认 24 小时，须大于 0 且不超过 168 小时）与 6 位数字口令的访客链接（`/guest#guest=<token>`），连续输错 5 次自动销毁，主人可随时一键吊销。
  - 访客严格隔离在独立空目录与单群内，零知识库权限、无工具模式、默认拒绝路由白名单与每日轮数/上传容量限额。

- **原生 Android 15 WebView 客户端（`v1.4.4`）**
  - 面向 Android 15 构建（`compileSdk 35` / `targetSdk 35` / `minSdk 26`），强制远程 HTTPS 校验与 `EncryptedSharedPreferences` 加密保存凭据。
  - 支持剪贴板一键导入配对、`remoteMessaging` 前台保活通知（`Last-Event-ID` 断线补齐）、电池优化白名单引导以及系统相册/文本分享到群聊草稿。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Clients["客户端（Web / 桌面 / 移动 / 访客）"]
    Web["Web 浏览器 / Edge 桌面控制台<br/>(127.0.0.1:18980)"]
    Android["Android 15 原生壳 v1.4.4<br/>(WebView + remoteMessaging)"]
    Guest["限时访客沙箱浏览器<br/>(/guest + 6 位口令)"]
  end

  subgraph Edge["接入与边界"]
    Proxy["HTTPS 反向代理 / Cloudflare Tunnel<br/>(可选远程访问: team.example.com)"]
  end

  subgraph Gateway["My AI Team 本地网关 (Node.js 22.16+)"]
    Server["server.mjs<br/>Host/Origin/CSP/鉴权/Range 流式传输"]
    Privacy["lib/private-path.mjs<br/>私密路径拦截 & 出站实时脱敏"]
    Orch["lib/orchestrator.mjs<br/>角色解耦 · 配额顶班 · @全员商量 · /pause"]
    Guard["lib/game-guard.mjs<br/>0-VRAM 游戏显存护栏"]
  end

  subgraph LocalRuntime["本地零依赖运行底座（CLI 可调用所选模型服务商）"]
    CLIs["本地订阅 CLI (只读沙箱)<br/>codex / agy / grok"]
    DB[("SQLite 账本与影子库<br/>team.sqlite + knowledge.sqlite FTS5")]
    KB["可选只读 Markdown / Obsidian<br/>(原件零写入)"]
    STT["可选离线 CPU 语音识别<br/>faster-whisper (int8, 0 VRAM)"]
    Dropbox["本地投放箱 & 媒体产物<br/>data/dropbox + data/artifacts"]
  end

  Web --> Server
  Android --> Proxy --> Server
  Guest --> Proxy
  Server --> Privacy
  Server --> Orch
  Orch --> Guard
  Orch --> CLIs
  Orch --> DB
  KB -. 只读同步 .-> DB
  Server -. 可选离线转写 .-> STT
  Dropbox <--> Server
```

---

## 3 分钟快速开始

### 1. 环境要求

- **Node.js 22.16+**（必需；项目使用内置 `node:sqlite` 与 SQLite **FTS5** 全文检索能力，**无需执行 `npm install`**）。
- 至少安装并登录一个受支持的本地 AI CLI（`codex`、`agy` 或 `grok`），以便 AI 队友正常回复；未安装 CLI 时仍可完整启动网关、浏览界面与测试知识库/投放箱功能。

### 2. 启动网关

**跨平台通用（Windows / Linux / macOS）：**

```bash
# 将 <your-repo-url> 替换为你获取到的仓库地址或本地路径
git clone <your-repo-url> my-ai-team
cd my-ai-team
npm start
```

**Windows 推荐（后台常驻启动）：**

```powershell
# 后台启动网关（默认监听 http://127.0.0.1:18980）
.\start-team.ps1 -Background

# 查看运行状态与日志路径
.\start-team.ps1 -Status
```

### 3. 安装 Windows 桌面控制台快捷方式（可选）

```powershell
# 生成应用图标、创建桌面与开始菜单快捷方式，并以独立 Edge 窗口打开
.\launch-desktop-console.ps1 -InstallShortcut
```

### 4. 打开控制台与查看访问口令

1. 在浏览器打开 **`http://127.0.0.1:18980`**（默认本机回环自动签发会话 Cookie 免密登录）。
2. 首次启动会自动在 **`data/session.token`**（或自定义 `MY_AI_TEAM_DATA_DIR/session.token`）生成 24 字节随机 `base64url` 访问口令（32 个字符，远程访问、隧道加固模式 `-Tunnel` 或配对 Android 客户端时使用）。
3. 接下来可按需编辑 [`config/team.json`](config/team.json) 定制 AI 队友与模型后端，或查阅下方详细文档。

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [快速开始指南 (`docs/QUICKSTART.md`)](docs/QUICKSTART.md) | 环境与可选依赖（Node 22.16+ + SQLite FTS5、CPU 离线 STT、`ffmpeg`、CLI）、Windows/Linux/macOS 启动、开机自启、桌面控制台快捷方式、口令轮换与日常指令技巧 |
| [配置详解 (`docs/CONFIGURATION.md`)](docs/CONFIGURATION.md) | `config/team.json` 与 `config/paths.json` 完整配置：自定义后端与配额池、角色与频道、可选只读 Obsidian/Markdown 同步、投放箱目录与全部环境变量 |
| [远程访问与访客沙箱 (`docs/REMOTE_ACCESS.md`)](docs/REMOTE_ACCESS.md) | Cloudflare Named Tunnel、Caddy / Nginx 反向代理配置、局域网 `-Lan` 调试注意事项、手机遗失应急口令轮换以及 限时访客沙箱完整流程 |
| [Android 15 构建与配对 (`docs/ANDROID_BUILD.md`)](docs/ANDROID_BUILD.md) | GitHub Actions 自动签名与本地 Gradle 构建 Release/Debug APK、剪贴板一键配对与 HTTPS 接入、APK 验签校验与平滑升级 |
| [安全与隐私架构 (`docs/SECURITY_AND_PRIVACY.md`)](docs/SECURITY_AND_PRIVACY.md) | 威胁模型、严格 CSP、`O_NOFOLLOW` + fd 绑定流式读取、出站隐私与密钥脱敏、访客沙箱隔离、0-VRAM 游戏护栏与计费安全机制 |

---

## 安全与隐私声明

- **本地数据自治**：全部聊天记录（`data/team.sqlite`）、影子知识库（`data/knowledge.sqlite`）、上传附件与访问口令（`data/session.token`）均默认保存在本机 `data/` 目录下（已在 `.gitignore` 中排除），**严禁将 `data/`、口令文件或签名证书 `.jks` 提交至任何代码仓库**。
- **普通群聊**：本地 CLI 默认使用只读沙箱，限制的是本机写入，不代表离线推理。所选模型服务商可能收到本轮提示词，包括用户消息、选入的聊天历史与知识库上下文，以及所附文档的名称和经提取、脱敏的正文；支持识图的后端还可能收到本轮传入的图片。
- **记忆提炼**：`autoChatDistill` 默认关闭，记忆结算仅在本地处理 `/remember` 候选，不为提炼扫描普通聊天或调用模型。只有显式开启后，通过本地隐私筛查的合格聊天原文和来自非 episode 来源的合格活跃声明才可能发送给 `preferredBackends` 中所选后端的模型服务商用于提炼；待结算的 `/remember` 记录不进入提炼提示词。此开关不控制普通群聊。
- **远程暴露须加固**：若需公网远程访问，请务必通过 HTTPS（Cloudflare Tunnel 或 Caddy/Nginx）并启用 `-Tunnel` 加固模式，配置 `MY_AI_TEAM_ALLOWED_HOSTS` 域名白名单，详情请务必先阅读 [安全与隐私架构](docs/SECURITY_AND_PRIVACY.md) 与 [远程访问指南](docs/REMOTE_ACCESS.md)。
- **许可与商用限制**：本项目采用 [非商业个人使用与自由魔改许可协议](LICENSE)（允许个人免费使用、学习与自由魔改，**未经作者事先书面授权，严禁任何形式商用**），按“现状（AS IS）”提供，使用本地 CLI 与远程暴露时请遵守各模型服务条款并妥善保管个人凭据。

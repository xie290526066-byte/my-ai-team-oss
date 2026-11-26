# 配置详解 (Configuration Guide)

**我的AI小队** 的全部业务配置集中在两个 JSON 文件中，并支持通过环境变量覆盖：
- [`config/team.json`](../config/team.json)：团队成员、模型后端、配额池、群聊频道、斜杠指令、只读知识源、投放箱与后台例程配置（可通过 `MY_AI_TEAM_CONFIG` 指定其他路径）。
- [`config/paths.json`](../config/paths.json)：本地 CLI（`codex` / `agy` / `grok`）与辅助工具（`pwsh` / `ffmpeg` / `ffprobe`）的路径发现规则（可通过 `MY_AI_TEAM_PATHS_CONFIG` 指定其他路径）。

> **提示**：首次部署时可对照 [`config/team.example.json`](../config/team.example.json) 与 [`config/team.json`](../config/team.json) 进行定制。修改 `config/team.json` 后重启网关即可同步更新频道标题、成员列表与斜杠指令（已存在群聊的运行时 `reply_mode` 会被保留）；`config/paths.json` 会在文件 mtime 变化时自动热加载。

---

## 1. `config/team.json` 核心配置

### 1.1 全局运行与安全开关

```json
{
  "schemaVersion": 1,
  "defaultPort": 18980,
  "defaultHost": "127.0.0.1",
  "maxDebateRounds": 2,
  "noAutoRetry": true,
  "sameFamilyNotFinalReview": true,
  "readOnlyChatDefault": true,
  "exclusivePairs": [["opus", "fable"]],
  "maxExternalMembersPerParent": 2
}
```

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `defaultPort` / `defaultHost` | `18980` / `127.0.0.1` | 默认监听地址；远程暴露建议保持仅监听回环，再由反向代理或 Tunnel 转发 |
| `maxDebateRounds` | `2` | `@全员商量` 最大讨论轮数，防止多 AI 无限互回消耗额度 |
| `noAutoRetry` | `true` | 内置硬约束：失败或断额后绝不自动重试（不可通过配置关闭），防止配额/账单异常放大 |
| `sameFamilyNotFinalReview` | `true` | 多 AI 商量时，独立把关阶段强制要求与主写不同模型家族（`family`）；若无可用异族后端则拦截或跳过最终复核 |
| `readOnlyChatDefault` | `true` | 后端未显式声明 `readOnlyChat` 时采用的默认值；各执行器的实际限制见下文 `executor` 说明 |
| `exclusivePairs` | `[["opus", "fable"]]` | 同一父任务下互斥的模型标识组合 |

---

### 1.2 配额池（`quotaBuckets`）与 AI 后端（`backends`）

**配额池**用于统一管理同一订阅或共享限额的一组后端：当池内任一后端触发限额（429 / 额度用尽）时，整个池进入冷却期，系统会引导用户一键切换到其他健康配额池。

```json
"quotaBuckets": {
  "codex_sub": { "label": "Codex 订阅池", "family": "openai", "defaultCooldownMin": 30 },
  "agy_gemini": {
    "label": "反重力 Gemini 池",
    "family": "google",
    "defaultCooldownMin": 15,
    "quotaGroup": "Gemini",
    "sharedBackends": ["agy-neon", "agy-hydrogen", "agy-carbon"]
  },
  "agy_opus": {
    "label": "反重力 Opus 池",
    "family": "anthropic",
    "defaultCooldownMin": 20,
    "quotaGroup": "Claude/Opus",
    "sharedBackends": ["agy-opus"],
    "requiresAuthorization": true,
    "exclusiveWith": ["fable"]
  },
  "grok_sub": { "label": "Grok 订阅池", "family": "xai", "defaultCooldownMin": 15 }
}
```

**AI 后端**定义每个可调度模型的执行器与参数：

```json
"backends": {
  "codex-high": {
    "executor": "codex",
    "model": "gpt-6.2-astra",
    "reasoningEffort": "xhigh",
    "family": "openai",
    "bucket": "codex_sub",
    "label": "Codex 主力模型",
    "supportsImages": true,
    "timeoutSec": 240
  },
  "my-custom-grok": {
    "executor": "grok",
    "model": "grok-4.7-build-fast",
    "reasoningEffort": "medium",
    "family": "xai",
    "bucket": "grok_sub",
    "label": "Grok 轻量快模",
    "supportsImages": false,
    "timeoutSec": 150
  }
}
```

- `executor`：支持三种本地 CLI 执行器，其聊天权限不同：
  - `codex` 默认在隔离沙箱目录中使用 `-s read-only`，限制写入，但不等于禁用所有命令；关闭只读时使用 `-s workspace-write`。
  - `agy` 使用 `--mode plan` 并加载会话设置。默认只读设置禁用写入与命令执行工具，并通过 `read_file` 拒绝表限制读取 `data/`、用户主目录中的敏感配置及密钥文件。
  - `grok` 固定使用 `--permission-mode plan`，禁用 `Read`、`Grep`、`Glob`、`LS`、`Bash`、`Edit`、`Write`；关闭 `readOnlyChat` 也不会放开这些工具。无工具模式还禁用 MCP、`WebFetch` 和 `WebSearch`。
- `supportsImages`：仅 `codex` 后端在此字段为 `true` 且未启用无工具模式时，才会通过 `-i` 接收经校验的本轮图片附件。此字段不能为 `agy` 或 `grok` 启用识图；设为 `false` 时，系统会拦截纯图片消息避免模型盲编。
- `requiresAuthorization`（位于 `quotaBuckets`）：设为 `true` 的高成本配额池在访客沙箱模式下会被自动排除。

---

### 1.3 团队角色与人设（`roles`）

默认提供 4 位核心 AI 队友（**协调员** / **构建员** / **复核员** / **规划员**）。你也可以按需自由增删角色、调整人设、替换默认后端与候补链（`fallbackBackends`），或显式新增 `externalChannel` 外部只读通知镜像角色（读取 `sourcesReadOnly.externalNoticeFile`）：

```json
{
  "roleId": "chief",
  "displayName": "协调员",
  "title": "幕僚长",
  "avatarText": "银",
  "avatarUrl": "/avatars/chief.png",
  "accent": "chief",
  "aliases": ["协调员", "幕僚长", "总管", "chief", "codex"],
  "primaryBackend": "codex-high",
  "fallbackBackends": ["agy-neon", "agy-carbon", "grok-main"],
  "persona": "你是团队幕僚长「协调员」。表达简洁直接，帮用户拆任务、抓重点、给清晰选项与结论。"
}
```

- **`aliases`**：群内输入 `@别名` 即可点名该角色。
- **`primaryBackend` / `fallbackBackends`**：角色默认绑定的主后端与顶班候选顺序；断额时不会自动切换，而是按该顺序生成人工确认顶班卡。
- **`avatarUrl`**：默认指向 `public/avatars/` 下的静态头像（`chief.png`、`builder.png`、`reviewer.png`、`strategist.png`）。

---

### 1.4 群聊频道、工作目录与斜杠指令（`workspaces` & `rooms`）

`workspaces` 为每个频道指定默认的只读参考目录（推荐使用相对路径，避免硬编码本机绝对路径）：

```json
"workspaces": {
  "main": "./workspace",
  "dev": "./workspace/dev",
  "creative": "./workspace/creative"
}
```

`rooms` 定义各频道的成员、默认回复模式和 `/` 快捷指令（支持完全自定义频道 ID，无需强制保留 `main` 群聊）：

```json
{
  "roomId": "dev",
  "title": "开发协作",
  "shortTitle": "开发",
  "projectKey": "dev",
  "description": "代码审阅、架构讨论与故障排查",
  "defaultRole": "builder",
  "defaultReplyMode": "chief_only",
  "memberRoles": ["chief", "builder", "reviewer"],
  "slashCommands": [
    {
      "cmd": "/remember",
      "label": "记入共同记忆",
      "description": "将重要结论写入共同记忆候选确认卡",
      "template": "/remember ",
      "kind": "command"
    },
    {
      "cmd": "/review",
      "label": "独立方案把关",
      "description": "请复核员独立审核边界、兼容性与潜在风险",
      "template": "@复核员 请独立把关以下改动是否存在边界条件、安全或兼容性风险：\n",
      "kind": "recipe"
    }
  ]
}
```

- `kind: "command"` 为内置系统命令（`/remember`、`/swap-master`、`/pause`）；`kind: "recipe"` 为前端输入框快捷模板，点击后自动填充文本供你补充后发送。
- **说明**：每次重启网关都会将 `config/team.json` 中的频道标题、描述、成员列表、默认角色与斜杠指令同步更新至 `data/team.sqlite`，同时保留已有群聊在运行时切换过的 `reply_mode`。

---

### 1.5 可选只读知识库同步（`sourcesReadOnly`）

公开版默认配置将所有外部知识源留空（**默认关闭**），开箱即零路径依赖。如果你有本地 Obsidian 仓库或 Markdown 笔记目录，可按需开启只读影子同步：

```json
"sourcesReadOnly": {
  "obsidianRoot": "/path/to/your/notes",
  "obsidianAllowedSubdirs": ["Architecture", "Runbooks", "Preferences"],
  "obsidianIncludeRootFiles": true,
  "workMemoryDb": "",
  "externalNoticeFile": "",
  "extraFiles": ["/path/to/your/project/README.md"]
}
```

- **`obsidianRoot`**：Markdown / Obsidian 根目录路径（留空则跳过；若已配置但目录临时不可用或子目录不可读，同步会返回失败并**保留既有派生索引**，不会清空数据库）。
- **`obsidianAllowedSubdirs`**：**显式白名单子目录列表**。仅索引白名单内的子目录，未列入的目录绝不扫描。
- **`obsidianIncludeRootFiles`**：是否索引根目录下的单层 `.md` 文件。
- **`workMemoryDb`**：可选外部只读 SQLite 记忆库路径（以只读方式读取，绝不写入原文件）。
- **`externalNoticeFile`**：可选外部只读通知 JSON 文件路径（供 `external_notice_status` 例程或自定义只读镜像角色汇总状态，默认空且不外发消息）。
- **`extraFiles`**：需要额外只读索引的单个 Markdown/文本文档列表。
- **隐私保护**：无论白名单如何配置，`lib/private-path.mjs` 都会强制跳过所有命中私密或密钥规则的文件与符号链接；本机私有排除词还可通过 `MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS` 环境变量追加（详见 [安全与隐私架构](SECURITY_AND_PRIVACY.md)）。
- 手动触发同步：`npm run sync-shadow`；手动触发睡眠期归并：`npm run sleep-consolidate`（或 `node lib/knowledge-sync.mjs --sleep`）。独立启动 `node server.mjs` 时会默认开启通用零额度例程调度（未配置外部源时安全跳过，可通过 `MY_AI_TEAM_DISABLE_SCHEDULER=1` 关闭）。

---

### 1.6 投放箱与自动记忆配置（`artifacts` & `autoMemory`）

#### 投放箱目录（PC → 手机/网页文件推送）
可在 `config/team.json` 添加可选 `artifacts` 段，或直接使用环境变量 `MY_AI_TEAM_DROPBOX_DIR`：

```json
"artifacts": {
  "dropboxDir": "./data/dropbox",
  "watchEnabled": false,
  "defaultRoomId": "main",
  "pollIntervalMs": 2000,
  "stableWaitMs": 300,
  "gameGuardRetryMs": 15000
}
```

- 未显式配置 `dropboxDir` 时，投放箱默认解析为项目下的 `data/dropbox`。
- 自动推送的目标按以下顺序选取：显式传给网关的目标房间 ID（非 `null` / `undefined`）> 环境变量 `MY_AI_TEAM_DROPBOX_ROOM_ID` > `artifacts.defaultRoomId`。选出的 ID 去除首尾空白后为空或未设置时，发布逻辑默认使用 `main`，不会自动挑选已有群聊。若只有自定义房间而没有 `main`，须显式指定一个实际存在的房间 ID，例如设置 `artifacts.defaultRoomId`；指定的非空 ID 不存在时，发布会报 `404`。
- 监听器统一优先级为：`MY_AI_TEAM_DISABLE_DROPBOX=1`（或 `CI=true`，强制关闭）> `MY_AI_TEAM_DROPBOX_WATCH`（`1` 开启 / `0` 关闭）> `artifacts.watchEnabled`（或 `artifacts.watchDropbox`）> 默认 `false`。仅配置 `dropboxDir` 不会自动开启监听；开启 `watchEnabled: true` 且未指定 `dropboxDir` 时会自动监听默认目录 `./data/dropbox`。

#### 自动记忆整理与本地聊天归纳（Opt-in）
```json
"autoMemory": {
  "enabled": true,
  "autoChatDistill": false,
  "dailyLocalHour": 3,
  "dailyLocalMinute": 30,
  "minIntervalHours": 12,
  "maxExtractedItems": 3,
  "maxActiveAutoClaims": 30,
  "autoExpireDays": 90,
  "preferredBackends": ["agy-hydrogen", "grok-fast", "agy-neon", "grok-main"]
}
```

- 默认将 `autoChatDistill` 设为 `false`（仅本地 0 Token 结算 `/remember` 候选，不扫描普通聊天，也不调用任何模型）。
- 若你显式开启 `autoChatDistill: true`，通过本地隐私筛查的合格聊天消息原文和同样通过筛查的合格非 episode 来源活跃声明（筛查声明时也考虑声明键和来源路径）会作为提示词上下文发送给 `preferredBackends` 中选定的轻量云端后端进行提炼；待结算的 `/remember` 记录仅在本地处理，不会拼入提示词；提炼结果隔离在 `chat:auto` 影子池，绝不覆盖主知识库，支持在 Web 界面一键清空（`POST /api/memory/auto-purge`）。
- 跨 CLI 本地历史聊天归纳（`lib/local-chat-intake.mjs`）**默认关闭**，仅在你显式运行 `node scripts/local-chat-intake.mjs init --baseline <基线文件>` 授权起始时间点后才会启用。

#### Grok 本地归纳：安装、迁移与检查

**仅可选的 Grok 提交采集限 Windows，不是普通 Grok 回复限 Windows。** 普通回复依赖所在平台可调用的 Grok CLI，不读提交回执，也不需要安装钩子。采集器用 Windows PowerShell/CIM 核验提交时的原生交互式 TUI 进程；仅有历史文件、无头调用或客户端会话都不能代替这项核验。

1. **安装**：在项目根目录用预期的 Node 运行 `node scripts/local-chat-intake.mjs grok-hook-config --data-dir "<已授权的数据目录>"`。它只打印 JSON，不授权采集，也不安装钩子。将输出中 `hooks.UserPromptSubmit` 的条目合并到当前 Grok 实际加载的钩子配置，保留其他钩子；按该版本的方式重新加载配置。不要改写 `active_sessions.json` 或 `prompt_history.jsonl`，它们不是安装位置。
2. **迁移或重装**：`command` 固定为生成时的 Node 可执行文件，`args` 固定了脚本和解析后的数据目录的绝对路径。移动项目、更换 Node 或数据目录后，用新 Node 在新项目位置针对目标数据目录重新生成条目，替换旧条目，不要重复追加。若移动的是 Grok 配置，确认条目装在新会话实际读取的配置中。旧 Node 或脚本找不到时，钩子根本不会启动，无法给出采集器诊断。
3. **数据目录不能靠复制重新绑定**：登记库保存了数据目录的绝对路径和扫描用的 home。只搬 Node 或项目、两处登记路径未变时，无需再次 `init`。若把 `intake.sqlite` 复制到另一数据目录，`status` 只读时可能仍显示启用，写入却会拒绝路径不符。要沿用检查点就恢复原路径；需要新的数据目录或 home 时，在未登记的目标数据目录用新的授权基线初始化（必要时指定 `--home`），再针对它安装钩子。重复 `init` 以状态码 1 报 `Intake already initialized; checkpoints preserved`，不会覆盖检查点。
4. **不查看正文也能检查**：运行 `node scripts/local-chat-intake.mjs status --provider grok --data-dir "<已授权的数据目录>"`。在下一次正常的、符合筛选条件的 TUI 提交前后比较 `last_verified_submit`；它是通过核验的提交时间，不代表已归纳。后续同步还须在同一会话的历史中匹配正文摘要、时间相差不超过 120 秒且 `is_bash` 为 `false` 的条目。`last_sync` 和 `errors` 反映最近一次归档同步，`accepted` / `pending` 是候选数 / 仍有待处理正文的候选数；这些不是钩子调用或失败次数。无需粘贴提示词、进程命令行或历史文件来核对。

**跳过与报错的区别**：已启动的 `grok-hook` 读完标准输入；输入总量超过 65536 **字节**时，整条输入静默丢弃，不解析 JSON、不记录提交，也不写入归档；stdout 和 stderr 均为空，钩子以状态码 0 退出，当前交互继续。恰好 65536 字节时仍解析 JSON；若解析失败，stderr 仅输出一行 `Local Grok intake skipped: hook input`。`prompt` 不能全是空白，原字符串最多 280 个 JavaScript UTF-16 码元；`promptId` 必须是非空字符串且最多 150 个码元。超长是整条跳过，不是截断。未登记、隐私筛选不通过、时间或进程不匹配等正常拒收不报错。钩子处理期间若加载采集器、读取/解析输入、访问登记库或核验提交抛错，只向 stderr 输出一行固定阶段提示；stdout 为空，仍以成功状态结束，不回传或修改原始对话。

`status --provider` 仅在已启用时筛选 `codex`、`antigravity`、`grok`、`gemini`（区分大小写）。此时未知的非空名称不会返回空列表，而是以状态码 1 报 `Invalid request or unavailable local intake state`；未登记时不会校验该名称，返回 `{"enabled":false}`。

---

## 2. 工具路径解析（`config/paths.json`）

`lib/paths.mjs` 按以下**严格优先级**定位每个外部可执行文件：
1. **对应环境变量**（例如 `WF_CODEX_BIN`；若已设置但路径无效，直接返回不可用，不静默回退）。
2. **`latestVersionDir`**（按语义化版本号降序扫描指定父目录）。
3. **`candidates`**（依次检查预设路径，支持 `%LOCALAPPDATA%` / `%USERPROFILE%` 等环境变量展开）。
4. **系统 `PATH`**（Windows 调用 `where.exe`，Linux/macOS 调用 `which`）。

| 工具键名 | 覆盖环境变量 | 用途 |
| :--- | :--- | :--- |
| `codex` | `WF_CODEX_BIN` | Codex CLI 可执行文件 |
| `agy` | `WF_AGY_BIN` | Antigravity CLI 可执行文件 |
| `grok` | `WF_GROK_BIN` | Grok CLI 可执行文件 |
| `agyGlobalSettings` | `WF_AGY_GLOBAL_SETTINGS` | 读取只读权限基准配置（可选） |
| `pwsh` | `WF_PWSH_BIN` | PowerShell 可执行文件 |
| `ffmpeg` | `MY_AI_TEAM_FFMPEG` | 视频封面提取与音频兜底解码（可选） |
| `ffprobe` | `MY_AI_TEAM_FFPROBE` | 媒体时长/分辨率探测（可选） |

---

## 3. 环境变量总览

### 网络、监听与远程安全

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MY_AI_TEAM_PORT` | `18980` | 网关 HTTP 监听端口 |
| `MY_AI_TEAM_HOST` | `127.0.0.1` | 绑定网卡地址（启用 `MY_AI_TEAM_ALLOW_LAN=1` 时自动绑定 `0.0.0.0`） |
| `MY_AI_TEAM_ALLOW_LAN` | `0` | 设为 `1`（或启动加 `--lan`）允许局域网 RFC1918 IP 访问（仅限浏览器调试） |
| `MY_AI_TEAM_PUBLIC_URL` | 空 | 桌面控制台可选展示的远程 HTTPS 域名（未配置时不展示假域名） |
| `MY_AI_TEAM_ALLOWED_HOSTS` | 空 | 逗号分隔的允许访问域名白名单（如 `team.example.com`） |
| `MY_AI_TEAM_ALLOWED_HOSTS_FILE` | `data/tmp-runs/allowed-hosts.json` | 动态热加载的域名白名单 JSON 数组文件（最多 64 条有效 FQDN） |
| `MY_AI_TEAM_TRUSTED_PROXIES` | 空 | 逗号分隔的受信任反向代理 IP（本机回环默认受信任），用于正确解析 `X-Forwarded-Proto` 与客户端限流 IP |
| `MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN` | `0` | 设为 `1` 时禁用本机回环自动免密登录（`start-team.ps1 -Tunnel` 自动启用） |
| `MY_AI_TEAM_FORCE_REMOTE_REDACTION` | `0` | 设为 `1` 时对所有请求强制启用远程隐私脱敏（`start-team.ps1 -Tunnel` 自动启用） |

### 数据目录、配置与投放箱

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MY_AI_TEAM_DATA_DIR` | `./data` | SQLite 账本、`session.token`、上传文件、产物与运行日志目录 |
| `MY_AI_TEAM_CONFIG` | `./config/team.json` | 指定自定义 `team.json` 路径 |
| `MY_AI_TEAM_PATHS_CONFIG` | `./config/paths.json` | 指定自定义 `paths.json` 路径 |
| `MY_AI_TEAM_DROPBOX_DIR` | `./data/dropbox` | PC → 手机/网页媒体投放箱根目录 |
| `MY_AI_TEAM_DROPBOX_WATCH` | 未设置（默认关闭） | 设为 `1` 开启、`0` 关闭投放箱自动监听（优先级低于 `MY_AI_TEAM_DISABLE_DROPBOX=1`，高于 `artifacts.watchEnabled`） |
| `MY_AI_TEAM_DROPBOX_ROOM_ID` | 未设置 | 投放箱自动推送的目标群聊 ID；优先于 `artifacts.defaultRoomId`。未指定目标时发布到 `main` |
| `MY_AI_TEAM_DROPBOX_POLL_MS` | `2000` | 投放箱轮询间隔（毫秒） |
| `MY_AI_TEAM_DROPBOX_STABLE_MS` | `300` | 文件大小稳定等待间隔（毫秒） |
| `MY_AI_TEAM_DISABLE_DROPBOX` | `0` | 设为 `1` 强制关闭投放箱监听 |

### 离线语音 STT、文档提取与调度护栏

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `MY_AI_TEAM_STT_PYTHON` | 自动探测 | 安装了 `faster-whisper` 的 Python 可执行文件路径 |
| `MY_AI_TEAM_STT_MODEL` | 自动探测 | 本地 CTranslate2 Whisper 模型目录路径 |
| `MY_AI_TEAM_STT_THREADS` | `4` | CPU 语音识别线程预算（1–8） |
| `MY_AI_TEAM_STT_WORKER` | `./scripts/stt-worker.py` | 自定义 STT 工作脚本路径 |
| `MY_AI_TEAM_PDF_PYTHON` | 空 | 可选用于 PDF 文本提取的 Python 路径（需显式指定已安装 PyMuPDF/`fitz` 的 Python 可执行文件） |
| `MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS` | 空 | 逗号/分号分隔的本机额外私密目录或关键词字面量（追加到路径拦截、CLI 读拒绝表与出站脱敏） |
| `MY_AI_TEAM_GAME_GUARD_PROCESSES` | 空 | 逗号分隔的 Windows 游戏护栏受保护进程名列表（如 `game-client.exe`，默认空；仅在配置后于 Windows 启用 `tasklist.exe` 轮询） |
| `MY_AI_TEAM_SLEEP_CRON` | `15 3 * * *`（UTC） | 覆盖睡眠期记忆归并（`ob-sleep-consolidation`）的默认 5 段 UTC Cron 表达式 |
| `MY_AI_TEAM_DISABLE_SCHEDULER` | `0` | 设为 `1` 禁用后台零额度定时例程调度 |
| `MY_AI_TEAM_OBLIGATION_TICK_MS` | `60000` | 例程调度心跳间隔（毫秒） |
| `MY_AI_TEAM_DISABLE_AUTO_MEMORY` | `0` | 设为 `1` 禁用定时自动记忆整理 |
| `MY_AI_TEAM_AUTO_MEMORY_TICK_MS` | `300000` | 自动记忆整理调度间隔（毫秒） |
| `MY_AI_TEAM_GAME_GUARD_RETRY_MS` | `15000` | 游戏显存护栏延后任务的定时重试间隔（毫秒） |
| `MY_AI_TEAM_QUIET_HOURS` | 空 | 静音免打扰时段（也可在 Web UI 实时配置） |
| `MY_AI_TEAM_MAIL_TASK` | 空（可选） | 可选 Windows 邮件接收计划任务探测名称；未设置时在桌面控制台显示「未配置（可选）」且不触发告警 |
| `MY_AI_TEAM_CODEX_SANDBOX_DIR` | 自动隔离目录 | 自定义 Codex 只读聊天沙箱工作目录 |
| `MY_AI_TEAM_SKIP_LIVE_PC` | `0` | 设为 `1`（或 `CI=true`）跳过本机 GPU/计划任务/进程等实时硬件探测 |
| `MY_AI_TEAM_TASKLIST_BIN` | `System32\tasklist.exe` | Windows 进程探测可执行文件覆盖路径（仅允许非符号链接 `.exe`） |

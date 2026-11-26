# 快速开始指南 (Quick Start)

本指南帮助你从零启动 **我的AI小队 (My AI Team)**，完成本地运行、桌面控制台安装、开机自启注册以及日常高频协作操作。

本项目源码仅供非商业的个人学习、自用与自由魔改；未经作者书面授权，严禁商用。详见仓库中的[非商业许可协议](../LICENSE)。

---

## 1. 环境准备

### 必需依赖
- **Node.js 22.16 及以上（内置 `node:sqlite` 且启用 SQLite FTS5）**：项目采用纯 ESM，**零第三方 npm 运行时依赖**，克隆仓库后无需执行 `npm install` 即可直接运行（22.0–22.15 缺少稳定 `node:sqlite` 或 FTS5 支持）。
  ```bash
  node --version   # 应显示 v22.16.0 或更高
  ```

### 可选依赖（按需安装）
1. **本地 AI CLI 工具**（决定 AI 队友可调用的底层模型）：
   - `codex`（默认绑定 `codex-high`，支持识图）
   - `agy`（默认绑定 `agy-neon` / `agy-hydrogen` / `agy-carbon` / `agy-opus`）
   - `grok`（默认绑定 `grok-main` / `grok-fast`）
   - 请先在终端确认已安装对应 CLI 并完成账号登录；网关默认以**只读沙箱模式**无头调用，并会自动清洗环境变量中的按量 API Key。路径探测规则详见 [配置详解](CONFIGURATION.md#2-工具路径解析configpathsjson)。
   - **本地调用 CLI 不等于离线推理**：默认只读沙箱限制的是本机写入。普通群聊中，所选模型服务商可能收到本轮提示词，包括你的消息、选入的聊天历史与知识库上下文，以及所附文档的名称和经提取、脱敏的正文。若使用已启用识图的 `codex` 后端，服务商还可能收到本轮传入的图片。
2. **本地离线语音识别 STT（0 显存 CPU）**：
   - 使用 Python 3.10+ 虚拟环境安装 `faster-whisper`、`numpy`、`av`（PyAV），并下载本地 CTranslate2 格式 Whisper 模型目录（例如 `faster-whisper-small` 或 `faster-whisper-base`，目录内需包含 `model.bin` 和 `config.json`）。
   - 通过环境变量 `MY_AI_TEAM_STT_PYTHON`（指向虚拟环境中的 `python` 可执行文件）与 `MY_AI_TEAM_STT_MODEL`（指向模型目录）启用。
   - 工作进程 `scripts/stt-worker.py` 为懒加载模式，使用纯 CPU `int8` 推理（`HF_HUB_OFFLINE=1`，0 MB 显存），空闲 10 分钟后自动退出释放内存。
3. **`ffmpeg` 与 `ffprobe`**（可选）：
   - 用于 PC 推送视频时在 CPU 上提取封面帧与时长/分辨率元信息，以及作为离线 STT 解码兜底。
   - 加入系统 `PATH`，或通过 `MY_AI_TEAM_FFMPEG` / `MY_AI_TEAM_FFPROBE` 指定路径。

---

## 2. 启动网关

### Windows（PowerShell，推荐）

项目提供全功能管理脚本 `start-team.ps1`：

```powershell
# 前台运行并自动打开浏览器（默认 http://127.0.0.1:18980）
.\start-team.ps1

# 前台运行，但不自动弹出浏览器
.\start-team.ps1 -NoOpen

# 后台常驻运行（推荐日常使用；自动检测 /api/health 就绪）
.\start-team.ps1 -Background

# 查看运行状态、PID、日志路径与计划任务状态
.\start-team.ps1 -Status

# 优雅停止本机网关进程并释放端口
.\start-team.ps1 -Stop
```

常用可选参数：
- `-Port <端口>`：覆盖默认端口 `18980`（如 `-Port 19000`）。
- `-DataDir <目录>`：自定义数据目录（默认仓库内 `data/`）。
- `-Tunnel`：开启隧道加固模式（自动设置 `MY_AI_TEAM_DISABLE_LOOPBACK_AUTOLOGIN=1` 与 `MY_AI_TEAM_FORCE_REMOTE_REDACTION=1`）。
- `-AllowedHosts "<域名1>,<域名2>"`：配置远程访问域名白名单（如 `-AllowedHosts "team.example.com"`）。
- `-TrustedProxies "<IP1>,<IP2>"`：配置受信任反向代理 IP（当反代不在本机回环时使用）。
- `-Lan`：仅用于可信局域网**浏览器**明文调试（监听 `0.0.0.0`，详见 [远程访问指南](REMOTE_ACCESS.md#4-局域网临时调试-lan-模式)）。

后台日志默认落在 `data/tmp-runs/server.out.log` 与 `data/tmp-runs/server.err.log`，PID 记录在 `data/tmp-runs/server.pid`。

### Linux / macOS

直接使用 Node.js 启动即可：

```bash
# 默认监听 http://127.0.0.1:18980
npm start
# 或直接运行
node server.mjs

# 自定义端口与数据目录
MY_AI_TEAM_PORT=18980 MY_AI_TEAM_DATA_DIR="$HOME/.local/share/my-ai-team" node server.mjs
```

如需后台常驻，可使用 `tmux`、`nohup`、Linux `systemd --user` 服务或 macOS `launchd` 托管 `node server.mjs`。

---

## 3. Windows 桌面控制台与开机自启

### 3.1 安装 PC 桌面控制台快捷方式

`launch-desktop-console.ps1` 会将 `public/app-icon.png` 转换为 16/32/48/256 多分辨率 `.ico`（默认存放在 `%LOCALAPPDATA%\MyAITeam\desktop-console.ico`），在**桌面**与**开始菜单**创建「`我的AI小队 控制台.lnk`」，并以独立 Microsoft Edge `--app` 应用窗口（隔离配置目录 `data/desktop-console-profile`）启动控制台；如果网关尚未运行，会自动无黑窗拉起后台网关。

```powershell
# 安装桌面与开始菜单快捷方式，并立即打开控制台窗口
.\launch-desktop-console.ps1 -InstallShortcut

# 仅安装快捷方式，暂不打开窗口
.\launch-desktop-console.ps1 -InstallShortcut -NoLaunch

# 仅输出 JSON 执行计划，不实际启动或修改（适合排查环境）
.\launch-desktop-console.ps1 -DryRun

# 配合隧道加固模式启动（当自动拉起网关时传递 -Tunnel）
.\launch-desktop-console.ps1 -Tunnel
```

> 双击桌面快捷方式实际通过 `wscript.exe //B //Nologo launch-desktop-console.vbs` 无黑窗调用上述脚本，全程无闪烁终端窗口。在桌面控制台打开左侧「**电脑控制台**」抽屉后，可直接查看网关/隧道/GPU/投放箱状态，并**拖拽本地文件**实时推送到手机端或网页群聊。

### 3.2 注册登录开机自启与定时例程（Windows 计划任务）

```powershell
# 注册用户登录时自动在后台无窗启动网关（任务名默认 MyAITeam-Gateway）
.\start-team.ps1 -InstallAutoStart

# 如需开机即启用远程隧道加固与域名白名单，可组合传入：
.\start-team.ps1 -InstallAutoStart -Tunnel -AllowedHosts "team.example.com"

# 卸载登录自启任务
.\start-team.ps1 -UninstallAutoStart

# 注册每 15 分钟执行一次的零额度例程任务（默认 MyAiTeam-ZeroToken-Routines）
.\start-team.ps1 -InstallRoutineTask

# 卸载零额度例程任务
.\start-team.ps1 -UninstallRoutineTask
```

若根任务文件夹中已有同名任务，但其工作目录或启动命令与当前安装不符，脚本不会覆盖或删除它。可在任务计划程序中核对该任务，或用 `-TaskName` / `-RoutineTaskName` 指定其他名称（卸载时使用同一名称）。

---

## 4. 首次登录与访问口令轮换

### 首次登录
1. 网关首次启动时，会自动在 **`data/session.token`** 创建一个随机 24 字节 `base64url` 口令（32 个字符）。新建文件时请求 POSIX 模式 `0600`，实际模式还受 `umask` 限制；已有文件的权限不会被重设。在 Windows 上，实际访问权限由文件的访问控制列表（ACL）决定，请检查其中从数据目录继承的权限。
2. 在本机浏览器打开 `http://127.0.0.1:18980`：
   - **默认本地模式**：自动签发 `HttpOnly; SameSite=Strict` 会话 Cookie，免密进入主界面。
   - **隧道加固模式（`-Tunnel`）或远程访问**：页面会显示登录框，复制 `data/session.token` 中的完整内容粘贴登录即可。

查看当前口令：

```powershell
# Windows PowerShell
Get-Content .\data\session.token
```

```bash
# Linux / macOS
cat ./data/session.token
```

### 口令轮换（定期更新或设备遗失后）
1. 停止正在运行的网关。Windows 后台网关使用 `.\start-team.ps1 -Stop`，自定义的 `-Port` 和 `-DataDir` 须与启动时一致。脚本只会终止与该数据目录中 `tmp-runs/server.pid` 记录的 PID、启动时间、端口和规范化数据目录相符的本安装网关。若有监听进程却没有记录，或记录无法核实，脚本会报告 `Ownership unknown` 并以非零状态退出，不终止进程或删除记录。若停止命令返回非零状态或报告 `Ownership unknown`，请核对原启动参数，不要轮换口令或重启。手动前台启动的网关请在原终端按 `Ctrl+C`；Linux/macOS 停止 `node server.mjs`。
   - **只有确认目标网关进程已退出，且其原端口已无监听，才可执行第 2 步。** `Already stopped` 本身不能证明选对了实例；任一项无法核实就中止轮换。
2. 删除当前生效数据目录下的旧口令文件 `data/session.token`（若自定义了 `MY_AI_TEAM_DATA_DIR` 或 `-DataDir`，则删除该目录下的 `session.token`；重启时会自动生成新的 24 字节 / 32 字符 `base64url` 口令），或手动写入高熵随机字符串（≥ 32 字符）。
3. 使用原有的启动参数（如 `-DataDir`、`-Port`、`-Tunnel`、`-AllowedHosts`）重新启动网关。仅凭旧主人 Cookie 或旧主人 Bearer Token 访问需要主人认证的远程接口将返回 `401`；请用新口令重新登录或更新客户端的 Bearer Token。

轮换主人口令不会使访客链接、访客口令或已有访客会话失效。若遗失的设备使用访客身份，主人须另行吊销对应访客链接；如需恢复访问，再创建新链接并分发新口令。

---

## 5. 日常使用技巧

### 回复规则切换（每个群聊顶部工具栏）
- **`仅主控`（`chief_only`）**：仅由当前群默认主控角色回复，省额度、节奏清晰。
- **`智能点名`（`smart`）**：根据消息内容与 `@` 点名自动判断需要出场的成员（总群默认）。
- **`全员`（`all`）**：非访客群中，群内所有本地 AI 成员并行运行并给出各自视角（无自动重试）。

非访客群的普通消息没有 `@` 点名、也未触发群体回复时，目标是群里配置的默认角色。即使该角色显示离线，网页也不会用其他在线成员的识图能力作提示。预览反映当前角色与模型信息，不保证实际应答，也不改变该角色的后端回退规则。

### `@` 点名与多 AI 商量
- 点击输入框上方快捷头像或键入 `@` 弹出成员列表，支持使用中文名或别名点名，例如：`@协调员`、`@构建员`、`@复核员`、`@规划员`。
- 发送 **`@全员商量 <你的问题>`**：触发有界 2 轮讨论，由不同模型家族的成员交叉审视并由独立审核员把关，避免单模型盲区。

### `/` 快捷斜杠指令
在输入框键入 `/` 可唤出当前群聊支持的快捷指令与模板：
- **`/remember <重要结论>`**：生成「待确认记入共同记忆」审批卡，点击批准后写入本地影子知识库，原件零篡改。
- **`/swap-master <目标后端或别名>`**：将主控快速切换到指定后端，支持别名如 `codex`、`neon`、`carbon`、`hydrogen`、`opus`、`grok`、`grok-fast`。普通 Grok 回复无需安装历史采集钩子；仅 Windows 可用的可选 Grok 本地归纳及其安装、迁移和检查方法见[配置详解 §1.6](CONFIGURATION.md)。
- **`/pause`**：立即触发当前群聊的三路急停，中止正在运行的 CLI 子进程并作废未执行的挂起操作。
- **频道预设模板**：总群内置 `/brief`（团队进展汇总）、`/debate`（全员方案商量）；开发协作群内置 `/debug`（排查根因）、`/review`（代码与方案把关）；创意工坊内置 `/script`（创意与文案评审）。所有模板均可在 `config/team.json` 自定义。

### 图片、文档、语音与 PC 命令行推文件
- **图片与文档**：点击回形针图标、直接 `Ctrl+V` 粘贴截图，或拖拽 PNG/JPEG/WebP/GIF（单张 ≤ 5 MB，单批 ≤ 6 张）及 PDF/TXT/MD/JSON/CSV/LOG/LUA 等文档（单份 ≤ 5 MB，单批 ≤ 15 MB）进输入框。
- **离线语音输入**：默认优先使用本机 `faster-whisper` 录音并在 CPU 上离线转文字（支持中文、英文及中英自动）；仅当浏览器不支持本地录音或录音初始化失败，且你在确认弹窗中**明确同意**后，才会降级使用浏览器自带语音识别（注意：浏览器语音识别可能经由浏览器厂商云端处理音频）。
- **命令行推送本地媒体/文件到群聊**（仅限本机回环访问）：
  ```bash
  # 将外部安全文件复制到投放箱并推送到 main 群聊（自动等待写入稳定并去重）
  node scripts/send-file.mjs --file ./demo.mp4 --copy-to-dropbox --room main --caption "最新渲染成片" --wait-stable --dedup

  # 持续监听投放箱目录，有新文件写入稳定后自动推送进群
  node scripts/send-file.mjs --watch ./data/dropbox --room creative
  ```

---

下一步建议阅读：[配置详解 (`CONFIGURATION.md`)](CONFIGURATION.md) 或 [远程访问指南 (`REMOTE_ACCESS.md`)](REMOTE_ACCESS.md)。

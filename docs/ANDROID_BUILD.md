# Android 15 客户端构建、签名与配对指南 (Android Build & Pairing)

`android/` 目录包含 **我的AI小队** 的原生 Android 15 轻量 WebView 壳工程（Kotlin + `remoteMessaging` 前台保活服务），用于替代浏览器提供原生锁屏通知、剪贴板一键配对、系统相册分享和媒体文件下载保存体验。

> 仓库内**不包含任何预编译 `.apk` 或 `gradle-wrapper.jar`**，你可以通过 GitHub Actions 云端一键构建已签名 Release APK，或在本地构建机编译安装。更多工程静态校验细节亦可参考 [`android/BUILD_AND_VERIFY.md`](../android/BUILD_AND_VERIFY.md)。

---

## 1. 应用规格总览

| 属性 | 当前值（[`android/app/build.gradle.kts`](../android/app/build.gradle.kts)） |
| :--- | :--- |
| 版本号 | `versionName = "1.4.4"` / `versionCode = 9` |
| 包名（Release） | `com.myaiteam.shell` |
| 包名（Debug） | `com.myaiteam.shell.debug` |
| SDK 目标 | `compileSdk = 35` / `targetSdk = 35` / `minSdk = 26`（Android 8.0–15） |
| 构建工具链 | JDK 17、Gradle `8.9`、`platforms;android-35`、`build-tools;35.0.0` |
| 核心安全与特性 | 强制远程 HTTPS（`usesCleartextTraffic="false"`）、`allowBackup="false"`、`EncryptedSharedPreferences` 加密保存口令、`foregroundServiceType="remoteMessaging"`（严禁 `dataSync`）、无 `REQUEST_INSTALL_PACKAGES` 权限、环境变量驱动 Release 签名 |

---

## 2. 方式一：GitHub Actions 云端自动构建与签名（推荐）

仓库已内置完整工作流 [`.github/workflows/ci-and-android-apk.yml`](../.github/workflows/ci-and-android-apk.yml)，支持自动运行 Node 单元测试、Kotlin 单元测试、Android Lint，并产出经过 `apksigner verify` 验签的正式 Release APK 与 SHA-256 校验文件。

### 步骤 1：生成一次私有签名证书（`.jks`）

在任意安装了 JDK 17+ 的本机执行一次即可（**务必离线备份 `.jks` 与密码，严禁提交进 Git 仓库**）：

```bash
keytool -genkeypair -v \
  -keystore my-ai-team-release.jks \
  -alias myaiteam \
  -keyalg RSA \
  -keysize 2048 \
  -validity 3650
```

### 步骤 2：将 `.jks` 编码为单行 Base64

**Windows PowerShell：**
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes(".\my-ai-team-release.jks")) | Set-Clipboard
```

**Linux / macOS：**
```bash
base64 -w 0 my-ai-team-release.jks   # Linux
# macOS 使用：base64 -i my-ai-team-release.jks | tr -d '\n'
```

### 步骤 3：配置 4 个 GitHub Actions Secrets

进入你的 GitHub 仓库 → `Settings` → `Secrets and variables` → `Actions` → `New repository secret`，依次添加：

| Secret 名称 | 说明 |
| :--- | :--- |
| `ANDROID_KEYSTORE_BASE64` | 上一步导出的 `.jks` 文件 Base64 字符串（不要包含换行） |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore 仓库密码 |
| `ANDROID_KEY_ALIAS` | 密钥别名（例如 `myaiteam`） |
| `ANDROID_KEY_PASSWORD` | 密钥密码（若与仓库密码一致则填相同值） |

### 步骤 4：触发构建并下载产物

- **触发条件**：向 `main`、`master` 或 `ai/**` 分支推送提交、向 `main`/`master` 发起 Pull Request，或在 Actions 页面手动点击 `workflow_dispatch`。
- **产物与校验**：上传前，工作流会检查实际产出的 APK 内恰有一份 `assets/LICENSE`，且其内容与仓库根目录的 `LICENSE` 逐字节一致。
  - 若已配置上述 4 个 Secrets：自动执行 `gradle --no-daemon testDebugUnitTest lintDebug assembleRelease`（Lint 开启 `abortOnError = true` 严格门禁），通过 `apksigner verify --verbose` 验签，上传 Artifact `my-ai-team-android-apk`（内含 `app-release.apk` 与 `app-release.apk.sha256`）。
  - 若尚未配置 Secrets：发出一条警告并自动回退执行 `testDebugUnitTest lintDebug assembleDebug`，产出 `app-debug.apk` 与 `app-debug.apk.sha256`（包名 `com.myaiteam.shell.debug`，可与正式版共存，方便首次验证流水线）。
- **推送版本标签（如 `git tag v1.4.4 && git push origin v1.4.4`）**：
  - `release` 任务会**严格校验必须存在已签名的 `app-release.apk`**（发布标签严禁回退 Debug APK），校验通过后自动发布到 GitHub Release。

---

## 3. 方式二：本地构建与签名

### 前置依赖
- **JDK 17**（例如 Eclipse Adoptium Temurin 17，`JAVA_HOME` 指向 JDK 17 目录）
- **Android SDK**（`ANDROID_HOME` 指向 SDK 目录，已安装 `platforms;android-35` 与 `build-tools;35.0.0`）
- **Gradle 8.9**（或直接使用 Android Studio 打开 `android/` 目录）

### 本地运行测试与构建 Debug APK

> 因仓库不提交 `gradle-wrapper.jar` / `gradlew` 脚本，推荐直接调用本机 `gradle`（8.9+），或先执行一次 `gradle wrapper --gradle-version 8.9` 生成 Wrapper 后再使用 `./gradlew` / `.\gradlew.bat`。

```bash
cd android

# 运行 Kotlin JVM 单元测试、严格 Lint 门禁并构建 Debug APK
gradle --no-daemon testDebugUnitTest lintDebug assembleDebug
```

产物位于 `android/app/build/outputs/apk/debug/app-debug.apk`。

### 本地构建已签名 Release APK

`android/app/build.gradle.kts` 直接从以下 4 个环境变量读取正式签名信息（源码零硬编码密码）：

**Windows PowerShell：**
```powershell
Set-Location .\android

$env:ANDROID_KEYSTORE_PATH     = "$env:USERPROFILE\my-ai-team-release.jks"
$env:ANDROID_KEY_ALIAS         = 'myaiteam'
$env:ANDROID_KEYSTORE_PASSWORD = '<你的库密码>'
$env:ANDROID_KEY_PASSWORD      = '<你的密钥密码>'

gradle --no-daemon testDebugUnitTest lintDebug assembleRelease

# 使用 apksigner 验签
& "$env:ANDROID_HOME\build-tools\35.0.0\apksigner.bat" verify --verbose `
  .\app\build\outputs\apk\release\app-release.apk

# 计算 SHA-256 校验值
Get-FileHash .\app\build\outputs\apk\release\app-release.apk -Algorithm SHA256
```

**Linux / macOS：**
```bash
cd android
export ANDROID_KEYSTORE_PATH="$HOME/my-ai-team-release.jks"
export ANDROID_KEY_ALIAS="myaiteam"
export ANDROID_KEYSTORE_PASSWORD="<你的库密码>"
export ANDROID_KEY_PASSWORD="<你的密钥密码>"

gradle --no-daemon testDebugUnitTest lintDebug assembleRelease

"${ANDROID_HOME}/build-tools/35.0.0/apksigner" verify --verbose \
  app/build/outputs/apk/release/app-release.apk

# Linux 使用 sha256sum；macOS 使用 shasum -a 256
sha256sum app/build/outputs/apk/release/app-release.apk 2>/dev/null || shasum -a 256 app/build/outputs/apk/release/app-release.apk
```

### Node 侧静态安全合约检查
无需 Android SDK。在仓库根目录用 PowerShell 或 POSIX shell 运行以下静态安全测试，校验 Manifest 权限、HTTPS 策略、Adaptive Icon 与签名配置：
```bash
node --test test/android-static.test.mjs
```

---

## 4. 配对连接 PC 网关

确保电脑端网关已通过 HTTPS 暴露（参考 [远程访问指南](REMOTE_ACCESS.md)），然后打开 Android 客户端点击右上角「**设置**」（首次启动会自动弹出「私有直连设置」）：

### 方式 A：剪贴板一键导入配对（推荐）

在电脑端复制以下任意一种合法配对格式并传送到手机剪贴板，点击客户端中的「**从剪贴板导入配对**」，核对后点击「**保存并连接**」：

1. **两行文本格式（支持中英文标签或纯文本）：**
   ```text
   https://team.example.com
   <粘贴 data/session.token 中的口令内容>
   ```
   或：
   ```text
   服务器地址: https://team.example.com
   访问口令: <粘贴 data/session.token 中的口令内容>
   ```
2. **JSON 格式：**
   ```json
   {"url": "https://team.example.com", "token": "<data/session.token 内容>"}
   ```
3. **单行空格分隔：**
   ```text
   https://team.example.com <data/session.token 内容>
   ```

> **安全校验**：客户端（`ShareIntentParser.kt`）会明确拒绝在 URL 查询参数中携带 `?token=` 或 `?access_token=` 的配对链接，防止口令泄露到代理日志或历史记录。

### 方式 B：手动填写与后台保活配置
1. **服务器地址**：填入你的远程 HTTPS 地址（例如 `https://team.example.com`，不要带末尾路径或查询参数）。
2. **私有访问口令**：粘贴 PC 端 `data/session.token` 文件内的完整口令字符串（至少 16 字符）。
3. **允许本机调试 HTTP**：正式远程连接请保持**关闭**。仅在使用数据线 `adb reverse tcp:18980 tcp:18980` 进行本机开发联调时才勾选，且 `network_security_config.xml` 严格限定只放行 `127.0.0.1` 与 `localhost`。
4. **通知与防杀后台**：勾选「启用锁屏通知常驻服务」，允许系统通知权限（`POST_NOTIFICATIONS`），并点击顶栏「**防杀后台**」将 App 加入系统电池优化白名单。

### 常见连接故障排查
- **提示 `401`（口令校验失败）**：核对粘贴的口令是否与 PC 端 `data/session.token` 完全一致、前后无多余空格或换行。
- **提示 `403`（服务器拒绝访问）**：检查 PC 端网关是否已将你的域名加入 `MY_AI_TEAM_ALLOWED_HOSTS`（或 `data/tmp-runs/allowed-hosts.json`），以及反向代理是否正确透传 `Host` 请求头。
- **提示「安全连接被拒绝」（TLS 证书错误）**：客户端严格禁用自签名或失效证书绕过（`SslErrorHandler.cancel()`），请检查域名 HTTPS 证书链与系统时间是否正确。

---

## 5. 安全传输与平滑升级 APK

1. **校验完整性**：从可信的构建产物中下载 APK 和对应的 `.sha256` 文件，放在同一目录，在该目录中按实际版本执行校验。校验失败时不要安装。
   - Linux：Release 用 `sha256sum -c app-release.apk.sha256`；Debug 用 `sha256sum -c app-debug.apk.sha256`。
   - macOS：Release 用 `shasum -a 256 -c app-release.apk.sha256`；Debug 用 `shasum -a 256 -c app-debug.apk.sha256`。
   - Windows PowerShell：按版本选择文件名，再比较哈希值：

         $apk = 'app-release.apk'  # Debug: $apk = 'app-debug.apk'
         $expected = ((Get-Content -LiteralPath "$apk.sha256" -Raw -ErrorAction Stop).Trim() -split '\s+')[0]
         if ((Get-FileHash -LiteralPath $apk -Algorithm SHA256 -ErrorAction Stop).Hash -ne $expected) { throw "SHA-256 mismatch: $apk" }

2. **传输方式**：
   - 使用 USB 数据线首次安装时，按版本执行 `adb install app-release.apk` 或 `adb install app-debug.apk`；
   - 或通过你信任的私有通道/本机 Web 投放箱将 APK 传至手机后在系统文件管理器中安装。
3. **保留配置平滑覆盖升级**：
   - 只要始终使用**同一份 `.jks` 签名证书**构建 `app-release.apk`（包名 `com.myaiteam.shell`），且新版本的 `versionCode` 大于等于已安装版本（当前为 `9`），即可用 `adb install -r app-release.apk` 覆盖安装并自动保留 `EncryptedSharedPreferences` 中已加密保存的服务器地址与访问口令。
   - **Debug 升级**：`adb install -r app-debug.apk` 同样要求签名一致且 `versionCode` 不降低。不同 CI 运行器的临时 Debug 签名不同；此时需先卸载 `com.myaiteam.shell.debug`（会清除 Debug 数据），再安装并重新配对。
   - **从 Debug 切换至 Release**：两个包名不同，可共存；安装 Release 不会覆盖 Debug，也不会继承其配对配置。完成 Release 配对后可卸载旧 Debug 版。

> **许可说明**：Android 客户端源码与主仓库遵循同一份 [非商业个人使用与自由魔改许可协议](../LICENSE)（允许个人免费使用、学习与自由魔改；未经作者事先书面授权，严禁任何商业用途）。

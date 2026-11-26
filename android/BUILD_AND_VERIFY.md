# Android 15 Shell Build & Verification Guide (`android/`)

This directory contains the native Android 15 shell (`com.myaiteam.shell`, Kotlin WebView + Foreground Service `remoteMessaging` + `EncryptedSharedPreferences` + MediaStore downloads) for **My AI Team** (`我的AI小队`).

To keep the repository clean and auditable, **no prebuilt `.apk` or binary `gradle-wrapper.jar` is committed**. Follow the steps below to run static security checks, execute JVM unit tests, and build signed Release or Debug APKs.

---

## 1. Prerequisites

- **JDK 17** (e.g. Eclipse Adoptium Temurin 17; set `JAVA_HOME` to the JDK root)
- **Android SDK (API 35 / Android 15)**:
  - `compileSdk = 35`, `targetSdk = 35`, `minSdk = 26`
  - Install `platforms;android-35` and `build-tools;35.0.0` (set `ANDROID_HOME` to the SDK root)
- **Gradle 8.9+** (or open the `./android` folder directly in Android Studio Ladybug+)
- **Node.js 22.16+** (optional, with built-in `node:sqlite` + FTS5 for running the repo's Node test & static security checks)

---

## 2. Static Security & Contract Verification

From the repository root, run the static security and manifest gate:

```bash
node --test test/android-static.test.mjs
```

This verifies:
- Required Gradle, Manifest, Kotlin, adaptive icon, unit test, and documentation files exist.
- `compileSdk = 35`, `targetSdk = 35`, `minSdk = 26`, and env-driven release signing (no hardcoded passwords).
- `AndroidManifest.xml` uses `foregroundServiceType="remoteMessaging"` (bans `dataSync` and `REQUEST_INSTALL_PACKAGES`) and enforces `usesCleartextTraffic="false"`.
- `network_security_config.xml` disables cleartext globally and allows cleartext only for `127.0.0.1` and `localhost` USB debugging.
- WebView fail-closed TLS handling (`handler?.cancel()`, never `.proceed()`), `EncryptedSharedPreferences`, and zero hardcoded secrets or remote URLs.

---

## 3. Building a Debug APK & Running Unit Tests

Because `gradle-wrapper.jar` and wrapper scripts are not committed, run `gradle --no-daemon ...` directly (or generate the wrapper once via `gradle wrapper --gradle-version 8.9` before invoking `./gradlew` / `.\gradlew.bat`).

### Linux / macOS

```bash
cd android

# 1. Run JVM unit tests, strict Lint gate (abortOnError = true), and build the Debug APK
gradle --no-daemon testDebugUnitTest lintDebug assembleDebug

# 2. Compute SHA-256 checksum (Linux: sha256sum; macOS: shasum -a 256)
sha256sum app/build/outputs/apk/debug/app-debug.apk 2>/dev/null || shasum -a 256 app/build/outputs/apk/debug/app-debug.apk
```

### Windows PowerShell

```powershell
Set-Location .\android

# 1. Run JVM unit tests, strict Lint gate, and build the Debug APK
gradle --no-daemon testDebugUnitTest lintDebug assembleDebug

# 2. Compute SHA-256 checksum
Get-FileHash .\app\build\outputs\apk\debug\app-debug.apk -Algorithm SHA256
```

JVM unit tests under `app/src/test/java/com/myaiteam/shell/` cover `UrlValidatorTest`, `SseParserTest`, `BackoffPolicyTest`, `FileChooserMimeNormalizerTest`, `DownloadPolicyTest`, `ShareIntentParserTest`, `WebPermissionPolicyTest`, and `SyncAndStoragePolicyTest`.

---

## 4. Building a Signed Release APK

`app/build.gradle.kts` reads signing credentials strictly from environment variables (`ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) so secrets are never stored in source files.

### Option A: GitHub Actions Automated Signing (Recommended)

1. **Generate a private release keystore** offline (never commit `.jks` files to Git):
   ```bash
   keytool -genkeypair -v -keystore ~/my-ai-team-release.jks \
     -alias myaiteam -keyalg RSA -keysize 2048 -validity 3650
   ```
2. **Encode the keystore to Base64** (single-line, no extra whitespace):
   - Linux:
     ```bash
     base64 -w 0 ~/my-ai-team-release.jks
     ```
   - macOS:
     ```bash
     base64 -i ~/my-ai-team-release.jks | tr -d '\n'
     ```
   - Windows PowerShell:
     ```powershell
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\my-ai-team-release.jks")) | Set-Clipboard
     ```
3. **Add 4 repository secrets** in GitHub (`Settings -> Secrets and variables -> Actions -> New repository secret`):
   - `ANDROID_KEYSTORE_BASE64`: Base64-encoded keystore
   - `ANDROID_KEYSTORE_PASSWORD`: Keystore password
   - `ANDROID_KEY_ALIAS`: Key alias (e.g. `myaiteam`)
   - `ANDROID_KEY_PASSWORD`: Key password
4. **CI behavior**:
   - When all 4 secrets are configured, `.github/workflows/ci-and-android-apk.yml` decodes the keystore into `$RUNNER_TEMP/release.jks`, runs `gradle --no-daemon testDebugUnitTest lintDebug assembleRelease` (with `lint.abortOnError = true`), verifies the signature with `apksigner verify`, and uploads `app-release.apk` + `app-release.apk.sha256`.
   - Release builds use package ID `com.myaiteam.shell` (non-debuggable, R8 minified with `proguard-rules.pro`), preserving `EncryptedSharedPreferences` across in-place upgrades when signed with the same keystore and a non-decreasing `versionCode` (currently `9`). Debug builds use `com.myaiteam.shell.debug` and can coexist side-by-side.
   - If signing secrets are not yet configured, CI emits a warning and gracefully falls back to building `app-debug.apk` + `app-debug.apk.sha256`. A `v*` release job refuses to publish this fallback.
   - Before upload, CI checks that the staged APK contains exactly one `assets/LICENSE` and compares its bytes with the repository root `LICENSE`.

### Option B: Local Signed Release Build

#### Linux / macOS
```bash
cd android

export ANDROID_KEYSTORE_PATH="$HOME/my-ai-team-release.jks"
export ANDROID_KEY_ALIAS="myaiteam"
export ANDROID_KEYSTORE_PASSWORD="<your-keystore-password>"
export ANDROID_KEY_PASSWORD="<your-key-password>"

gradle --no-daemon testDebugUnitTest lintDebug assembleRelease
"$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --verbose \
  app/build/outputs/apk/release/app-release.apk
sha256sum app/build/outputs/apk/release/app-release.apk 2>/dev/null || shasum -a 256 app/build/outputs/apk/release/app-release.apk
```

#### Windows PowerShell
```powershell
Set-Location .\android

$env:ANDROID_KEYSTORE_PATH = "$env:USERPROFILE\my-ai-team-release.jks"
$env:ANDROID_KEY_ALIAS = 'myaiteam'
$env:ANDROID_KEYSTORE_PASSWORD = '<your-keystore-password>'
$env:ANDROID_KEY_PASSWORD = '<your-key-password>'

gradle --no-daemon testDebugUnitTest lintDebug assembleRelease

& "$env:ANDROID_HOME\build-tools\35.0.0\apksigner.bat" verify --verbose `
  .\app\build\outputs\apk\release\app-release.apk

Get-FileHash .\app\build\outputs\apk\release\app-release.apk -Algorithm SHA256
```

### Verify and install a downloaded APK

Place the APK and its matching checksum file from the trusted build in the same directory. From that directory, run the check for your variant. Do not install if verification fails.

| APK | Linux | macOS |
| :--- | :--- | :--- |
| `app-debug.apk` | `sha256sum -c app-debug.apk.sha256` | `shasum -a 256 -c app-debug.apk.sha256` |
| `app-release.apk` | `sha256sum -c app-release.apk.sha256` | `shasum -a 256 -c app-release.apk.sha256` |

On Windows PowerShell, select the APK and compare its SHA-256 with the first field in its checksum file:

    $apk = 'app-release.apk'  # Debug: $apk = 'app-debug.apk'
    $expected = ((Get-Content -LiteralPath "$apk.sha256" -Raw -ErrorAction Stop).Trim() -split '\s+')[0]
    if ((Get-FileHash -LiteralPath $apk -Algorithm SHA256 -ErrorAction Stop).Hash -ne $expected) { throw "SHA-256 mismatch: $apk" }

- **Release:** First install with `adb install app-release.apk`. Upgrade with `adb install -r app-release.apk` to retain pairing data; use the same signing key and a non-decreasing `versionCode`.
- **Debug:** First install with `adb install app-debug.apk`. `adb install -r app-debug.apk` has the same signer and version requirements. Ephemeral Debug builds from different CI runners cannot upgrade each other in place: uninstall `com.myaiteam.shell.debug` (clears its data), then install and pair again. Release installs alongside Debug, not over it, and needs its own pairing.

---

## 5. Device Pairing & Local USB Debugging

1. **Remote HTTPS Connection (Recommended)**:
   - Open **连接设置 / 私有直连设置** in the Android app and enter your TLS-enabled server base URL (e.g. `https://team.example.com`, without trailing path or `?token=`).
   - Paste the token from your server's `data/session.token` (or use **从剪贴板导入配对**).
   - Keep **允许本机调试 HTTP** **OFF**.
   - Grant **防杀后台** (battery optimization whitelist) and notification permission (`POST_NOTIFICATIONS`) for lock-screen push alerts.
   - Troubleshooting: `401` means invalid session token; `403` means the server rejected the `Host` header (check `MY_AI_TEAM_ALLOWED_HOSTS` or reverse-proxy headers); if Android Keystore initialization fails transiently, `ConfigStore` retries once without wiping saved credentials and then prompts the user to retry or explicitly confirm resetting encrypted storage.
2. **Local USB Debugging (Development Only)**:
   - Forward the local port over USB:
     ```bash
     adb reverse tcp:18980 tcp:18980
     ```
   - Enable **允许本机调试 HTTP** in app settings and connect to `http://127.0.0.1:18980` (`network_security_config.xml` permits cleartext HTTP solely for `127.0.0.1` and `localhost`; all remote hosts require valid HTTPS).

---

## 6. License

This Android client is licensed under the same [Non-Commercial Personal Use & Modification License](../LICENSE) as the root repository (free for personal use, study, and modification; commercial use is prohibited without written permission).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ANDROID_ROOT = join(ROOT, 'android');
const APP_DIR = join(ANDROID_ROOT, 'app');
const MAIN_DIR = join(APP_DIR, 'src', 'main');
const RES_DIR = join(MAIN_DIR, 'res');

function readText(relPath) {
  return readFileSync(join(ROOT, relPath), 'utf8');
}

const SKIP_BUILD_DIRS = new Set(['.gradle', 'build', 'dist', '.idea', '.cxx']);

function walkFilesFallback(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_BUILD_DIRS.has(ent.name)) continue;
      walkFilesFallback(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function listTrackedAndroidFiles() {
  if (existsSync(join(ROOT, '.git'))) {
    try {
      const raw = execFileSync('git', ['ls-files', '-z', '--', 'android'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024
      });
      const files = raw
        .split('\0')
        .filter(Boolean)
        .map(rel => join(ROOT, rel))
        .filter(p => existsSync(p));
      if (files.length > 0) return files;
    } catch {
      // Fallback to source tree walk
    }
  }
  return walkFilesFallback(ANDROID_ROOT);
}

test('Android 15 Gradle build contract (SDK 35/26, v1.4.4, env-driven signing, no hardcoded passwords)', () => {
  const gradlePath = 'android/app/build.gradle.kts';
  assert.equal(existsSync(join(ROOT, gradlePath)), true, `${gradlePath} must exist`);
  const gradle = readText(gradlePath);

  assert.match(gradle, /namespace\s*=\s*"com\.myaiteam\.shell"/);
  assert.match(gradle, /applicationId\s*=\s*"com\.myaiteam\.shell"/);
  assert.match(gradle, /compileSdk\s*=\s*35\b/);
  assert.match(gradle, /targetSdk\s*=\s*35\b/);
  assert.match(gradle, /minSdk\s*=\s*26\b/);
  assert.match(gradle, /versionCode\s*=\s*9\b/);
  assert.match(gradle, /versionName\s*=\s*"1\.4\.4"/);

  // Release signing must be strictly env-driven with zero hardcoded credentials
  assert.match(gradle, /System\.getenv\("ANDROID_KEYSTORE_PATH"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEYSTORE_PASSWORD"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEY_ALIAS"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEY_PASSWORD"\)/);
  assert.match(gradle, /signingConfigs\s*\{[\s\S]*create\("release"\)/);
  assert.doesNotMatch(gradle, /storePassword\s*=\s*"[^"]+"/);
  assert.doesNotMatch(gradle, /keyPassword\s*=\s*"[^"]+"/);
  assert.doesNotMatch(gradle, /keyAlias\s*=\s*"[^"]+"/);
  assert.match(gradle, /abortOnError\s*=\s*true\b/);
});

test('Android adaptive icon assets exist and form a valid v26 adaptive icon', () => {
  const requiredFiles = [
    'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml',
    'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml',
    'android/app/src/main/res/drawable/ic_launcher_background.xml',
    'android/app/src/main/res/drawable/ic_launcher_foreground.xml',
    'android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_art.png'
  ];

  for (const rel of requiredFiles) {
    assert.equal(existsSync(join(ROOT, rel)), true, `Missing required icon asset: ${rel}`);
  }

  for (const rel of requiredFiles.slice(0, 2)) {
    const xml = readText(rel);
    assert.match(xml, /<adaptive-icon\b/);
    assert.match(xml, /android:drawable="@drawable\/ic_launcher_background"/);
    assert.match(xml, /android:drawable="@drawable\/ic_launcher_foreground"/);
  }

  const bgXml = readText('android/app/src/main/res/drawable/ic_launcher_background.xml');
  assert.match(bgXml, /<vector\b/);
  assert.match(bgXml, /android:viewportWidth="108"/);
  assert.match(bgXml, /android:viewportHeight="108"/);

  const fgXml = readText('android/app/src/main/res/drawable/ic_launcher_foreground.xml');
  assert.match(fgXml, /@drawable\/ic_launcher_foreground_art/);

  const pngBuf = readFileSync(join(RES_DIR, 'drawable-nodpi', 'ic_launcher_foreground_art.png'));
  assert.equal(pngBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Foreground art must be a valid PNG');
  assert.ok(pngBuf.length > 1024, 'Foreground art PNG must be non-trivial');
});

test('AndroidManifest.xml & network_security_config enforce Android 15 HTTPS and FGS boundaries', () => {
  const manifest = readText('android/app/src/main/AndroidManifest.xml');

  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:icon="@mipmap\/ic_launcher"/);
  assert.match(manifest, /android:roundIcon="@mipmap\/ic_launcher_round"/);
  assert.match(manifest, /android:foregroundServiceType="remoteMessaging"/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_REMOTE_MESSAGING/);

  // Forbidden Android 15 FGS / sideload permissions
  assert.doesNotMatch(manifest, /\bdataSync\b/i, 'dataSync FGS type is strictly forbidden on Android 15');
  assert.doesNotMatch(manifest, /FOREGROUND_SERVICE_DATA_SYNC/i);
  assert.doesNotMatch(manifest, /REQUEST_INSTALL_PACKAGES/, 'REQUEST_INSTALL_PACKAGES must never be requested');

  const netSec = readText('android/app/src/main/res/xml/network_security_config.xml');
  assert.match(netSec, /<base-config\s+cleartextTrafficPermitted="false">/);
  const cleartextDomains = [...netSec.matchAll(/<domain\b[^>]*>([^<]+)<\/domain>/g)].map(m => m[1].trim());
  assert.deepEqual(
    cleartextDomains.sort(),
    ['127.0.0.1', 'localhost'],
    'Cleartext debug override must be strictly limited to loopback 127.0.0.1 and localhost'
  );
});

test('Android login client disables redirects', () => {
  const source = readText('android/app/src/main/java/com/myaiteam/shell/MainActivity.kt');
  const builder = source.match(/private val authClient = OkHttpClient\.Builder\(\)([\s\S]*?)\.build\(\)/)?.[1] ?? '';
  assert.match(builder, /\.followRedirects\(false\)/);
  assert.match(builder, /\.followSslRedirects\(false\)/);
});

test('Android Kotlin sources enforce fail-closed TLS and zero binary/keystore artifacts committed', () => {
  const mainActivity = readText('android/app/src/main/java/com/myaiteam/shell/MainActivity.kt');
  assert.match(mainActivity, /onReceivedSslError/);
  assert.match(mainActivity, /handler\?\.cancel\(\)|handler\.cancel\(\)/);
  assert.doesNotMatch(mainActivity, /SslErrorHandler[\s\S]{0,400}\.proceed\(\)/);
  assert.doesNotMatch(mainActivity, /\bhandler\?\.proceed\(\)|\bhandler\.proceed\(\)/);

  const configStore = readText('android/app/src/main/java/com/myaiteam/shell/ConfigStore.kt');
  assert.match(configStore, /EncryptedSharedPreferences/);

  const forbiddenExts = new Set(['.apk', '.aab', '.jks', '.keystore', '.p12', '.pfx', '.jar']);
  const allAndroidFiles = listTrackedAndroidFiles();
  for (const full of allAndroidFiles) {
    const ext = extname(full).toLowerCase();
    assert.equal(forbiddenExts.has(ext), false, `Forbidden binary/keystore artifact in android/: ${full}`);
  }
});

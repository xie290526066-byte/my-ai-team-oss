import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.zip', '.gz', '.7z', '.tar',
  '.mp3', '.mp4', '.wav', '.webm', '.ogg'
]);

const FORBIDDEN_REPO_EXTS = new Set([
  '.sqlite', '.sqlite3', '.db', '.token', '.jks', '.keystore',
  '.pem', '.key', '.pfx', '.p12', '.kdbx', '.dpapi', '.apk', '.aab'
]);

const ALLOWED_URL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '192.168.x.x',
  'example.com',
  'team.example.com',
  'chat.example.com',
  'evil.example.com',
  'remote.example.com',
  'example.org',
  'evil.example.org',
  'schemas.android.com',
  'www.w3.org',
  'services.gradle.org',
  'github.com',
  'nodejs.org',
  'developer.android.com'
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.com',
  'team.example.com',
  'chat.example.com',
  'example.org',
  'users.noreply.github.com'
]);

const RFC5737_DOC_IP_RE = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

// Concrete RFC 1918 host IPv4 literals (allow RFC 1918 CIDR range definitions like 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
const CONCRETE_RFC1918_RE =
  /(?<![\d.])(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?!\/(?:8|12|16)\b)(?![\d.])/g;

const RFC1918_RANGE_NETWORKS = new Set(['10.0.0.0', '172.16.0.0', '192.168.0.0']);

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const URL_RE = /https?:\/\/(?:[A-Za-z0-9._:%+-]+@)?([A-Za-z0-9._:\-\[\]]+)/g;
const DRIVE_PATH_RE = /(?:^|[\s"'`(])([A-Za-z]:[\\/][^\s"'`<>\])]*)/g;
const POSIX_USER_PATH_RE = /(?:^|[\s"'`(])(\/(?:home|Users)\/([A-Za-z0-9._-]+)(?:\/|$))/g;
const SECRET_PATTERNS = [
  { name: 'private-key-header', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z\-_]{30,}\b/ },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ }
];

const FALLBACK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  'workspace',
  'tmp-runs',
  '.gradle',
  'build',
  'dist'
]);

function walkFallbackFiles(dir = ROOT, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    if (ent.isDirectory()) {
      if (FALLBACK_SKIP_DIRS.has(ent.name) || rel === 'android/app/build' || rel === 'android/build' || rel === 'android/.gradle') {
        continue;
      }
      walkFallbackFiles(full, out);
    } else {
      out.push({ full, rel, isDir: false });
    }
  }
  return out;
}

function listTrackedRepoFiles() {
  if (existsSync(join(ROOT, '.git'))) {
    try {
      const raw = execFileSync('git', ['ls-files', '-z'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024
      });
      const files = raw
        .split('\0')
        .filter(Boolean)
        .map(rel => rel.replace(/\\/g, '/'))
        .map(rel => ({ full: join(ROOT, rel), rel, isDir: false }))
        .filter(e => existsSync(e.full));
      if (files.length > 0) return files;
    } catch {
      // Fall through to filesystem walk when git is unavailable
    }
  }
  return walkFallbackFiles(ROOT);
}

function isAllowedHost(host) {
  const clean = String(host || '').toLowerCase();
  if (ALLOWED_URL_HOSTS.has(clean)) return true;
  if (RFC5737_DOC_IP_RE.test(clean)) return true;
  if (clean.endsWith('.example.com') || clean.endsWith('.example.org')) return true;
  return false;
}

/**
 * Scan text content for privacy leaks.
 * Violation strings intentionally report ONLY location + category (never echoing matched values).
 */
export function scanTextForPrivacyViolations(relPath, text) {
  const violations = [];
  const lines = String(text ?? '').split(/\r?\n/);

  lines.forEach((line, idx) => {
    const loc = `${relPath}:${idx + 1}`;

    // 1. Emails: allow only RFC 2606 example domains and GitHub noreply
    EMAIL_RE.lastIndex = 0;
    let m;
    while ((m = EMAIL_RE.exec(line)) !== null) {
      const domain = m[1].toLowerCase();
      if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
        violations.push(`${loc} [unexpected-email-domain]`);
      }
    }

    // 2. URLs: allow only loopback, RFC 5737 doc IPs, RFC 2606 example hosts, or allowlisted public standard domains
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(line)) !== null) {
      const hostPort = m[1];
      if (!hostPort || hostPort.startsWith('$') || hostPort.startsWith('<')) continue;
      const host = hostPort.startsWith('[')
        ? hostPort.replace(/\]:\d*$/, ']')
        : hostPort.replace(/:\d*$/, '');
      if (!host || !isAllowedHost(host)) {
        violations.push(`${loc} [non-allowlisted-url-host]`);
      }
    }

    // 3. Concrete RFC 1918 IPv4 addresses (reject concrete LAN hosts everywhere in tracked text)
    CONCRETE_RFC1918_RE.lastIndex = 0;
    while ((m = CONCRETE_RFC1918_RE.exec(line)) !== null) {
      if (!RFC1918_RANGE_NETWORKS.has(m[0])) {
        violations.push(`${loc} [concrete-rfc1918-ip]`);
      }
    }

    // 4. Windows drive paths: allow ONLY standard Windows system roots; reject user profiles & non-system drives
    DRIVE_PATH_RE.lastIndex = 0;
    while ((m = DRIVE_PATH_RE.exec(line)) !== null) {
      const p = m[1];
      const drive = p[0].toUpperCase();
      const isWinSystem = drive === 'C' && /^C:(?:\\{1,2}|\/)(?:Windows(?:\\{1,2}|\/|$)|Program Files(?:\\{1,2}|\/|$)|,?$)/i.test(p);
      if (!isWinSystem) {
        violations.push(`${loc} [local-windows-drive-path]`);
      }
    }

    // 5. POSIX /home/<user> or /Users/<user>: only allow generic placeholders
    POSIX_USER_PATH_RE.lastIndex = 0;
    while ((m = POSIX_USER_PATH_RE.exec(line)) !== null) {
      const user = m[2].toLowerCase();
      if (!['user', 'username', 'yourname', 'example', 'runner'].includes(user)) {
        violations.push(`${loc} [local-posix-user-path]`);
      }
    }

    // 6. Real secret tokens / private keys
    for (const sp of SECRET_PATTERNS) {
      if (sp.re.test(line)) {
        violations.push(`${loc} [secret-pattern:${sp.name}]`);
      }
    }
  });

  return violations;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FORBIDDEN_PNG_METADATA_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf']);

/**
 * Inspect a PNG buffer for forbidden text/EXIF metadata chunks or trailing bytes after IEND.
 */
export function scanPngBufferForMetadata(relPath, buf) {
  const violations = [];
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    violations.push(`${relPath} [invalid-png-signature]`);
    return violations;
  }
  let offset = 8;
  let seenIend = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const nextOffset = offset + 12 + length;
    if (nextOffset > buf.length) {
      violations.push(`${relPath} [truncated-png-chunk]`);
      return violations;
    }
    if (FORBIDDEN_PNG_METADATA_CHUNKS.has(type)) {
      violations.push(`${relPath} [png-metadata-chunk:${type}]`);
    }
    offset = nextOffset;
    if (type === 'IEND') {
      seenIend = true;
      break;
    }
  }
  if (!seenIend) {
    violations.push(`${relPath} [missing-png-iend]`);
  } else if (offset < buf.length) {
    violations.push(`${relPath} [png-trailing-bytes-after-iend]`);
  }
  return violations;
}

/**
 * Audit a raw Git commit header (author/committer lines) without echoing addresses.
 */
export function scanGitHeaderForPrivacyViolations(headerText, { allowGithubNoreply = true } = {}) {
  const violations = [];
  const lines = String(headerText ?? '').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const m = /^(author|committer)\s+.*?<([^>]+)>/.exec(line);
    if (!m) return;
    const role = m[1];
    const email = m[2].trim().toLowerCase();
    const atIdx = email.lastIndexOf('@');
    const domain = atIdx >= 0 ? email.slice(atIdx + 1) : '';
    const allowed =
      domain === 'example.com' ||
      domain === 'example.org' ||
      (allowGithubNoreply && domain === 'users.noreply.github.com');
    if (!allowed) {
      violations.push(`git-header:${idx + 1} [git-${role}-unexpected-email-domain]`);
    }
  });
  return violations;
}

test('Tracked OSS repo contains zero runtime data, secrets, databases, or signing keystores', () => {
  const entries = listTrackedRepoFiles();
  assert.ok(entries.length > 0, 'Expected tracked files in OSS repo');
  for (const entry of entries) {
    const parts = entry.rel.split('/');
    assert.equal(parts.includes('data'), false, `Tracked runtime data path forbidden: ${entry.rel}`);
    assert.equal(
      parts.some(p => /^(?:\.?_?secrets|\.sandbox-secrets|\.ssh|\.aws)$/i.test(p)),
      false,
      `Tracked secret directory forbidden: ${entry.rel}`
    );
    const base = parts[parts.length - 1];
    const ext = extname(base).toLowerCase();
    assert.equal(FORBIDDEN_REPO_EXTS.has(ext), false, `Forbidden sensitive artifact tracked in OSS repo: ${entry.rel}`);
    if (/^\.env(?:\.|$)/i.test(base)) {
      assert.match(base, /^\.env\.(?:example|sample|template)$/i, `Real .env file forbidden: ${entry.rel}`);
    }
  }
});

test('Zero leaked domains, concrete RFC 1918 IPs, local paths, real emails, or secrets across tracked text files', () => {
  const entries = listTrackedRepoFiles();
  const violations = [];

  for (const entry of entries) {
    const ext = extname(entry.full).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;
    const text = readFileSync(entry.full, 'utf8');
    violations.push(...scanTextForPrivacyViolations(entry.rel, text));
  }

  assert.deepEqual(violations, [], `Privacy gate violations found:\n${violations.join('\n')}`);
});

test('Tracked PNG assets contain zero text/EXIF metadata chunks or trailing payload bytes', () => {
  const pngs = listTrackedRepoFiles().filter(e => extname(e.full).toLowerCase() === '.png');
  assert.ok(pngs.length > 0, 'Expected tracked PNG assets');
  const violations = [];
  for (const entry of pngs) {
    const buf = readFileSync(entry.full);
    violations.push(...scanPngBufferForMetadata(entry.rel, buf));
  }
  assert.deepEqual(violations, [], `PNG asset metadata violations found:\n${violations.join('\n')}`);
});

test('Git HEAD commit header uses only allowlisted email domains when repository metadata is present', () => {
  if (!existsSync(join(ROOT, '.git'))) return;
  let rawCommit = '';
  try {
    rawCommit = execFileSync('git', ['cat-file', '-p', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch {
    return;
  }
  const header = rawCommit.split(/\r?\n\r?\n/, 1)[0] || '';
  const allowNoreply = process.env.MY_AI_TEAM_PRIVACY_STRICT_GIT !== '1';
  const violations = scanGitHeaderForPrivacyViolations(header, { allowGithubNoreply: allowNoreply });
  assert.deepEqual(violations, [], `Git commit header privacy violations found:\n${violations.join('\n')}`);
});

test('Non-commercial LICENSE consistency across LICENSE, package.json, and docs', () => {
  const licenseText = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  assert.match(licenseText, /Non-Commercial Personal Use & Modification License/);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');

  const mdFiles = listTrackedRepoFiles().filter(e => e.rel.endsWith('.md'));
  for (const md of mdFiles) {
    const text = readFileSync(md.full, 'utf8');
    assert.doesNotMatch(text, /\bMIT\s+License\b/i, `${md.rel} must not claim MIT License`);
  }
});

test('config/team.json and config/team.example.json are sanitized, identical, and opt-in safe', () => {
  const teamRaw = readFileSync(join(ROOT, 'config', 'team.json'), 'utf8');
  const exampleRaw = readFileSync(join(ROOT, 'config', 'team.example.json'), 'utf8');
  assert.equal(teamRaw.trim(), exampleRaw.trim(), 'config/team.json and config/team.example.json must match');

  const cfg = JSON.parse(teamRaw);
  assert.equal(cfg.defaultHost, '127.0.0.1');
  assert.equal(cfg.noAutoRetry, true);
  assert.equal(cfg.readOnlyChatDefault, true);
  assert.equal(cfg.autoMemory?.autoChatDistill, false);

  assert.equal(cfg.sourcesReadOnly?.obsidianRoot ?? '', '');
  assert.deepEqual(cfg.sourcesReadOnly?.obsidianAllowedSubdirs ?? [], []);
  assert.equal(cfg.sourcesReadOnly?.workMemoryDb ?? '', '');
  assert.equal(cfg.sourcesReadOnly?.externalNoticeFile ?? '', '');
  assert.deepEqual(cfg.sourcesReadOnly?.extraFiles ?? [], []);
  assert.equal('observerEvidence' in (cfg.sourcesReadOnly ?? {}), false, 'legacy private digest key must be removed');

  for (const [k, ws] of Object.entries(cfg.workspaces ?? {})) {
    assert.equal(/^[A-Za-z]:[\\/]|^\//.test(String(ws)), false, `Workspace "${k}" must be relative`);
  }

  const roomIds = (cfg.rooms ?? []).map(r => r.roomId);
  assert.deepEqual(roomIds, ['main', 'dev', 'creative']);

  const roleIds = (cfg.roles ?? []).map(r => r.roleId);
  for (const required of ['chief', 'builder', 'reviewer', 'strategist']) {
    assert.ok(roleIds.includes(required), `Missing required squad role "${required}"`);
  }
  assert.equal(roleIds.includes('observer'), false, 'Legacy personal digest role must not be in default team');
  assert.equal((cfg.routines ?? []).some(r => r.routineId === 'observer-daily-brief' || r.kind === 'observer_status'), false);
});

test('All relative links in README.md and docs/*.md exist on disk', () => {
  const mdFiles = listTrackedRepoFiles().filter(e => e.rel.endsWith('.md'));
  assert.ok(mdFiles.some(f => f.rel === 'README.md'), 'README.md must exist');
  assert.ok(mdFiles.filter(f => f.rel.startsWith('docs/')).length >= 5, 'Expected at least 5 docs/*.md files');

  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)|\b(?:href|src)="([^"]+)"/g;
  const broken = [];
  for (const md of mdFiles) {
    const text = readFileSync(md.full, 'utf8');
    const baseDir = dirname(md.full);
    let m;
    while ((m = linkRe.exec(text)) !== null) {
      const raw = (m[1] ?? m[2] ?? '').trim();
      if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue;
      const target = raw.split('#')[0].split('?')[0].trim();
      if (!target) continue;
      const resolved = resolve(baseDir, target);
      if (!existsSync(resolved)) {
        broken.push(`${md.rel} -> ${raw}`);
      }
    }
  }
  assert.deepEqual(broken, [], `Broken markdown links:\n${broken.join('\n')}`);
});

test('Privacy scanner synthetic self-test detects leaks without echoing sensitive values', () => {
  const synEmail = ['alice', 'private-corp.invalid'].join('@');
  const synHost = ['intranet', 'internal-box.invalid'].join('.');
  const synIp = ['192', '168', '99', '42'].join('.');
  const synWinPath = ['D', ':\\', 'PersonalWork\\secret.txt'].join('');
  const synPosixPath = ['', 'Users', 'alice_real', 'docs'].join('/');
  const synKey = ['sk', 'demo', '0'.repeat(28)].join('-');

  const sampleText = [
    `contact: ${synEmail}`,
    `endpoint: https://${synHost}/api`,
    `lan: ${synIp}`,
    `path: ${synWinPath}`,
    `mac: ${synPosixPath}`,
    `key: ${synKey}`
  ].join('\n');

  const violations = scanTextForPrivacyViolations('synthetic/sample.txt', sampleText);
  assert.ok(violations.includes('synthetic/sample.txt:1 [unexpected-email-domain]'));
  assert.ok(violations.includes('synthetic/sample.txt:2 [non-allowlisted-url-host]'));
  assert.ok(violations.includes('synthetic/sample.txt:3 [concrete-rfc1918-ip]'));
  assert.ok(violations.includes('synthetic/sample.txt:4 [local-windows-drive-path]'));
  assert.ok(violations.includes('synthetic/sample.txt:5 [local-posix-user-path]'));
  assert.ok(violations.includes('synthetic/sample.txt:6 [secret-pattern:openai-key]'));

  const combined = violations.join('\n');
  for (const sensitive of [synEmail, synHost, synIp, synWinPath, synPosixPath, synKey]) {
    assert.equal(combined.includes(sensitive), false, 'Violation message must never echo matched sensitive value');
  }

  // RFC 5737 documentation IPs and RFC 1918 CIDR definitions are permitted
  assert.deepEqual(
    scanTextForPrivacyViolations(
      'synthetic/ok.md',
      'http://198.51.100.42:18980\nCIDRs: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16\n'
    ),
    []
  );

  // Synthetic PNG metadata & trailing bytes detection
  const makeChunk = (type, payload) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(payload.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), payload, Buffer.alloc(4)]);
  };
  const dirtyPng = Buffer.concat([
    PNG_SIG,
    makeChunk('tEXt', Buffer.from('Author\0synthetic', 'latin1')),
    makeChunk('IEND', Buffer.alloc(0)),
    Buffer.from('EXTRA', 'latin1')
  ]);
  const pngViolations = scanPngBufferForMetadata('synthetic/dirty.png', dirtyPng);
  assert.ok(pngViolations.includes('synthetic/dirty.png [png-metadata-chunk:tEXt]'));
  assert.ok(pngViolations.includes('synthetic/dirty.png [png-trailing-bytes-after-iend]'));

  // Synthetic Git header detection (never echoes email)
  const synGitEmail = ['owner', 'personal-mail.invalid'].join('@');
  const gitHeader = `tree 0000000\nauthor Dev <${synGitEmail}> 1700000000 +0000\ncommitter Dev <dev@users.noreply.github.com> 1700000000 +0000\n`;
  const gitViolations = scanGitHeaderForPrivacyViolations(gitHeader, { allowGithubNoreply: true });
  assert.deepEqual(gitViolations, ['git-header:2 [git-author-unexpected-email-domain]']);
  assert.equal(gitViolations.join('\n').includes(synGitEmail), false);

  const strictGitViolations = scanGitHeaderForPrivacyViolations(gitHeader, { allowGithubNoreply: false });
  assert.equal(strictGitViolations.length, 2);
});

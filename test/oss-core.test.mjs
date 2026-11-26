import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { createTeamServer } from '../server.mjs';
import {
  isPrivatePath,
  registerRuntimeSecret,
  sanitizeRemoteSummary,
  unregisterRuntimeSecret
} from '../lib/private-path.mjs';
import {
  AGY_READONLY_MCP_ALLOW,
  buildAgySessionSettings,
  detectQuotaExhausted,
  isUnsafeWindowsBatchShim
} from '../lib/cli-runner.mjs';
import {
  copyDropboxFileViaFd,
  parseRfc7233Range,
  validateContainedDropboxFile
} from '../lib/media-artifacts.mjs';
import {
  createGuestSandboxRoomAndLink,
  createPendingAction,
  ensureSupervisorSchema,
  markBucketCooldown,
  openLedgers,
  refreshExpiredCooldowns,
  resolvePendingActionAtomic
} from '../lib/db.mjs';
import { recordEpisode, searchKnowledgeAndClaims } from '../lib/knowledge-sync.mjs';
import { buildAgyWriteSettings, captureQuarantineDiff, createSupervisor } from '../lib/supervisor.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TEAM_CONFIG = JSON.parse(readFileSync(join(ROOT, 'config', 'team.json'), 'utf8'));

function decodePngCornerAlphas(pngBuf) {
  assert.equal(pngBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (type === 'IHDR') {
      width = pngBuf.readUInt32BE(dataStart);
      height = pngBuf.readUInt32BE(dataStart + 4);
      bitDepth = pngBuf[dataStart + 8];
      colorType = pngBuf[dataStart + 9];
    } else if (type === 'IDAT') {
      idat.push(pngBuf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  assert.equal(bitDepth, 8);
  assert.equal(colorType, 6);
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[pos++];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[rowOut - stride + x - bpp] : 0;
      let v = byte;
      if (filter === 1) v = (byte + a) & 0xff;
      else if (filter === 2) v = (byte + b) & 0xff;
      else if (filter === 3) v = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (byte + paeth(a, b, c)) & 0xff;
      recon[rowOut + x] = v;
    }
  }
  const alphaAt = (x, y) => recon[(y * width + x) * bpp + 3];
  return {
    width,
    height,
    tl: alphaAt(0, 0),
    tr: alphaAt(width - 1, 0),
    bl: alphaAt(0, height - 1),
    br: alphaAt(width - 1, height - 1),
    center: alphaAt(Math.floor(width / 2), Math.floor(height / 2))
  };
}

function extractCookiePair(setCookieHeader, cookieName) {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader || '');
  const m = new RegExp(`(?:^|[;,\\s])(${cookieName}=[^;]+)`).exec(raw);
  return m ? m[1] : '';
}

test('Syntax check passes across server.mjs, public/app.js, lib/*.mjs, and scripts/*.mjs', () => {
  const files = [
    'server.mjs',
    'public/app.js',
    ...readdirSync(join(ROOT, 'lib')).filter(f => f.endsWith('.mjs')).map(f => `lib/${f}`),
    ...readdirSync(join(ROOT, 'scripts')).filter(f => f.endsWith('.mjs')).map(f => `scripts/${f}`)
  ];
  assert.ok(files.length >= 20, 'Expected full set of source JS/MJS files');
  for (const rel of files) {
    execFileSync(process.execPath, ['--check', join(ROOT, rel)], { stdio: 'pipe' });
  }
});

test('Isolated createTeamServer() HTTP integration: health, icon, manifest, CSP, auth, bootstrap, roles, and guest sandbox isolation', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-oss-server-'));
  const dataDir = join(workDir, 'data');
  const dropboxDir = join(workDir, 'dropbox');
  mkdirSync(dropboxDir, { recursive: true });

  const stubRunner = async () => ({
    ok: true,
    text: 'stub reply',
    requestedModel: 'stub-model',
    actualModel: 'stub-model',
    exitCode: 0
  });

  const app = createTeamServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    dropboxDir,
    teamConfig: structuredClone(TEAM_CONFIG),
    runner: stubRunner,
    wowProbeFn: async () => ({ running: false, matched: [], unknown: false }),
    enableObligationScheduler: false,
    enableAutoMemoryScheduler: false,
    enableDropboxWatcher: false
  });

  const info = await app.start();
  const baseUrl = info.url;

  try {
    // 1. GET /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.service, 'my-ai-team');

    // 2. GET /app-icon.png (200 image/png + transparent rounded corners alpha === 0)
    const iconRes = await fetch(`${baseUrl}/app-icon.png`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get('content-type'), 'image/png');
    const iconBuf = Buffer.from(await iconRes.arrayBuffer());
    const corners = decodePngCornerAlphas(iconBuf);
    assert.equal(corners.tl, 0);
    assert.equal(corners.tr, 0);
    assert.equal(corners.bl, 0);
    assert.equal(corners.br, 0);
    assert.ok(corners.center > 200);

    // 3. GET /manifest.webmanifest
    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
    assert.equal(manifest.icons[0].src, '/app-icon.png');
    assert.equal(manifest.icons[0].type, 'image/png');

    // 4. GET / strict CSP & security headers
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const csp = rootRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rootRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');

    // 5. Auth enforcement (401 without token / bad token; 200 with session cookie or Bearer)
    const unauthRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(unauthRes.status, 401);

    const badBearerRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Authorization: 'Bearer wrong-token-value' }
    });
    assert.equal(badBearerRes.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: app.token })
    });
    assert.equal(loginRes.status, 200);
    const ownerCookie = extractCookiePair(loginRes.headers.get('set-cookie'), 'my_ai_team_token');
    assert.ok(ownerCookie.startsWith('my_ai_team_token='), 'Owner login must set session cookie');

    const cookieBootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(cookieBootRes.status, 200);

    const bearerBootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${app.token}` }
    });
    assert.equal(bearerBootRes.status, 200);
    const boot = await bearerBootRes.json();
    assert.equal(boot.ok, true);

    // 6. Default rooms (main, dev, creative) and 4 squad roles (chief, builder, reviewer, strategist)
    const roomIds = (boot.rooms || []).map(r => r.room_id ?? r.roomId);
    assert.deepEqual(roomIds, ['main', 'dev', 'creative']);

    const rolesById = new Map((boot.roles || []).map(r => [r.role_id ?? r.roleId, r]));
    const expectedSquad = [
      { id: 'chief', name: '协调员', avatar: '/avatars/chief.png' },
      { id: 'builder', name: '构建员', avatar: '/avatars/builder.png' },
      { id: 'reviewer', name: '复核员', avatar: '/avatars/reviewer.png' },
      { id: 'strategist', name: '规划员', avatar: '/avatars/strategist.png' }
    ];
    for (const member of expectedSquad) {
      const row = rolesById.get(member.id);
      assert.ok(row, `Missing squad role ${member.id}`);
      assert.equal(row.display_name ?? row.displayName, member.name);
      assert.equal(row.avatar_url ?? row.avatarUrl, member.avatar);
      const avatarRes = await fetch(`${baseUrl}${member.avatar}`);
      assert.equal(avatarRes.status, 200, `Avatar ${member.avatar} should return 200`);
    }

    // 7. Guest sandbox link creation, 6-digit auth, strict isolation, and instant revocation
    const createGuestRes = await fetch(`${baseUrl}/api/guest-links`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${app.token}`
      },
      body: JSON.stringify({ label: 'OSS Sandbox Check', ttlHours: 24, dailyTurnLimit: 5 })
    });
    assert.equal(createGuestRes.status, 201);
    const guestLink = await createGuestRes.json();
    assert.equal(guestLink.ok, true);
    assert.match(guestLink.passcode, /^\d{6}$/);
    assert.ok(guestLink.roomId.startsWith('guest_'));
    assert.ok(guestLink.shareUrl.startsWith('/guest#guest='));

    // Wrong passcode rejected
    const wrongPassRes = await fetch(`${baseUrl}/api/guest/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: guestLink.token, passcode: '000000' === guestLink.passcode ? '111111' : '000000' })
    });
    assert.equal(wrongPassRes.status, 401);

    // Correct passcode issues guest session cookie
    const guestAuthRes = await fetch(`${baseUrl}/api/guest/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: guestLink.token, passcode: guestLink.passcode })
    });
    assert.equal(guestAuthRes.status, 200);
    const guestCookie = extractCookiePair(guestAuthRes.headers.get('set-cookie'), 'my_ai_team_guest_session');
    assert.ok(guestCookie.startsWith('my_ai_team_guest_session='));

    // Guest sees ONLY its own guest room, zero owner rooms, zero KB access
    const guestBootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: guestCookie }
    });
    assert.equal(guestBootRes.status, 200);
    const guestBoot = await guestBootRes.json();
    assert.equal(guestBoot.rooms.length, 1);
    assert.equal(guestBoot.rooms[0].room_id ?? guestBoot.rooms[0].roomId, guestLink.roomId);
    assert.equal(guestBoot.rooms[0].kb_access ?? guestBoot.rooms[0].kbAccess, 'none');

    // Guest blocked from owner routes & owner rooms (403)
    const guestMainRoomRes = await fetch(`${baseUrl}/api/rooms/main/messages`, {
      headers: { Cookie: guestCookie }
    });
    assert.equal(guestMainRoomRes.status, 403);

    const guestLinksListRes = await fetch(`${baseUrl}/api/guest-links`, {
      headers: { Cookie: guestCookie }
    });
    assert.equal(guestLinksListRes.status, 403);

    const guestDesktopRes = await fetch(`${baseUrl}/api/desktop/console-status`, {
      headers: { Cookie: guestCookie }
    });
    assert.equal(guestDesktopRes.status, 403);

    // Owner revokes guest link -> guest session immediately blocked (403)
    const revokeRes = await fetch(`${baseUrl}/api/guest-links/${encodeURIComponent(guestLink.linkId)}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${app.token}` }
    });
    assert.equal(revokeRes.status, 200);

    const postRevokeRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: guestCookie }
    });
    assert.equal(postRevokeRes.status, 403);
  } finally {
    await app.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('lib/private-path.mjs blocks secrets & personal paths while allowing technical health-check terms and redacting outbound summaries', () => {
  const blocked = [
    '_secrets/api-keys.json',
    '.secrets/token.txt',
    '.sandbox-secrets/env',
    'private/notes.md',
    '.ssh/id_rsa',
    '.aws/credentials',
    '.env',
    '.env.local',
    'certs/server.pem',
    'certs/private.key',
    'data/session.token',
    'config/auth.json',
    'config/oauth_creds.json',
    '私人目录/清单.md',
    'notes/房租记录.txt',
    'notes/体检报告.pdf',
    'docs/medical/visit.md',
    'notes/我的健康档案.md'
  ];
  for (const p of blocked) {
    assert.equal(isPrivatePath(p, { checkFilesystem: false }), true, `Expected private path to be blocked: ${p}`);
  }

  const allowed = [
    'workspace/src/index.mjs',
    '.env.example',
    '.env.template',
    'docs/系统健康检查.md',
    'ops/health-check.md'
  ];
  for (const p of allowed) {
    assert.equal(isPrivatePath(p, { checkFilesystem: false }), false, `Expected safe path to be allowed: ${p}`);
  }

  const runtimeTok = ['demo', 'runtime', 'secret', '9999999999999999'].join('_');
  const syntheticDrivePath = ['D', ':', '\\', 'Projects', '\\', 'notes.md'].join('');
  const syntheticApiKey = ['sk', 'demo', '0'.repeat(28)].join('-');
  registerRuntimeSecret(runtimeTok);
  try {
    const raw = `token=${runtimeTok} key=${syntheticApiKey} file=${syntheticDrivePath} url=https://team.example.com/secret note=我的健康档案.md`;
    const redacted = sanitizeRemoteSummary(raw, 500);
    assert.equal(redacted.includes(runtimeTok), false, 'Registered runtime secret must be scrubbed');
    assert.equal(redacted.includes(syntheticApiKey), false, 'API key pattern must be scrubbed');
    assert.equal(redacted.includes(syntheticDrivePath), false, 'Local drive path must be scrubbed');
    assert.equal(redacted.includes('team.example.com'), false, 'External URL must be redacted');
    assert.equal(redacted.includes('健康档案'), false, 'Personal health path must be redacted');
  } finally {
    unregisterRuntimeSecret(runtimeTok);
  }
});

test('supervisor restricts non-write allows without changing managed write prefixes', () => {
  const globalPerms = { allow: ['read_file(**)', 'unsandboxed(*)', 'command(ls)', 'mcp(custom/read)'], deny: ['command(*)'] };
  const ro = buildAgyWriteSettings({ mode: 'read', globalPerms, allowedReadOnlyCommands: ['gcloud projects list'] });
  assert.deepEqual(new Set(ro.permissions.allow), new Set([...AGY_READONLY_MCP_ALLOW, 'command(gcloud projects list)']));
  assert.throws(() => buildAgyWriteSettings({ mode: 'read', globalPerms, allowedReadOnlyCommands: ['gcloud version'] }), /strict allowlist/);
  const write = buildAgyWriteSettings({ globalPerms, allowedCommandPrefixes: ['git status'] });
  for (const rule of [...globalPerms.allow, 'command(git status *)']) assert.ok(write.permissions.allow.includes(rule));
  assert.ok(!write.permissions.deny.includes('command(*)'));
});

test('supervisor keeps unverifiable leases exclusive until expiry or confirmed identity loss', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-lease-'));
  const expected = Date.now() - 120000;
  let alive = true;
  let start = null;
  const sup = createSupervisor({
    probePidAlive: () => alive,
    readPidStartMs: () => { if (start instanceof Error) throw start; return start; }
  });
  try {
    const task = sup.createTask({ title: 'Lease probe' });
    const acquire = () => sup.acquireLeases({ taskId: task.task_id, scopePaths: [root], pid: 42, pidStartedAt: expected });
    assert.equal(acquire().ok, true);
    for (start of [null, new Error('probe unavailable'), expected]) {
      assert.equal(acquire().reason, 'LEASE_CONFLICT');
    }
    start = expected + 60000;
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);
    assert.equal(acquire().ok, true);
    alive = false;
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);
    alive = null;
    assert.equal(acquire().ok, true);
    assert.equal(acquire().reason, 'LEASE_CONFLICT');
    sup.db.prepare("UPDATE leases SET expires_at = ? WHERE status = 'active'").run(new Date(0).toISOString());
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);
  } finally {
    sup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor compares lease start times only for the owner PID', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-lease-owner-'));
  const runPid = 41;
  const ownerPid = 42;
  const runStart = Date.now() - 180000;
  const ownerStart = runStart + 60000;
  const starts = new Map([[runPid, runStart]]);
  const sup = createSupervisor({
    probePidAlive: () => true,
    readPidStartMs: pid => {
      if (!starts.has(pid)) throw new Error('synthetic PID lookup failure');
      return starts.get(pid);
    }
  });
  try {
    const taskId = sup.createTask({ title: 'Lease owner identity' }).task_id;
    const runId = sup.startRun({ taskId, role: 'writer', memberId: 'agy-neon', pid: runPid, pidStartedAt: runStart }).run_id;
    const acquire = pid => sup.acquireWriteLease({ taskId, repoRoot: root, runId, ownerPid: pid });

    assert.equal(acquire(ownerPid).ok, true);
    starts.set(ownerPid, ownerStart);
    assert.equal(acquire(ownerPid).reason, 'LEASE_CONFLICT');
    sup.db.prepare("UPDATE leases SET expires_at = ? WHERE status = 'active'").run(new Date(0).toISOString());
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);

    assert.equal(acquire(ownerPid).ok, true);
    assert.equal(sup.reclaimDeadLeases().reclaimed, 0);
    starts.set(ownerPid, ownerStart + 60000);
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);

    starts.set(runPid, null);
    assert.equal(acquire(runPid).ok, true);
    starts.set(runPid, runStart);
    assert.equal(sup.reclaimDeadLeases().reclaimed, 0);
    starts.set(runPid, runStart + 60000);
    assert.equal(sup.reclaimDeadLeases().reclaimed, 1);
  } finally {
    sup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor worktree cleanup requires a successfully created reservation', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-worktree-'));
  const repoRoot = join(root, 'repo');
  mkdirSync(repoRoot);
  const calls = [];
  let addError = Object.assign(new Error('synthetic add failure'), { stderr: Buffer.from('synthetic Git stderr') });
  const sup = createSupervisor({
    probePidAlive: () => true,
    execWorktreeGit: (_bin, args) => {
      const dir = args.at(-1);
      calls.push({ op: args[3], dir });
      if (args[3] === 'add') {
        assert.deepEqual(readdirSync(dir), []);
        writeFileSync(join(dir, '.git'), 'synthetic marker');
        if (addError) throw addError;
      }
    }
  });
  try {
    const taskId = sup.createTask({ taskId: 'caller-label', title: 'Reservation' }).task_id;
    const acquire = () => sup.acquireWriteLease({ taskId, repoRoot, useWorktree: true });
    const failure = { ok: false, reason: 'WORKTREE_CREATE_FAILED', error: 'git worktree add failed' };
    assert.deepEqual(acquire(), failure);
    assert.deepEqual(calls.map(c => c.op), ['add']);
    assert.equal(readFileSync(join(calls[0].dir, '.git'), 'utf8'), 'synthetic marker');
    addError = null;
    const lease = acquire();
    assert.equal(lease.ok, true);
    assert.equal(lease.leases[0].worktree_path, calls[1].dir);
    assert.equal(acquire().reason, 'LEASE_CONFLICT');
    assert.deepEqual(calls.map(c => c.op), ['add', 'add', 'add', 'remove']);
    assert.equal(calls[3].dir, calls[2].dir);
    assert.equal(new Set(calls.slice(0, 3).map(c => c.dir)).size, 3);
    for (const { dir } of calls) {
      assert.equal(basename(dirname(dir)), '.wt');
      assert.ok(!basename(dir).includes(taskId));
    }
    assert.equal(readFileSync(join(calls[0].dir, '.git'), 'utf8'), 'synthetic marker');
    addError = new Error('synthetic exception without stderr');
    assert.deepEqual(acquire(), failure);
    assert.deepEqual(calls.slice(4).map(c => c.op), ['add']);
  } finally {
    sup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor quarantine distinguishes empty patches from failed Git steps in both scope modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-patch-'));
  const repo = join(root, 'repo');
  const out = join(root, 'result.patch');
  try {
    mkdirSync(repo);
    execFileSync('git', ['-C', repo, 'init'], { stdio: 'pipe' });
    const empty = captureQuarantineDiff(repo, out);
    assert.equal(empty.ok, true);
    assert.equal(empty.empty, true);
    assert.equal(empty.bytes, 0);
    assert.deepEqual(empty.paths, []);
    assert.equal(empty.sha256, empty.sha256ExpectedEmpty);
    assert.equal(readFileSync(out).length, 0);

    writeFileSync(join(repo, 'note.txt'), 'note');
    let fail;
    const execGit = args => {
      let step = args[0];
      if (step === 'ls-files') step = args.includes('--others') ? 'others' : 'tracked';
      if (step === 'diff') step = args.includes('--binary') ? 'patch' : args.includes('--cached') ? 'staged' : 'deleted';
      const text = { others: 'note.txt\0', staged: 'retired.txt\0', patch: 'synthetic diff' }[step] ?? '';
      return { status: step === fail ? 2 : 0, stdout: Buffer.from(text) };
    };
    for (const scopePaths of [null, ['.']]) {
      const capture = () => captureQuarantineDiff({ worktreePath: repo, outPatchPath: out, scopePaths, execGit });
      for (fail of ['rev-parse', 'others', 'tracked', 'deleted', 'staged', 'add', 'patch']) {
        writeFileSync(out, 'previous');
        assert.throws(capture, /git .*failed/i, fail);
        assert.equal(readFileSync(out, 'utf8'), 'previous');
      }
      fail = null;
      const result = capture();
      assert.equal(result.ok, true);
      assert.equal(result.empty, false);
      assert.deepEqual(new Set(result.paths), new Set(['note.txt', 'retired.txt']));
      assert.equal(readFileSync(result.patchPath, 'utf8'), 'synthetic diff');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scoped quarantine captures each eligible endpoint of a staged rename', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-patch-rename-'));
  const repo = join(root, 'repo');
  const patch = join(root, 'rename.patch');
  const before = 'left/before.txt';
  const after = 'right/after.txt';
  try {
    mkdirSync(join(repo, 'left'), { recursive: true });
    mkdirSync(join(repo, 'right'));
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' });
    git('init');
    git('config', 'diff.renames', 'true');
    writeFileSync(join(repo, before), 'unchanged contents\n');
    git('add', '--', before);
    git('-c', 'user.name=Quarantine Test', '-c', 'user.email=quarantine@example.org', '-c', 'commit.gpgSign=false', 'commit', '-m', 'baseline');
    git('mv', before, after);
    const expectedTree = git('write-tree');

    for (const [scope, included, excluded] of [['left', before, after], ['right', after, before]]) {
      const partial = captureQuarantineDiff(repo, patch, { scopePaths: [scope] });
      assert.deepEqual(partial.paths, [included]);
      const text = readFileSync(patch, 'utf8');
      assert.ok(text.includes(included));
      assert.ok(!text.includes(excluded));
    }
    const result = captureQuarantineDiff(repo, patch, { scopePaths: ['left', 'right'] });
    assert.deepEqual(new Set(result.paths), new Set([before, after]));
    git('reset', '--hard', 'HEAD');
    git('apply', '--index', patch);
    assert.equal(git('write-tree'), expectedTree);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lib/cli-runner.mjs read-deny rules, toolless isolation, quota detection, and Windows batch shim rejection', () => {
  const settings = buildAgySessionSettings({
    cwd: '/tmp/workspace',
    globalPerms: {
      allow: ['read_file(**)', 'command(ls)', 'mcp(custom/read)'],
      deny: ['mcp(*)']
    },
    readOnlyChat: true
  });

  assert.equal(settings.permissions.allow.includes('read_file(**)'), false, 'read_file allow must be stripped');
  assert.equal(settings.permissions.allow.includes('command(ls)'), false, 'command allow must be stripped');
  assert.equal(settings.permissions.allow.includes('mcp(custom/read)'), false, 'unlisted MCP allow must be stripped in read-only chat');
  assert.equal(settings.permissions.deny.includes('mcp(*)'), true, 'global mcp(*) deny must be preserved');
  for (const mcpRule of AGY_READONLY_MCP_ALLOW) {
    assert.ok(settings.permissions.allow.includes(mcpRule), `Missing read-only MCP allow: ${mcpRule}`);
  }
  for (const expectedDeny of [
    'command(*)',
    'read_file(**/_secrets/**)',
    'read_file(**/.secrets/**)',
    'read_file(**/private/**)',
    'read_file(**/*.token)',
    'read_file(**/*.sqlite*)',
    'read_file(**/.env*)',
    'read_file(**/auth.json)',
    'read_file(**/oauth_creds.json)',
    'read_file(**/*.pem)',
    'read_file(**/*.key)'
  ]) {
    assert.ok(settings.permissions.deny.includes(expectedDeny), `Missing read-deny rule: ${expectedDeny}`);
  }

  const toolless = buildAgySessionSettings({ cwd: '/tmp/guest', toolless: true });
  assert.deepEqual(toolless.trustedWorkspaces, []);
  assert.deepEqual(toolless.permissions.allow, []);
  assert.ok(toolless.permissions.deny.includes('mcp(*)'));
  assert.ok(toolless.permissions.deny.includes('command(*)'));
  assert.ok(toolless.permissions.deny.includes('read_file(**)'));

  assert.equal(detectQuotaExhausted('HTTP 429 Too Many Requests'), true);
  assert.equal(detectQuotaExhausted('quota exceeded for current plan'), true);
  assert.equal(detectQuotaExhausted('当前配额已用完'), true);
  assert.equal(detectQuotaExhausted('no quota exceeded in this run'), false);
  assert.equal(detectQuotaExhausted('本次任务未达到上限'), false);

  assert.equal(isUnsafeWindowsBatchShim('tool.cmd', 'win32'), true);
  assert.equal(isUnsafeWindowsBatchShim('tool.bat', 'win32'), true);
  assert.equal(isUnsafeWindowsBatchShim('tool.exe', 'win32'), false);
});

test('lib/media-artifacts.mjs dangerous extension rejection, dropbox containment, magic checks, and RFC 7233 Range parsing', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-oss-media-'));
  const dropboxDir = join(workDir, 'dropbox');
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(dropboxDir, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });

  try {
    // Dangerous extensions rejected
    for (const badName of ['payload.html', 'vector.svg', 'script.js', 'drop.exe', 'run.ps1', 'cmd.bat', 'run.sh']) {
      const f = join(dropboxDir, badName);
      writeFileSync(f, 'test-content');
      assert.throws(
        () => validateContainedDropboxFile(f, dropboxDir),
        err => err?.code === 'DANGEROUS_EXT_FORBIDDEN',
        `Expected dangerous extension to be rejected: ${badName}`
      );
    }

    // Outside dropbox / traversal rejected
    const outsideFile = join(workDir, 'outside.txt');
    writeFileSync(outsideFile, 'outside');
    assert.throws(
      () => validateContainedDropboxFile(outsideFile, dropboxDir),
      err => err?.code === 'PATH_OUTSIDE_DROPBOX'
    );
    assert.throws(
      () => validateContainedDropboxFile('../outside.txt', dropboxDir),
      err => err?.code === 'PATH_OUTSIDE_DROPBOX'
    );

    // Even [workDir], which stringifies to a valid root for outsideFile, must be rejected.
    const { validateDropboxRootDir } = await import('../lib/media-artifacts.mjs');
    for (const invalidRoot of [undefined, null, '', ' \t ', [workDir]]) {
      assert.throws(() => validateDropboxRootDir(invalidRoot), { code: 'DROPBOX_INVALID' });
      await assert.rejects(
        copyDropboxFileViaFd({ filePath: outsideFile, dropboxDir: invalidRoot, artifactsDir }),
        { code: 'DROPBOX_INVALID' }
      );
    }
    assert.deepEqual(readdirSync(artifactsDir), []);

    // Private path inside dropbox rejected
    const secretDir = join(dropboxDir, '_secrets');
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, 'note.txt');
    writeFileSync(secretFile, 'hidden');
    assert.throws(
      () => validateContainedDropboxFile(secretFile, dropboxDir),
      err => err?.code === 'PRIVATE_PATH_FORBIDDEN'
    );

    // Spoofed PNG magic rejected by copyDropboxFileViaFd
    const fakePng = join(dropboxDir, 'spoof.png');
    writeFileSync(fakePng, Buffer.from('NOT_A_REAL_PNG_HEADER'));
    await assert.rejects(
      () => copyDropboxFileViaFd({ filePath: fakePng, dropboxDir, artifactsDir }),
      err => err?.code === 'INVALID_IMAGE_MAGIC'
    );

    // Real PNG accepted and copied with SHA-256
    const realPng = join(dropboxDir, 'valid-icon.png');
    copyFileSync(join(ROOT, 'public', 'app-icon.png'), realPng);
    const copied = await copyDropboxFileViaFd({ filePath: realPng, dropboxDir, artifactsDir });
    assert.equal(copied.kind, 'image');
    assert.equal(copied.mimeType, 'image/png');
    assert.match(copied.sha256, /^[0-9a-f]{64}$/);
    assert.ok(copied.byteSize > 1024);

    // RFC 7233 Range parsing
    assert.deepEqual(parseRfc7233Range('bytes=0-9', 100), {
      kind: 'range',
      start: 0,
      end: 9,
      totalSize: 100,
      length: 10
    });
    assert.deepEqual(parseRfc7233Range('bytes=-10', 100), {
      kind: 'range',
      start: 90,
      end: 99,
      totalSize: 100,
      length: 10
    });
    assert.equal(parseRfc7233Range('bytes=500-600', 100).kind, 'unsatisfiable');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('lib/db.mjs dual-SQLite ledger, bucket cooldowns, Branch A failover CAS epoch bump, Branch B claim promotion, and supervisor schema', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-oss-db-'));
  const ledgers = openLedgers(workDir, structuredClone(TEAM_CONFIG));

  try {
    // 1. Seeded rooms, roles, and quota buckets
    const rooms = ledgers.teamDb.prepare('SELECT room_id FROM rooms ORDER BY room_id').all().map(r => r.room_id);
    assert.deepEqual(rooms, ['creative', 'dev', 'main']);

    // 2. Bucket cooldown + expiration refresh
    const cooled = markBucketCooldown(ledgers.teamDb, 'codex_sub', 15, 'HTTP 429 test');
    assert.equal(cooled.state, 'cooldown');
    ledgers.teamDb.prepare(`UPDATE quota_buckets SET cooldown_until = '2000-01-01T00:00:00.000Z' WHERE bucket_id = 'codex_sub'`).run();
    refreshExpiredCooldowns(ledgers.teamDb);
    const recovered = ledgers.teamDb.prepare(`SELECT state FROM quota_buckets WHERE bucket_id = 'codex_sub'`).get();
    assert.equal(recovered.state, 'healthy');

    // 3. Branch A failover with strict expected_epoch CAS + EPOCH_BUMP + stale rejection
    const roleBefore = ledgers.teamDb.prepare(`SELECT active_backend, epoch FROM role_state WHERE role_id = 'chief'`).get();
    assert.equal(roleBefore.epoch, 1);

    const act1 = createPendingAction(ledgers.teamDb, {
      actionKind: 'failover_role',
      roomId: 'main',
      roleId: 'chief',
      expectedEpoch: 1,
      payload: { fromBackend: roleBefore.active_backend, targetBackend: 'agy-neon' }
    });
    const act2Stale = createPendingAction(ledgers.teamDb, {
      actionKind: 'failover_role',
      roomId: 'main',
      roleId: 'chief',
      expectedEpoch: 1,
      payload: { fromBackend: roleBefore.active_backend, targetBackend: 'grok-main' }
    });

    const res1 = resolvePendingActionAtomic(ledgers.teamDb, ledgers.knowledgeDb, {
      actionId: act1.action_id,
      decision: 'approve'
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.branch, 'A');
    assert.equal(res1.nextEpoch, 2);
    assert.ok(res1.supersededIds.includes(act2Stale.action_id));

    const roleAfter = ledgers.teamDb.prepare(`SELECT active_backend, epoch FROM role_state WHERE role_id = 'chief'`).get();
    assert.equal(roleAfter.active_backend, 'agy-neon');
    assert.equal(roleAfter.epoch, 2);

    const staleAttempt = resolvePendingActionAtomic(ledgers.teamDb, ledgers.knowledgeDb, {
      actionId: act2Stale.action_id,
      decision: 'approve'
    });
    assert.equal(staleAttempt.ok, false);
    assert.equal(staleAttempt.reason, 'stale_epoch_or_already_resolved');

    // 4. Branch B promote_claim (decoupled from role epochs) + FTS5 recall
    const ep = recordEpisode(ledgers.knowledgeDb, {
      roomId: 'dev',
      projectKey: 'dev',
      author: 'owner',
      summary: 'Prefer zero-dependency SQLite WAL ledgers for local gateways',
      rawText: 'Prefer zero-dependency SQLite WAL ledgers for local gateways'
    });
    const actPromote = createPendingAction(ledgers.teamDb, {
      actionKind: 'promote_claim',
      roomId: 'dev',
      candidateId: ep.episode_id,
      payload: { namespace: 'dev', claimKey: 'ledger-policy', claimType: 'decision' }
    });
    const resB = resolvePendingActionAtomic(ledgers.teamDb, ledgers.knowledgeDb, {
      actionId: actPromote.action_id,
      decision: 'approve'
    });
    assert.equal(resB.ok, true);
    assert.equal(resB.branch, 'B');
    assert.ok(resB.promotedClaim?.claim_id);

    const fts = searchKnowledgeAndClaims(ledgers.knowledgeDb, 'SQLite WAL ledgers', { limit: 5 });
    assert.ok((fts.claims || []).some(c => c.claim_id === resB.promotedClaim.claim_id));

    // 5. Supervisor schema smoke check
    ensureSupervisorSchema(ledgers.teamDb);
    const tables = new Set(
      ledgers.teamDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name)
    );
    for (const tbl of ['projects', 'tasks', 'runs', 'leases', 'delivery_outbox', 'obligations']) {
      assert.ok(tables.has(tbl), `Missing supervisor table: ${tbl}`);
    }

    // 6. A six-hour guest link keeps its expiry without promising a duration in the room description.
    {
      const expiresAt = '2030-01-01T06:00:00.000Z';
      const expectedDescription = '强隔离访客沙箱群（无知识库、无本地文件工具、只读协助）';
      const { room, link } = createGuestSandboxRoomAndLink(ledgers.teamDb, {
        linkId: 'gl_r27',
        roomId: 'guest_r27',
        sandboxCwd: join(workDir, 'guest-sandboxes', 'guest_r27'),
        tokenHash: 'test-token-hash',
        passcodeSalt: 'test-passcode-salt',
        passcodeHash: 'test-passcode-hash',
        nowIso: '2030-01-01T00:00:00.000Z',
        expiresAt
      });
      assert.equal(room.description, expectedDescription);
      assert.equal(link.expires_at, expiresAt);
      const stored = ledgers.teamDb.prepare(`
        SELECT r.description, l.expires_at
        FROM rooms r JOIN guest_links l ON l.room_id = r.room_id
        WHERE l.link_id = ?
      `).get('gl_r27');
      assert.equal(stored.description, expectedDescription);
      assert.equal(stored.expires_at, expiresAt);
    }
  } finally {
    ledgers.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

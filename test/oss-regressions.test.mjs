import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';

import {
  isPrivatePath,
  sanitizeRemoteSummary,
  setExtraPrivatePatterns
} from '../lib/private-path.mjs';
import {
  DEFAULT_GAME_PROCESSES,
  parseTasklistCsv,
  probeWowRunningOnce,
  resolveConfiguredGameProcesses
} from '../lib/game-guard.mjs';
import {
  AGY_READONLY_MCP_ALLOW,
  buildAgySessionSettings,
  buildCliInvocation,
  createCliStdoutCapture,
  parseCliOutput,
  runBackendPrompt
} from '../lib/cli-runner.mjs';
import {
  appendMessage,
  createPendingAction,
  openLedgers,
  resolvePendingActionAtomic
} from '../lib/db.mjs';
import { syncObsidianShadow } from '../lib/knowledge-sync.mjs';
import { createTeamOrchestrator } from '../lib/orchestrator.mjs';
import {
  DEFAULT_ZERO_TOKEN_OBLIGATIONS,
  buildMaintenanceJobReport,
  detectActionableMaintenanceEvents,
  runDueZeroTokenObligations,
  sameObligationDataDirectory
} from '../lib/obligation-runner.mjs';
import { captureQuarantineDiff, createSupervisor } from '../lib/supervisor.mjs';
import {
  buildFfmpegPosterArgs,
  buildFfprobeArgs,
  copyDropboxFileViaFd,
  formatContentDispositionAttachment,
  matchesValidatedFileIdentity,
  openContainedArtifactFile,
  sanitizeArtifactDisplayName,
  serveFdWithRange
} from '../lib/media-artifacts.mjs';
import { sanitizeDocDisplayName } from '../lib/doc-extract.mjs';
import { runSendFileCli } from '../scripts/send-file.mjs';
import { runAutoMemoryConsolidation } from '../lib/auto-memory.mjs';
import { probeGmailReceiver } from '../lib/desktop-console.mjs';
import { createTeamServer } from '../server.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Native image sharing reports budget skips in a single final draft outcome', async () => {
  const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const start = app.indexOf('\nasync function receiveNativeShareImages(');
  const end = app.indexOf('\nasync function bootstrap(', start);
  assert.ok(start >= 0 && end > start);
  const notices = [];
  const appState = { activeRoom: 'main', uploadedImages: [], uploadingCount: 0 };
  let ok = false;
  let requests = 0;
  const composer = app.match(/^function roomComposer\([^\n]*\) \{[\s\S]*?^\}/m);
  assert.ok(composer, 'missing roomComposer');
  const receive = runInNewContext(`${composer[0]}\n${app.slice(start, end)}\nreceiveNativeShareImages`, {
    appState, MAX_UPLOAD_FILES: 6, MAX_UPLOAD_FILE_BYTES: 3, MAX_UPLOAD_BATCH_BYTES: 12,
    normalizeImageMime: mime => mime, ALLOWED_IMAGE_MIMES: new Set(['image/png']),
    SAFE_UPLOAD_URL_RE: /^\/mock\/\d+$/,
    renderAttachBar() {}, renderDraftTargets() {}, showToast: msg => notices.push(msg),
    api: async (_url, { body }) => {
      requests++;
      const { files } = JSON.parse(body);
      assert.equal(files.length, 4);
      return { ok, uploads: files.map((_, i) => ({ id: `img${i}`, url: `/mock/${i}` })) };
    }
  });
  const checkNotice = pattern => {
    assert.equal(notices.length, 1);
    assert.match(notices.pop(), pattern);
  };
  const image = { mime: 'image/png', dataBase64: 'AAAA' };
  const batch = Array(6).fill(image);
  assert.equal(await receive([{ ...image, dataBase64: 'AAAAAAAA' }]), false);
  checkNotice(/已跳过 1 张.*1 张超出大小限制/);
  assert.equal(requests, 0);
  assert.equal(await receive(batch), false);
  checkNotice(/4 张分享图片加入草稿失败.*已跳过 2 张.*2 张超出大小限制/);
  ok = true;
  assert.equal(await receive(batch), true);
  checkNotice(/4 张分享图片放入草稿附件.*已跳过 2 张.*2 张超出大小限制/);
  assert.equal(appState.uploadedImages.length, 4);
  assert.equal(requests, 2);
});

test('Web image preview targets the offline owner default, not an online image-capable peer', () => {
  const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const start = app.indexOf('\nfunction getRoomMemberRoles(');
  const end = app.indexOf('\nfunction renderDraftTargets(', start);
  assert.ok(start >= 0 && end > start);
  const chief = { role_id: 'chief', status: 'online', supportsImages: true };
  const builder = { role_id: 'builder', status: 'offline', supportsImages: false };
  const preview = runInNewContext(`${app.slice(start, end)}\ngetTargetedRolesForDraft`, {
    appState: { roles: [chief, builder] },
    getActiveReplyMode: () => 'chief_only'
  });
  const room = { room_id: 'main', default_role: 'builder', member_roles: ['chief', 'builder'] };
  const targets = preview('请分析这张图片', room);
  assert.equal(targets.length, 1);
  assert.equal(targets[0], builder);
});

test('Grok hook failures leave stdout empty and report only a fixed stage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-hook-'));
  try {
    const check = (input, diagnostic) => {
      const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
        join(ROOT, 'scripts', 'local-chat-intake.mjs'), 'grok-hook', '--data-dir', dir],
      { input, encoding: 'utf8' });
      assert.ifError(res.error);
      assert.equal(res.status, 0);
      assert.equal(res.stdout, '');
      assert.equal(res.stderr.replace(/\r\n/g, '\n'), diagnostic);
    };
    const malformed = 'synthetic-marker'.padEnd(65536);
    check(malformed, 'Local Grok intake skipped: hook input\n');
    check(malformed + ' ', '');
    mkdirSync(join(dir, 'local-chat-intake'));
    writeFileSync(join(dir, 'local-chat-intake', 'intake.sqlite'), 'not a database');
    check('{}', 'Local Grok intake skipped: enrollment or submit verification\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function loadBaseTeamConfig() {
  return JSON.parse(readFileSync(join(ROOT, 'config', 'team.json'), 'utf8'));
}

test('lib/private-path.mjs supports local-optional MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS and propagates deny rules to agy', () => {
  const prevEnv = process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS;
  try {
    delete process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS;
    setExtraPrivatePatterns([]);
    assert.equal(isPrivatePath('notes/custom-vault-xyz/item.md', { checkFilesystem: false }), false);

    process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS = 'custom-vault-xyz,secret-folder-99';
    assert.equal(isPrivatePath('notes/custom-vault-xyz/item.md', { checkFilesystem: false }), true);
    assert.equal(isPrivatePath('docs/secret-folder-99/plan.md', { checkFilesystem: false }), true);

    const scrubbed = sanitizeRemoteSummary('check custom-vault-xyz and secret-folder-99 now', 300);
    assert.equal(scrubbed.includes('custom-vault-xyz'), false);
    assert.equal(scrubbed.includes('secret-folder-99'), false);

    const agy = buildAgySessionSettings({ cwd: '/tmp/workspace', readOnlyChat: true });
    assert.ok(agy.permissions.deny.includes('read_file(**/*custom-vault-xyz*)'));
    assert.ok(agy.permissions.deny.includes('read_file(**/*secret-folder-99/**)') || agy.permissions.deny.includes('read_file(**/*secret-folder-99*/**)'));
  } finally {
    setExtraPrivatePatterns([]);
    if (prevEnv === undefined) delete process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS;
    else process.env.MY_AI_TEAM_EXTRA_PRIVATE_PATTERNS = prevEnv;
  }
});

test('lib/game-guard.mjs defaults to empty process list and detects user-configured synthetic processes', async () => {
  const prevEnv = process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES;
  const prevBin = process.env.MY_AI_TEAM_TASKLIST_BIN;
  try {
    delete process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES;
    delete process.env.MY_AI_TEAM_TASKLIST_BIN;
    assert.deepEqual(DEFAULT_GAME_PROCESSES, []);
    assert.deepEqual(resolveConfiguredGameProcesses(), []);

    const idleRes = await probeWowRunningOnce({
      platform: 'win32',
      execFileFn: () => { throw new Error('Should not invoke tasklist when no processes are configured'); }
    });
    assert.equal(idleRes.running, false);
    assert.equal(idleRes.unknown, false);

    const csv = '"System Idle Process","0","Services","0","8 K"\n"Demo-Game.exe","4242","Console","1","500,000 K"\n';
    const parsedDefault = parseTasklistCsv(csv);
    assert.equal(parsedDefault.ok, true);
    assert.deepEqual(parsedDefault.matched, []);

    const parsedOptIn = parseTasklistCsv(csv, ['demo-game.exe']);
    assert.equal(parsedOptIn.ok, true);
    assert.deepEqual(parsedOptIn.matched, ['demo-game.exe']);

    process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES = 'demo-game.exe';
    assert.deepEqual(resolveConfiguredGameProcesses(), ['demo-game.exe']);

    const diagnostic = 'synthetic diagnostic';
    for (const [error, execFileFn] of [
      ['tasklist.exec.failed', (_bin, _args, _opts, cb) => cb(new Error(diagnostic))],
      ['tasklist.exec.timeout', (_bin, _args, _opts, cb) => cb(Object.assign(new Error(diagnostic), { killed: true }))],
      ['tasklist.output.stderr_only', (_bin, _args, _opts, cb) => cb(null, '', diagnostic)],
      ['tasklist.exec.threw', () => { throw new Error(diagnostic); }]
    ]) {
      const result = await probeWowRunningOnce({ platform: 'win32', execFileFn });
      assert.deepEqual(result, { running: true, matched: [], unknown: true, error });
    }

    const detected = await probeWowRunningOnce({
      platform: 'win32',
      execFileFn: (_bin, _args, _opts, cb) => cb(null, csv, '')
    });
    assert.deepEqual(detected, { running: true, matched: ['demo-game.exe'], unknown: false });
  } finally {
    if (prevBin === undefined) delete process.env.MY_AI_TEAM_TASKLIST_BIN;
    else process.env.MY_AI_TEAM_TASKLIST_BIN = prevBin;
    if (prevEnv === undefined) delete process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES;
    else process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES = prevEnv;
  }
});

test('Grok no-end success requires a complete standalone JSON string result', () => {
  const result = { result: ' done ' };
  const rawFallback = JSON.stringify(result);
  const stream = { events: [result], rawFallback, exitCode: 0 };
  for (const reply of [stream, '{"response":" done "}']) {
    const parsed = parseCliOutput('grok', reply);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.text, 'done');
  }

  const update = { type: 'text', data: 'partial' };
  for (const reply of [
    `${rawFallback}\n${JSON.stringify(update)}`,
    `${rawFallback}\n{"type":`,
    { ...stream, events: [result, update] },
    { ...stream, eventsDroppedCount: 1, grokAccumulatedText: 'partial' },
    { ...stream, rawFallbackTruncated: true },
    ...[42, true, ['text'], { text: 'nested' }, '  '].map(result => JSON.stringify({ result }))
  ]) {
    assert.equal(parseCliOutput('grok', reply).ok, false);
  }

  const stopped = parseCliOutput('grok', {
    ...stream, events: [result, update, { type: 'end', stopReason: 'max_tokens' }]
  });
  assert.equal(stopped.ok, false);
  assert.match(stopped.errorText, /max_tokens/);
});

test('Grok stdout capture distinguishes a large standalone reply from an unfinished stream', async () => {
  async function collect(script) {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = createCliStdoutCapture('grok');
    const events = [];
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      const event = capture.parseLine(line);
      if (event) events.push(event);
    });
    const [exitCode] = await once(child, 'close');
    assert.notEqual(exitCode, null);
    return { ...capture.snapshot(), events, exitCode, stderr };
  }
  const parse = stream => parseCliOutput('grok', stream, stream.stderr);
  const large = "console.log(JSON.stringify({ response: 'x'.repeat(600 * 1024) }));";
  const full = await collect(large);
  assert.equal(full.rawFallbackTruncated, true);
  const parsed = parse(full);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.text, 'x'.repeat(600 * 1024));

  const update = "console.log(JSON.stringify({ type: 'text', data: 'partial' }));";
  for (const script of [
    `${large} process.stdout.write('{"type":');`,
    `console.log('malformed'); ${large}`,
    `${large} ${update}`,
    update
  ]) {
    assert.equal(parse(await collect(script)).ok, false);
  }

  const oversize = parse(await collect("console.log(JSON.stringify({ result: 'x'.padEnd(2 * 1024 * 1024 + 1) }));"));
  assert.equal(oversize.ok, false);
  assert.equal(oversize.text, '');
  assert.match(oversize.errorText, /output_truncated_max_limit/);

  const short = "console.log(JSON.stringify({ result: ' done ' }));";
  const done = parse(await collect(short));
  assert.equal(done.ok, true);
  assert.equal(done.text, 'done');
  const failed = parse(await collect(`${short} console.error('fixture failure'); process.exitCode = 7;`));
  assert.equal(failed.ok, false);
  assert.equal(failed.errorText, 'exit=7 fixture failure');
});

test('Agy permission inheritance requires explicit false', () => {
  const extra = 'mcp(unlisted/tool)';
  const globalPerms = { allow: [extra], deny: ['mcp(*)'] };
  for (const readOnlyChat of [undefined, null, true, 0, '', 'false']) {
    const { permissions } = buildAgySessionSettings({ globalPerms, readOnlyChat });
    assert.deepEqual(permissions.allow, [...AGY_READONLY_MCP_ALLOW]);
    assert.ok(permissions.deny.includes('mcp(*)'));
  }
  const { permissions } = buildAgySessionSettings({ globalPerms, readOnlyChat: false });
  assert.ok(permissions.allow.includes(extra));
  assert.equal(permissions.deny.includes('mcp(*)'), false);
});

test('lib/cli-runner.mjs enforces read-only MCP closure, readOnlyChatDefault wiring, Grok >5000-event completeness, and empty toolless cwd', async () => {
  // 1. Strict read-only MCP allowlist closure
  const roSettings = buildAgySessionSettings({
    cwd: '/tmp/ws',
    globalPerms: {
      allow: ['read_file(**)', 'mcp(unlisted/tool)', 'mcp(local_knowledge/knowledge_read)'],
      deny: ['mcp(*)']
    },
    readOnlyChat: true
  });
  assert.deepEqual(roSettings.permissions.allow, [...AGY_READONLY_MCP_ALLOW]);
  assert.equal(roSettings.permissions.allow.includes('mcp(unlisted/tool)'), false);
  assert.equal(roSettings.permissions.deny.includes('mcp(*)'), true);

  // 2. readOnlyChatDefault wiring into buildCliInvocation
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-cli-'));
  try {
    const codexBackend = { executor: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'high' };
    const invRo = buildCliInvocation({
      backend: codexBackend,
      prompt: 'hi',
      runDir: workDir,
      uploadsDir: workDir,
      readOnlyChatDefault: true
    });
    assert.ok(invRo.args.includes('read-only'));

    const invRw = buildCliInvocation({
      backend: codexBackend,
      prompt: 'hi',
      runDir: workDir,
      uploadsDir: workDir,
      readOnlyChatDefault: false
    });
    assert.ok(invRw.args.includes('workspace-write'));

    // 3. Grok >5000 streaming events lossless accumulation + overflow failure
    const fullText = Array.from({ length: 5011 }, (_, i) => `p${i}`).join('-');
    const parsedLong = parseCliOutput('grok', {
      exitCode: 0,
      events: [{ type: 'end', stopReason: 'end_turn', model: 'grok-4.7' }],
      eventsDroppedCount: 12,
      grokAccumulatedText: fullText,
      grokTextTruncated: false,
      rawFallback: '',
      rawTail: ''
    });
    assert.equal(parsedLong.ok, true);
    assert.equal(parsedLong.text, fullText);

    const parsedTrunc = parseCliOutput('grok', {
      exitCode: 0,
      events: [{ type: 'end', stopReason: 'end_turn', model: 'grok-4.7' }],
      eventsDroppedCount: 12,
      grokAccumulatedText: 'partial',
      grokTextTruncated: true,
      rawFallback: '',
      rawTail: ''
    });
    assert.equal(parsedTrunc.ok, false);
    assert.match(parsedTrunc.errorText, /output_truncated_max_limit/);

    const parsedDropped = parseCliOutput('grok', {
      exitCode: 0,
      events: [
        { type: 'text', data: 'tail-only' },
        { type: 'end', stopReason: 'end_turn', model: 'grok-4.7' }
      ],
      eventsDroppedCount: 11,
      rawFallback: '',
      rawTail: ''
    });
    assert.equal(parsedDropped.ok, false);
    assert.match(parsedDropped.errorText, /output_events_truncated/);

    // 4. Non-empty toolless sandbox directory is rejected
    const nonEmptySandbox = join(workDir, 'non-empty-sandbox');
    mkdirSync(nonEmptySandbox, { recursive: true });
    writeFileSync(join(nonEmptySandbox, 'stray.txt'), 'not empty', 'utf8');
    const toollessRes = await runBackendPrompt({
      backend: { id: 'grok-fast', executor: 'grok', model: 'grok-4.7-build-fast', bucket: 'grok_sub' },
      prompt: 'hello',
      cwd: nonEmptySandbox,
      toolless: true
    });
    assert.equal(toollessRes.ok, false);
    assert.match(toollessRes.error, /空工作目录/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('server.mjs Dropbox watcher switch precedence, quietActive reporting, and 51-message /api/sync pagination', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-srv-'));
  const prevWatch = process.env.MY_AI_TEAM_DROPBOX_WATCH;
  const prevDisable = process.env.MY_AI_TEAM_DISABLE_DROPBOX;
  try {
    delete process.env.MY_AI_TEAM_DROPBOX_WATCH;
    delete process.env.MY_AI_TEAM_DISABLE_DROPBOX;

    const baseCfg = loadBaseTeamConfig();

    // Case 1: watchEnabled: true without explicit dropboxDir -> watcher created
    const cfgOnNoDir = { ...baseCfg, artifacts: { watchEnabled: true } };
    const app1 = createTeamServer({
      teamConfig: cfgOnNoDir,
      dataDir: join(workDir, 'd1'),
      port: 0,
      enableObligationScheduler: false,
      enableAutoMemoryScheduler: false
    });
    assert.ok(app1.dropboxWatcher, 'watchEnabled: true without dropboxDir must create dropboxWatcher');
    await app1.stop();

    // Case 2: explicit dropboxDir + watchEnabled: false -> watcher NOT created
    const cfgOffWithDir = { ...baseCfg, artifacts: { dropboxDir: join(workDir, 'box2'), watchEnabled: false } };
    const app2 = createTeamServer({
      teamConfig: cfgOffWithDir,
      dataDir: join(workDir, 'd2'),
      port: 0,
      enableObligationScheduler: false,
      enableAutoMemoryScheduler: false
    });
    assert.equal(app2.dropboxWatcher, null, 'explicit dropboxDir with watchEnabled: false must not create watcher');
    await app2.stop();

    // Case 3: MY_AI_TEAM_DISABLE_DROPBOX=1 overrides MY_AI_TEAM_DROPBOX_WATCH=1
    process.env.MY_AI_TEAM_DROPBOX_WATCH = '1';
    process.env.MY_AI_TEAM_DISABLE_DROPBOX = '1';
    const app3 = createTeamServer({
      teamConfig: cfgOnNoDir,
      dataDir: join(workDir, 'd3'),
      port: 0,
      enableObligationScheduler: false,
      enableAutoMemoryScheduler: false
    });
    assert.equal(app3.dropboxWatcher, null, 'MY_AI_TEAM_DISABLE_DROPBOX=1 must force watcher off');
    await app3.stop();

    delete process.env.MY_AI_TEAM_DROPBOX_WATCH;
    delete process.env.MY_AI_TEAM_DISABLE_DROPBOX;

    // Case 4: 51 synthetic messages pagination + quietActive on /api/notifications/pending & /api/bootstrap
    const app4 = createTeamServer({
      teamConfig: baseCfg,
      dataDir: join(workDir, 'd4'),
      port: 0,
      enableObligationScheduler: false,
      enableAutoMemoryScheduler: false,
      enableDropboxWatcher: false
    });
    const info = await app4.start();
    try {
      for (let i = 1; i <= 51; i++) {
        appendMessage(app4.ledgers.teamDb, {
          roomId: 'main',
          senderKind: 'agent',
          senderName: '测试队友',
          content: `synthetic message #${i}`
        });
      }
      const headers = { Authorization: `Bearer ${app4.token}` };
      const p1 = await (await fetch(`${info.url}/api/sync?afterSeq=0&limit=50`, { headers })).json();
      assert.equal(p1.ok, true);
      assert.equal(p1.messages.length, 50);
      assert.equal(p1.hasMore, true);
      assert.ok(p1.pageEndSeq < p1.latestSeq);

      const p2 = await (await fetch(`${info.url}/api/sync?afterSeq=${p1.pageEndSeq}&limit=50`, { headers })).json();
      assert.equal(p2.ok, true);
      assert.ok(p2.messages.length >= 2);
      assert.equal(p2.hasMore, false);
      assert.equal(p2.pageEndSeq, p2.latestSeq);

      const pendingRes = await (await fetch(`${info.url}/api/notifications/pending`, { headers })).json();
      assert.equal(pendingRes.ok, true);
      assert.equal(typeof pendingRes.quietActive, 'boolean');

      const bootRes = await (await fetch(`${info.url}/api/bootstrap`, { headers })).json();
      assert.equal(bootRes.ok, true);
      assert.equal(typeof bootRes.quietActive, 'boolean');
    } finally {
      await app4.stop();
    }
  } finally {
    if (prevWatch === undefined) delete process.env.MY_AI_TEAM_DROPBOX_WATCH;
    else process.env.MY_AI_TEAM_DROPBOX_WATCH = prevWatch;
    if (prevDisable === undefined) delete process.env.MY_AI_TEAM_DISABLE_DROPBOX;
    else process.env.MY_AI_TEAM_DISABLE_DROPBOX = prevDisable;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('global pause reports completed work and routes its notice only to an existing owner room', () => {
  const pauseSource = readFileSync(new URL('../lib/orchestrator.mjs', import.meta.url), 'utf8')
    .match(/^  function pauseAll\b[\s\S]*?^  }$/m)?.[0];
  assert.ok(pauseSource);
  for (const [rooms, expectedRoom] of [
    [['alpha-lab'], 'alpha-lab'],
    [['alpha-lab', 'main'], 'main'],
    [['guest-sandbox'], null]
  ]) {
    const teamDb = new DatabaseSync(':memory:');
    try {
      teamDb.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE rooms (room_id TEXT PRIMARY KEY);
        CREATE TABLE messages (room_id TEXT NOT NULL REFERENCES rooms(room_id));
        CREATE TABLE pending_actions (action_id TEXT PRIMARY KEY, room_id TEXT REFERENCES rooms(room_id), action_kind TEXT, status TEXT);
      `);
      for (const id of rooms) teamDb.prepare('INSERT INTO rooms VALUES (?)').run(id);
      teamDb.prepare(`INSERT INTO pending_actions VALUES ('card', ?, 'approval', 'pending')`).run(rooms[0]);
      const controller = new AbortController();
      const cardUpdates = [];
      const events = [];
      const result = runInNewContext(`(${pauseSource})()`, {
        teamDb,
        getRoomRow: id => teamDb.prepare('SELECT * FROM rooms WHERE room_id = ?').get(id),
        isGuestSandboxRoom: row => row.room_id === 'guest-sandbox',
        recoveringActionRooms: new Map(),
        abortRoomControllers(scope) {
          assert.equal(scope, null);
          controller.abort();
          return 1;
        },
        supersedePendingActionsOnPause(db, scope) {
          assert.equal(scope, null);
          return db.prepare(`UPDATE pending_actions SET status = 'superseded' WHERE status = 'pending'`).run().changes;
        },
        syncCardMessageStatuses(ids, status) {
          for (const id of ids) cardUpdates.push([id, status]);
        },
        postMessage(message) {
          teamDb.prepare('INSERT INTO messages VALUES (?)').run(message.roomId);
          return message;
        },
        emit: (name, event) => events.push([name, event.roomId])
      });
      assert.equal(controller.signal.aborted, true);
      assert.equal(teamDb.prepare('SELECT status FROM pending_actions').get().status, 'superseded');
      assert.deepEqual(cardUpdates, [['card', 'superseded']]);
      assert.deepEqual([result.ok, result.killed, result.superseded], [true, 1, 1]);
      assert.equal(result.message?.roomId ?? null, expectedRoom);
      assert.deepEqual(teamDb.prepare('SELECT room_id FROM messages').all().map(row => row.room_id), expectedRoom ? [expectedRoom] : []);
      assert.deepEqual(events, expectedRoom ? [['pause', expectedRoom]] : []);
    } finally {
      teamDb.close();
    }
  }
});

test('lib/db.mjs supports custom-rooms-only first boot, guards Branch B terminal episodes, and migrates 3-col note_links PK', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-db-'));
  try {
    // 1. Custom rooms only (no 'main' room) -> zero FK errors
    const cfg = loadBaseTeamConfig();
    cfg.rooms = [
      {
        roomId: 'alpha-lab',
        title: 'Alpha Lab',
        shortTitle: 'Alpha',
        projectKey: 'alpha',
        description: 'Custom room only',
        defaultRole: 'builder',
        defaultReplyMode: 'chief_only',
        memberRoles: ['builder', 'reviewer'],
        slashCommands: []
      }
    ];
    const ledgers = openLedgers(join(workDir, 'custom'), cfg);
    try {
      const msgs = ledgers.teamDb.prepare('SELECT room_id, role_id FROM messages').all();
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].room_id, 'alpha-lab');
      assert.equal(msgs[0].role_id, 'builder');

      // 2. Branch B terminal episode guard (do not overwrite promoted episode to rejected)
      const nowIso = new Date().toISOString();
      ledgers.knowledgeDb.prepare(`
        INSERT INTO episodes (episode_id, room_id, project_key, author, summary, raw_text, status, created_at)
        VALUES ('ep_term_1', 'alpha-lab', 'alpha', 'owner', 'Already promoted fact', 'Already promoted fact', 'promoted', ?)
      `).run(nowIso);
      const act = createPendingAction(ledgers.teamDb, {
        actionKind: 'promote_claim',
        roomId: 'alpha-lab',
        candidateId: 'ep_term_1',
        payload: { summary: 'Already promoted fact', namespace: 'alpha' }
      });
      const denyRes = resolvePendingActionAtomic(ledgers.teamDb, ledgers.knowledgeDb, {
        actionId: act.action_id,
        decision: 'deny'
      });
      assert.equal(denyRes.ok, false);
      assert.equal(denyRes.reason, 'episode_already_terminal');
      const epAfter = ledgers.knowledgeDb.prepare('SELECT status FROM episodes WHERE episode_id = ?').get('ep_term_1');
      assert.equal(epAfter.status, 'promoted');
    } finally {
      ledgers.close();
    }

    // 3. Legacy 3-col note_links PK migration -> 4-col PK
    const legacyDir = join(workDir, 'legacy-nl');
    mkdirSync(legacyDir, { recursive: true });
    const kdb = new DatabaseSync(join(legacyDir, 'knowledge.sqlite'));
    kdb.exec(`
      CREATE TABLE documents (
        doc_id TEXT PRIMARY KEY,
        source_path TEXT UNIQUE NOT NULL,
        rel_path TEXT NOT NULL,
        collection TEXT NOT NULL,
        tier INTEGER NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        file_stem TEXT NOT NULL,
        source_sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE TABLE note_links (
        source_doc_id TEXT NOT NULL,
        target_stem TEXT NOT NULL,
        target_path TEXT NOT NULL DEFAULT '',
        resolved_doc_id TEXT,
        PRIMARY KEY (source_doc_id, target_stem, target_path)
      );
      INSERT INTO documents VALUES ('d1', '/tmp/a.md', 'a.md', 'docs', 1, 'default', 'A', 'a', 'sha', 10, 1000, '2026-01-01T00:00:00Z');
      INSERT INTO note_links VALUES ('d1', 'target', '', NULL);
    `);
    kdb.close();

    const migrated = openLedgers(legacyDir, loadBaseTeamConfig());
    try {
      const cols = migrated.knowledgeDb.prepare('PRAGMA table_info(note_links)').all();
      const pkCols = cols.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
      assert.deepEqual(pkCols, ['source_doc_id', 'target_stem', 'target_path', 'target_heading']);
      const rows = migrated.knowledgeDb.prepare('SELECT * FROM note_links').all();
      assert.equal(rows.length, 1);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('lib/knowledge-sync.mjs preserves existing derived documents and offsite_ref when source is unavailable or manifest is corrupt', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-ksync-'));
  const ledgers = openLedgers(join(workDir, 'data'), loadBaseTeamConfig());
  try {
    const notesRoot = join(workDir, 'notes');
    const docsDir = join(notesRoot, 'Docs');
    mkdirSync(docsDir, { recursive: true });
    const notePath = join(docsDir, 'alpha.md');
    writeFileSync(notePath, '# Alpha\n\nSynthetic knowledge note.\n', 'utf8');

    const offsitePath = join(workDir, 'offsite.json');
    writeFileSync(
      offsitePath,
      JSON.stringify({ offload: { [notePath]: { drive: 'cloud://archive/alpha.zip', note: 'archived' } } }),
      'utf8'
    );

    const first = syncObsidianShadow(ledgers.knowledgeDb, notesRoot, [], {
      allowedSubdirs: ['Docs'],
      offsiteJsonPath: offsitePath
    });
    assert.equal(first.ok, true);
    assert.equal(first.totalDocs, 1);
    assert.equal(ledgers.knowledgeDb.prepare('SELECT COUNT(*) AS n FROM offsite_ref').get().n, 1);

    // Corrupt offsite.json -> must preserve existing offsite_ref and document offsite_ref
    writeFileSync(offsitePath, '{broken json', 'utf8');
    const corruptRes = syncObsidianShadow(ledgers.knowledgeDb, notesRoot, [], {
      allowedSubdirs: ['Docs'],
      offsiteJsonPath: offsitePath
    });
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.offsiteLoadFailed, true);
    assert.equal(ledgers.knowledgeDb.prepare('SELECT COUNT(*) AS n FROM offsite_ref').get().n, 1);
    const docRow = ledgers.knowledgeDb.prepare('SELECT offsite_ref FROM documents').get();
    assert.equal(docRow.offsite_ref, 'cloud://archive/alpha.zip');

    // Configured obsidianRoot disappears -> must preserve existing documents instead of wiping to 0
    rmSync(notesRoot, { recursive: true, force: true });
    const missingRootRes = syncObsidianShadow(ledgers.knowledgeDb, notesRoot, [], {
      allowedSubdirs: ['Docs']
    });
    assert.equal(missingRootRes.ok, false);
    assert.equal(missingRootRes.preservedExisting, true);
    assert.equal(ledgers.knowledgeDb.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 1);
  } finally {
    ledgers.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('owner and guest turn errors do not publish injected runner diagnostics', async () => {
  // Isolate the runner boundary through its failure returns. On success, observe
  // the result handed on to the normal success path rather than calling a CLI.
  const source = readFileSync(new URL('../lib/orchestrator.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf("    let result;\n    let streamClearReason = 'error';");
  const end = source.indexOf('    if (isGuestRoom) {\n      const saved = postMessage({', start);
  assert.ok(start >= 0 && end > start);
  const displayed = [];
  const show = msg => { displayed.push(msg); return msg; };
  const projectedRunner = async () => ({ ok: false, error: 'fixture public category' });
  const invoke = runInNewContext(`(async (runner, isGuestRoom) => {\n${source.slice(start, end)}\nreturn result;\n})`, {
    backend: { label: 'fixture', model: 'fixture' }, backendId: 'fixture', prompt: '', cwd: '.',
    effectiveImagePaths: [], ac: new AbortController(), onProgress: () => {}, teamConfig: {},
    dataDir: null, resolvedUploadsDir: null, roomRow: { room_id: 'fixture' }, getRoomRow: () => null,
    roleId: 'fixture', roleCfg: { displayName: 'fixture' }, capturedEpoch: 1, previewDirty: false,
    emitStreamClear: () => {}, untrackController: () => {}, activeControllers: new Map(), getRoleRow: () => null,
    emit: (kind, msg) => { if (kind === 'message') show(msg); }, postMessage: show,
    commitWithEpochGuard: (_id, epoch, commit) => ({ value: commit({ epoch }) }),
    teamDb: null, appendMessage: (_db, msg) => msg, formatSavedMessage: msg => msg,
    sanitizeRemoteSummary, runBackendPrompt: projectedRunner
  });

  const diagnostic = 'fixture-only private runner detail';
  for (const guest of [false, true]) {
    for (const runner of [
      async () => ({ ok: false, error: diagnostic }),
      async () => { throw new Error(diagnostic); }
    ]) {
      displayed.length = 0;
      const turn = await invoke(runner, guest);
      assert.deepEqual(Object.keys(turn).sort(), ['error', 'message', 'ok']);
      assert.equal(turn.ok, false);
      assert.equal(turn.error, '未知错误');
      assert.ok(turn.message.content.includes(turn.error));
      assert.deepEqual(displayed, [turn.message]);
      assert.ok(!JSON.stringify({ turn, displayed }).includes(diagnostic));
    }
    const projected = await invoke(projectedRunner, guest);
    assert.equal(projected.error, 'fixture public category');
    assert.ok(projected.message.content.includes(projected.error));
    const success = { ok: true, text: 'fixture reply' };
    assert.equal(await invoke(async () => success, guest), success);
  }
});

test('lib/orchestrator.mjs neutral external notice, email conflict dedup, unknown routine error, missing doc replay block, deferred media fail refresh, and guest image notice', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-orch-'));
  const dataDir = join(workDir, 'data');
  const noticeFile = join(workDir, 'notice.json');
  writeFileSync(
    noticeFile,
    JSON.stringify({ notice: { role: '外部状态只读镜像', status: '运行正常', lastDelivery: '今日 09:00 已归档' } }),
    'utf8'
  );

  const cfg = loadBaseTeamConfig();
  cfg.sourcesReadOnly.externalNoticeFile = noticeFile;
  cfg.routines.push({
    routineId: 'ext-notice',
    title: '外部通知镜像检查',
    description: '只读核查外部通知文件',
    roomId: 'main',
    kind: 'external_notice_status'
  });
  cfg.routines.push({
    routineId: 'bad-kind-routine',
    title: '未实现例程',
    description: '测试未知例程类型',
    roomId: 'main',
    kind: 'not_implemented_kind'
  });

  const ledgers = openLedgers(dataDir, cfg);
  let runnerCalls = 0;
  const orch = createTeamOrchestrator({
    teamDb: ledgers.teamDb,
    knowledgeDb: ledgers.knowledgeDb,
    teamConfig: cfg,
    dataDir,
    runner: async () => {
      runnerCalls++;
      return { ok: true, text: 'synthetic reply', actualModel: 'grok-4.7' };
    }
  });

  try {
    // 1. Neutral external notice routine works without legacy persona
    const extRes = await orch.runRoutine('ext-notice');
    assert.equal(extRes.ok, true);
    assert.match(extRes.run.summary, /运行正常/);

    // 2. Unimplemented routine kind returns error (never silently ok)
    const badRes = await orch.runRoutine('bad-kind-routine');
    assert.equal(badRes.ok, false);
    assert.equal(badRes.run.status, 'error');

    // 3. Inbound mail default routes to 'main' without personal digest keywords & deduplicates dual-body conflict accurately
    const m1 = orch.recordInboundMailCard({
      deliveryKey: 'mail-conflict-1',
      from: 'alerts@example.com',
      subject: 'Daily Digest Report',
      summary: 'Summary A',
      originalText: 'Original body version 1'
    });
    assert.equal(m1.ok, true);
    assert.equal(m1.roomId, 'main');

    const m2 = orch.recordInboundMailCard({
      deliveryKey: 'mail-conflict-1',
      from: 'alerts@example.com',
      subject: 'Daily Digest Report',
      originalText: 'Conflicting body A',
      originalIsBody: true,
      body: 'Dual body B1'
    });
    assert.equal(m2.conflict, true);

    const m3 = orch.recordInboundMailCard({
      deliveryKey: 'mail-conflict-1',
      from: 'alerts@example.com',
      subject: 'Daily Digest Report',
      originalText: 'Conflicting body A',
      originalIsBody: true,
      body: 'Dual body B2'
    });
    assert.equal(m3.conflict, true);
    const savedMail = ledgers.teamDb.prepare('SELECT meta_json FROM messages WHERE seq = ?').get(m1.message.seq);
    const mailMeta = JSON.parse(savedMail.meta_json);
    assert.equal(mailMeta.conflictEvidence.length, 2, 'Distinct conflictingBodySha256 must be recorded separately');

    // 4. Failover replay with missing pure-document attachment blocks cleanly without invoking runner
    const roleRow = ledgers.teamDb.prepare('SELECT epoch FROM role_state WHERE role_id = ?').get('chief');
    const act = createPendingAction(ledgers.teamDb, {
      actionKind: 'failover_role',
      roomId: 'main',
      roleId: 'chief',
      expectedEpoch: roleRow.epoch,
      payload: {
        fromBackend: 'codex-high',
        fromLabel: 'Codex',
        targetBackend: 'agy-neon',
        targetLabel: 'Neon',
        originalPrompt: '',
        hasUserText: true,
        originalDocAttachments: [{ id: 'deadbeef1234.txt', kind: 'doc', name: 'missing.txt', ext: '.txt' }],
        roleName: '协调员'
      }
    });
    const beforeCalls = runnerCalls;
    const replayRes = await orch.resolveAction(act.action_id, 'approve');
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.replay?.ok, false);
    assert.equal(replayRes.replay?.reason, 'attachments_unavailable_for_turn');
    assert.equal(runnerCalls, beforeCalls, 'Model runner must not be invoked when pure-doc attachment is missing');

    // 5. Deferred media failure refreshes message snapshot
    const artMsg = appendMessage(ledgers.teamDb, {
      roomId: 'main',
      senderKind: 'system',
      senderName: 'PC 推送',
      content: '视频文件',
      meta: {
        deferredGameActive: true,
        artifacts: [{ artifactId: 'abcdef123456', posterStatus: 'deferred_game_active' }]
      }
    });
    const artifactSha = 'a'.repeat(64);
    ledgers.teamDb.prepare(`
      INSERT INTO artifacts (
        artifact_id, room_id, message_seq, kind, stored_name, original_name,
        ext, mime_type, byte_size, sha256, source_sha256, poster_status, created_at
      ) VALUES ('abcdef123456', 'main', ?, 'video', 'abcdef123456.mp4', 'demo.mp4', '.mp4', 'video/mp4', 1024, ?, ?, 'deferred_game_active', ?)
    `).run(artMsg.seq, artifactSha, artifactSha, new Date().toISOString());

    const deferredRes = await orch.processDeferredArtifacts({
      wowProbeFn: async () => ({ running: false, matched: [], unknown: false })
    });
    assert.equal(deferredRes.ok, true);
    assert.equal(deferredRes.processed, 1);
    const refreshedMsg = ledgers.teamDb.prepare('SELECT meta_json FROM messages WHERE seq = ?').get(artMsg.seq);
    const refreshedMeta = JSON.parse(refreshedMsg.meta_json);
    assert.equal(refreshedMeta.artifacts[0].posterStatus, 'failed');
    assert.equal(refreshedMeta.deferredGameActive, undefined);

    // 6. Guest pure-image prompt notice must not suggest owner-only Codex/@chief
    const guestRoomId = 'guest_reg_test';
    const guestSandboxDir = join(dataDir, 'guest-sandboxes', guestRoomId);
    mkdirSync(guestSandboxDir, { recursive: true });
    ledgers.teamDb.prepare(`
      INSERT INTO rooms (
        room_id, title, short_title, project_key, description, default_role, reply_mode,
        member_roles_json, status, room_kind, is_guest, sandbox_cwd, updated_at
      ) VALUES (?, '访客测试群', '访客', 'guest', 'test', 'builder', 'chief_only', '["builder"]', 'active', 'guest_sandbox', 1, ?, ?)
    `).run(guestRoomId, guestSandboxDir, new Date().toISOString());
    const uploadsDir = join(dataDir, 'uploads');
    mkdirSync(uploadsDir, { recursive: true });
    const imgId = '1111222233334444.png';
    const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
    writeFileSync(join(uploadsDir, imgId), tinyPng);
    ledgers.teamDb.prepare(`
      INSERT INTO uploads (upload_id, room_id, stored_name, original_name, mime_type, byte_size, sha256, created_at)
      VALUES (?, ?, ?, 'sample.png', 'image/png', ?, ?, ?)
    `).run(imgId, guestRoomId, imgId, tinyPng.length, createHash('sha256').update(tinyPng).digest('hex'), new Date().toISOString());

    const beforeGuestCalls = runnerCalls;
    const guestTurn = await orch.handleUserMessage(guestRoomId, '', {
      attachments: [{ id: imgId, url: `/api/uploads/${imgId}`, mime: 'image/png', name: 'sample.png', size: tinyPng.length }],
      skipGuestQuotaCheck: true
    });
    assert.ok(guestTurn.imageNoticeMsg);
    assert.match(guestTurn.imageNoticeMsg.content, /访客无工具沙箱/);
    assert.equal(guestTurn.imageNoticeMsg.content.includes('Codex'), false);
    assert.doesNotMatch(guestTurn.imageNoticeMsg.content, /@chief/i);
    assert.equal(runnerCalls, beforeGuestCalls, 'An image-only guest turn must not invoke the model runner');
  } finally {
    ledgers.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('debate image dispatch uses the actual reviewer backend, not its configured vision flag or preliminary assignment', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'my-ai-team-debate-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const image = join(dir, 'pixel.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  writeFileSync(image, png);

  // Exercise the private dispatch branch at the resolved-attachment boundary and the
  // turn gate after backend selection. Neither the preliminary role nor the runner
  // decides whether the selected backend gets an image.
  const source = readFileSync(new URL('../lib/orchestrator.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const section = (from, until) => {
    const start = source.indexOf(from);
    const end = source.indexOf(until, start);
    assert.ok(start >= 0 && end > start, `Missing orchestrator section: ${from}`);
    return source.slice(start, end);
  };
  const dispatch = `(async () => {
    ${section('  function backendSupportsImages(', '  function normalizeReplyMode(')}
    ${section('  function hasSubstantiveText(', '\n  }')}
    }
    const roomId = roomRow.room_id, isGuestRoom = false, hasImages = imagePaths.length > 0;
    const substantiveText = hasSubstantiveText(text) || docPayloads.length > 0;
    const roleSupportsImages = id => backendSupportsImages(active[id]);
    const buildUnsupportedImagesNotice = ids => ids.filter(id => !roleSupportsImages(id)).join(', ');
    async function invokeRoleTurn({ roleId, imagePaths, userText, hasSubstantiveUserText, docPayloads }) {
      const roleCfg = { displayName: roleId };
      const backend = roleId === 'proposer' ? active.proposer : selected;
      ${section('    const turnSupportsImages = !isGuestRoom', '    // Check if the active backend')}
      return runner(roleId, backend, effectiveImagePaths, userText, docPayloads);
    }
    const turns = [], userMsg = { content: text };
    let imageNoticeMsg = null;
    ${section("      if (routing.mode === 'debate') {\n        // Bounded 2-round debate", '      // Direct @mentions, all_members, rollcall')}
  })()`;

  const vision = { executor: 'codex', supportsImages: true, family: 'proposal-family' };
  const agy = { executor: 'agy', supportsImages: true, label: 'AGY', family: 'review-family' };
  const grok = { ...agy, executor: 'grok', label: 'Grok' };
  const codex = { ...agy, executor: 'codex', label: 'Codex' };
  const cases = [
    [agy, '@all', [], null],
    [grok, '@all', [], null],
    [{ ...codex, supportsImages: false }, '@all', [], null],
    [agy, '@all explain', [], []],
    [grok, '@all', [{ text: 'synthetic document' }], []],
    [codex, '@all', [], [image]]
  ];
  for (const [i, [selected, text, docs, reviewImages]] of cases.entries()) {
    const roomRow = { room_id: `synthetic-debate-${i}`, status: 'active' };
    const notices = [], calls = [];
    const result = await runInNewContext(dispatch, {
      roomRow, selected, text, docPayloads: docs, safeMetaDocs: docs,
      imagePaths: [image], safeMetaAttachments: [{ name: 'pixel.png' }],
      active: { proposer: vision, preliminary: agy, reviewer: agy },
      routing: { mode: 'debate' }, teamConfig: { roles: [], sameFamilyNotFinalReview: true },
      getRoomRow: () => roomRow, scrubSecrets: value => value,
      selectDebatePair: (room, opts) => {
        if (!opts) return { proposerId: 'proposer', reviewerId: 'preliminary' };
        assert.equal(opts.fixedProposerId, 'proposer');
        assert.equal(opts.excludeProposerFamily, vision.family);
        return { reviewerId: 'reviewer' };
      },
      postMessage: msg => { notices.push(msg); return msg; },
      runner: (id, backend, paths, userText, payloads) => {
        for (const path of paths) assert.deepEqual(readFileSync(path), png);
        calls.push([id, [...paths], userText, payloads]);
        return { ok: true, family: backend.family };
      }
    });
    const expected = [['proposer', [image], text, docs]];
    if (reviewImages !== null) expected.push(['reviewer', reviewImages, text, docs]);
    assert.deepEqual(calls, expected, roomRow.room_id);
    assert.equal(notices.length, reviewImages?.length ? 0 : 1);
    if (notices.length) assert.match(notices[0].content, /reviewer.*不支持识图/);
    if (reviewImages === null) {
      assert.equal(result.turns.at(-1).reason, 'images_not_supported_for_turn');
      assert.equal(result.imageNoticeMsg, notices[0]);
    }
  }
});

test('lib/obligation-runner.mjs uses neutral UTC sleep cron, keeps --dry-run read-only, and evaluates legacy event_driven obligation cleanly', async () => {
  const sleepDef = DEFAULT_ZERO_TOKEN_OBLIGATIONS.find(o => o.obligationId === 'ob-sleep-consolidation');
  assert.equal(sleepDef?.cadenceCron, '15 3 * * *');

  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-ob-'));
  const ledgers = openLedgers(join(workDir, 'data'), loadBaseTeamConfig());
  try {
    // 1. Dry-run on empty obligations table MUST NOT seed or mutate rows
    const dryRes = await runDueZeroTokenObligations({
      teamDb: ledgers.teamDb,
      knowledgeDb: ledgers.knowledgeDb,
      teamConfig: loadBaseTeamConfig(),
      dataDir: join(workDir, 'data'),
      dryRun: true
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(ledgers.teamDb.prepare('SELECT COUNT(*) AS n FROM obligations').get().n, 0);

    // 2. Legacy ob-daily-followup-manual without triggerMode: previewed in dryRun AND silent when 0 new events
    const pastIso = '2026-01-01T00:00:00.000Z';
    ledgers.teamDb.prepare(`
      INSERT INTO obligations (
        obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
      ) VALUES ('ob-daily-followup-manual', 'Legacy Followup', '0 9 * * *', 'model_gated', '{"kind":"maintenance_job"}', 'active', ?, ?)
    `).run(pastIso, pastIso);

    const dryWithMaint = await runDueZeroTokenObligations({
      teamDb: ledgers.teamDb,
      knowledgeDb: ledgers.knowledgeDb,
      teamConfig: loadBaseTeamConfig(),
      dataDir: join(workDir, 'data'),
      dryRun: true,
      now: new Date('2026-01-02T10:00:00.000Z')
    });
    assert.equal(dryWithMaint.dueMaintenance.length, 1);
    assert.equal(dryWithMaint.dueMaintenance[0].obligation_id, 'ob-daily-followup-manual');
    assert.deepEqual(dryWithMaint.actionableMaintenance, []);
    assert.deepEqual(dryWithMaint.executed, []);

    const runRes = await runDueZeroTokenObligations({
      teamDb: ledgers.teamDb,
      knowledgeDb: ledgers.knowledgeDb,
      teamConfig: loadBaseTeamConfig(),
      dataDir: join(workDir, 'data'),
      seedDefaults: false,
      now: new Date('2026-01-02T10:00:00.000Z')
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.maintenanceJobs.length, 0, 'Legacy obligation without triggerMode must stay silent on 0 events');
    assert.equal(runRes.silentChecks.length, 1);
    assert.equal(runRes.silentChecks[0].triggerMode, 'event_driven');
  } finally {
    ledgers.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('lib/supervisor.mjs captures staged-only deletions in quarantine patch, enforces run identity on verdicts, and isolates dispatch errors', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'my-ai-team-reg-sup-'));
  try {
    // 1. Staged-only git rm deletion captured in quarantine patch
    const repoDir = join(workDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const git = (args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' });
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    writeFileSync(join(repoDir, 'keep.txt'), 'keep\n', 'utf8');
    writeFileSync(join(repoDir, 'remove-me.txt'), 'to be deleted\n', 'utf8');
    git(['add', 'keep.txt', 'remove-me.txt']);
    git(['commit', '-m', 'init']);
    git(['rm', 'remove-me.txt']);

    const patchPath = join(workDir, 'staged-del.patch');
    const diffRes = captureQuarantineDiff({
      worktreePath: repoDir,
      repoRoot: repoDir,
      outPatchPath: patchPath
    });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.empty, false, 'Staged-only deletion must produce non-empty quarantine patch');
    const patchText = readFileSync(patchPath, 'utf8');
    assert.match(patchText, /remove-me\.txt/);

    // 2. submitRunVerdict binds runId to taskId & role; tickObligations isolates dispatchFn errors
    const ledgers = openLedgers(join(workDir, 'data'), loadBaseTeamConfig());
    try {
      const sup = createSupervisor({ teamDb: ledgers.teamDb, teamConfig: loadBaseTeamConfig() });
      const t1 = sup.createTask({ projectKey: 'p1', roomId: 'main', title: 'Task 1' });
      const t2 = sup.createTask({ projectKey: 'p1', roomId: 'main', title: 'Task 2' });
      const run1 = sup.startRun({ taskId: t1.task_id, role: 'writer', memberId: 'agy-neon' });

      const mismatch = sup.submitRunVerdict({
        runId: run1.run_id,
        taskId: t2.task_id,
        role: 'writer',
        epoch: run1.epoch,
        l1State: 'done',
        l2Status: 'pass'
      });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.reason, 'RUN_IDENTITY_MISMATCH');

      const roleMismatch = sup.submitRunVerdict({
        runId: run1.run_id,
        taskId: t1.task_id,
        role: 'reviewer',
        epoch: run1.epoch,
        l1State: 'done',
        l2Status: 'pass'
      });
      assert.equal(roleMismatch.ok, false);
      assert.equal(roleMismatch.reason, 'RUN_IDENTITY_MISMATCH');

      const past = '2026-01-01T00:00:00.000Z';
      ledgers.teamDb.prepare(`
        INSERT INTO obligations (obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, next_run_at)
        VALUES ('ob-err-1', 'First', '0 * * * *', 'node_zero_token', '{}', 'active', ?),
               ('ob-err-2', 'Second', '0 * * * *', 'node_zero_token', '{}', 'active', ?)
      `).run(past, past);
      const seen = [];
      const tickRes = sup.tickObligations({
        now: new Date('2026-01-02T00:00:00.000Z'),
        dispatchFn: (ob) => {
          seen.push(ob.obligation_id);
          if (ob.obligation_id === 'ob-err-1') throw new Error('synthetic dispatch failure');
        }
      });
      assert.equal(tickRes.ok, false);
      assert.deepEqual(seen, ['ob-err-1', 'ob-err-2']);
      assert.equal(tickRes.dispatchErrors.length, 1);
    } finally {
      ledgers.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('lib/media-artifacts.mjs, lib/doc-extract.mjs, scripts/send-file.mjs, lib/auto-memory.mjs, and lib/desktop-console.mjs regressions', async () => {
  // 1. Surrogate-pair truncation boundary (119 ASCII + emoji) never throws URIError
  const trickyName = `${'a'.repeat(119)}\u{1F680}.txt`;
  const artName = sanitizeArtifactDisplayName(trickyName, '.txt');
  assert.ok(artName.endsWith('.txt'));
  const cd = formatContentDispositionAttachment(trickyName);
  assert.match(cd, /^attachment; filename="/);
  const docName = sanitizeDocDisplayName(trickyName, '.txt');
  assert.doesNotThrow(() => encodeURIComponent(docName));

  // 2. Audio ffprobe format whitelist includes WAV/MP3/FLAC/OGG/AAC while video poster stays video-only
  const probeArgs = buildFfprobeArgs('sample.wav');
  const probeFmt = probeArgs[probeArgs.indexOf('-format_whitelist') + 1];
  for (const fmt of ['mp3', 'wav', 'flac', 'ogg', 'aac']) {
    assert.ok(probeFmt.split(',').includes(fmt), `ffprobe format whitelist missing ${fmt}`);
  }
  const posterArgs = buildFfmpegPosterArgs('sample.mp4', 'out.jpg');
  const posterFmt = posterArgs[posterArgs.indexOf('-format_whitelist') + 1];
  assert.equal(posterFmt.split(',').includes('wav'), false);

  // 3. send-file.mjs respects MY_AI_TEAM_DROPBOX_DIR and cleans up copied dropbox file when publish fails
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'my-ai-team-reg-send-')));
  try {
    const srcFile = join(workDir, 'clip.txt');
    const customDropbox = join(workDir, 'custom-dropbox');
    const tokenFile = join(workDir, 'session.token');
    writeFileSync(srcFile, 'hello dropbox', 'utf8');
    writeFileSync(tokenFile, 'demo-loopback-token-0123456789abcdef', 'utf8');

    let attemptedPath = null;
    const cliRes = await runSendFileCli(
      ['--file', srcFile, '--copy-to-dropbox', '--token-file', tokenFile],
      {
        env: { ...process.env, MY_AI_TEAM_DROPBOX_DIR: customDropbox },
        fetchImpl: async (_url, init) => {
          const parsed = JSON.parse(init.body);
          attemptedPath = parsed.filePath;
          return {
            ok: false,
            status: 500,
            json: async () => ({ ok: false, error: 'synthetic publish error' })
          };
        },
        stdout: { write() {} },
        stderr: { write() {} }
      }
    );
    assert.equal(cliRes.ok, false);
    assert.ok(attemptedPath && attemptedPath.startsWith(customDropbox), 'Must honor MY_AI_TEAM_DROPBOX_DIR');
    assert.equal(existsSync(attemptedPath), false, 'Failed publish must clean up newly copied dropbox file');

    // 4. Auto-memory remember-only mode skips scanning ordinary chat when pendingEpisodes is empty
    const ledgers = openLedgers(join(workDir, 'am-data'), loadBaseTeamConfig());
    try {
      const prior = appendMessage(ledgers.teamDb, {
        roomId: 'main', senderKind: 'human', senderName: '我', content: 'Previously processed chat'
      });
      ledgers.knowledgeDb.prepare('INSERT OR REPLACE INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run('auto_memory_last_seq', String(prior.seq), new Date().toISOString());
      appendMessage(ledgers.teamDb, {
        roomId: 'main',
        senderKind: 'human',
        senderName: '我',
        content: '普通聊天内容，不应被扫描或外发'
      });
      const amRes = await runAutoMemoryConsolidation({
        teamDb: ledgers.teamDb,
        knowledgeDb: ledgers.knowledgeDb,
        teamConfig: loadBaseTeamConfig(),
        dataDir: join(workDir, 'am-data'),
        runner: async () => { throw new Error('Must not call runner in remember-only mode'); }
      });
      assert.equal(amRes.ok, true);
      assert.equal(amRes.skipped, true);
      assert.equal(amRes.lastSeq, prior.seq);
      assert.equal(amRes.messagesScanned, 0);
      assert.equal(amRes.reason, 'remember_only_no_pending_episodes');
    } finally {
      ledgers.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // 5. Optional mail receiver reports not_configured when MY_AI_TEAM_MAIL_TASK is unset
  const prevMailTask = process.env.MY_AI_TEAM_MAIL_TASK;
  try {
    delete process.env.MY_AI_TEAM_MAIL_TASK;
    const gr = await probeGmailReceiver({ skipLivePc: false, platform: 'win32' });
    assert.equal(gr.configured, false);
    assert.equal(gr.status, 'not_configured');
    assert.equal(gr.available, false);
  } finally {
    if (prevMailTask === undefined) delete process.env.MY_AI_TEAM_MAIL_TASK;
    else process.env.MY_AI_TEAM_MAIL_TASK = prevMailTask;
  }
});

test('path-based serving returns a HEAD range for the project LICENSE', async () => {
  const filePath = relative(process.cwd(), join(ROOT, 'LICENSE'));
  let head;
  await serveFdWithRange({ method: 'HEAD', headers: { range: 'bytes=0-0' } }, {
    writeHead(status, headers) { head = { status, headers }; },
    end() {}
  }, { filePath });
  assert.equal(head.status, 206);
  assert.equal(head.headers['Content-Length'], '1');
});

test('ordinary file survives CLI copy, ingestion and validated attachment open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-identity-'));
  try {
    const src = join(dir, 'clip.txt');
    const dropboxDir = join(dir, 'dropbox');
    const artifactsDir = join(dir, 'artifacts');
    const tokenFile = join(dir, 'session.token');
    const text = 'hello dropbox';
    writeFileSync(src, text);
    writeFileSync(tokenFile, 'demo-loopback-token-0123456789abcdef');
    let filePath;
    const cli = await runSendFileCli(['--file', src, '--copy-to-dropbox', '--dropbox-dir', dropboxDir, '--token-file', tokenFile], {
      env: {}, stdout: { write() {} }, stderr: { write() {} },
      fetchImpl: async (_url, init) => {
        filePath = JSON.parse(init.body).filePath;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
    });
    assert.equal(cli.ok, true, cli.error);
    assert.equal(readFileSync(filePath, 'utf8'), text);
    const ingest = { filePath, dropboxDir, artifactsDir };
    await assert.rejects(copyDropboxFileViaFd({ ...ingest, maxBytes: 1 }), { code: 'FILE_TOO_LARGE' });
    const { storedName } = await copyDropboxFileViaFd(ingest);
    assert.equal(await openContainedArtifactFile(artifactsDir, storedName, { maxBytes: 1 }), null);
    const opened = await openContainedArtifactFile(artifactsDir, storedName);
    assert.ok(opened);
    try {
      assert.equal(await opened.fh.readFile('utf8'), text);
      const st = opened.stat;
      const changed = fields => Object.assign(Object.create(st), fields);
      const matches = (pathStat, fdStat, platform = 'win32') =>
        matchesValidatedFileIdentity(opened.fileReal, pathStat, fdStat, platform);
      const missingDev = changed({ dev: 0n });
      const otherDev = changed({ dev: st.dev + 1n });
      assert.equal(await matches(missingDev, st), true);
      assert.equal(await matches(missingDev, st, 'linux'), false);
      assert.equal(await matches(otherDev, st), false);
      assert.equal(await matches(missingDev, otherDev), false);
      assert.equal(await matches(missingDev, missingDev), false);
      const unknownInode = changed({ ino: 0n });
      assert.equal(await matches(unknownInode, unknownInode), false);
      assert.equal(await matches(changed({ ino: 2n ** 53n }), changed({ ino: 2n ** 53n + 1n })), false);
      assert.equal(await matches(missingDev, changed({ nlink: 2n })), false);
      assert.equal(await matches(missingDev, changed({ size: st.size + 1n })), false);
      assert.equal(await matches(missingDev, changed({ mtimeNs: st.mtimeNs + 1n })), false);
    } finally {
      await opened.fh.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function insertTickFixture(db, id, spec = {}) {
  db.prepare(`INSERT INTO obligations (obligation_id, title, cadence_cron, exec_kind, command_spec_json)
    VALUES (?, 'fixture', '* * * * *', 'node_zero_token', ?)`).run(id, JSON.stringify(spec));
}

const fixtureTickTime = '2026-01-01T10:00:00.000Z';

test('tick excludes a second connection while awaiting a callback and settles only successes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-tick-lock-'));
  const dbPath = join(dir, 'fixture.sqlite');
  const a = createSupervisor({ dbPath });
  const b = createSupervisor({ dbPath });
  try {
    for (const id of ['a', 'b', 'c']) insertTickFixture(a.db, id);
    const opts = { now: fixtureTickTime, allowedExecKinds: ['node_zero_token'], deferTailOnFailure: true };
    assert.deepEqual(a.tickObligations(opts).dispatched, []);
    let reject;
    const calls = [];
    const first = a.tickObligations({ ...opts, dispatchFn: ob => {
      calls.push(ob.obligation_id);
      if (ob.obligation_id === 'a') return { ok: true };
      return new Promise((_, no) => { reject = no; });
    } });
    let otherCalls = 0;
    const other = b.tickObligations({ ...opts, dispatchFn: () => { otherCalls++; return false; } });
    assert.equal(otherCalls, 1);
    assert.deepEqual(other.dispatched, []);
    assert.deepEqual(other.unprocessed, [{ obligationId: 'b', reason: 'in_flight' }]);
    assert.deepEqual(other.dispatchErrors, [{ obligationId: 'c', outcome: 'failed', error: 'dispatch_failed' }]);
    reject(new Error('fixture rejection'));
    const result = await first;
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ['a', 'b']);
    assert.deepEqual(result.dispatched.map(r => r.obligation_id), ['a']);
    assert.deepEqual(result.dispatchErrors, [{ obligationId: 'b', outcome: 'failed', error: 'fixture rejection' }]);
    assert.deepEqual(result.unprocessed.map(r => r.obligationId), ['c']);
    for (const callback of [() => false, () => { throw new Error('sync'); }, async () => ({ ok: false })]) {
      const retry = await b.tickObligations({ ...opts, dispatchFn: callback });
      assert.equal(retry.ok, false);
      assert.deepEqual(retry.dispatched, []);
      assert.equal(retry.dispatchErrors[0].obligationId, 'b');
      assert.equal(retry.unprocessed[0].obligationId, 'c');
    }
    const done = await b.tickObligations({ ...opts, dispatchFn: async () => ({ ok: true }) });
    assert.deepEqual(done.dispatched.map(r => r.obligation_id), ['b', 'c']);
    assert.deepEqual(a.tickObligations(opts).dispatched, []);
    assert.equal(a.db.prepare('SELECT count(*) AS n FROM obligations WHERE next_run_at > ?').get(fixtureTickTime).n, 3);
  } finally {
    b.close(); a.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('tick retries a foreign claim only on known death or a distinct PID start', () => {
  const start = Date.parse(fixtureTickTime);
  for (const [alive, recorded, observed, retry] of [
    [false, start, null, true],
    [true, start, start + 60000, true],
    [true, start, start, false],
    [true, start, start + 900, process.platform === 'win32'],
    [null, start, start + 60000, false],
    [true, null, start, false],
    [true, start, null, false]
  ]) {
    const s = createSupervisor({ probePidAlive: () => alive, readPidStartMs: pid => pid === process.pid ? start : observed });
    try {
      insertTickFixture(s.db, 'a');
      s.db.prepare(`INSERT INTO events (ts, actor, event_type, payload_json)
        VALUES (?, 'obligation-tick', 'obligation_claim', ?)`).run(fixtureTickTime, JSON.stringify({
        obligationId: 'a', id: 'fixture-claim', instance: 'foreign', pid: process.pid + 1, start: recorded
      }));
      let calls = 0;
      const result = s.tickObligations({ now: fixtureTickTime, dispatchFn: () => { calls++; } });
      assert.equal(calls, retry ? 1 : 0);
      if (retry) {
        assert.deepEqual(result.dispatched.map(ob => ob.obligation_id), ['a']);
        const last = s.db.prepare(`SELECT payload_json FROM events WHERE event_type = 'obligation_claim' ORDER BY seq DESC LIMIT 1`).get();
        assert.equal(JSON.parse(last.payload_json).start, start);
      } else assert.deepEqual(result.unprocessed, [{ obligationId: 'a', reason: 'in_flight' }]);
    } finally { s.close(); }
  }
});

test('a schedule conflict after dispatch holds the group across reopen without blocking other work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-tick-settle-'));
  const dbPath = join(dir, 'fixture.sqlite');
  const before = '2026-01-01T07:00:00.000Z';
  const changedLast = '2026-01-01T08:00:00.000Z';
  const changedNext = '2026-01-01T09:00:00.000Z';
  const blocked = ['a', 'b'].map(obligationId => ({ obligationId, reason: 'unresolved' }));
  const errors = ['a', 'b'].map(obligationId => ({ obligationId, outcome: 'unresolved', error: 'Obligation schedule changed during dispatch' }));
  try {
    const s = createSupervisor({ dbPath, readPidStartMs: () => Date.parse(fixtureTickTime) });
    try {
      for (const id of ['a', 'b']) insertTickFixture(s.db, id);
      s.db.prepare('UPDATE obligations SET last_run_at = NULL, next_run_at = ?').run(before);
      const calls = [];
      const force = () => s.tickObligations({ now: fixtureTickTime, dispatchForcedOnce: true,
        forcedObligations: s.db.prepare('SELECT * FROM obligations ORDER BY obligation_id').all(),
        dispatchFn: ob => {
          calls.push(ob.obligation_id);
          s.db.prepare("UPDATE obligations SET last_run_at = ?, next_run_at = ? WHERE obligation_id = 'b'").run(changedLast, changedNext);
          return { ok: true };
        } });
      const first = force();
      assert.equal(first.ok, false);
      assert.deepEqual(first.dispatched, []);
      assert.deepEqual(first.dispatchErrors, errors);
      assert.deepEqual(force().unprocessed, blocked);
      assert.deepEqual(calls, ['a']);
      insertTickFixture(s.db, 'c');
      s.db.prepare("UPDATE obligations SET next_run_at = ? WHERE obligation_id = 'c'").run(fixtureTickTime);
    } finally { s.close(); }

    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createSupervisor } from ${JSON.stringify(new URL('../lib/supervisor.mjs', import.meta.url).href)};
      const now = process.argv[2];
      const s = createSupervisor({ dbPath: process.argv[1], readPidStartMs: () => Date.parse(now) });
      const schedules = s.db.prepare("SELECT obligation_id, last_run_at, next_run_at FROM obligations WHERE obligation_id IN ('a', 'b') ORDER BY obligation_id").all();
      const results = s.db.prepare("SELECT payload_json FROM events WHERE actor = 'obligation-tick' AND event_type = 'obligation_result' ORDER BY seq").all().map(r => JSON.parse(r.payload_json));
      const calls = [];
      const retry = s.tickObligations({ now, dispatchFn: ob => { calls.push(ob.obligation_id); } });
      s.close();
      console.log(JSON.stringify({ schedules, results, calls, retry }));
    `, dbPath, fixtureTickTime], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const { schedules, results, calls, retry } = JSON.parse(child.stdout);
    assert.deepEqual(schedules.map(r => [r.obligation_id, r.last_run_at, r.next_run_at]), [['a', null, before], ['b', changedLast, changedNext]]);
    assert.deepEqual(results.map(({ obligationId, outcome, error }) => ({ obligationId, outcome, error })), errors);
    assert.deepEqual(retry.unprocessed, blocked);
    assert.deepEqual(calls, ['c']);
    assert.deepEqual(retry.dispatched.map(r => r.obligation_id), ['c']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reopen after interrupted dispatch retries the abandoned claim and tail, not the settled prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-tick-exit-'));
  const dbPath = join(dir, 'fixture.sqlite');
  let s = createSupervisor({ dbPath });
  try {
    for (const id of ['a', 'b', 'c']) insertTickFixture(s.db, id);
    s.close();
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createSupervisor } from ${JSON.stringify(new URL('../lib/supervisor.mjs', import.meta.url).href)};
      const s = createSupervisor({ dbPath: process.argv[1] });
      await s.tickObligations({ now: process.argv[2], dispatchFn: async ob => {
        if (ob.obligation_id === 'b') process.exit(23);
        return { ok: true };
      } });
    `, dbPath, fixtureTickTime], { encoding: 'utf8' });
    assert.equal(child.status, 23, child.stderr);
    s = createSupervisor({ dbPath });
    const calls = [];
    const recovered = s.tickObligations({ now: fixtureTickTime, dispatchFn: ob => { calls.push(ob.obligation_id); } });
    assert.deepEqual(calls, ['b', 'c']);
    assert.deepEqual(recovered.dispatched.map(r => r.obligation_id), calls);
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('forced and scheduled dispatch share ownership without rescheduling a forced item', async () => {
  const readPidStartMs = () => Date.parse(fixtureTickTime);
  const s = createSupervisor({ readPidStartMs });
  const knowledgeDb = new DatabaseSync(':memory:');
  const routineId = 'quota-health-check';
  const teamConfig = loadBaseTeamConfig();
  const force = (runRoutine, extra = {}) => runDueZeroTokenObligations({ teamDb: s.db, knowledgeDb, teamConfig,
    dataDir: 'fixture-only', seedDefaults: false, now: fixtureTickTime, forceRoutineId: routineId,
    orchestrator: { runRoutine }, readPidStartMs, ...extra });
  const tick = dispatchFn => s.tickObligations({ now: fixtureTickTime, dispatchFn });
  const schedule = () => s.db.prepare("SELECT last_run_at, next_run_at FROM obligations WHERE obligation_id = 'a'").get();
  const events = () => s.db.prepare("SELECT count(*) AS n FROM events WHERE actor = 'obligation-tick'").get().n;
  let calls = 0;
  const succeed = () => { calls++; return { ok: true }; };
  try {
    insertTickFixture(s.db, 'a', { kind: 'routine', routineId });
    const before = schedule();
    const missing = tick();
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.dispatched, []);
    assert.deepEqual(missing.unprocessed, [{ obligationId: 'a', reason: 'no_dispatch_fn' }]);
    assert.equal(events(), 0);

    let settle;
    const pending = tick(() => new Promise(resolve => { settle = resolve; }));
    const blocked = await force(succeed);
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.executed, []);
    assert.deepEqual(blocked.unprocessed, [{ obligationId: 'a', reason: 'in_flight' }]);
    assert.equal(calls, 0);
    settle(false);
    assert.equal((await pending).ok, false);

    let overlapping;
    const failed = await force(() => { overlapping = tick(succeed); return { ok: false, error: 'fixture failure' }; });
    assert.deepEqual(overlapping.unprocessed, [{ obligationId: 'a', reason: 'in_flight' }]);
    assert.equal(calls, 0);
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.dispatchErrors, [{ obligationId: 'a', outcome: 'failed', error: 'fixture failure' }]);
    assert.deepEqual(schedule(), before);

    const future = '2099-01-01T00:00:00.000Z';
    s.db.prepare("UPDATE obligations SET next_run_at = ? WHERE obligation_id = 'a'").run(future);
    const count = events();
    assert.equal((await force(succeed, { dryRun: true })).wouldRun, routineId);
    assert.equal(events(), count);
    assert.deepEqual({ ...schedule() }, { ...before, next_run_at: future });
    const done = await force(succeed);
    assert.equal(done.ok, true);
    assert.equal(calls, 1);
    assert.equal(events(), count + 2);
    assert.deepEqual({ ...schedule() }, { last_run_at: fixtureTickTime, next_run_at: future });
    s.db.exec("UPDATE obligations SET status = 'paused_by_user' WHERE obligation_id = 'a'");
    assert.equal((await force(succeed)).skippedPaused, true);
    assert.equal(calls, 1);
    assert.equal(events(), count + 2);
  } finally { knowledgeDb.close(); s.close(); }
});

test('force claims all matching schedules before one call and settles each claim', async () => {
  const readPidStartMs = () => Date.parse(fixtureTickTime);
  const s = createSupervisor({ readPidStartMs });
  const knowledgeDb = new DatabaseSync(':memory:');
  const teamConfig = loadBaseTeamConfig();
  const routineId = 'quota-health-check';
  const spec = { kind: 'routine', routineId };
  const force = runRoutine => runDueZeroTokenObligations({ teamDb: s.db, knowledgeDb, teamConfig,
    dataDir: 'fixture-only', seedDefaults: false, now: fixtureTickTime, forceRoutineId: routineId,
    orchestrator: { runRoutine }, readPidStartMs });
  const schedules = () => s.db.prepare('SELECT obligation_id, last_run_at, next_run_at FROM obligations ORDER BY obligation_id').all().map(r => ({ ...r }));
  const history = () => s.db.prepare("SELECT event_type, payload_json FROM events WHERE actor = 'obligation-tick' ORDER BY seq").all()
    .map(r => ({ type: r.event_type, ...JSON.parse(r.payload_json) }));
  let calls = 0;
  try {
    insertTickFixture(s.db, 'b', spec);
    s.db.prepare("UPDATE obligations SET next_run_at = ? WHERE obligation_id = 'b'").run(fixtureTickTime);
    let release;
    const pending = s.tickObligations({ now: fixtureTickTime, dispatchFn: () => new Promise(resolve => { release = resolve; }) });
    let before;
    try {
      insertTickFixture(s.db, 'a', spec);
      s.db.exec("UPDATE obligations SET next_run_at = '2026-01-01T09:00:00.000Z' WHERE obligation_id = 'a'");
      before = schedules();
      const blocked = await force(() => { calls++; return { ok: true }; });
      assert.equal(blocked.ok, false);
      assert.deepEqual(blocked.executed, []);
      assert.deepEqual(blocked.unprocessed, [{ obligationId: 'a', reason: 'group_conflict' }, { obligationId: 'b', reason: 'in_flight' }]);
      assert.equal(calls, 0);
      assert.deepEqual(history().map(e => [e.type, e.obligationId]), [['obligation_claim', 'b']]);
      assert.deepEqual(schedules(), before);
    } finally { release(false); await pending; }

    for (const ok of [false, true]) {
      const offset = history().length;
      let atCall;
      const result = await force(id => {
        calls++;
        assert.equal(id, routineId);
        atCall = history().slice(offset);
        return ok ? { ok } : { ok, error: 'fixture failure' };
      });
      assert.equal(calls, ok ? 2 : 1);
      assert.equal(result.ok, ok);
      assert.equal(result.executed.length, 1);
      assert.deepEqual(result.executed[0].obligationIds, ['a', 'b']);
      assert.deepEqual(atCall.map(e => [e.type, e.obligationId]), [['obligation_claim', 'a'], ['obligation_claim', 'b']]);
      const outcome = ok ? 'completed' : 'failed';
      assert.deepEqual(history().slice(offset + 2).map(e => [e.type, e.obligationId, e.id, e.outcome, e.error]),
        atCall.map(e => ['obligation_result', e.obligationId, e.id, outcome, ok ? null : 'fixture failure']));
      assert.deepEqual(schedules(), ok ? before.map(r => ({ ...r, last_run_at: fixtureTickTime })) : before);
    }
  } finally { knowledgeDb.close(); s.close(); }
});

test('real runner distinguishes unsupported, completed, failed and untouched zero-token work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-run-fixture-'));
  const teamConfig = loadBaseTeamConfig();
  const ledgers = openLedgers(dir, teamConfig);
  try {
    const { teamDb, knowledgeDb } = ledgers;
    const orchestrator = createTeamOrchestrator({ teamDb, knowledgeDb, teamConfig, dataDir: dir });
    const opts = { teamDb, knowledgeDb, teamConfig, dataDir: dir, now: fixtureTickTime, seedDefaults: false,
      orchestrator: { ...orchestrator, runRoutine: async () => ({ ok: ++calls !== 2 }) } };
    let calls = 0;
    insertTickFixture(teamDb, 'a');
    insertTickFixture(teamDb, 'b', { kind: 'routine', routineId: 'fixture-unknown' });
    for (const id of ['c', 'd', 'e']) insertTickFixture(teamDb, id, { kind: 'routine', routineId: 'quota-health-check' });
    const r = await runDueZeroTokenObligations(opts);
    assert.equal(r.ok, false);
    assert.equal(calls, 2);
    assert.equal(r.claimedCount, 4);
    assert.deepEqual(r.skipped.map(i => i.reason), ['unsupported_command_spec', 'not_zero_token_routine']);
    assert.deepEqual(r.executed.map(i => [i.obligationId, i.ok]), [['c', true], ['d', false]]);
    assert.deepEqual(r.unprocessed.map(i => i.obligationId), ['e']);
    assert.deepEqual(teamDb.prepare('SELECT obligation_id FROM obligations WHERE next_run_at IS NULL ORDER BY obligation_id').all().map(i => i.obligation_id), ['a', 'b', 'd', 'e']);
  } finally { ledgers.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('mail consumption keys distinguish recorded conflict versions, not observation times', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE messages(seq, event_id, room_id, role_id, content, meta_json, created_at);
      CREATE TABLE pending_actions(action_id, action_kind, room_id, role_id, created_at, status, expires_at);
      CREATE TABLE routine_runs(run_id, routine_id, status, summary, started_at);
      CREATE TABLE events(seq INTEGER PRIMARY KEY, ts, event_type, payload_json);
      INSERT INTO messages VALUES(1, 'event', 'room', NULL, 'fixture', '{}', '2025');`);
    const meta = { channel: 'gmail_in', deliveryKey: 'key', originalVerificationStatus: 'hash_mismatch' };
    const poll = () => {
      db.prepare('UPDATE messages SET meta_json = ?').run(JSON.stringify(meta));
      return detectActionableMaintenanceEvents(db, { obligation_id: 'watch' }, { triggerMode: 'event_driven' }, { nowIso: fixtureTickTime });
    };
    const consume = (key, legacy = false) => db.prepare(`INSERT INTO events(ts, event_type, payload_json)
      VALUES (?, 'maintenance_source_consumed', ?)` ).run(fixtureTickTime, JSON.stringify({ obligationId: 'watch', ...(legacy ? { sourceKey: key } : { sourceKeys: [key] }) }));
    consume('inbound_mail:key:hash_mismatch', true);
    assert.deepEqual(poll(), []);
    meta.conflictEvidence = [{ kind: 'additional_conflicting_declaration', incomingSuppliedSha256: 'a'.repeat(64) }];
    const [first] = poll();
    assert.equal(first.conflictCount, 1);
    consume(first.sourceKey);
    meta.updatedAt = fixtureTickTime;
    meta.conflictEvidence[0].observedAt = fixtureTickTime;
    assert.deepEqual(poll(), []);
    meta.conflictEvidence.push({ ...meta.conflictEvidence[0], incomingSuppliedSha256: 'b'.repeat(64) });
    const [second] = poll();
    assert.notEqual(second.conflictVersion, first.conflictVersion);
    assert.equal(second.conflictCount, 2);
    consume(second.sourceKey);
    assert.deepEqual(poll(), []);
  } finally { db.close(); }
});

test('maintenance report and delivery fields disclose evidence status, not the locator or read error', () => {
  for (const [live, code, status] of [
    [true, null, '清单/证据文件在位'], [true, 'ENOENT', '证据文件未见'],
    [true, 'EACCES', '证据只读检查异常'], [false, null, '隔离数据目录未读取宿主机证据']
  ]) {
    let reads = 0;
    const report = buildMaintenanceJobReport({ obligation_id: 'fixture', title: 'fixture' },
      { evidencePath: 'private-locator-marker' }, [], { nowIso: fixtureTickTime, isLiveDefaultDataDir: live,
        readEvidence: () => {
          reads++;
          if (code) throw Object.assign(new Error('private-exception-marker'), { code });
          return Buffer.from('abc');
        } });
    assert.equal(reads, live ? 1 : 0);
    assert.ok(report.reportText.includes(status));
    assert.equal(report.inventoryOnly, true);
    assert.equal(report.recoveryVerified, false);
    assert.doesNotMatch(JSON.stringify(report), /private-locator-marker|private-exception-marker/);
    const manifest = report.evidenceBasis.find(e => e.kind === 'manifest_file_present');
    if (live && !code) assert.deepEqual(manifest, { kind: 'manifest_file_present', sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' });
    else assert.equal(manifest, undefined);
  }
});

test('live evidence directory gate uses filesystem identity, including case-only names', () => {
  const root = mkdtempSync(join(tmpdir(), 'ob-evidence-dir-'));
  try {
    const live = join(root, 'Data');
    const variant = join(root, 'data');
    mkdirSync(live);
    const aliasesLive = existsSync(variant);
    if (!aliasesLive) mkdirSync(variant);
    assert.equal(sameObligationDataDirectory(live, live), true);
    assert.equal(sameObligationDataDirectory(variant, live), aliasesLive);
    assert.equal(sameObligationDataDirectory(join(root, 'missing'), live), false);
    assert.equal(sameObligationDataDirectory(root, live), false);
    const fakeStat = (dev, secondDev = dev, secondIno = 7n) => {
      const stats = [{ dev, ino: 7n }, { dev: secondDev, ino: secondIno }];
      return () => ({ isDirectory: () => true, ...stats.shift() });
    };
    assert.equal(sameObligationDataDirectory(root, live, fakeStat(1n)), false);
    assert.equal(sameObligationDataDirectory(live, live, fakeStat(0n), 'linux'), false);
    assert.equal(sameObligationDataDirectory(live, live, fakeStat(0n), 'win32'), true);
    assert.equal(sameObligationDataDirectory(root, live, fakeStat(0n), 'win32'), false);
    assert.equal(sameObligationDataDirectory(live, live, fakeStat(0n, 0n, 8n), 'win32'), false);
    assert.equal(sameObligationDataDirectory(live, live, fakeStat(1n, 2n), 'win32'), false);
    assert.equal(sameObligationDataDirectory(live, live, fakeStat(0n, 1n), 'win32'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function previewObligationsCli(dataDir, ...flags) {
  return JSON.parse(execFileSync(process.execPath, [
    join(ROOT, 'lib', 'obligation-runner.mjs'), '--dry-run', '--data-dir', dataDir,
    '--config', join(ROOT, 'config', 'team.json'), '--now', '2025-01-01T00:00:00.000Z', ...flags
  ], { encoding: 'utf8' }));
}

test('obligation CLI preview leaves missing directories and ledgers missing, including seed-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-preview-missing-'));
  try {
    const missing = join(dir, 'missing');
    assert.deepEqual(previewObligationsCli(missing).allDue, []);
    const seed = previewObligationsCli(missing, '--seed-only', '--seed-historical');
    assert.equal(seed.dryRun, true);
    assert.equal(seed.seedOnly, true);
    assert.deepEqual(seed.seeded, []);
    assert.deepEqual(seed.seededHistorical, []);
    assert.equal(existsSync(missing), false);
    assert.deepEqual(previewObligationsCli(dir).allDue, []);
    assert.equal(existsSync(join(dir, 'team.sqlite')), false);
    assert.equal(existsSync(join(dir, 'knowledge.sqlite')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('obligation CLI preview reads due work from live WAL and checkpointed data without changing either', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-preview-existing-'));
  const path = join(dir, 'team.sqlite');
  let db;
  try {
    db = new DatabaseSync(path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE obligations (obligation_id TEXT PRIMARY KEY, title TEXT, cadence_cron TEXT,
        exec_kind TEXT, command_spec_json TEXT, status TEXT, last_run_at TEXT, next_run_at TEXT);
      CREATE TABLE events (seq INTEGER PRIMARY KEY, ts TEXT, event_type TEXT, payload_json TEXT);
    `);
    const insert = db.prepare("INSERT INTO obligations VALUES (?, 'test', '0 * * * *', ?, ?, 'active', NULL, ?)");
    const routine = JSON.stringify({ kind: 'routine', routineId: DEFAULT_ZERO_TOKEN_OBLIGATIONS[0].routineId });
    insert.run('tick', 'node_zero_token', routine, null);
    insert.run('later', 'node_zero_token', routine, '2030-01-01T00:00:00.000Z');
    insert.run('watch', 'model_gated', JSON.stringify({ kind: 'maintenance_job', triggerMode: 'event_driven' }), null);
    insert.run('ob-daily-followup-manual', 'model_gated', JSON.stringify({ kind: 'manual_review' }), null);
    insert.run('deadline', 'model_gated', JSON.stringify({ kind: 'maintenance_job' }), null);
    insert.run('paused', 'model_gated', JSON.stringify({ kind: 'maintenance_job', triggerMode: 'paused' }), null);
    const event = db.prepare("INSERT INTO events (ts, event_type, payload_json) VALUES ('2024-12-31', ?, ?)");
    event.run('maintenance_event', JSON.stringify({ summary: 'offline signal', sourceRef: 'test' }));
    event.run('maintenance_source_consumed', JSON.stringify({
      obligationId: 'ob-daily-followup-manual', sourceKeys: ['maintenance_event:ref:test']
    }));

    const check = result => {
      const ids = rows => rows.map(r => r.obligation_id).sort();
      assert.equal(result.dryRun, true);
      assert.deepEqual(ids(result.due), ['tick']);
      assert.deepEqual(ids(result.dueMaintenance), ['deadline', 'ob-daily-followup-manual', 'watch']);
      assert.deepEqual(ids(result.actionableMaintenance), ['deadline', 'watch']);
      assert.deepEqual(ids(result.allDue), ['deadline', 'ob-daily-followup-manual', 'tick', 'watch']);
      assert.deepEqual(result.executed, []);
      assert.deepEqual(result.seeded, []);
    };
    const walBefore = readFileSync(path + '-wal');
    check(previewObligationsCli(dir));
    assert.deepEqual(readFileSync(path + '-wal'), walBefore);

    // Only the injected handle can see this uncommitted change. It must remain
    // open and in the caller's transaction even without an injected knowledgeDb.
    db.exec("BEGIN; UPDATE obligations SET status = 'paused' WHERE obligation_id = 'tick'");
    const missing = join(dir, 'unused');
    const injected = await runDueZeroTokenObligations({
      teamDb: db, teamConfig: loadBaseTeamConfig(), dataDir: missing, dryRun: true,
      now: '2025-01-01T00:00:00.000Z'
    });
    assert.deepEqual(injected.due, []);
    assert.equal(injected.dueMaintenance.length, 3);
    assert.equal(injected.actionableMaintenance.length, 2);
    assert.equal(existsSync(missing), false);
    db.exec('ROLLBACK');
    db.close();
    db = null;

    const before = readFileSync(path);
    check(previewObligationsCli(dir));
    assert.deepEqual(readFileSync(path), before);
    for (const name of ['team.sqlite-wal', 'team.sqlite-shm', 'knowledge.sqlite']) {
      assert.equal(existsSync(join(dir, name)), false, name);
    }
  } finally {
    try { db?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

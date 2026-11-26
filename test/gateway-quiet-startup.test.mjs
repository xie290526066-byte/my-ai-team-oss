import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyQuietHoursToMessageCopy, sanitizeRemoteEventData, formatMessageRecord,
  describeHttpError, asyncFailureLogs, runStandaloneEntry, startStandaloneService
} from '../server.mjs';

test('local and remote live and replay message copies retain the cursor but silence quiet-hour notifications', () => {
  for (const [kind, name, meta] of [
    ['agent', 'fixture', { family: 'fixture' }],
    ['action_card', 'fixture', {}],
    ['routine', 'fixture', {}],
    ['system', '调度提醒', {}],
    ['system', 'fixture', { alert: true }]
  ]) {
    Object.freeze(meta);
    const row = Object.freeze({ seq: 7, content: 'fixture reply', sender_kind: kind, sender_name: name, meta_json: JSON.stringify(meta) });
    const live = Object.freeze({ ...row, meta });
    for (const project of [
      quietActive => applyQuietHoursToMessageCopy(live, quietActive),
      quietActive => sanitizeRemoteEventData('message', live, { quietActive }),
      quietActive => formatMessageRecord(row, false, { quietActive }),
      quietActive => formatMessageRecord(row, true, { quietActive })
    ]) {
      for (const quiet of [true, false]) {
        const copy = project(quiet);
        assert.equal(copy.seq, row.seq);
        assert.equal(copy.content, row.content);
        assert.deepEqual(copy.meta, quiet ? { ...meta, alert: false, quietSuppressed: true } : meta);
        assert.deepEqual(JSON.parse(copy.meta_json), copy.meta);
      }
    }
  }
});

test('HTTP internal failures hide exception details while explicit validation errors retain their status and message', () => {
  const failure = new Error('fixture failure at /private/fixture token=fixture');
  const unavailable = Object.assign(new Error(failure.message), { status: 503 });
  const validation = Object.assign(new Error('Body too large'), { status: 413 });
  for (const remote of [false, true]) {
    assert.deepEqual(describeHttpError(failure, remote), { status: 500, error: 'Internal Server Error' });
    assert.deepEqual(describeHttpError(unavailable, remote), { status: 503, error: 'Internal Server Error' });
    assert.deepEqual(describeHttpError(validation, remote), { status: 413, error: 'Body too large' });
  }
});

test('async failure handlers log only their fixed categories', t => {
  const failure = new Error('fixture failure at /private/fixture token=fixture');
  const errorLog = t.mock.method(console, 'error', () => {});
  const warnLog = t.mock.method(console, 'warn', () => {});
  asyncFailureLogs.message(failure);
  asyncFailureLogs.dropbox(failure);
  asyncFailureLogs.obligation(failure);
  asyncFailureLogs.autoMemory(failure);
  asyncFailureLogs.deferredArtifacts(failure);
  assert.deepEqual(errorLog.mock.calls.map(call => call.arguments), [['[orchestrator error]']]);
  assert.deepEqual(warnLog.mock.calls.map(call => call.arguments), [
    ['[my-ai-team] Dropbox watcher warning'],
    ['[my-ai-team] Obligation scheduler tick warning'],
    ['[my-ai-team] Auto-memory scheduler tick warning'],
    ['[my-ai-team] Deferred artifact retry warning']
  ]);
});

test('standalone config, construction and listen failures report only a safe diagnostic', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'fixture.json');
  const diagnostic = '[my-ai-team] Startup failed';
  const cli = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--no-warnings', cli], {
    cwd: dir, env: { ...process.env, CI: 'true', MY_AI_TEAM_CONFIG: cfgPath }, encoding: 'utf8', timeout: 15000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim(), '');
  assert.equal(result.stderr.trim(), diagnostic);

  writeFileSync(cfgPath, '{}');
  const failure = new Error(`fixture failure at 127.0.0.1:12345 ${cfgPath} token=fixture`);
  const errorLog = t.mock.method(console, 'error', () => {});
  const failCreate = t.mock.fn(() => { throw failure; });
  assert.equal(await runStandaloneEntry({ cfgPath, createApp: failCreate }), 1);
  assert.equal(failCreate.mock.callCount(), 1);

  const app = {
    orchestrator: { getKnowledgeOverview: t.mock.fn(() => ({ totalDocs: 0, totalClaims: 0 })) },
    start: t.mock.fn(async () => { throw failure; }),
    stop: t.mock.fn(async () => {})
  };
  assert.equal(await runStandaloneEntry({ cfgPath, createApp: () => app }), 1);
  assert.equal(app.start.mock.callCount(), 1);
  assert.equal(app.stop.mock.callCount(), 1);
  assert.deepEqual(errorLog.mock.calls.map(call => call.arguments), [[diagnostic], [diagnostic]]);
  await assert.rejects(startStandaloneService(app, {}), err => err === failure);
  assert.equal(app.orchestrator.getKnowledgeOverview.mock.callCount(), 0);
});

test('listener owner attempts initial sync only for empty knowledge and continues if sync is unavailable', async t => {
  const info = { url: 'http://127.0.0.1:12345' };
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  for (const totalDocs of [0, 1]) {
    const calls = [];
    const app = {
      start: async () => { calls.push('listen'); return info; },
      orchestrator: {
        getKnowledgeOverview: () => { calls.push('overview'); return { totalDocs, totalClaims: 0 }; },
        recoverApprovedActionsOnStartup: async () => { calls.push('recover'); }
      },
      ledgers: {
        get knowledgeDb() {
          calls.push('sync');
          throw new Error('fixture ledger unavailable at /private/fixture');
        }
      }
    };
    assert.equal(await startStandaloneService(app, {}), info);
    assert.deepEqual(calls, totalDocs === 0 ? ['listen', 'overview', 'sync', 'recover'] : ['listen', 'overview', 'recover']);
  }
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['[my-ai-team] Initial shadow sync incomplete']]);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[my-ai-team] Listening on port 12345'], ['[my-ai-team] Listening on port 12345']
  ]);
});

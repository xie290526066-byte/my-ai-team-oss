import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractQuotaSnapshots, runBackendPrompt, runCliTurn, runZeroQuotaProbes } from '../lib/cli-runner.mjs';

const privateData = '/private/synthetic/provider-detail';
const resolvePath = () => process.execPath; // Existing native file for preflight only; never invoked.
const assertPrivate = record => assert.ok(!JSON.stringify(record).includes(privateData));

test('normal default runner projects failures after private quota detection', async t => {
  assert.equal(runBackendPrompt, runCliTurn);
  const cwd = mkdtempSync(join(tmpdir(), 'cli-diagnostic-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { backend: { executor: 'codex', model: 'test-model', timeoutSec: 45 }, prompt: 'test', cwd, tmpRoot: cwd };
  let executed = 0;
  let parsed = 0;
  const deps = {
    resolvePath,
    execute: async () => { executed++; return { exitCode: 9, stderr: `429 quota exhausted ${privateData}`, rawTail: '' }; },
    parse: () => { parsed++; return { ok: false, actualModel: privateData, text: privateData, errorText: privateData }; }
  };
  const failed = await runBackendPrompt(options, deps);
  assert.equal(executed, 1);
  assert.equal(parsed, 1);
  assert.equal(failed.ok, false);
  assert.equal(failed.quotaExhausted, true);
  assert.equal(failed.exitCode, 9);
  assert.equal(failed.text, '');
  assert.equal(failed.requestedModel, 'test-model');
  assert.equal(failed.actualModel, null);
  assert.equal(failed.modelMismatch, true);
  assertPrivate(failed);

  const ordinary = await runBackendPrompt(options, { ...deps, execute: async () => ({ exitCode: 7, stderr: privateData, rawTail: '' }) });
  assert.equal(ordinary.quotaExhausted, false);
  assert.equal(ordinary.exitCode, 7);
  assert.equal(ordinary.text, '');
  assertPrivate(ordinary);
  const success = await runBackendPrompt(options, { ...deps, execute: async () => ({ exitCode: 0, stderr: '', rawTail: '' }), parse: () => ({ ok: true, actualModel: 'test-model', text: 'answer', errorText: '' }) });
  assert.equal(success.ok, true);
  assert.equal(success.actualModel, options.backend.model);
  assert.equal(success.text, 'answer');
  const alternate = 'test-model.v2';
  for (const [ok, actualModel, expected] of [
    [true, alternate, alternate], [true, privateData, null], [false, alternate, null],
    [true, 'gpt-4.1-mini', 'gpt-4.1-mini'], [true, '192.0.2.42', null],
    [true, `sk-${'a'.repeat(20)}T3BlbkFJ${'b'.repeat(20)}`, null]
  ]) {
    const res = await runCliTurn(options, {
      ...deps,
      execute: async () => ({ exitCode: ok ? 0 : 7, stderr: ok ? '' : privateData, rawTail: '' }),
      parse: () => ({ ok, actualModel, text: 'answer', errorText: ok ? '' : privateData })
    });
    assert.equal(res.ok, ok);
    assert.equal(res.requestedModel, options.backend.model);
    assert.equal(res.actualModel, expected);
    if (expected === null) assert.ok(!JSON.stringify(res).includes(actualModel));
    else assert.equal(res.modelMismatch, true);
    assertPrivate(res);
  }
  for (const flag of ['cancelled', 'timedOut']) {
    const res = await runBackendPrompt(options, { ...deps, execute: async () => ({ [flag]: true, stderr: privateData }) });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, flag === 'cancelled');
    assert.match(res.error, flag === 'cancelled' ? /暂停/ : /超时.*45s/);
    assertPrivate(res);
  }
  for (const key of ['resolvePath', 'execute', 'parse']) {
    const res = await runBackendPrompt(options, { ...deps, [key]: () => { throw new Error(privateData); } });
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assertPrivate(res);
  }
});

test('public probes contain typed diagnostics and projected quotas, not provider records', async () => {
  const reset = '2031-04-05T06:07:08Z';
  const groups = [
    { name: `Gemini ${privateData}`, buckets: [{ window: '5h', remaining_fraction: '0.126', reset_at: reset }, { window: 'weekly', remaining_fraction: 2, resetAt: 123 }] },
    { name: 'opus', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: privateData }] },
    { name: `Local ${privateData}`, buckets: [{ window: '5h', remaining_fraction: '0.375', reset_at: reset }] }
  ];
  const deps = {
    resolvePath,
    execute: async (_bin, args) => args.includes('doctor')
      ? { ok: false, exitCode: 4, rawStdout: JSON.stringify({ error: privateData }), rawStderr: privateData }
      : { ok: true, exitCode: 0, rawStderr: privateData, rawStdout: '\uFEFF' + JSON.stringify(args.includes('inspect') ? { version: privateData, mcpServers: [{ name: privateData }] } : { command: { data: { groups } }, extra: privateData }) }
  };
  const probes = await runZeroQuotaProbes(undefined, deps);
  assertPrivate(probes);
  for (const p of probes) for (const key of ['parsed', 'rawStdout', 'rawStderr']) assert.ok(!Object.hasOwn(p, key));
  const [agy, codex, grok] = probes;
  assert.equal(agy.diagnostic, 'ok');
  assert.equal(codex.ok, false);
  assert.equal(codex.diagnostic, 'exec_failed');
  assert.equal(codex.exitCode, 4);
  assert.equal(grok.mcpCount, 1);
  for (const [version, summary] of [['198.51.100.7', '在线'], ['1.23.4', 'v1.23.4'], ['2025.4.3.1', 'v2025.4.3.1']]) {
    const [, doctor, inspect] = await runZeroQuotaProbes(undefined, {
      ...deps,
      execute: async (bin, args) => {
        if (!args.includes('doctor') && !args.includes('inspect')) return deps.execute(bin, args);
        const info = args.includes('doctor') ? { codexVersion: version } : { version };
        return { ok: true, exitCode: 0, rawStdout: JSON.stringify(info), rawStderr: '' };
      }
    });
    for (const probe of [doctor, inspect]) {
      assert.equal(probe.diagnostic, 'ok');
      assert.equal(probe.summary, summary);
      if (summary === '在线') assert.ok(!JSON.stringify(probe).includes(version));
    }
  }
  assert.deepEqual(extractQuotaSnapshots(probes), []);
  const config = { quotaBuckets: { g: { quotaGroup: 'gemini' }, c: { quotaGroup: 'Claude/Opus' }, other: { quotaGroup: 'other' } } };
  const snapshots = extractQuotaSnapshots(probes, config);
  assert.deepEqual(snapshots.map(({ quotaUpdatedAt, ...s }) => s), [
    { bucketId: 'g', pct5h: 13, pctWeekly: 100, reset5h: reset, resetWeekly: '123' },
    { bucketId: 'c', pct5h: null, pctWeekly: 0, reset5h: null, resetWeekly: null }
  ]);
  assert.ok(snapshots.every(s => Number.isFinite(Date.parse(s.quotaUpdatedAt))));
  assert.deepEqual(extractQuotaSnapshots([{ quotaSnapshots: snapshots }]), snapshots);

  const customConfig = { quotaBuckets: { local: { quotaGroup: ` local ${privateData} ` } } };
  const configured = await runZeroQuotaProbes(customConfig, deps);
  assertPrivate(configured);
  for (const rows of [extractQuotaSnapshots(probes, customConfig), extractQuotaSnapshots(configured)]) {
    assert.deepEqual(rows.map(({ quotaUpdatedAt, ...s }) => s), [
      { bucketId: 'local', pct5h: 38, pctWeekly: null, reset5h: reset, resetWeekly: null }
    ]);
  }
});

test('probe preflight and timeout diagnostics do not echo exception or process data', async () => {
  let calls = 0;
  const results = await runZeroQuotaProbes(null, {
    resolvePath: tool => {
      if (tool === 'agy') throw new Error(privateData);
      return tool === 'codex' ? null : process.execPath;
    },
    execute: async () => { calls++; return { ok: false, timedOut: true, exitCode: null, rawStderr: privateData }; }
  });
  assert.equal(calls, 1);
  assert.deepEqual(results.map(r => r.diagnostic), ['path_config', 'not_found', 'timeout']);
  assert.ok(results.every(r => !r.ok));
  assertPrivate(results);
});

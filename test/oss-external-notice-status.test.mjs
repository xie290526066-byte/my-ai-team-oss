import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, startStandaloneService } from '../server.mjs';

async function withNoticeRoutine(t, configured, check) {
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const dataDir = mkdtempSync(join(tmpdir(), 'notice-status-'));
  const path = join(dataDir, 'fixture-mirror.json');
  const routine = {
    ...base.routines[0], routineId: 'fixture-notice', title: 'Fixture notice', kind: 'external_notice_status',
    roomId: base.rooms[0].roomId ?? base.rooms[0].id
  };
  const teamConfig = { ...base, routines: [routine], sourcesReadOnly: configured ? { externalNoticeFile: path } : {} };
  const runner = t.mock.fn(async () => ({ ok: true, text: '{"items":[]}' }));
  let app;
  try {
    app = createServer({
      teamConfig, dataDir, runner, host: '127.0.0.1', port: 0,
      enableObligationScheduler: false, enableAutoMemoryScheduler: false, enableDropboxWatcher: false
    });
    await startStandaloneService(app, teamConfig);
    await check(path, () => app.orchestrator.runRoutine(routine.routineId, { quietWhenOk: true }));
    assert.equal(runner.mock.callCount(), 0);
  } finally {
    try {
      if (app) await (typeof app.stop === 'function' ? app.stop() : app.close());
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

test('an unset optional notice mirror is a benign quiet run', async t => {
  await withNoticeRoutine(t, false, async (_path, run) => {
    const result = await run();
    assert.equal(result.run.status, 'ok');
    assert.equal(result.run.summary, '暂未配置可选外部通知镜像（sourcesReadOnly.externalNoticeFile 为空，只读模式未外发消息）。');
    assert.equal(result.quiet, true);
    assert.equal(result.message, null);
  });
});

test('current and frozen notice mirrors retain their registered content', async t => {
  await withNoticeRoutine(t, true, async (path, run) => {
    writeFileSync(path, JSON.stringify({ notice: {
      role: 'fixture mirror', dailySummary: { status: 'current fixture' }, reportedDelivery: 'example.org'
    } }));
    const current = await run();
    assert.equal(current.run.status, 'ok');
    assert.equal(current.message, null);
    assert.equal(current.run.summary, [
      '【外部通知镜像 最新登记状态（只读汇总）】',
      '- 通道角色：fixture mirror（外部只读镜像，不自动重发）',
      '- 汇总状态：current fixture',
      '- 最近投递记录：example.org'
    ].join('\n'));

    writeFileSync(path, JSON.stringify({
      frozen: true, updatedAt: '2024-01-02', externalNotice: { status: 'snapshot fixture', lastDelivery: 'example.com' }
    }));
    const frozen = await run();
    assert.equal(frozen.run.status, 'ok');
    assert.equal(frozen.message, null);
    assert.equal(frozen.run.summary, [
      '【外部通知镜像 历史只读快照（非最新实时状态）】',
      '- 数据时效提示：历史只读快照（非最新实时状态，快照日期 2024-01-02）',
      '- 通道角色：可选异步资料与外部通知只读镜像（外部只读镜像，不自动重发）',
      '- 汇总状态：snapshot fixture',
      '- 最近投递记录：example.com'
    ].join('\n'));
  });
});

test('configured notice failures record and report one path-free error', async t => {
  await withNoticeRoutine(t, true, async (path, run) => {
    async function expectFailure(reason) {
      const result = await run();
      assert.equal(result.run.status, 'error', reason);
      assert.equal(result.run.summary, '读取外部通知镜像失败：来源不可用或格式不受支持。', reason);
      assert.equal(result.message.content, result.run.summary, reason);
      assert.ok(!result.run.detail_json.includes('fixture-mirror.json'), reason);
    }

    await expectFailure('missing file');
    mkdirSync(path);
    await expectFailure('directory');
    rmSync(path, { recursive: true });
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      writeFileSync(path, '{"status":"example.org"}', { mode: 0o000 });
      await expectFailure('unreadable file');
      rmSync(path);
    }
    writeFileSync(path, 'not JSON from example.org');
    await expectFailure('malformed JSON');
    writeFileSync(path, JSON.stringify({ notice: { unrelated: 'example.org' } }));
    await expectFailure('unsupported notice');
  });
});

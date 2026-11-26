import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function withOwnerApp(t, roomIds, check) {
  const { createServer, startStandaloneService } = await import('../server.mjs');
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const teamConfig = { ...base, sourcesReadOnly: {} };
  if (roomIds) {
    const template = base.rooms[0];
    const key = Object.hasOwn(template, 'roomId') ? 'roomId' : 'id';
    teamConfig.rooms = roomIds.map(id => ({ ...template, [key]: id }));
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'owner-input-'));
  const runner = t.mock.fn(async () => ({ ok: true, text: '{"items":[]}' }));
  let app;
  try {
    app = createServer({
      teamConfig, dataDir, runner, host: '127.0.0.1', port: 0,
      enableObligationScheduler: false, enableAutoMemoryScheduler: false, enableDropboxWatcher: false
    });
    const info = await startStandaloneService(app, teamConfig);
    const post = (path, body) => fetch(`${info.url}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    await check(post, app.ledgers, runner, app.orchestrator);
  } finally {
    try {
      if (app) await (typeof app.stop === 'function' ? app.stop() : app.close());
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

test('inbound mail returns a fixed 400 for malformed declarations but accepts valid digests', async t => {
  await withOwnerApp(t, null, async (post, ledgers, runner) => {
    const path = '/api/inbound/mail';
    const marker = 'fixture-not-a-digest';
    const body = 'fixture original';
    const digest = createHash('sha256').update(body).digest('hex');
    for (const [alias, declaration, expectedStatus] of [
      ['originalSha256', digest.toUpperCase(), 'verified_original'],
      ['original_sha256', '0'.repeat(64), 'hash_mismatch']
    ]) {
      const payload = { deliveryKey: `owner-${alias}`, from: 'sender@example.org', subject: marker, body, originalIsBody: true };
      const rejected = await post(path, { ...payload, [alias]: marker });
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error, 'originalSha256 / original_sha256 必须为 64 位十六进制 SHA-256');

      const accepted = await post(path, { ...payload, [alias]: declaration });
      assert.equal(accepted.status, 200);
      const result = await accepted.json();
      assert.equal(result.deduplicated, false);
      assert.equal(result.updated, false);
      assert.equal(result.message.meta.originalVerificationStatus, expectedStatus);
      assert.equal(result.message.meta.declaredOriginalSha256, declaration.toLowerCase());
      assert.equal(result.message.meta.mailSubject, marker);
    }
    assert.equal(runner.mock.callCount(), 0);
  });
});

test('manual consolidation rejects present nonbooleans before doing work', async t => {
  await withOwnerApp(t, null, async (post, { knowledgeDb }, runner) => {
    const changes = knowledgeDb.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    const path = '/api/memory/auto-consolidate';
    for (const includeChatDistill of [null, 'false', 'true', 0, 1, [], {}]) {
      const res = await post(path, { includeChatDistill });
      assert.equal(res.status, 400, JSON.stringify(includeChatDistill));
      assert.match((await res.json()).error, /includeChatDistill/);
      assert.equal(changes.get().n, before);
      assert.equal(runner.mock.callCount(), 0);
    }
    for (const options of [{}, { includeChatDistill: false }, { includeChatDistill: true }]) {
      const res = await post(path, { ...options, dryRun: true });
      const result = await res.json();
      // A valid distillation request may have no healthy backend in an isolated ledger.
      assert.equal(res.status, result.ok ? 200 : 502, JSON.stringify(result));
      if (options.includeChatDistill === false) assert.equal(runner.mock.callCount(), 0);
    }
  });
});

test('swap accepts an active room member, rejects invalid scope without writes, and preserves null defaults', async t => {
  await withOwnerApp(t, ['main', 'other-home'], async (post, { teamDb }, runner, orchestrator) => {
    const setMembers = teamDb.prepare("UPDATE rooms SET default_role = 'chief', member_roles_json = ? WHERE room_id = ?");
    setMembers.run(JSON.stringify(['chief', 'builder']), 'main');
    setMembers.run(JSON.stringify(['chief']), 'other-home');
    const handoff = await post('/api/handoff/controller', { roomId: 'other-home', summary: 'other room fixture' });
    assert.equal(handoff.status, 200);
    const { taskId } = await handoff.json();
    teamDb.prepare("UPDATE tasks SET status = 'active' WHERE task_id = ?").run(taskId);
    const defaultRole = teamDb.prepare(`
      SELECT role_id, active_backend, epoch FROM role_state
      WHERE role_id = COALESCE((SELECT default_role FROM rooms WHERE room_id = ?), 'chief')
    `);
    const { active_backend } = defaultRole.get('main');
    const changes = teamDb.prepare('SELECT total_changes() AS n');
    function assertRejected(scope) {
      const before = changes.get().n;
      const result = orchestrator.swapMaster({ roomId: 'main', targetBackend: active_backend, ...scope });
      assert.equal(result.ok, false, JSON.stringify(scope));
      assert.equal(changes.get().n, before, JSON.stringify(scope));
    }
    for (const scope of [
      { roomId: null }, { roomId: '  ' }, { roomId: 1 }, { roomId: 'absent-room' },
      { taskId: '' }, { taskId: 'absent-task' }, { taskId }, { roleId: 'builder', taskId },
      { roleId: 'absent-role' }, { roomId: 'other-home', roleId: 'builder' },
      { roleId: '' }, { roleId: 1 }, { targetBackend: {} }
    ]) {
      assertRejected(scope);
    }

    const readEpochs = () => Object.fromEntries(teamDb.prepare('SELECT role_id, epoch FROM role_state').all()
      .map(row => [row.role_id, row.epoch]));
    const beforeMember = readEpochs();
    const memberSwap = orchestrator.swapMaster({ roomId: 'main', roleId: 'builder', targetBackend: active_backend });
    assert.equal(memberSwap.ok, true);
    assert.deepEqual(readEpochs(), { ...beforeMember, builder: beforeMember.builder + 1 });

    const setStatus = teamDb.prepare("UPDATE role_state SET status = ? WHERE role_id = 'builder'");
    for (const status of ['offline', 'external']) {
      setStatus.run(status);
      assertRejected({ roleId: 'builder' });
    }

    const role = defaultRole.get('other-home');
    const swap = orchestrator.swapMaster({
      roomId: 'other-home', roleId: null, taskId: null, targetBackend: role.active_backend
    });
    assert.equal(swap.ok, true);
    assert.equal(defaultRole.get('other-home').epoch, role.epoch + 1);
    const taskEpoch = teamDb.prepare(`
      SELECT member_id FROM epochs WHERE task_id = ? AND role = 'master' AND reason = 'human_swap'
    `).get(taskId);
    assert.equal(taskEpoch?.member_id, role.active_backend);
  });
});

test('same-key handoff returns the stored delivery and current ledger state without writing', async t => {
  await withOwnerApp(t, ['owner-home'], async (post, { teamDb }) => {
    const path = '/api/handoff/controller';
    const first = await post(path, { seq: 37, title: 'Original fixture', summary: 'Original summary' });
    assert.equal(first.status, 200);
    const { taskId, deliveryKey } = await first.json();
    teamDb.prepare("UPDATE tasks SET status = 'active' WHERE task_id = ?").run(taskId);
    teamDb.prepare("UPDATE delivery_outbox SET status = 'readback_verified' WHERE delivery_key = ?").run(deliveryKey);
    const changes = teamDb.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    const repeat = await post(path, { seq: 37, title: 'Replacement fixture', summary: 'Replacement summary' });
    assert.equal(repeat.status, 200);
    const delivery = await repeat.json();
    assert.equal(delivery.deduplicated, true);
    assert.equal(delivery.taskId, taskId);
    assert.equal(delivery.deliveryKey, deliveryKey);
    assert.equal(delivery.title, 'Original fixture');
    assert.equal(delivery.summary, 'Original summary');
    assert.equal(delivery.status, 'active');
    assert.equal(delivery.outboxStatus, 'readback_verified');
    assert.equal(delivery.queueStatus, 'active');
    assert.equal(changes.get().n, before);
  });
});

for (const [roomIds, expected] of [[['owner-home', 'main'], 'main'], [['owner-home'], 'owner-home']]) {
  test(`owner writes with omitted room use ${expected}`, async t => {
    await withOwnerApp(t, roomIds, async (post, { teamDb, knowledgeDb }, runner, orchestrator) => {
      const remember = '/api/memory/remember';
      const handoff = '/api/handoff/controller';
      const writes = () => [
        knowledgeDb.prepare('SELECT total_changes() AS n').get().n,
        ...['messages', 'tasks', 'delivery_outbox'].map(table => teamDb.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
      ];
      const before = writes();
      for (const path of [remember, handoff]) {
        for (const [roomId, status] of [[null, 400], ['  ', 400], [1, 400], [{}, 400], ['absent-room', 404]]) {
          const res = await post(path, { roomId, summary: 'must not be written' });
          assert.equal(res.status, status, `${path} ${JSON.stringify(roomId)}`);
          assert.equal((await res.json()).ok, false);
          assert.deepEqual(writes(), before);
        }
      }
      const card = await post(remember, { summary: 'owner fixture' });
      assert.equal(card.status, 200);
      assert.equal((await card.json()).message.room_id, expected);
      const delivery = await post(handoff, { summary: 'controller fixture' });
      assert.equal(delivery.status, 200);
      assert.equal((await delivery.json()).ok, true);
      assert.equal(teamDb.prepare('SELECT COUNT(*) AS n FROM delivery_outbox WHERE delivery_key LIKE ?').get(`handoff:${expected}:%`).n, 1);
      const role = teamDb.prepare(`
        SELECT active_backend, epoch FROM role_state
        WHERE role_id = COALESCE((SELECT default_role FROM rooms WHERE room_id = ?), 'chief')
      `).get(expected);
      const swap = orchestrator.swapMaster({ targetBackend: role.active_backend });
      assert.equal(swap.ok, true);
      assert.equal(swap.message.room_id, expected);
      assert.equal(swap.role.epoch, role.epoch + 1);
    });
  });
}

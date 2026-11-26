import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createFailoverReplayReservations, prepareStartupReplayTurn } from '../lib/orchestrator.mjs';

function interruptedReservation(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const created = '2025-01-01T00:00:00.000Z';
  db.exec(`
    CREATE TABLE pending_actions (action_id TEXT PRIMARY KEY, room_id TEXT, action_kind TEXT, status TEXT, payload_json TEXT, replayed_at TEXT, resolved_at TEXT, created_at TEXT);
    CREATE TABLE delivery_outbox (delivery_key TEXT PRIMARY KEY, channel TEXT, target_ref TEXT, payload_json TEXT, status TEXT, attempts INTEGER, created_at TEXT, updated_at TEXT);
  `);
  db.prepare(`INSERT INTO pending_actions VALUES ('a', 'main', 'failover_role', 'approved', ?, NULL, ?, ?)`)
    .run(JSON.stringify({ originalPrompt: 'synthetic turn' }), created, created);
  db.prepare(`INSERT INTO delivery_outbox VALUES ('failover_replay:a', 'failover_replay', 'main', '{}', 'reserved', 1, ?, ?)`)
    .run(created, created);
  return { db, start: Date.parse(created) };
}

test('one startup rechecks the persisted pre-dispatch reservation at its deadline', async t => {
  const { db, start } = interruptedReservation(t);
  let clock = start + 42_000;
  let calls = 0;
  const waits = [];
  const other = createFailoverReplayReservations(db, { now: () => clock });
  const recovery = createFailoverReplayReservations(db, {
    now: () => clock,
    wait: async ms => {
      assert.equal(calls, 0);
      waits.push(ms);
      clock += ms;
    }
  });
  const result = await recovery.recoverApprovedActionsOnStartup(act => ({
    run: async () => {
      assert.equal(JSON.parse(act.payload_json).originalPrompt, 'synthetic turn');
      assert.equal(clock, start + 300_000);
      calls++;
      clock += 300_001;
      assert.equal(other.claimReplayReservation('a', 'main'), false, 'live dispatch is not stealable by age');
      const live = await other.recoverApprovedActionsOnStartup(() => assert.fail('live dispatch was prepared again'));
      assert.deepEqual(live.results, [{ actionId: 'a', replay: { ok: false, reason: 'replay_dispatch_unresolved' } }]);
      return { ok: true };
    }
  }));
  assert.deepEqual(waits, [258_000]);
  assert.equal(calls, 1);
  assert.equal(result.recoveredCount, 1);
  assert.equal(result.skippedCount, 0);
  assert.equal(db.prepare('SELECT replayed_at FROM pending_actions').get().replayed_at, new Date(clock).toISOString());
  assert.deepEqual(db.prepare('SELECT delivery_key, status, attempts, payload_json FROM delivery_outbox').all().map(r => ({ ...r })), [
    { delivery_key: 'failover_replay:a', status: 'readback_verified', attempts: 2, payload_json: '{}' }
  ]);
  assert.equal(other.claimReplayReservation('a', 'main'), false, 'completed replay stays excluded');
});

test('a renewed reservation at the deadline does not arm another recheck', async t => {
  const { db, start } = interruptedReservation(t);
  let clock = start;
  let waits = 0;
  const other = createFailoverReplayReservations(db, { now: () => clock });
  const recovery = createFailoverReplayReservations(db, {
    now: () => clock,
    wait: async ms => {
      assert.equal(++waits, 1);
      clock += ms;
      assert.ok(other.claimReplayReservation('a', 'main'));
    }
  });
  const result = await recovery.recoverApprovedActionsOnStartup(() => assert.fail('reservation was renewed'));
  assert.equal(waits, 1);
  assert.equal(result.skippedCount, 1);
  assert.equal(db.prepare('SELECT replayed_at FROM pending_actions').get().replayed_at, null);
});

for (const available of [false, true]) {
  test(`pre-dispatch pure-document recovery with ${available ? 'a valid' : 'a missing'} body`, async t => {
    const { db, start } = interruptedReservation(t);
    const clock = start + 300_000;
    const doc = { id: 'synthetic.txt', kind: 'doc', name: 'synthetic.txt', ext: '.txt' };
    const docPayloads = available ? [{ id: doc.id, text: 'synthetic body' }] : [];
    const blocked = { ok: false, reason: 'attachments_unavailable_for_turn', message: 'missing body' };
    db.prepare('UPDATE pending_actions SET payload_json = ? WHERE action_id = ?').run(JSON.stringify({
      originalPrompt: '', originalDocAttachments: [doc], ...(available ? {} : { hasUserText: true })
    }), 'a');
    const turns = [];
    const recovery = createFailoverReplayReservations(db, { now: () => clock });
    const result = await recovery.recoverApprovedActionsOnStartup(act => {
      const payload = JSON.parse(act.payload_json);
      return prepareStartupReplayTurn(payload, text => text.trim() !== '', hasPlainUserText => {
        assert.equal(hasPlainUserText, false, 'a document reference is not independent replay text');
        if (!available && !hasPlainUserText) return blocked;
        return { ok: true, attachments: [], imagePaths: [], docAttachments: payload.originalDocAttachments, docPayloads };
      }, async input => { turns.push(input); return { ok: true }; });
    });
    assert.deepEqual(turns, available ? [{
      userText: '', hasSubstantiveUserText: true, attachments: [], imagePaths: [], docAttachments: [doc], docPayloads
    }] : []);
    assert.deepEqual(result.results, [{ actionId: 'a', replay: available ? { ok: true } : blocked }]);
    assert.equal(result.recoveredCount, available ? 1 : 0);
    assert.equal(result.skippedCount, available ? 0 : 1);
    assert.equal(db.prepare('SELECT replayed_at FROM pending_actions').get().replayed_at, new Date(clock).toISOString());
    assert.deepEqual(db.prepare('SELECT delivery_key, status FROM delivery_outbox').all().map(r => [r.delivery_key, r.status]), [
      ['failover_replay:a', 'readback_verified']
    ]);
  });
}

test('a thrown dispatch leaves a discoverable fence without blocking the next approval', async t => {
  const { db, start } = interruptedReservation(t);
  let clock = start + 300_000;
  db.prepare(`INSERT INTO pending_actions SELECT 'b', room_id, action_kind, status, payload_json, NULL, ?, created_at
    FROM pending_actions WHERE action_id = 'a'`).run(new Date(start + 1).toISOString());
  const options = { now: () => clock, wait: () => assert.fail('a dispatch fence has no retry deadline') };
  const calls = [];
  const recovery = createFailoverReplayReservations(db, options);
  const result = await recovery.recoverApprovedActionsOnStartup(act => ({
    run: async () => {
      calls.push(act.action_id);
      if (act.action_id === 'a') throw new Error('synthetic runner detail');
      return { ok: true };
    }
  }));
  const unresolved = { actionId: 'a', replay: { ok: false, reason: 'replay_dispatch_unresolved' } };
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(result.results, [unresolved, { actionId: 'b', replay: { ok: true } }]);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.recoveredCount, 1);
  const stamp = db.prepare('SELECT replayed_at FROM pending_actions WHERE action_id = ?');
  assert.equal(stamp.get('a').replayed_at, null);
  assert.equal(stamp.get('b').replayed_at, new Date(clock).toISOString());
  const fence = db.prepare(`SELECT * FROM delivery_outbox WHERE delivery_key = 'failover_replay_dispatch:a'`);
  const before = fence.get();
  assert.deepEqual(JSON.parse(before.payload_json), unresolved.replay);

  clock += 300_001;
  const restart = createFailoverReplayReservations(db, options);
  const again = await restart.recoverApprovedActionsOnStartup(() => assert.fail('ambiguous dispatch was prepared again'));
  assert.deepEqual(again.results, [unresolved]);
  assert.equal(again.recoveredCount, 0);
  assert.equal(again.skippedCount, 1);
  assert.deepEqual(fence.get(), before);
  assert.equal(stamp.get('a').replayed_at, null);
});

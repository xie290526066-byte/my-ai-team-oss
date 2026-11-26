import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('obligation tick rejects invalid input without claiming work and only dispatches on an actual tick', async t => {
  const { createServer, startStandaloneService } = await import('../server.mjs');
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const teamConfig = { ...base, sourcesReadOnly: {} };
  const dataDir = mkdtempSync(join(tmpdir(), 'obligation-tick-input-'));
  let app;
  try {
    app = createServer({
      teamConfig, dataDir, host: '127.0.0.1', port: 0,
      runner: t.mock.fn(async () => ({ ok: true, text: '{"items":[]}' })),
      enableObligationScheduler: false, enableAutoMemoryScheduler: false, enableDropboxWatcher: false
    });
    const routine = t.mock.method(app.orchestrator, 'runRoutine', async () => ({ ok: true, run: { status: 'ok' } }));
    const info = await startStandaloneService(app, teamConfig);
    const post = body => fetch(`${info.url}/api/obligations/tick`, {
      method: 'POST', headers: { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    // Borrow a configured routine ID, not its implementation.
    const { teamDb } = app.ledgers;
    const now = '2024-02-02T12:00:00.000Z';
    const routineId = teamConfig.routines.find(r => typeof r.routineId === 'string' && r.routineId.trim())?.routineId;
    assert.ok(routineId, 'expected a configured routine ID');
    const id = 'ob-tick-input-fixture';
    const lastRun = '2024-01-31T12:00:00.000Z';
    const dueAt = '2024-02-01T12:00:00.000Z';
    teamDb.prepare(`
      INSERT INTO obligations (
        obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
      ) VALUES (?, ?, ?, 'node_zero_token', ?, 'active', ?, ?)
    `).run(id, 'Tick fixture', '0 12 * * *', JSON.stringify({ kind: 'routine', routineId }), lastRun, dueAt);
    const state = teamDb.prepare('SELECT status, last_run_at, next_run_at FROM obligations WHERE obligation_id = ?');
    const before = state.get(id);
    assert.equal(before.last_run_at, lastRun);
    assert.equal(before.next_run_at, dueAt);

    const badFlags = [null, 'true', 'false', 0, 1, [], {}];
    for (const body of [null, [], 'tick', 1, false, ...badFlags.map(dryRun => ({ now, dryRun }))]) {
      const res = await post(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).ok, false);
      assert.equal(routine.mock.callCount(), 0);
      assert.deepEqual(state.get(id), before);
    }

    const preview = await post({ now, dryRun: true, controllerDeliveryMode: 'inbox_only' });
    assert.equal(preview.status, 200);
    const report = await preview.json();
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.due.map(row => row.obligation_id), [id]);
    assert.deepEqual(report.executed, []);
    assert.equal(routine.mock.callCount(), 0);
    assert.deepEqual(state.get(id), before);

    for (const body of [{ now, dryRun: false, controllerDeliveryMode: 'auto' }, { now }]) {
      teamDb.prepare('UPDATE obligations SET last_run_at = ?, next_run_at = ? WHERE obligation_id = ?').run(lastRun, dueAt, id);
      const calls = routine.mock.callCount();
      const res = await post(body);
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.deepEqual(result.executed.map(item => item.obligationId), [id]);
      assert.equal(result.executed[0].ok, true);
      assert.equal(routine.mock.callCount(), calls + 1);
      assert.equal(routine.mock.calls[calls].arguments[0], routineId);
      const after = state.get(id);
      assert.ok(after.last_run_at > lastRun);
      assert.ok(after.next_run_at > dueAt);
    }
  } finally {
    try {
      if (app) await (typeof app.stop === 'function' ? app.stop() : app.close());
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

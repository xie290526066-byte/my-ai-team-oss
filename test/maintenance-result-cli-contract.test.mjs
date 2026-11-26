import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDueZeroTokenObligations } from '../lib/obligation-runner.mjs';

const now = '2026-01-01T09:00:00.000Z';
const configPath = fileURLToPath(new URL('../config/team.json', import.meta.url));
const cli = fileURLToPath(new URL('../lib/obligation-runner.mjs', import.meta.url));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maintenance-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openFixtureTeamDb(dir) {
  for (const name of readdirSync(dir, { recursive: true })) {
    const path = join(dir, name);
    if (!statSync(path).isFile() || readFileSync(path).subarray(0, 16).toString() !== 'SQLite format 3\0') continue;
    const db = new DatabaseSync(path);
    if (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'obligations'").get()) return db;
    db.close();
  }
  throw new Error('Missing fixture obligations table');
}

test('maintenance refusal rolls back and leaves the same job due for a successful retry', async t => {
  const dataDir = tempDir(t);
  const options = { dataDir, configPath, now, seedDefaults: false, orchestrator: {} };
  await runDueZeroTokenObligations({ ...options, seedOnly: true, seedDefaults: true, seedHistorical: true });
  const teamDb = openFixtureTeamDb(dataDir);
  const knowledgeDb = new DatabaseSync(':memory:');
  try {
    // Reuse one seeded row for schema defaults, but dispatch only a synthetic job.
    teamDb.exec('DELETE FROM obligations WHERE obligation_id <> (SELECT MIN(obligation_id) FROM obligations)');
    const spec = { kind: 'maintenance_job', triggerMode: 'deadline_due' };
    const setup = teamDb.prepare(`UPDATE obligations SET obligation_id = 'ob-fixture', title = 'Fixture maintenance',
      status = 'active', exec_kind = 'model_gated', cadence_cron = '0 0 * * *', command_spec_json = ?,
      last_run_at = NULL, next_run_at = ?`).run(JSON.stringify(spec), now);
    assert.equal(setup.changes, 1);

    const tick = maintenanceExecutor => runDueZeroTokenObligations({ ...options, teamDb, knowledgeDb, maintenanceExecutor });
    const schedule = teamDb.prepare("SELECT last_run_at, next_run_at FROM obligations WHERE obligation_id = 'ob-fixture'");
    const deliveries = teamDb.prepare("SELECT payload_json FROM delivery_outbox WHERE json_extract(payload_json, '$.obligationId') = 'ob-fixture'");
    let taskId, runId;
    await assert.rejects(tick(({ task, run }) => {
      taskId = task.task_id;
      runId = run.run_id;
      return { ok: false, error: 'https://example.org/fixture-failure', summary: 'Not completed' };
    }), { message: 'maintenance_executor_failed' });
    assert.equal(teamDb.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId), undefined);
    assert.deepEqual(teamDb.prepare('SELECT event_type FROM events WHERE run_id = ?').all(runId), []);
    assert.deepEqual(deliveries.all(), []);
    assert.deepEqual({ ...schedule.get() }, { last_run_at: null, next_run_at: now });

    const retry = await tick(() => ({ ok: true, reportText: 'Fixture completed', findings: ['Fixture finding'] }));
    assert.equal(retry.ok, true);
    const reports = deliveries.all().map(row => JSON.parse(row.payload_json));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].summary, 'Fixture completed');
    assert.deepEqual(reports[0].findings, ['Fixture finding']);
    assert.equal(schedule.get().last_run_at, now);
    assert.ok(schedule.get().next_run_at > now);
  } finally {
    knowledgeDb.close();
    teamDb.close();
  }
});

test('manual force dispatches once without a registered obligation', async t => {
  const routineId = 'quota-health-check';
  const calls = [];
  const res = await runDueZeroTokenObligations({ dataDir: tempDir(t), configPath, now,
    seedDefaults: false, forceRoutineId: routineId,
    orchestrator: { runRoutine(id) { calls.push(id); return { ok: true }; } } });
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [routineId]);
  assert.deepEqual(res.executed, [{ routineId, ok: true, status: null }]);
});

test('CLI prints safe failure categories and still accepts a valid preview', t => {
  const dir = tempDir(t);
  const config = join(dir, 'fixture.json');
  const invalidNow = 'https://example.com/not-a-timestamp';
  const invoke = (...args) => spawnSync(process.execPath, [cli, '--data-dir', dir, '--config', config,
    '--dry-run', '--seed-only', ...args], { encoding: 'utf8' });
  function checkFailure(child, reason) {
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.deepEqual(JSON.parse(child.stdout), { ok: false, reason });
    assert.ok(!child.stderr.includes(dir));
    assert.ok(!child.stderr.includes(invalidNow));
  }
  checkFailure(invoke('--now', invalidNow), 'invalid_now');
  checkFailure(invoke('--now'), 'invalid_now');
  checkFailure(invoke('--now', now), 'obligation_runner_failed'); // config does not exist
  writeFileSync(config, JSON.stringify({ routines: [] }));
  const preview = invoke(`--now=${now}`);
  assert.ifError(preview.error);
  assert.equal(preview.status, 0);
  assert.equal(JSON.parse(preview.stdout).ok, true);
});

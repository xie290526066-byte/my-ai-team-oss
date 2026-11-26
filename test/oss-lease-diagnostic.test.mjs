import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createSupervisor } from '../lib/supervisor.mjs';

test('failed lease acquisitions return stable diagnostics and leave reservations intact', () => {
  const root = mkdtempSync(join(tmpdir(), 'oss-lease-diagnostic-'));
  const sup = createSupervisor({
    dbPath: join(root, 'leases.sqlite'),
    probePidAlive: () => true,
    readPidStartMs: () => 1000
  });
  try {
    const first = join(root, 'first');
    const second = join(root, 'second');
    mkdirSync(first);
    mkdirSync(second);
    const taskId = sup.createTask({ title: 'Lease diagnostics' }).task_id;
    const acquire = scopePaths => sup.acquireLeases({ taskId, root, scopePaths, pid: 42 });
    const rows = () => sup.db.prepare('SELECT * FROM leases ORDER BY scope_path').all();
    const checkFailure = (receipt, expected) => {
      assert.deepEqual(receipt, expected);
      assert.ok(!JSON.stringify(receipt).toLowerCase().includes(basename(root).toLowerCase()));
    };

    checkFailure(acquire([first, first]), { ok: false, reason: 'LEASE_CONFLICT' });
    assert.deepEqual(rows(), []);

    const initial = acquire([first]);
    assert.equal(initial.ok, true);
    const [lease] = initial.leases;
    assert.equal(lease.status, 'active');
    assert.equal(basename(lease.scope_path), 'first');
    const overlap = sup.acquireWriteLease({ taskId, repoRoot: root, ownerPid: 42 });
    checkFailure(overlap, { ok: false, reason: 'LEASE_CONFLICT', conflictLeaseId: lease.lease_id });
    checkFailure(acquire(null), { ok: false, reason: 'PATH_VALIDATION_FAILED' });
    assert.deepEqual(rows(), [lease]);

    const later = acquire([second]);
    assert.equal(later.ok, true);
    assert.equal(later.leases[0].status, 'active');
    assert.deepEqual(rows(), [lease, later.leases[0]]);
  } finally {
    sup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { killProcessTree } from '../lib/cli-runner.mjs';

const pid = 4321;
const startMs = 1700000000000;
const query = ['query', pid];
const tree = ['tree', pid];
const direct = ['direct', pid, 'SIGKILL'];

function attempt({ expectedStartMs, record = { pid, startMs }, command = () => ({ status: 0 }), held = {} }) {
  const calls = [];
  const child = held && {
    pid, exitCode: null, signalCode: null, ...held,
    kill(signal) { calls.push(['direct', this.pid, signal]); return true; }
  };
  const treeKilled = killProcessTree(pid, {
    platform: 'win32', expectedStartMs, child,
    queryStartTimeSync(id) {
      calls.push(['query', id]);
      if (record instanceof Error) throw record;
      return record?.pid === id ? record.startMs : null;
    },
    killSync(id) { calls.push(['tree', id]); return command(); }
  });
  return { treeKilled, calls };
}

test('absent or invalid capture uses only the held matching live child', () => {
  for (const expectedStartMs of [undefined, null, NaN, Infinity]) {
    assert.deepEqual(attempt({ expectedStartMs }), { treeKilled: false, calls: [direct] });
  }
  for (const held of [null, { pid: undefined }, { pid: pid + 1 }, { exitCode: 0 }, { signalCode: 'SIGTERM' }]) {
    assert.deepEqual(attempt({ held }), { treeKilled: false, calls: [] });
  }
});

test('unavailable current creation time permits only a direct request', () => {
  for (const record of [null, { pid, startMs: NaN }, new Error('query failed')]) {
    assert.deepEqual(attempt({ expectedStartMs: startMs, record }), { treeKilled: false, calls: [query, direct] });
  }
});

test('a reused PID is rejected even if creation times differ by only one millisecond', () => {
  assert.deepEqual(attempt({ expectedStartMs: startMs - 1 }), { treeKilled: false, calls: [query] });
});

test('matching creation time and successful command confirm tree termination', () => {
  assert.deepEqual(attempt({ expectedStartMs: startMs }), { treeKilled: true, calls: [query, tree] });
});

test('a failed tree command is not made successful by a direct kill', () => {
  for (const command of [
    () => ({ status: 1 }),
    () => ({ status: 0, error: new Error('command failed') }),
    () => ({ status: null, signal: 'SIGTERM' }),
    () => false,
    () => { throw new Error('spawn failed'); }
  ]) {
    assert.deepEqual(attempt({ expectedStartMs: startMs, command }), { treeKilled: false, calls: [query, tree, direct] });
  }
});

test('verified tree requests support explicit-success and void-on-success command doubles', () => {
  for (const command of [() => true, () => {}]) {
    assert.deepEqual(attempt({ expectedStartMs: startMs, command }), { treeKilled: true, calls: [query, tree] });
  }
});

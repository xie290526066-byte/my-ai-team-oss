import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runSendFileCli } from '../scripts/send-file.mjs';

const origin = 'http://127.0.0.1';
const token = 'fixture-only-session-token-'.repeat(2);

function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'send-file-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.txt');
  const tokenFile = join(dir, 'session.token');
  const dropbox = join(dir, 'dropbox');
  mkdirSync(dropbox);
  writeFileSync(file, 'artifact\n');
  writeFileSync(tokenFile, token);
  const stdout = [];
  const stderr = [];
  const run = (args, fetchImpl, deps = {}) => {
    stdout.length = stderr.length = 0;
    return runSendFileCli(['--url', origin, '--token-file', tokenFile, '--dropbox-dir', dropbox, ...args], {
      env: {}, fetchImpl,
      stdout: { write: s => stdout.push(s) },
      stderr: { write: s => stderr.push(s) },
      ...deps
    });
  };
  return { file, tokenFile, dropbox, run, stdout, stderr };
}

function assertFailure(f, out, message) {
  assert.deepEqual(out, { ok: false, exitCode: 1, error: message });
  assert.deepEqual(f.stderr, [`[send-file] ${message}\n`]);
  assert.deepEqual(f.stdout, []);
}

test('single publish keeps the copied artifact and successful JSON, and forbids redirects', async t => {
  const f = fixture(t);
  const calls = [];
  const result = { ok: true, artifact: { id: 'a1' } };
  const out = await f.run(['--file', f.file, '--copy-to-dropbox', '--room', 'main', '--caption', 'text', '--wait-stable', '--dedup'], async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => result };
  });
  assert.deepEqual(out, { ok: true, exitCode: 0, result });
  assert.deepEqual(f.stdout, [JSON.stringify(result) + '\n']);
  assert.deepEqual(f.stderr, []);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, `${origin}/api/artifacts/publish`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bearer ${token}`);
  const { filePath, ...fields } = JSON.parse(init.body);
  assert.equal(realpathSync.native(dirname(filePath)), realpathSync.native(f.dropbox));
  assert.equal(readFileSync(filePath, 'utf8'), 'artifact\n');
  assert.deepEqual(fields, { roomId: 'main', caption: 'text', waitStable: true, dedup: true });
});

test('request rejection removes only the copy and does not expose the exception', async t => {
  const f = fixture(t);
  let copied;
  let present;
  const out = await f.run(['--file', f.file, '--copy-to-dropbox'], async (_url, init) => {
    copied = JSON.parse(init.body).filePath;
    present = existsSync(copied);
    throw new Error(`${token} ${f.file} ${copied}`);
  });
  assertFailure(f, out, 'Publish failed');
  assert.equal(present, true);
  assert.notEqual(copied, f.file);
  assert.equal(existsSync(copied), false);
  assert.equal(readFileSync(f.file, 'utf8'), 'artifact\n');
});

test('a 2xx receipt with string ok fails and removes only the staged copy', async t => {
  const f = fixture(t);
  const keep = join(f.dropbox, 'keep.txt');
  writeFileSync(keep, 'keep');
  let copied;
  const out = await f.run(['--file', f.file, '--copy-to-dropbox'], async (_url, init) => {
    copied = JSON.parse(init.body).filePath;
    return { ok: true, status: 201, json: async () => ({ ok: 'true', error: token }) };
  });
  assertFailure(f, out, 'Publish failed with HTTP 201');
  assert.notEqual(copied, f.file);
  assert.equal(existsSync(copied), false);
  assert.equal(readFileSync(f.file, 'utf8'), 'artifact\n');
  assert.equal(readFileSync(keep, 'utf8'), 'keep');
});

test('publish diagnostics use only a valid HTTP status, never response or parser text', async t => {
  const f = fixture(t);
  const run = response => f.run(['--file', f.file], async () => response);
  let reads = 0;
  for (const [status, message] of [[307, 'Publish failed with HTTP 307'], [token, 'Publish failed'], [600, 'Publish failed'], [0, 'Publish failed'], [401.5, 'Publish failed']]) {
    const out = await run({ ok: false, status, json: async () => { reads++; return { error: f.file }; } });
    assertFailure(f, out, message);
  }
  assert.equal(reads, 0);
  for (const json of [async () => ({ ok: false, error: token }), async () => { throw new Error(f.file); }]) {
    assertFailure(f, await run({ ok: true, status: 200, json }), 'Publish failed with HTTP 200');
  }
});

test('setup and copy failures have stable diagnostics and never publish', async t => {
  const f = fixture(t);
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error(token); };
  for (const [args, message, deps] of [
    [[`--${token}`], 'Invalid arguments'],
    [['--port', token], 'Invalid port'],
    [['--url', `http://example.com/${token}`], 'Invalid loopback server URL'],
    [['--token-file', f.tokenFile + '.missing'], 'Missing or invalid session token'],
    [[], 'Missing or invalid session token', { readFileFn: () => { throw new Error(f.tokenFile); } }],
    [[], 'Missing required --file <path> argument'],
    [['--copy-to-dropbox', '--file', f.file + '.missing'], 'Copy to dropbox failed']
  ]) {
    assertFailure(f, await f.run(args, fetchImpl, deps), message);
  }
  writeFileSync(f.file, '');
  assertFailure(f, await f.run(['--copy-to-dropbox', '--file', f.file], fetchImpl), 'Copy to dropbox failed');
  assert.equal(calls, 0);
});

test('watch shares redirect rejection, preserves dedup and sanitizes watcher diagnostics', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const calls = [];
  let watcher;
  let stopped = false;
  const result = { ok: true, dedup: true };
  const pending = f.run(['--watch', f.dropbox], async (_url, init) => {
    calls.push(init);
    if (calls.length === 1) return { ok: true, status: 200, json: async () => result };
    if (calls.length === 2) return { ok: false, status: 403, json: async () => ({ error: token }) };
    return { ok: true, status: 200, json: async () => ({ ok: 1, error: token }) };
  }, {
    signal: controller.signal,
    createWatcherFn: opts => ({ start() { watcher = opts; }, stop() { stopped = true; } })
  });
  try {
    const stablePath = join(f.dropbox, 'stable.txt');
    writeFileSync(stablePath, 'stable');
    await watcher.onStableFile(stablePath);
    await watcher.onStableFile(stablePath).catch(watcher.onError);
    await watcher.onStableFile(stablePath).catch(watcher.onError);
    watcher.onError(new Error(`${token} ${stablePath}`));
    assert.equal(calls.length, 3);
    for (const init of calls) {
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { filePath: stablePath, waitStable: false, dedup: true });
    }
    assert.deepEqual(f.stdout, [JSON.stringify(result) + '\n']);
    assert.deepEqual(f.stderr, [
      '[send-file] watch error: Publish failed with HTTP 403\n',
      '[send-file] watch error: Publish failed with HTTP 200\n',
      '[send-file] watch error: Watch failed\n'
    ]);
  } finally {
    controller.abort();
  }
  assert.equal((await pending).ok, true);
  assert.equal(stopped, true);
});

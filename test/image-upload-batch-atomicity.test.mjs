import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTeamServer } from '../server.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const seed = 'quota.bin';

async function isolatedGateway(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'image-batch-'));
  const dataDir = join(root, 'data'), dropboxDir = join(root, 'dropbox');
  fs.mkdirSync(dropboxDir);
  let app;
  const savedHost = process.env.MY_AI_TEAM_HOST;
  process.env.MY_AI_TEAM_HOST = '127.0.0.1';
  try {
    app = createTeamServer({
      port: 0, allowLan: false, dataDir, dropboxDir,
      teamConfig: JSON.parse(fs.readFileSync(new URL('../config/team.json', import.meta.url), 'utf8')),
      runner: async () => { throw new Error('Unexpected runner call'); },
      wowProbeFn: async () => ({ running: false, matched: [], unknown: false }),
      enableObligationScheduler: false, enableAutoMemoryScheduler: false, enableDropboxWatcher: false
    });
  } finally {
    if (savedHost === undefined) delete process.env.MY_AI_TEAM_HOST;
    else process.env.MY_AI_TEAM_HOST = savedHost;
  }
  t.after(async () => {
    try { await app.stop(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const { url } = await app.start();
  assert.equal(app.server.address().address, '127.0.0.1');
  const post = (path, body, headers = {}) => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  const link = await post('/api/guest-links', { label: 'Image batch', ttlHours: 24, dailyTurnLimit: 5 },
    { Authorization: `Bearer ${app.token}` });
  const { roomId, token, passcode } = await link.json();
  assert.equal(link.status, 201);
  const auth = await post('/api/guest/auth', { token, passcode });
  await auth.arrayBuffer();
  assert.equal(auth.status, 200);
  const cookie = /\b(my_ai_team_guest_session=[^;,\s]+)/.exec(auth.headers.get('set-cookie'));
  assert.ok(cookie, 'expected a guest session cookie');

  // Seed persisted document bytes before the room quota is first read. Leave space for three PNGs.
  const dir = join(dataDir, 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, seed), '');
  fs.truncateSync(join(dir, seed), 25 * 1024 * 1024 - 3 * png.length);
  fs.writeFileSync(join(dir, `${seed}.meta.json`), JSON.stringify({ roomId }));
  const upload = async names => {
    const body = new FormData();
    for (const name of names) body.append('files', new Blob([png], { type: 'image/png' }), name);
    const res = await fetch(`${url}/api/uploads`, { method: 'POST', headers: { Cookie: cookie[1] }, body });
    return { status: res.status, body: await res.json() };
  };
  const db = app.ledgers.teamDb;
  const rows = () => db.prepare('SELECT * FROM uploads ORDER BY rowid').all();
  return { db, dir, roomId, rows, upload };
}

function assertSuccess({ status, body }, names) {
  assert.equal(status, 200);
  assert.equal(body.uploads.length, names.length);
  const uploads = names.map((name, i) => {
    const id = body.uploads[i].id;
    return { id, url: `/api/uploads/${id}`, mime: 'image/png', name, size: png.length };
  });
  assert.deepEqual(body, { ok: true, upload: uploads[0], uploads });
  return uploads;
}

function assertStored(gateway, uploads) {
  const rows = gateway.rows();
  const ids = uploads.map(upload => upload.id);
  assert.deepEqual(rows.map(row => row.upload_id), ids);
  assert.deepEqual(fs.readdirSync(gateway.dir).sort(), [seed, `${seed}.meta.json`, ...ids].sort());
  for (const [i, row] of rows.entries()) {
    assert.equal(row.room_id, gateway.roomId);
    assert.equal(row.stored_name, uploads[i].id);
    assert.equal(row.original_name, uploads[i].name);
    assert.equal(row.mime_type, 'image/png');
    assert.equal(row.byte_size, png.length);
    assert.equal(row.sha256, createHash('sha256').update(png).digest('hex'));
    assert.deepEqual(fs.readFileSync(join(gateway.dir, row.stored_name)), png);
  }
}

const names = ['first.png', 'second.png'];
test('a successful guest image batch persists both files and rows', async t => {
  const gateway = await isolatedGateway(t);
  assertStored(gateway, assertSuccess(await gateway.upload(names), names));
});

for (const fault of ['insert', 'partial write', 'existing name']) {
  test(`second image ${fault} failure preserves prior state and permits retry`, async t => {
    const gateway = await isolatedGateway(t);
    const { upload, db, dir } = gateway;
    const prior = assertSuccess(await upload(['prior.png']), ['prior.png']);
    assertStored(gateway, prior);
    const before = gateway.rows();
    let collision, calls = 0;
    if (fault === 'insert') {
      db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON uploads
        WHEN NEW.original_name = 'second.png' AND EXISTS (SELECT 1 FROM uploads WHERE original_name = 'first.png')
        BEGIN SELECT RAISE(ABORT, 'synthetic second insert'); END`);
    } else if (fault === 'partial write') {
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (fd, bytes, ...options) => {
        if (Number.isInteger(fd) && Buffer.isBuffer(bytes) && bytes.equals(png) && ++calls === 2) {
          write(fd, bytes.subarray(0, 8), ...options);
          throw new Error('synthetic partial write');
        }
        return write(fd, bytes, ...options);
      });
    } else {
      const open = fs.openSync, targetDir = fs.realpathSync.native(dir);
      t.mock.method(fs, 'openSync', (path, flags, ...options) => {
        if (flags === 'wx' && dirname(path) === targetDir && ++calls === 2) {
          collision = path;
          fs.writeFileSync(path, 'occupied');
        }
        return open(path, flags, ...options);
      });
    }

    try {
      syncBuiltinESMExports();
      assert.deepEqual(await upload(names), { status: 500, body: { ok: false, error: 'Internal Server Error' } });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    if (fault === 'partial write') assert.equal(calls, 2);
    if (fault === 'existing name') {
      assert.equal(fs.readFileSync(collision, 'utf8'), 'occupied');
      fs.unlinkSync(collision);
    }
    assert.deepEqual(gateway.rows(), before);
    assertStored(gateway, prior);
    db.exec('DROP TRIGGER IF EXISTS fail_second');
    const retried = assertSuccess(await upload(names), names);
    assertStored(gateway, [...prior, ...retried]);
    // The failed batch cost no quota; the retry used the last two images' worth.
    assert.equal((await upload(['over-quota.png'])).status, 413);
    assertStored(gateway, [...prior, ...retried]);
  });
}

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDropboxDirReady, normalizePushResult } from '../lib/desktop-console.mjs';
import { createTeamServer } from '../server.mjs';

test('desktop pushes preserve confirmed receipts and reject unconfirmed publisher results', () => {
  const receipt = { ok: true, artifact: { artifactId: 'fixture' }, message: { seq: 1 } };
  assert.deepEqual(normalizePushResult(receipt), { ...receipt, deduped: false });
  for (const flag of ['deduped', 'duplicate', 'skipped']) {
    const result = { ...receipt, [flag]: true };
    assert.deepEqual(normalizePushResult(result), { ...result, deduped: true });
  }
  for (const result of [undefined, false, {}, { ok: false, deduped: true }, { ok: 'true', error: 'fixture detail' }, { ok: 1 }]) {
    assert.throws(() => normalizePushResult(result), { status: 500, message: 'Artifact publication not confirmed' });
  }
});

test('string false cannot opt into watching, and global disable wins over explicit true', async () => {
  const baseCfg = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const workDir = mkdtempSync(join(tmpdir(), 'dropbox-contract-'));
  const prevWatch = process.env.MY_AI_TEAM_DROPBOX_WATCH;
  const prevDisable = process.env.MY_AI_TEAM_DISABLE_DROPBOX;
  const assertOff = async (artifacts, enableDropboxWatcher) => {
    const app = createTeamServer({
      teamConfig: { ...baseCfg, artifacts },
      dataDir: mkdtempSync(join(workDir, 'data-')),
      dropboxDir: join(workDir, 'box'),
      port: 0,
      enableDropboxWatcher
    });
    try {
      assert.equal(app.dropboxWatcher, null);
    } finally {
      await app.stop();
    }
  };
  try {
    delete process.env.MY_AI_TEAM_DROPBOX_WATCH;
    delete process.env.MY_AI_TEAM_DISABLE_DROPBOX;
    await assertOff({ watchEnabled: 'false' });
    await assertOff({ watchDropbox: 'false' });
    await assertOff({ watchEnabled: true }, 'false');

    process.env.MY_AI_TEAM_DROPBOX_WATCH = '1';
    process.env.MY_AI_TEAM_DISABLE_DROPBOX = '1';
    await assertOff({ watchEnabled: true }, true);
  } finally {
    if (prevWatch === undefined) delete process.env.MY_AI_TEAM_DROPBOX_WATCH;
    else process.env.MY_AI_TEAM_DROPBOX_WATCH = prevWatch;
    if (prevDisable === undefined) delete process.env.MY_AI_TEAM_DISABLE_DROPBOX;
    else process.env.MY_AI_TEAM_DISABLE_DROPBOX = prevDisable;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('an absent or blank Dropbox write directory neither selects cwd nor creates a directory', () => {
  const cwd = process.cwd();
  const workDir = mkdtempSync(join(tmpdir(), 'dropbox-blank-'));
  try {
    process.chdir(workDir);
    for (const dir of [undefined, null, '', '   ']) {
      assert.throws(() => ensureDropboxDirReady(dir), { status: 400 });
    }
    assert.deepEqual(readdirSync(workDir), []);
  } finally {
    process.chdir(cwd);
    rmSync(workDir, { recursive: true, force: true });
  }
});

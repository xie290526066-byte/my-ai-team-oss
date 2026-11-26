import assert from 'node:assert/strict';
import {
  closeSync, fstatSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_DOC_CHARS, matchesValidatedDocFileIdentity, resolveValidatedDocAttachment, saveValidatedDoc
} from '../lib/doc-extract.mjs';

const text = 'Replay notes.';

function savedDoc(t) {
  const dir = mkdtempSync(join(tmpdir(), 'doc-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { id } = saveValidatedDoc(dir, {
    buffer: Buffer.from(text), ext: '.txt', name: 'notes.txt', text, roomId: 'room-1'
  });
  return { dir, id };
}

test('replay reads an ordinary saved document synchronously', t => {
  const { dir, id } = savedDoc(t);
  const doc = resolveValidatedDocAttachment(dir, id);
  assert.equal(doc.id, id);
  assert.equal(doc.text, text);
  assert.equal(doc.charCount, text.length);
  assert.equal(doc.name, 'notes.txt');
  assert.equal(doc.roomId, 'room-1');
});

test('absent or corrupt metadata is optional, but stored text is required', t => {
  const { dir, id } = savedDoc(t);
  const meta = join(dir, `${id}.meta.json`);
  unlinkSync(meta);
  const replay = () => resolveValidatedDocAttachment(dir, { id, name: 'fallback.txt' });
  for (const corrupt of [false, true]) {
    if (corrupt) writeFileSync(meta, '{');
    const doc = replay();
    assert.equal(doc.text, text);
    assert.equal(doc.roomId, null);
    assert.equal(doc.name, 'fallback.txt');
    assert.equal(doc.size, Buffer.byteLength(text));
  }
  unlinkSync(join(dir, `${id}.txt`));
  assert.throws(replay, { status: 400, code: 'DOC_NOT_FOUND' });
});

test('text and metadata enforce their byte bounds before cleaning or parsing', t => {
  const { dir, id } = savedDoc(t);
  const txt = join(dir, `${id}.txt`);
  const meta = join(dir, `${id}.meta.json`);
  const textLimit = MAX_DOC_CHARS * 4 + 4096;
  const metaLimit = 64 * 1024;
  const replay = () => resolveValidatedDocAttachment(dir, id);
  writeFileSync(txt, text.padEnd(textLimit));
  writeFileSync(meta, '{"roomId":"bounded"}'.padEnd(metaLimit));
  assert.equal(replay().roomId, 'bounded');
  writeFileSync(txt, text.padEnd(textLimit + 1));
  assert.throws(replay, { status: 400, code: 'DOC_SIZE_INVALID' });
  writeFileSync(txt, text);
  writeFileSync(meta, ' '.repeat(metaLimit + 1));
  assert.throws(replay, { status: 400, code: 'DOC_SIZE_INVALID' });
});

test('a missing Windows path device needs a matching descriptor witness', t => {
  const { dir, id } = savedDoc(t);
  const path = realpathSync.native(join(dir, `${id}.txt`));
  const fd = openSync(path, 'r');
  try {
    const before = lstatSync(path, { bigint: true });
    const opened = fstatSync(fd, { bigint: true });
    const noPathDev = { ...before, isFile: () => before.isFile(), dev: 0n };
    assert.equal(matchesValidatedDocFileIdentity(path, noPathDev, opened, 'win32'), opened.dev !== 0n);
    for (const mismatch of [
      { dev: opened.dev + 1n }, { dev: 0n }, { ino: opened.ino + 1n }, { size: opened.size + 1n },
      { mtimeNs: opened.mtimeNs + 1n }, { nlink: 2n }, { isFile: () => false }
    ]) {
      const changed = { ...opened, isFile: () => opened.isFile(), ...mismatch };
      assert.equal(matchesValidatedDocFileIdentity(path, noPathDev, changed, 'win32'), false);
    }
  } finally {
    closeSync(fd);
  }
});

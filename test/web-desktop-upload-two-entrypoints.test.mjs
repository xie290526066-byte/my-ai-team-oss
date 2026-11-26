import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const handlers = ['pcPushReplyError', 'uploadFileToPcConsole', 'pushDropboxFile'].map(name => {
  const fn = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
  assert.ok(fn, `missing handler ${name}`);
  return fn[0];
}).join('\n');

async function attempt(entry, roomId, status, body, whilePending = el => el, initialCaption = 'keep me') {
  let requests = 0, refreshes = 0, syncs = 0;
  const feedback = [];
  let caption = { value: initialCaption };
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const appState = { pcConsoleUpload: { active: false }, pcConsolePushingDropbox: new Set() };
  const parse = (text, fallback) => {
    try { return JSON.parse(text); } catch { return fallback; }
  };
  class Xhr {
    open() {}
    setRequestHeader() {}
    addEventListener(name, callback) { if (name === 'load') this.onload = callback; }
    async send() {
      requests++;
      await held;
      this.status = status;
      this.responseText = body;
      this.onload();
    }
  }
  const ctx = vm.createContext({
    appState, document: { getElementById: id => id === 'pcPushCaptionInput' ? caption : null },
    isPcConsoleAllowed: () => true, getPcConsoleSelectedRoomId: () => roomId,
    MAX_PC_PUSH_BYTES: 1024, DANGEROUS_PC_PUSH_EXT_RE: /[.]exe$/i,
    XMLHttpRequest: entry === 'upload/XHR' ? Xhr : undefined, safeJsonParse: parse,
    api: entry === 'upload/XHR' ? undefined : async () => {
      requests++;
      await held;
      if (status === 401) throw new Error('Unauthorized');
      const reply = parse(body, null);
      return reply && { ...reply, _httpStatus: status };
    },
    lastAuthError: false, stopAllRealtime() {}, updatePcUploadProgressUi() {},
    showToast: (_, kind) => feedback.push(kind),
    loadPcConsoleStatus: () => refreshes++, pollDeltaSync: () => syncs++
  });
  vm.runInContext(handlers, ctx);
  const completion = entry === 'dropbox'
    ? ctx.pushDropboxFile('note.txt')
    : ctx.uploadFileToPcConsole({ name: 'note.txt', type: 'text/plain', size: 4 });
  assert.equal(requests, roomId ? 1 : 0);
  caption = whilePending(caption);
  release();
  await completion;
  assert.equal(appState.pcConsoleUpload.active, false);
  assert.equal(appState.pcConsolePushingDropbox.size, 0);
  return { requests, caption: caption.value, feedback, refreshes, syncs };
}

for (const entry of ['upload/XHR', 'upload/fetch', 'dropbox']) {
  test(`${entry}: held confirmation clears only the unchanged original input`, async () => {
    const initial = ' keep me ';
    const send = async whilePending => {
      const { caption, feedback } = await attempt(entry, 'alpha', 201, '{"ok":true}', whilePending, initial);
      assert.deepEqual(feedback, ['ok']);
      return caption;
    };
    assert.equal(await send(el => el), '');
    for (const newer of ['next caption', 'keep me']) {
      assert.equal(await send(el => {
        el.value = newer;
        return el;
      }), newer);
    }
    let original;
    assert.equal(await send(el => {
      original = el;
      return { value: el.value };
    }), initial);
    assert.equal(original.value, initial);
  });
  for (const [label, room, status, body, kind] of [
    ['no room', '', 200, '{"ok":true}', 'warn'],
    ['empty body', 'alpha', 204, '', 'error'],
    ['invalid JSON', 'alpha', 200, '{', 'error'],
    ['missing confirmation', 'alpha', 200, '{}', 'error'],
    ['application failure', 'alpha', 200, '{"ok":false}', 'error'],
    ['non-boolean confirmation', 'alpha', 200, '{"ok":"true"}', 'error'],
    ['missing transport status', 'alpha', undefined, '{"ok":true}', 'error'],
    ['failed transport', 'alpha', 500, '{"ok":true}', 'error'],
    ['unauthorized', 'alpha', 401, '', 'error'],
    ['confirmed', 'alpha', 201, '{"ok":true}', 'ok']
  ]) {
    test(`${entry}: ${label}`, async () => {
      const success = kind === 'ok';
      assert.deepEqual(await attempt(entry, room, status, body), {
        requests: room ? 1 : 0, caption: success ? '' : 'keep me', feedback: [kind],
        refreshes: success ? 1 : 0, syncs: success ? 1 : 0
      });
    });
  }
}

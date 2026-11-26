import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
function handlers(names, globals) {
  const ctx = vm.createContext(globals);
  for (const name of names) {
    const fn = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(fn, `missing handler ${name}`);
    vm.runInContext(fn[0], ctx, { filename: `app.js:${name}` });
  }
  return ctx;
}

test('typing / in a room named constructor offers configured and global commands', () => {
  const appState = { slashState: { open: false } };
  const room = { room_id: 'constructor', slashCommands: [{ cmd: '/custom' }] };
  const ctx = handlers(['getRoomSlashCommands', 'getSlashCandidates', 'updateSlashPopupFromInput'], {
    appState, getActiveRoomObj: () => room,
    FALLBACK_ROOM_SLASH_COMMANDS: { main: [{ cmd: '/brief' }] },
    GLOBAL_SLASH_COMMANDS: [{ cmd: '/pause', kind: 'command' }],
    document: { getElementById: id => id === 'chatInput' ? { value: '/', selectionStart: 1 } : null },
    clearSlashBlurTimer() {}, closeMentionPopup() {}, renderSlashPopup() {}
  });
  ctx.updateSlashPopupFromInput();
  assert.equal(appState.slashState.open, true);
  assert.deepEqual(Array.from(appState.slashState.items, item => item.cmd), ['/custom', '/pause']);
});

function exportUI(message, fullResponse) {
  const target = { seq: 7, sender_kind: 'human', ...message };
  const requests = [], downloads = [], toasts = [];
  const blobs = new Map();
  const ctx = handlers(['expandFullMessage', 'downloadMessageMarkdown'], {
    appState: { inFlightFullMsgs: new Set() },
    findMessageBySeq: seq => seq === target.seq ? target : null,
    getMessageMeta: () => ({}), renderChat() {},
    api: async url => { requests.push(url); return fullResponse; },
    showToast: (text, kind) => toasts.push([text, kind]),
    postNativeMediaAction: () => false,
    copyTextToClipboard: () => assert.fail('unexpected clipboard fallback'),
    Blob, URL: class {
      static createObjectURL(blob) {
        const href = `blob:https://example.org/${blobs.size}`;
        blobs.set(href, blob);
        return href;
      }
    },
    document: {
      body: { appendChild() {} },
      createElement(tag) {
        assert.equal(tag, 'a');
        return { click() { downloads.push({ name: this.download, blob: blobs.get(this.href) }); } };
      }
    }
  });
  return { download: () => ctx.downloadMessageMarkdown(target.seq), requests, downloads, toasts };
}

const preview = { content: 'Preview', contentTruncated: true };

test('failed full-text retrieval reports the failure without downloading the preview', async () => {
  const ui = exportUI(preview, { ok: false, error: 'Unavailable' });
  assert.equal(await ui.download(), false);
  assert.deepEqual(ui.requests, ['/api/messages/7/full']);
  assert.deepEqual(ui.downloads, []);
  assert.deepEqual(ui.toasts, [['加载全文失败：Unavailable', 'error']]);
});

async function checkDownload(ui, expectedText) {
  assert.equal(await ui.download(), true);
  assert.equal(ui.downloads.length, 1);
  const [{ name, blob }] = ui.downloads;
  assert.equal(name, 'msg-7-me.md');
  assert.equal(blob.type, 'text/markdown;charset=utf-8');
  assert.equal(await blob.text(), expectedText);
  assert.deepEqual(ui.toasts, [['已导出 msg-7-me.md', 'ok']]);
}

test('successful full-text retrieval downloads the full Markdown, not the preview', async () => {
  const fullText = '# Full message\n\nExample text.';
  const ui = exportUI(preview, { ok: true, content: fullText });
  await checkDownload(ui, fullText);
  assert.deepEqual(ui.requests, ['/api/messages/7/full']);
});

test('already-complete Markdown downloads without a full-text request', async () => {
  const ui = exportUI({ content: 'Complete message' });
  await checkDownload(ui, 'Complete message');
  assert.deepEqual(ui.requests, []);
});

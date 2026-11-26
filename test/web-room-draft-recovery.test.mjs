import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the production handlers without running page startup or making requests.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
function harness(names, overrides = {}) {
  const elements = new Map(['chatInput', 'sendBtn', 'pcPushRoomSelect'].map(id => [id, {
    value: '', dataset: {}, setAttribute(name, value) { this[name] = value; }
  }]));
  const storage = new Map();
  const noop = () => {};
  const appState = {
    activeRoom: 'alpha', rooms: [], inactiveComposers: new Map(), loadedRooms: new Set(['alpha', 'beta']),
    unreadByRoom: {}, roomLoadErrorByRoom: {}, replyModeIntents: new Map(), failedSends: [],
    uploadedImages: [], uploadedDocs: [], uploadingCount: 0, uploadingDocCount: 0,
    quote: null, pendingRetryRoomId: null, pendingRetryClientMsgId: null, lastSeq: 7
  };
  const ctx = vm.createContext({
    appState, document: { getElementById: id => elements.get(id) ?? null }, window: { location: {} },
    localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
    initialDraftRestored: true, pendingRoomDeepLink: '', URLSearchParams, HAS_BROWSER_EVENTS: false,
    autoResizeChatInput: noop, renderAttachBar: noop, renderDraftTargets: noop, renderQuoteBar: noop,
    renderChat: noop, renderSidebar: noop, renderQuickChips: noop, renderReplyModeBar: noop,
    closeRoomSearch: noop, closeMentionPopup: noop, closeSlashPopup: noop, closeMobileSidebar: noop,
    showToast: noop, MAX_UPLOAD_FILES: 4, MAX_UPLOAD_DOCS: 4, SEND_MESSAGE_TIMEOUT_MS: 500,
    ...overrides
  });
  for (const name of new Set(('draftStorageKey saveRoomDraft loadRoomDraft roomComposer switchComposerRoom selectRoom ' + names).trim().split(/\s+/))) {
    const fn = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(fn, `missing handler ${name}`);
    vm.runInContext(fn[0], ctx, { filename: `app.js:${name}` });
  }
  return ctx;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('startup and desktop targets come from real rooms; deep links retain their drafts', () => {
  const h = harness('applyBootstrapPayload parseRoomIdFromHash applyRoomHashIfPresent getPcConsoleRoomOptions getPcConsoleSelectedRoomId', {
    renderPrincipalModeUi() {}, initialDraftRestored: false
  });
  h.replaceSnapshotRooms = rooms => { h.appState.rooms = rooms; };
  const rooms = [{ room_id: 'alpha' }, { room_id: 'beta' }];
  h.appState.activeRoom = 'absent';
  h.applyBootstrapPayload({ rooms });
  assert.equal(h.appState.activeRoom, 'alpha');
  h.saveRoomDraft('alpha', 'stored before bootstrap');
  h.saveRoomDraft('beta', 'linked draft');
  assert.equal(h.applyRoomHashIfPresent('#room=beta'), true);
  assert.equal(h.document.getElementById('chatInput').value, 'linked draft');
  assert.equal(h.loadRoomDraft('alpha'), 'stored before bootstrap');
  h.document.getElementById('pcPushRoomSelect').value = 'absent';
  assert.deepEqual(Array.from(h.getPcConsoleRoomOptions(), r => r.room_id), ['alpha', 'beta']);
  assert.equal(h.getPcConsoleSelectedRoomId(), 'beta');
  h.appState.rooms = [];
  assert.equal(h.getPcConsoleSelectedRoomId(), '');
});

test('compression, web document upload and native share finish in their initiating room', { timeout: 5000 }, async () => {
  const compression = deferred();
  const threeRequests = deferred();
  const pending = [];
  class FormStub extends Map { append(k, v) { this.set(k, v); } }
  const h = harness('uploadImageBatch uploadDocBatch receiveNativeShareImages canSendCurrentDraft', {
    FormData: FormStub, normalizeImageMime: () => 'image/png', detectDocExtension: () => '.txt',
    ALLOWED_IMAGE_MIMES: new Set(['image/png']), SAFE_UPLOAD_URL_RE: /^\/fixture\//,
    CLIENT_COMPRESS_THRESHOLD_BYTES: 1, MAX_UPLOAD_BATCH_BYTES: 100, MAX_UPLOAD_FILE_BYTES: 100, MAX_UPLOAD_DOC_BYTES: 100,
    compressImageIfNeeded: () => compression.promise,
    api(path, { body }) {
      const result = deferred();
      pending.push({ room: body instanceof FormStub ? body.get('roomId') : JSON.parse(body).roomId, result, path });
      if (pending.length === 3) threeRequests.resolve();
      return result.promise;
    }
  });
  const image = { name: 'sample.png', type: 'image/png', size: 2 };
  const web = h.uploadImageBatch([image]);
  const doc = h.uploadDocBatch([{ name: 'sample.txt', size: 2 }]);
  const native = h.receiveNativeShareImages([{ name: image.name, mime: image.type, dataBase64: 'YQ==' }]);
  h.selectRoom('beta');
  assert.equal(h.appState.uploadingCount + h.appState.uploadingDocCount, 0);
  const input = h.document.getElementById('chatInput');
  input.value = 'beta text';
  assert.equal(h.canSendCurrentDraft(), true);
  compression.resolve(image);
  await threeRequests.promise;
  assert.equal(pending.length, 3);
  for (const [i, p] of pending.entries()) {
    assert.equal(p.room, 'alpha');
    p.result.resolve(p.path.endsWith('/docs') ? { ok: true, doc: { id: 'd' } } : { ok: true, upload: { id: `i${i}`, url: '/fixture/image' } });
  }
  await Promise.all([web, doc, native]);
  assert.equal(h.appState.uploadedImages.length + h.appState.uploadedDocs.length, 0);
  h.selectRoom('alpha');
  assert.equal(h.appState.uploadedImages.length, 2);
  assert.equal(h.appState.uploadedDocs[0].id, 'd');
  assert.equal(h.appState.uploadingCount + h.appState.uploadingDocCount, 0);
  h.selectRoom('beta');
  assert.equal(input.value, 'beta text');
});

test('delayed native text appends to the handoff draft without touching the active composer', async () => {
  const h = harness('getNativeImageShareRoomId receiveNativeShare', { updateMentionPopupFromInput() {} });
  h.appState.rooms = [{ room_id: 'alpha' }, { room_id: 'beta' }];
  const input = h.document.getElementById('chatInput');
  input.value = 'alpha note';
  const roomId = h.getNativeImageShareRoomId();
  const handoff = deferred();
  const delivery = handoff.promise.then(text => h.receiveNativeShare({ roomId, text }, true));
  h.selectRoom('beta');
  input.value = 'beta note';
  let focused = 0;
  input.focus = () => { focused++; };
  assert.equal(h.receiveNativeShare({ roomId: 'gone', text: 'sample' }, true), false);
  assert.equal(h.receiveNativeShare({ text: 'sample' }, true), false);
  assert.equal(h.loadRoomDraft('gone'), '');
  handoff.resolve('shared note');
  assert.equal(await delivery, true);
  assert.equal(h.loadRoomDraft('alpha'), 'alpha note\nshared note');
  assert.equal(h.appState.activeRoom, 'beta');
  assert.equal(input.value, 'beta note');
  assert.equal(focused, 0);
  assert.equal(h.receiveNativeShare({ roomId: 'beta', text: 'same room' }, true), true);
  assert.equal(h.receiveNativeShare('legacy note'), true);
  assert.equal(input.value, 'beta note\nsame room\nlegacy note');
  assert.equal(h.loadRoomDraft('beta'), input.value);
});

test('delayed native image delivery uses the handoff room and its attachment budget', async () => {
  const requests = [];
  const h = harness('getNativeImageShareRoomId receiveNativeShareImages', {
    MAX_UPLOAD_FILES: 1, MAX_UPLOAD_FILE_BYTES: 8, MAX_UPLOAD_BATCH_BYTES: 8,
    normalizeImageMime: mime => mime, ALLOWED_IMAGE_MIMES: new Set(['image/png']), SAFE_UPLOAD_URL_RE: /^\/fixture\//,
    api: async (path, options) => {
      requests.push([path, JSON.parse(options.body).roomId, h.roomComposer('alpha').uploadingCount, h.appState.uploadingCount]);
      return { ok: true, upload: { id: 'shared', url: '/fixture/image' } };
    }
  });
  h.appState.rooms = [{ room_id: 'alpha' }, { room_id: 'beta' }];
  h.pendingRoomDeepLink = 'beta';
  assert.equal(h.getNativeImageShareRoomId(), 'beta');
  h.pendingRoomDeepLink = 'gone';
  assert.equal(h.getNativeImageShareRoomId(), null);
  h.pendingRoomDeepLink = '';
  const roomId = h.getNativeImageShareRoomId();
  assert.equal(roomId, 'alpha');
  const read = deferred();
  const delivered = read.promise.then(files => h.receiveNativeShareImages({ roomId, files }));
  h.selectRoom('beta');
  const files = [{ name: 'sample.png', mime: 'image/png', dataBase64: 'YQ==' }];
  assert.equal(await h.receiveNativeShareImages({ roomId: 'gone', files }), false);
  assert.equal(await h.receiveNativeShareImages({ files }), false);
  assert.equal(requests.length, 0);
  h.appState.uploadedImages.push({ id: 'beta-image' }); // Full active room must not block alpha.
  read.resolve(files);
  assert.equal(await delivered, true);
  assert.deepEqual(requests, [['/api/uploads', 'alpha', 1, 0]]);
  assert.equal(h.appState.activeRoom, 'beta');
  assert.equal(h.appState.uploadedImages.length, 1);
  assert.equal(h.appState.uploadedImages[0].id, 'beta-image');
  assert.equal(h.roomComposer('alpha').uploadedImages[0].id, 'shared');
  assert.equal(h.roomComposer('alpha').uploadingCount, 0);
});

for (const changed of [false, true]) {
  test(`Edit Draft then Retry consumes only the settled draft (changed=${changed})`, async () => {
    const posted = [];
    const reply = deferred();
    const started = deferred();
    const h = harness('restoreFailedSend retryFailedSend finalizeSettledFailedSend matchesFailedDraft sendMessage canSendCurrentDraft syncSendButtonState', {
      pollDeltaSync: async () => true, isFailedSendAlreadyDelivered: () => false,
      generateClientMsgId: () => 'fresh-id', clearQuote() { h.appState.quote = null; },
      api(path, options) {
        posted.push(JSON.parse(options.body));
        started.resolve();
        return posted.length === 1 ? reply.promise : Promise.resolve({ ok: true });
      }
    });
    const input = h.document.getElementById('chatInput');
    h.appState.failedSends.push({ id: 'failure', clientMsgId: 'original-id', roomId: 'alpha', content: 'original', rawText: 'original', quote: null,
      attachments: [{ id: 'img' }], docAttachments: [{ id: 'doc' }], retrying: false });
    h.restoreFailedSend('failure');
    assert.equal(input.value, 'original');
    const retry = h.retryFailedSend('failure');
    await started.promise;
    if (changed) h.appState.uploadedDocs.push({ id: 'new-doc' }); // Same text, different payload.
    h.selectRoom('beta');
    input.value = 'unrelated';
    reply.resolve({ ok: true });
    await retry;
    assert.equal(input.value, 'unrelated');
    h.selectRoom('alpha');
    assert.equal(input.value, changed ? 'original' : '');
    assert.equal(h.appState.uploadedImages.length, changed ? 1 : 0);
    assert.equal(h.appState.uploadedDocs.length, changed ? 2 : 0);
    assert.equal(h.appState.failedSends.length, 0);
    assert.equal(h.appState.pendingRetryClientMsgId, null);
    assert.equal(h.appState.pendingRetryRoomId, null);
    if (!changed) input.value = 'fresh';
    await h.sendMessage();
    assert.deepEqual(posted.map(p => p.clientMsgId), ['original-id', 'fresh-id']);
  });
}

test('truncation does not acknowledge a gap until snapshot recovery succeeds', async () => {
  const timers = [];
  const connects = [];
  const attempts = [false, false, true];
  let closed = false;
  const h = harness('handleTruncated refreshStreamSnapshot scheduleSseReconnect', {
    eventSource: { close() { closed = true; } }, sseReconnectTimer: null, sseErrorCount: 0,
    pendingGuestInviteGate: false, isOffline: false, lastAuthError: false, markSseDataFrame() {},
    stopSseWatchdog() {}, stopFallbackPoller() {}, clearAllStreams: () => false, safeJsonParse: JSON.parse,
    setConnState() {}, refreshState: async () => attempts.shift(), connectSse: () => connects.push(h.appState.lastSeq),
    setTimeout(fn) { timers.push(fn); return 1; }
  });
  await h.handleTruncated({ data: '{"latestSeq":33}' });
  assert.equal(closed, true);
  assert.equal(h.appState.lastSeq, 7);
  await timers.shift()();
  assert.equal(h.appState.lastSeq, 7);
  assert.equal(connects.length, 0);
  await timers.shift()();
  assert.deepEqual(connects, [33]);
  assert.equal(timers.length, 0);
});

test('invite import and cleanup agree on separators, encoding and fragment precedence', () => {
  const location = new URL('https://example.com/guest?keep=x&guest=query-placeholder&token=a#room=beta#%67Uest=fragment%2Dplaceholder&TOKEN=b');
  const h = harness('stripSensitiveParamsFromLocation', { window: { location, history: {
    replaceState(_state, _title, path) { location.href = new URL(path, location).href; }
  } } });
  assert.equal(h.stripSensitiveParamsFromLocation(), 'fragment-placeholder');
  assert.equal(location.pathname + location.search + location.hash, '/guest?keep=x#room=beta');
  assert.equal(h.stripSensitiveParamsFromLocation(), '');
  location.search = '?guest=query-placeholder';
  assert.equal(h.stripSensitiveParamsFromLocation(), 'query-placeholder');
  assert.equal(location.hash, '#room=beta');
  assert.equal(location.search, '');
});

test('pause only clears streams and reports success for a confirmed response', async () => {
  const cleared = [], kinds = [];
  const responses = [null, { ok: false, error: 'fixture rejection' }, { ok: true, _httpStatus: 500 }, { ok: true, killed: 0, _httpStatus: 200 }];
  const h = harness('pauseAllNow', {
    api: async () => responses.shift(), clearStreamsForRoom: id => cleared.push(id),
    renderStreamingPreviews() {}, refreshState: async () => true, showToast: (_message, kind) => kinds.push(kind)
  });
  for (let i = 0; i < 3; i++) await h.pauseAllNow();
  assert.deepEqual(cleared, []);
  await h.pauseAllNow();
  assert.deepEqual(cleared, ['alpha']);
  assert.deepEqual(kinds, ['error', 'error', 'error', 'ok']);
});

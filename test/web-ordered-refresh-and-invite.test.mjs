import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function install(ctx, names) {
  for (const name of names.split(' ')) {
    const fn = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(fn, name);
    vm.runInContext(fn[0], ctx, { filename: `app.js:${name}` });
  }
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const row = (seq, content = String(seq), room_id = 'alpha') => ({ seq, content, room_id, sender_kind: 'human' });
function recovery(readRoomSnapshot) {
  const timers = [];
  const appState = { activeRoom: 'alpha', lastSeq: 10, messagesByRoom: { alpha: [row(4)] },
    loadedRooms: new Set(), roomLoadErrorByRoom: {}, pendingActions: [] };
  const noop = () => {};
  const ctx = vm.createContext({ appState, readRoomSnapshot, timers, setTimeout: fn => timers.push(fn),
    document: { getElementById: () => null }, pendingGuestInviteGate: false, streamFrameSeq: 0,
    lastAuthError: false, isOffline: false, syncInFlight: false, syncInFlightPromise: null, postSendRoomId: '',
    replaceSnapshotRooms: rooms => { appState.rooms = rooms; }, setPageLoadState: noop,
    clearStaleStreamsBeforeSeq: noop, notifyForIncomingMessage: noop, renderPrincipalModeUi: noop,
    renderSidebar: noop, renderReplyModeBar: noop, renderQuickChips: noop, renderChat: noop, renderDraftTargets: noop });
  install(ctx, 'applyBootstrapPayload refreshState refreshStreamSnapshot mergeSyncedMessages pollDeltaSync');
  return ctx;
}

test('delayed bootstrap keeps arrivals, including a late delta below the live watermark', async () => {
  const bootstrap = deferred();
  const delta = deferred();
  const h = recovery(path => path === '/api/bootstrap' ? bootstrap.promise : delta.promise);
  const syncing = h.pollDeltaSync();
  h.mergeSyncedMessages([row(16)]);
  const refreshing = h.refreshStreamSnapshot(17);
  h.mergeSyncedMessages([row(18, 'live'), row(19, 'not in snapshot scope', 'other')]);
  delta.resolve({ messages: [row(11), row(18)], pageEndSeq: 18, hasMore: false });
  assert.equal(await syncing, true);
  bootstrap.resolve({ rooms: [{ room_id: 'alpha' }], messagesByRoom: { alpha: [row(16), row(18, 'older copy')] } });
  assert.equal(await refreshing, true);
  assert.deepEqual(Array.from(h.appState.messagesByRoom.alpha, m => [m.seq, m.content]), [[11, '11'], [16, '16'], [18, 'live']]);
  assert.equal(h.appState.messagesByRoom.other, undefined);
  assert.equal(h.appState.lastSeq, 19);
});

test('short consumed page continues and retries at its end even after a higher live row', async () => {
  const paths = [];
  const replies = [
    { messages: [row(11)], pageEndSeq: 13, hasMore: true, latestSeq: 80 },
    { ok: false },
    { messages: [row(15), row(18)], pageEndSeq: 19, hasMore: false, latestSeq: 80 }
  ];
  const h = recovery(path => { paths.push(path); return replies.shift(); });
  assert.equal(await h.pollDeltaSync(), true);
  assert.equal(h.appState.lastSeq, 13);
  h.mergeSyncedMessages([row(18, 'live')]);
  assert.equal(h.timers.length, 1);
  h.timers.shift()();
  assert.equal(await h.pollDeltaSync(), false); // Join the continuation.
  assert.equal(h.appState.lastSeq, 18);
  assert.equal(await h.pollDeltaSync(), true);
  assert.deepEqual(paths, [10, 13, 13].map(n => `/api/sync?afterSeq=${n}`));
  assert.equal(h.appState.lastSeq, 19);
  assert.deepEqual(Array.from(h.appState.messagesByRoom.alpha, m => m.content), ['4', '11', '15', 'live']);
  assert.equal(h.timers.length, 0);
});

test('legacy latestSeq is not an acknowledgement and an empty page cannot spin', async () => {
  const pages = [[row(12), { seq: 70 }], []];
  const h = recovery(() => ({ messages: pages.shift(), latestSeq: 80 }));
  assert.equal(await h.pollDeltaSync(), true);
  assert.equal(h.appState.lastSeq, 12);
  h.timers.shift()();
  assert.equal(await h.pollDeltaSync(), true);
  assert.equal(h.appState.lastSeq, 12);
  assert.equal(h.timers.length, 0);
});

test('legacy forward room fallback continues a full 120-row page', async () => {
  const h = recovery(() => ({ _httpStatus: 404 }));
  const paths = [];
  h.api = path => {
    paths.push(path);
    return { messages: paths.length === 1 ? Array.from({ length: 120 }, (_, i) => row(i + 11)) : [row(131)] };
  };
  assert.equal(await h.pollDeltaSync(), true);
  h.timers.shift()();
  assert.equal(await h.pollDeltaSync(), true);
  assert.deepEqual(paths, [10, 130].map(n => `/api/rooms/alpha/messages?afterSeq=${n}`));
  assert.equal(h.appState.lastSeq, 131);
  assert.equal(h.timers.length, 0);
});

function invite(failure) {
  const location = new URL('https://example.com/start?keep=%2F&guest=query&&n=1&ToKeN=old#room=a#tab=b&GuEsT=from%20hash#x=2&&y=%23');
  const window = { location };
  const guestTokenInput = { value: '' };
  const guestLoginErr = { textContent: '' };
  const state = { tab: 3 };
  let replacement;
  if (failure !== 'missing history') window.history = { state };
  if (window.history && failure !== 'missing method') window.history.replaceState = (value, title, path) => {
    assert.equal(guestTokenInput.value, '');
    if (failure) throw new Error(location.href);
    replacement = { value, path };
    window.location = new URL(path, location);
  };
  let mode;
  const ctx = vm.createContext({ window, URLSearchParams, pendingGuestInviteGate: false,
    document: { getElementById: id => ({ guestTokenInput, guestLoginErr })[id] }, setAuthMode: next => { mode = next; } });
  install(ctx, 'stripSensitiveParamsFromLocation');
  const init = source.match(/^let initialGuestLinkToken = stripSensitiveParamsFromLocation\(\);[\s\S]*?^\}/m);
  assert.ok(init);
  vm.runInContext(init[0], ctx);
  assert.equal(ctx.pendingGuestInviteGate, true);
  assert.equal(mode, 'guest');
  return { replacement, state, guestTokenInput, guestLoginErr };
}

test('successful cleanup preserves state, encoding and separators before importing the fragment invite', () => {
  const { replacement, state, guestTokenInput, guestLoginErr } = invite();
  assert.equal(replacement.value, state);
  assert.equal(replacement.path, '/start?keep=%2F&&n=1#room=a#tab=b#x=2&&y=%23');
  assert.equal(guestTokenInput.value, 'from hash');
  assert.equal(guestLoginErr.textContent, '');
});
for (const failure of ['missing history', 'missing method', 'throwing method']) {
  test(`invite cleanup: ${failure} leaves the token unimported with a fixed notice`, () => {
    const { replacement, guestTokenInput, guestLoginErr } = invite(failure);
    assert.equal(replacement, undefined);
    assert.equal(guestTokenInput.value, '');
    assert.equal(guestLoginErr.textContent, '无法安全清理地址栏，请移除敏感参数后重新打开页面。');
  });
}

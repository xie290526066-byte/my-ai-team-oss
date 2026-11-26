import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function handler(name, ui) {
  const match = source.match(new RegExp(`^async function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, `missing handler: ${name}`);
  return runInNewContext(`(${match[0]})`, ui);
}

const unconfirmed = '操作结果未获确认，如仍待审批请重试';
for (const [scenario, firstReply, feedback] of [
  ['offline', new TypeError('offline'), `${unconfirmed}；未能同步最新状态`],
  ['server failure', { _httpStatus: 503, ok: false }, unconfirmed],
  ['error status with a success flag', { _httpStatus: 500, ok: true }, unconfirmed],
  ['empty reply', null, unconfirmed],
  ['unspecified conflict', { _httpStatus: 409, ok: false }, unconfirmed],
  ['old epoch', { _httpStatus: 409, ok: false, reason: 'stale_epoch_or_resolved' }, '该审批请求已过期或操作已被处理']
]) {
  test(`approval: ${scenario} leaves a still-pending card actionable`, async () => {
    const id = 'card/1';
    const latestEpoch = scenario === 'old epoch' ? 2 : 1;
    const appState = {
      pendingActions: [{ action_id: id, expected_epoch: 1 }],
      inFlightActions: new Set(),
      supersededActions: new Set()
    };
    const posts = [], refreshes = [], busy = [], notices = [];
    const resolve = handler('resolveAction', {
      appState,
      api: async (path, options) => {
        posts.push([path, options.method, JSON.parse(options.body)]);
        if (posts.length > 1) return { _httpStatus: 200, ok: true };
        if (firstReply instanceof Error) throw firstReply;
        return firstReply;
      },
      refreshState: ({ preserveScroll }) => {
        refreshes.push(preserveScroll);
        if (firstReply instanceof Error && posts.length === 1) throw firstReply;
        appState.pendingActions = posts.length === 1 ? [{ action_id: id, expected_epoch: latestEpoch }] : [];
      },
      renderChat: () => busy.push(appState.inFlightActions.has(id)),
      showToast: (text, level) => notices.push([text, level])
    });

    await resolve(id, 'approve', 1);
    assert.deepEqual(refreshes, [true]);
    assert.deepEqual(notices, [[feedback, 'error']]);
    assert.deepEqual(busy, [true, false]);
    assert.equal(appState.supersededActions.has(id), false);

    await resolve(id, 'approve', appState.pendingActions[0].expected_epoch);
    assert.deepEqual(posts, [
      ['/api/actions/card%2F1/resolve', 'POST', { decision: 'approve', expectedEpoch: 1 }],
      ['/api/actions/card%2F1/resolve', 'POST', { decision: 'approve', expectedEpoch: latestEpoch }]
    ]);
    assert.deepEqual(refreshes, [true, true]);
    assert.deepEqual(notices[1], ['已确认执行，正在推进后续回复', 'ok']);
  });
}

for (const [scenario, firstReply] of [
  ['offline', new TypeError('offline')],
  ['HTTP error', new Response('{"ok":true}', { status: 503 })],
  ['empty body', new Response(null, { status: 204 })],
  ['missing boolean confirmation', new Response('{"ok":"true"}')]
]) {
  test(`guest logout: ${scenario} preserves the guest UI until a confirmed retry`, async () => {
    const principal = { kind: 'guest' };
    const appState = { isGuest: true, principal };
    const posts = [], transitions = [], notices = [];
    const logout = handler('guestLogout', {
      appState,
      fetch: async (path, options) => {
        posts.push([path, options.method, options.credentials]);
        if (posts.length > 1) return new Response('{"ok":true}');
        if (firstReply instanceof Error) throw firstReply;
        return firstReply;
      },
      setPageLoadState: state => transitions.push(`page:${state}`),
      stopAllRealtime: () => transitions.push('stop'),
      renderPrincipalModeUi: () => transitions.push('render'),
      setAuthMode: mode => transitions.push(`auth:${mode}`),
      document: { getElementById: id => ({ classList: { add: cls => transitions.push(`${id}.${cls}`) } }) },
      showToast: (text, level) => notices.push([text, level])
    });

    await logout();
    assert.equal(appState.isGuest, true);
    assert.equal(appState.principal, principal);
    assert.deepEqual(transitions, []);
    assert.deepEqual(notices, [['访客退出未获确认，请重试', 'error']]);

    await logout();
    assert.deepEqual(posts, [
      ['/api/guest/logout', 'POST', 'same-origin'],
      ['/api/guest/logout', 'POST', 'same-origin']
    ]);
    assert.equal(appState.isGuest, false);
    assert.equal(appState.principal, null);
    assert.deepEqual(transitions, ['page:login', 'stop', 'render', 'auth:guest', 'loginOverlay.show']);
  });
}

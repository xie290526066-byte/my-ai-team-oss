import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function handlers(names, globals) {
  const ctx = vm.createContext(globals);
  for (const name of names.split(' ')) {
    const fn = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(fn, `missing handler ${name}`);
    vm.runInContext(fn[0], ctx, { filename: `app.js:${name}` });
  }
  return ctx;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function searchHarness() {
  const calls = [];
  const input = { value: 'same query' };
  const h = handlers('runRoomSearch closeRoomSearch', {
    appState: { activeRoom: 'alpha', roomSearch: { open: true, results: [] } },
    document: { getElementById: () => input }, roomSearchReturnFocusEl: null,
    renders: 0, renderRoomSearchBar: () => { h.renders++; },
    api: path => { const d = deferred(); calls.push({ path, ...d }); return d.promise; }
  });
  return { h, calls, input };
}

for (const outcome of ['success', 'error response', 'rejection']) {
  test(`superseded search ignores ${outcome}, including cleanup`, async () => {
    const { h, calls, input } = searchHarness();
    const first = h.runRoomSearch();
    if (outcome === 'error response') {
      h.appState.activeRoom = 'beta';
      h.closeRoomSearch();
      h.appState.roomSearch.open = true;
      input.value = 'same query';
    }
    const current = h.runRoomSearch();
    assert.equal(calls[1].path, `/api/rooms/${h.appState.activeRoom}/messages?q=same%20query&limit=50`);
    const renders = h.renders;
    if (outcome === 'rejection') calls[0].reject(new Error('stale'));
    else calls[0].resolve({ ok: outcome === 'success', error: 'stale', messages: [{ seq: 1 }] });
    await first;
    assert.equal(h.renders, renders);
    assert.equal(h.appState.roomSearch.loading, true);
    assert.equal(h.appState.roomSearch.error, '');
    assert.equal(h.appState.roomSearch.results.length, 0);
    calls[1].resolve({ ok: true, messages: [{ seq: 2 }] });
    await current;
    assert.equal(h.appState.roomSearch.results[0].seq, 2);
    assert.equal(h.appState.roomSearch.loading, false);
  });
}

for (const action of ['close', 'clear query']) {
  test(`${action} invalidates an outstanding search without another request`, async () => {
    const { h, calls, input } = searchHarness();
    const pending = h.runRoomSearch();
    if (action === 'close') h.closeRoomSearch();
    else { input.value = ' '; await h.runRoomSearch(); }
    const renders = h.renders;
    calls[0].resolve({ ok: true, messages: [{ seq: 1 }] });
    await pending;
    assert.equal(calls.length, 1);
    assert.equal(h.renders, renders);
    assert.equal(h.appState.roomSearch.results.length, 0);
    assert.equal(h.appState.roomSearch.loading, false);
  });
}

test('failed send checks IDs before legacy content and both attachment lists', () => {
  const rooms = { alpha: [], beta: [] };
  const h = handlers('isFailedSendAlreadyDelivered', {
    appState: { activeRoom: 'beta', messagesByRoom: rooms }, getMessageMeta: m => m.meta,
    getMessageAttachments: m => m.attachments || [], getMessageDocAttachments: m => m.docAttachments || []
  });
  const item = { roomId: 'alpha', seqAtSend: 5, content: 'repeat', clientMsgId: 'wanted' };
  const human = { sender_kind: 'human', seq: 6, content: 'repeat' };
  rooms.beta.push({ ...human, clientMsgId: 'wanted' });
  const matches = (fields, draft = item) => {
    rooms.alpha = [{ ...human, ...fields }];
    return h.isFailedSendAlreadyDelivered(draft);
  };
  for (const field of [id => ({ clientMsgId: id }), id => ({ meta: { clientMsgId: id } })]) {
    assert.equal(matches({ ...field('wanted'), seq: 1, content: 'different' }), true);
    assert.equal(matches(field('other')), false);
  }
  assert.equal(matches({}), true);
  assert.equal(matches({ seq: 5 }), false);
  for (const key of ['attachments', 'docAttachments']) {
    const files = [{ id: 'one' }, { id: 'two' }];
    assert.equal(matches({ [key]: files }), false);
    assert.equal(matches({}, { ...item, [key]: files }), false);
    assert.equal(matches({ [key]: files.slice().reverse() }, { ...item, [key]: files }), true);
  }
});

function speechHarness(extra = '') {
  const ui = [];
  const input = { value: 'visible', focus: () => ui.push('focus') };
  const drafts = new Map([['alpha', 'saved'], ['beta', 'visible']]);
  const h = handlers('startLocalVoiceRecording insertTranscriptIntoInput clearFailedVoiceBlob transcribeVoiceBlob retryLastVoiceTranscription' + extra, {
    appState: { activeRoom: 'alpha' }, document: { getElementById: id => id === 'chatInput' ? input : null },
    loadRoomDraft: room => drafts.get(room) || '', saveRoomDraft: (room, value) => drafts.set(room, value),
    renderDraftTargets: () => ui.push('targets'), updateMentionPopupFromInput: () => ui.push('mentions'),
    autoResizeChatInput: () => ui.push('resize'), showToast() {}, setVoiceUiState: phase => { h.voicePhase = phase; },
    voicePhase: 'idle', voiceCancelled: false, voiceRecognition: null,
    lastFailedVoiceBlob: null, lastFailedVoiceMime: '', lastFailedVoiceRoomId: null,
    getSelectedVoiceLanguage: () => 'en', extForAudioMime: () => 'webm',
    FormData: class extends Map { append(key, value) { this.set(key, value); } }
  });
  return { h, ui, input, drafts };
}

for (const retry of [false, true]) {
  test(`delayed local speech appends to the start room (retry=${retry})`, async () => {
    const { h, ui, input, drafts } = speechHarness();
    const blob = { type: 'audio/webm' };
    let stopped;
    h.captureLocalVoice = (_, transcribe) => { stopped = transcribe; };
    await h.startLocalVoiceRecording();
    h.appState.activeRoom = 'beta';
    const calls = [];
    h.api = (path, options) => {
      assert.equal(path, '/api/stt/transcribe');
      assert.equal(options.body.get('audio'), blob);
      const d = deferred(); calls.push(d); return d.promise;
    };
    const first = stopped(blob, blob.type);
    if (retry) {
      calls[0].resolve({ ok: false, error: 'synthetic failure' });
      await first;
      assert.equal(h.voicePhase, 'failed');
      h.retryLastVoiceTranscription();
    }
    drafts.set('alpha', 'latest');
    calls[Number(retry)].resolve({ ok: true, text: ' spoken ' });
    await first;
    if (retry) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.voicePhase, 'idle');
    assert.equal(h.lastFailedVoiceBlob, null);
    assert.equal(drafts.get('alpha'), 'latest spoken');
    assert.equal(drafts.get('beta'), 'visible');
    assert.equal(input.value, 'visible');
    assert.deepEqual(ui, []);
  });
}

for (const consent of [false, true]) {
  test(`delayed microphone failure preserves browser consent and start room (consent=${consent})`, async () => {
    const { h, ui, input, drafts } = speechHarness(' captureLocalVoice promptWebSpeechFallback startWebSpeechFallback');
    const mic = deferred();
    let recognition, prompts = 0;
    h.navigator = { mediaDevices: { getUserMedia: () => mic.promise } };
    h.MediaRecorder = class {};
    h.window = {
      confirm() { prompts++; return consent; },
      SpeechRecognition: class { start() { recognition = this; } }
    };
    const pending = h.startLocalVoiceRecording();
    assert.equal(h.voicePhase, 'requesting');
    h.appState.activeRoom = 'beta';
    mic.reject(new Error('synthetic device error'));
    await pending;
    assert.equal(prompts, 1);
    assert.equal(Boolean(recognition), consent);
    if (consent) recognition.onresult({ results: [[{ transcript: 'words' }]] });
    assert.equal(drafts.get('alpha'), consent ? 'saved words' : 'saved');
    assert.equal(input.value, 'visible');
    assert.deepEqual(ui, []);
    if (consent) {
      h.appState.activeRoom = 'alpha';
      input.value = 'editing';
      recognition.onresult({ results: [[{ transcript: 'again' }]] });
      assert.equal(input.value, 'editing again');
      assert.equal(drafts.get('alpha'), input.value);
      assert.ok(ui.includes('focus'));
    }
  });
}

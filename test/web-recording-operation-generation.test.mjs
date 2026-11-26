import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const handlers = ['startLocalVoiceRecording', 'captureLocalVoice', 'clearFailedVoiceBlob',
  'stopVoiceRecording', 'cancelVoiceRecording', 'cleanupVoiceCaptureResources', 'transcribeVoiceBlob'];
const functions = handlers.map(name => {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, `missing handler ${name}`);
  return match[0];
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function microphone() {
  const mic = { stops: 0, getTracks: () => [{ stop: () => { mic.stops++; } }] };
  return mic;
}

function fixture() {
  const permissions = [], recorders = [], requests = [], writes = [], ui = [];
  const h = vm.createContext({
    appState: { activeRoom: 'alpha' }, document: { getElementById: () => null }, window: {},
    voicePhase: 'idle', voiceRecognition: null, voiceMediaRecorder: null, voiceMediaStream: null,
    voiceCancelled: false, voiceChunks: [], voiceStartedAt: 0, voiceAudioCtx: null,
    voiceMeterRaf: null, voiceMaxTimer: null, voiceTickTimer: null,
    lastFailedVoiceBlob: null, lastFailedVoiceMime: '', lastFailedVoiceRoomId: null,
    VOICE_MIN_DURATION_MS: 0, VOICE_MIN_BYTES: 1,
    setTimeout: () => 1, setInterval: () => 2, clearTimeout() {}, clearInterval() {},
    navigator: { mediaDevices: { getUserMedia() {
      const permission = deferred();
      permissions.push(permission);
      return permission.promise;
    } } },
    MediaRecorder: class {
      constructor(stream) { this.stream = stream; this.state = 'inactive'; recorders.push(this); }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    },
    Blob, FormData: class extends Map { append(key, value) { this.set(key, value); } },
    pickVoiceRecorderMime: () => 'audio/webm', extForAudioMime: () => 'webm', getSelectedVoiceLanguage: () => 'en',
    setVoiceUiState: phase => { h.voicePhase = phase; ui.push(phase); }, showToast: text => ui.push(text),
    promptWebSpeechFallback: () => assert.fail('stale operation requested browser fallback'),
    api(path, { body }) {
      assert.equal(path, '/api/stt/transcribe');
      const request = { audio: body.get('audio'), ...deferred() };
      requests.push(request);
      return request.promise;
    },
    insertTranscriptIntoInput: (text, room) => writes.push([room, text])
  });
  const upperLimits = source.match(/^const VOICE_MAX_\w+ = [^\n]+;$/gm) || [];
  vm.runInContext([...upperLimits, ...functions].join('\n'), h);

  function start(room) {
    h.appState.activeRoom = room;
    const pending = h.startLocalVoiceRecording();
    assert.equal(h.voicePhase, 'requesting');
    return pending;
  }
  function stopWithAudio(recorder, words) {
    recorder.ondataavailable({ data: new Blob([words]) });
    h.stopVoiceRecording();
    assert.equal(recorder.state, 'inactive');
    recorder.onstop();
    assert.equal(h.voicePhase, 'transcribing');
  }
  async function finishBeta(mic) {
    const recorder = h.voiceMediaRecorder;
    assert.equal(recorder.stream, mic);
    assert.equal(recorder.state, 'recording');
    assert.equal(mic.stops, 0);
    const count = requests.length;
    h.appState.activeRoom = 'alpha';
    stopWithAudio(recorder, 'beta audio');
    assert.equal(mic.stops, 1);
    assert.equal(requests.length, count + 1);
    assert.equal(await requests[count].audio.text(), 'beta audio');
    requests[count].resolve({ ok: true, text: 'beta words' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes, [['beta', 'beta words']]);
    assert.equal(h.voicePhase, 'idle');
    assert.equal(h.lastFailedVoiceBlob, null);
  }
  return { h, start, permissions, recorders, requests, writes, ui, stopWithAudio, finishBeta };
}

for (const outcome of ['success', 'rejection']) {
  for (const staleFirst of [true, false]) {
    test(`cancelled permission ${outcome}, ${staleFirst ? 'before' : 'after'} current grant`, async () => {
      const f = fixture();
      const alpha = microphone(), beta = microphone();
      const old = f.start('alpha');
      f.h.cancelVoiceRecording();
      assert.equal(f.h.voicePhase, 'idle');
      const current = f.start('beta');
      async function grantCurrent() {
        f.permissions[1].resolve(beta);
        await current;
        assert.equal(f.h.voicePhase, 'recording');
      }
      if (!staleFirst) await grantCurrent();
      const uiCount = f.ui.length;
      if (outcome === 'success') f.permissions[0].resolve(alpha);
      else f.permissions[0].reject(new Error('synthetic device error'));
      await old;
      assert.equal(f.ui.length, uiCount);
      assert.equal(f.h.voicePhase, staleFirst ? 'requesting' : 'recording');
      assert.equal(alpha.stops, outcome === 'success' ? 1 : 0);
      if (staleFirst) await grantCurrent();
      assert.equal(f.recorders.length, 1);
      assert.equal(f.requests.length, 0);
      await f.finishBeta(beta);
    });
  }
}

test('late data, error and stop from a cancelled recorder do not touch its replacement', async () => {
  const f = fixture();
  const alpha = microphone(), beta = microphone();
  const old = f.start('alpha');
  f.permissions[0].resolve(alpha);
  await old;
  const recorder = f.h.voiceMediaRecorder;
  f.h.cancelVoiceRecording();
  assert.equal(alpha.stops, 1);
  assert.equal(f.h.voicePhase, 'idle');
  const current = f.start('beta');
  f.permissions[1].resolve(beta);
  await current;
  const uiCount = f.ui.length;
  recorder.ondataavailable({ data: new Blob(['discarded audio']) });
  recorder.onerror();
  recorder.onstop();
  assert.equal(f.ui.length, uiCount);
  assert.equal(f.h.voicePhase, 'recording');
  assert.equal(f.requests.length, 0);
  await f.finishBeta(beta);
});

test('cancelled transcription cannot write or finish the next operation', async () => {
  const f = fixture();
  const old = f.start('alpha');
  f.permissions[0].resolve(microphone());
  await old;
  f.stopWithAudio(f.h.voiceMediaRecorder, 'alpha audio');
  f.h.cancelVoiceRecording();
  const beta = microphone();
  const current = f.start('beta');
  f.permissions[1].resolve(beta);
  await current;
  f.requests[0].resolve({ ok: true, text: 'discarded words' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.h.voicePhase, 'recording');
  assert.deepEqual(f.writes, []);
  await f.finishBeta(beta);
});

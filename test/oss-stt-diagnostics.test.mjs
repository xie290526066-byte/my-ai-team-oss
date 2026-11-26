import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createLocalSttEngine, detectAudioFormat } from '../lib/stt.mjs';

// PCM WAV: 0.2 seconds of silence, mono, 16-bit, 16 kHz.
const audio = Buffer.concat([
  Buffer.from('524946462419000057415645666d74201000000001000100803e0000007d0000020010006461746100190000', 'hex'),
  Buffer.alloc(6400)
]);
const privateDetail = '/private/example/stt-file';
const send = (proc, msg) => proc.stdout.write(JSON.stringify(msg) + '\n');

function harness(t, start, reply, interceptWrite) {
  const dataDir = mkdtempSync(join(tmpdir(), 'oss-stt-'));
  let starts = 0;
  const engine = createLocalSttEngine({ dataDir }, {
    resolveRuntime: () => ({ available: true, pythonBin: 'fake', workerScript: 'fake', modelDir: 'fake', modelName: 'fake' }),
    spawnWorker() {
      starts++;
      const proc = Object.assign(new EventEmitter(), {
        exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
        stdin: new Writable({
          write(chunk, encoding, done) {
            const req = JSON.parse(chunk.toString());
            if (interceptWrite?.(proc, req, done)) return;
            queueMicrotask(() => send(proc, { id: req.id, ...reply(req) }));
            done();
          }
        })
      });
      queueMicrotask(() => start(proc));
      return proc;
    }
  });
  t.after(() => {
    try { engine.close(); } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
  return { dataDir, starts: () => starts, run: () => engine.transcribe({ buffer: audio, language: 'en' }) };
}

const failure = (code, status) => err => {
  assert.equal(err.code, code);
  assert.equal(err.status, status);
  assert.ok(!err.message.includes(privateDetail));
  return true;
};

const readFailures = [
  ['stdout error', proc => proc.stdout.emit('error', new Error(privateDetail))],
  ['stderr error', proc => proc.stderr.emit('error', new Error(privateDetail))],
  ['stdout EOF', proc => proc.stdout.end()],
  ['stdout closed', proc => proc.stdout.destroy()]
];

test('startup diagnostics do not publish worker messages, spawn paths or stderr', { timeout: 5000 }, async t => {
  for (const [code, start] of [
    ['STT_MODEL_UNAVAILABLE', proc => send(proc, { ready: false, error: privateDetail })],
    ['STT_WORKER_FAILED', proc => send(proc, { ready: 'true' })],
    ['STT_WORKER_FAILED', proc => send(proc, { ready: null })],
    ...readFailures.map(([, start]) => ['STT_WORKER_FAILED', start]),
    ['STT_WORKER_FAILED', proc => proc.emit('error', new Error(privateDetail))],
    ['STT_WORKER_FAILED', proc => proc.stdin.emit('error', new Error(privateDetail))],
    ['STT_WORKER_FAILED', proc => {
      proc.stderr.end(privateDetail + '\n');
      proc.exitCode = 1;
      proc.emit('close', 1);
    }]
  ]) {
    let attempt = 0;
    const h = harness(t, proc => {
      if (++attempt === 1) start(proc);
      else send(proc, { ready: true });
    }, () => ({ ok: true, text: 'ok' }));
    const rejected = () => assert.rejects(h.run(), failure(code, 503));
    await Promise.all([rejected(), rejected()]);
    assert.equal(h.starts(), 1);
    assert.deepEqual(readdirSync(h.dataDir), []);
    assert.equal((await h.run()).text, 'ok');
    assert.equal(h.starts(), 2);
  }
});

test('stray output does not consume readiness or the active reply', { timeout: 2000 }, async t => {
  const noise = proc => {
    proc.stdout.write('\nworker diagnostic\n');
    for (const msg of [null, false, 42, 'notice', [], { id: 'other', ok: 'invalid' }]) send(proc, msg);
  };
  const h = harness(t, proc => {
    noise(proc);
    send(proc, { ready: true });
  }, () => ({ ok: true, text: 'ok' }), noise);
  assert.equal((await h.run()).text, 'ok');
  assert.equal(h.starts(), 1);
});

test('job failures use only known categories, clean up audio and leave the worker reusable', async t => {
  assert.equal(detectAudioFormat(audio).ext, 'wav');
  const cases = [
    [privateDetail, 'STT_TRANSCRIBE_FAILED', 500],
    ['STT_AUDIO_MISSING', 'STT_AUDIO_MISSING', 500],
    ['STT_DECODE_FAILED', 'STT_DECODE_FAILED', 400],
    ['STT_DECODER_UNAVAILABLE', 'STT_DECODER_UNAVAILABLE', 503],
    ['STT_DECODE_TIMEOUT', 'STT_DECODE_TIMEOUT', 504]
  ];
  let result;
  let lastRequest;
  const h = harness(t, proc => send(proc, { ready: true }), req => {
    lastRequest = req;
    return result;
  });
  for (const [error, code, status] of cases) {
    result = { ok: false, error, status: 418 };
    await assert.rejects(h.run(), failure(code, status));
    assert.deepEqual(readdirSync(join(h.dataDir, 'tmp-runs')), []);
  }
  result = { ok: true, text: ' test ', language: 'en' };
  assert.equal((await h.run()).text, 'test');
  assert.match(lastRequest.audioPath, /\.wav$/);
  assert.equal(lastRequest.language, 'en');
  assert.deepEqual(readdirSync(join(h.dataDir, 'tmp-runs')), []);
  assert.equal(h.starts(), 1);
});

for (const [mode, readFailure] of [
  ['stdin sync throw'], ['stdin async pipe error'], ...readFailures,
  ['missing ok', (proc, req) => send(proc, { id: req.id })],
  ['non-boolean ok', (proc, req) => send(proc, { id: req.id, ok: 'true' })]
]) {
  test(`${mode} rejects active and queued jobs and permits restart`, { timeout: 2000 }, async t => {
    let writes = 0;
    let failedProc;
    let markFirstWrite;
    const firstWrite = new Promise(resolve => { markFirstWrite = resolve; });
    const h = harness(t, proc => send(proc, { ready: true }), () => ({ ok: true, text: 'ok' }), (proc, req, done) => {
      if (++writes === 1) {
        markFirstWrite(() => send(proc, { id: req.id, ok: true }));
        done();
        return true;
      }
      if (writes === 2) {
        failedProc = proc;
        if (mode === 'stdin sync throw') throw new Error(privateDetail);
        if (mode === 'stdin async pipe error') {
          queueMicrotask(() => done(new Error(privateDetail)));
        } else {
          done();
          queueMicrotask(() => readFailure(proc, req));
        }
        return true;
      }
      // Deliver stale events while the replacement has an active job.
      failedProc.stdin.emit('error', new Error(privateDetail));
      failedProc.stdout.emit('error', new Error(privateDetail));
      failedProc.stderr.emit('error', new Error(privateDetail));
      failedProc.emit('close', 1);
      return false;
    });

    const first = h.run();
    const finishFirst = await firstWrite;
    const expectFailure = () => assert.rejects(h.run(), failure('STT_WORKER_FAILED', 503));
    const settled = Promise.all([first, expectFailure(), expectFailure()]);
    // Let both requests enqueue so one is still queued when write two fails.
    setImmediate(finishFirst);
    await settled;
    assert.equal(writes, 2);
    assert.equal(h.starts(), 1);
    assert.deepEqual(readdirSync(join(h.dataDir, 'tmp-runs')), []);
    assert.equal((await h.run()).text, 'ok');
    assert.equal(h.starts(), 2);
    assert.deepEqual(readdirSync(join(h.dataDir, 'tmp-runs')), []);
  });
}

test('both decoder paths pin a local input demuxer; the PCM pipe is output only', () => {
  const src = readFileSync(new URL('../scripts/stt-worker.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const entries = /INPUT_DEMUXERS = \{([^}]+)\}/.exec(src)[1];
  assert.deepEqual(Object.fromEntries(Array.from(entries.matchAll(/"([^"]+)": "([^"]+)"/g), m => m.slice(1))), {
    '.webm': 'matroska', '.ogg': 'ogg', '.wav': 'wav', '.flac': 'flac', '.m4a': 'mov', '.3gp': 'mov',
    '.amr': 'amr', '.mp3': 'mp3', '.aac': 'aac'
  });
  assert.match(src, /demuxer = INPUT_DEMUXERS\.get\(Path\(audio_path\)\.suffix\.lower\(\)\)\s+if not demuxer:\s+raise /);
  assert.match(src, /av\.open\(\s*audio_path,\s*format=demuxer,\s*container_options=\{"protocol_whitelist": "file", "format_whitelist": demuxer\}/);
  const cmd = /proc = subprocess\.run\(\s*\[([^\]]+)\]/.exec(src)[1];
  assert.match(cmd, /"-protocol_whitelist",\s*"file",\s*"-format_whitelist",\s*demuxer,\s*"-f",\s*demuxer,\s*"-i",\s*audio_path,/);
  assert.match(cmd, /audio_path,[\s\S]*"-f",\s*"f32le",\s*"pipe:1",\s*$/);
});

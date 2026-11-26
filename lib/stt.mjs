// Zero-dependency offline speech-to-text (STT) engine bridge for My AI Team.
// Spawns a lazy, CPU-only (int8, 0 MB VRAM) persistent faster-whisper worker on demand
// and shuts it down cleanly after idle timeout or server.stop().
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { TEAM_ROOT } from './paths.mjs';
import { killProcessTree } from './cli-runner.mjs';

export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const ALLOWED_STT_LANGUAGES = new Set(['zh', 'en', 'auto']);

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;
export const MAX_PENDING_QUEUE = 4;

export function normalizeSttLanguage(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (ALLOWED_STT_LANGUAGES.has(s)) return s;
  if (s === 'zh-cn' || s === 'zh-hans' || s === 'chinese') return 'zh';
  if (s === 'en-us' || s === 'en-gb' || s === 'english') return 'en';
  return 'zh';
}

export function detectAudioFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;

  // WebM / Matroska (EBML header: 1A 45 DF A3)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'audio/webm', ext: 'webm' };
  }

  // Ogg container (Opus/Vorbis/FLAC-in-Ogg): "OggS"
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return { mime: 'audio/ogg', ext: 'ogg' };
  }

  // WAV (RIFF....WAVE)
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { mime: 'audio/wav', ext: 'wav' };
  }

  // FLAC ("fLaC")
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { mime: 'audio/flac', ext: 'flac' };
  }

  // MP4 / M4A / 3GP (ISO BMFF: bytes 4..8 === "ftyp")
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('3gp')) return { mime: 'audio/3gpp', ext: '3gp' };
    return { mime: 'audio/mp4', ext: 'm4a' };
  }

  // AMR ("#!AMR")
  if (buf.length >= 6 && buf.subarray(0, 5).toString('ascii') === '#!AMR') {
    return { mime: 'audio/amr', ext: 'amr' };
  }

  // MP3 with ID3 tag
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return { mime: 'audio/mpeg', ext: 'mp3' };
  }

  // AAC ADTS frame sync (FF F1 / FF F9)
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) {
    return { mime: 'audio/aac', ext: 'aac' };
  }

  // Raw MPEG MP3 frame sync (FF FB / FF F3 / FF F2 / FF E0..FF)
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0x00) {
    return { mime: 'audio/mpeg', ext: 'mp3' };
  }

  return null;
}

function isValidWhisperModelDir(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return false;
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    return existsSync(join(dirPath, 'model.bin')) && existsSync(join(dirPath, 'config.json'));
  } catch {
    return false;
  }
}

function resolveHfSnapshotModelDir(cacheDir) {
  if (!cacheDir || !existsSync(cacheDir)) return null;
  const snapshotsDir = join(cacheDir, 'snapshots');
  if (!existsSync(snapshotsDir)) return null;
  try {
    for (const entry of readdirSync(snapshotsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = join(snapshotsDir, entry.name);
      if (isValidWhisperModelDir(cand)) return cand;
    }
  } catch {}
  return null;
}

export function resolveSttRuntime(options = {}) {
  const workerScript = resolve(
    options.workerScript || process.env.MY_AI_TEAM_STT_WORKER || join(TEAM_ROOT, 'scripts', 'stt-worker.py')
  );
  const localAppData = process.env.LOCALAPPDATA || '';
  const pythonCandidates = [
    options.pythonBin,
    process.env.MY_AI_TEAM_STT_PYTHON,
    localAppData ? join(localAppData, 'Programs', 'my-ai-team-stt', 'Scripts', 'python.exe') : '',
    join(TEAM_ROOT, '.venv', 'Scripts', 'python.exe'),
    join(TEAM_ROOT, '.venv', 'bin', 'python')
  ].filter(Boolean);

  let pythonBin = null;
  for (const cand of pythonCandidates) {
    if (existsSync(cand)) {
      pythonBin = resolve(cand);
      break;
    }
  }

  const directModelCandidates = [
    options.modelDir,
    process.env.MY_AI_TEAM_STT_MODEL,
    join(TEAM_ROOT, 'models', 'faster-whisper-small'),
    join(TEAM_ROOT, 'models', 'faster-whisper-base')
  ].filter(Boolean);

  let modelDir = null;
  let modelName = '';
  for (const cand of directModelCandidates) {
    if (isValidWhisperModelDir(cand)) {
      modelDir = resolve(cand);
      modelName = basename(modelDir);
      break;
    }
  }
  if (!modelDir) {
    const snap = resolveHfSnapshotModelDir(join(TEAM_ROOT, 'models', 'models--Systran--faster-whisper-base'));
    if (snap) {
      modelDir = resolve(snap);
      modelName = 'faster-whisper-base';
    }
  }

  const hasWorker = existsSync(workerScript);
  const available = Boolean(hasWorker && pythonBin && modelDir);
  let reason = '';
  if (!hasWorker) reason = 'STT worker script missing';
  else if (!pythonBin) reason = 'Local STT Python runtime not installed';
  else if (!modelDir) reason = 'Local Whisper model not found';

  return {
    available,
    pythonBin,
    modelDir,
    modelName: modelName || 'faster-whisper-small',
    workerScript,
    reason
  };
}

class SttError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const workerFailure = () => new SttError('STT_WORKER_FAILED', 503, '本地语音识别进程不可用');

function jobFailure(code) {
  switch (code) {
    case 'STT_AUDIO_MISSING': return new SttError(code, 500, '临时音频文件不可用');
    case 'STT_DECODE_FAILED': return new SttError(code, 400, '无法解码音频');
    case 'STT_DECODER_UNAVAILABLE': return new SttError(code, 503, '本地音频解码器不可用');
    case 'STT_DECODE_TIMEOUT': return new SttError(code, 504, '音频解码超时');
    default: return new SttError('STT_TRANSCRIBE_FAILED', 500, '语音识别失败');
  }
}

export function createLocalSttEngine(options = {}, { resolveRuntime = resolveSttRuntime, spawnWorker = spawn } = {}) {
  const {
    dataDir = process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'),
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    threads = Number(process.env.MY_AI_TEAM_STT_THREADS || 4)
  } = options;

  let child = null;
  let rl = null;
  let readyPromise = null;
  let rejectStartup = null;
  let idleTimer = null;
  let closed = false;
  let activeJob = null;
  let pendingStarts = 0;
  const queue = [];

  const getRuntime = () => resolveRuntime(options);

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    if (closed || !child || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!activeJob && queue.length === 0 && pendingStarts === 0) {
        stopWorker();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const failActiveAndQueued = (err) => {
    if (activeJob) {
      const job = activeJob;
      activeJob = null;
      clearTimeout(job.timer);
      job.reject(err);
    }
    while (queue.length > 0) {
      const item = queue.shift();
      item.reject(err);
    }
  };

  const stopWorker = () => {
    clearIdleTimer();
    const proc = child;
    const reader = rl;
    child = null;
    rl = null;
    readyPromise = null;
    if (reader) {
      try { reader.close(); } catch {}
    }
    if (proc) {
      try { proc.stdin?.end(); } catch {}
      if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
        try {
          killProcessTree(proc.pid, { child: proc });
        } catch {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }
    }
  };

  const failWorker = (proc, err = workerFailure()) => {
    if (child !== proc) return;
    rejectStartup?.(err);
    rejectStartup = null;
    stopWorker();
    failActiveAndQueued(err);
  };

  const ensureWorkerReady = () => {
    if (closed) {
      return Promise.reject(new SttError('STT_CLOSED', 503, '语音识别引擎已停止'));
    }
    if (readyPromise && child && child.exitCode === null && child.signalCode === null) {
      return readyPromise;
    }

    const rt = getRuntime();
    if (!rt.available) {
      return Promise.reject(new SttError('STT_RUNTIME_UNAVAILABLE', 503, '本地语音识别未就绪'));
    }

    if (child) failWorker(child);

    readyPromise = new Promise((resolveReady, rejectReady) => {
      const proc = spawnWorker(
        rt.pythonBin,
        ['-X', 'utf8', '-u', rt.workerScript, '--model', rt.modelDir, '--threads', String(threads)],
        {
          cwd: TEAM_ROOT,
          env: { ...process.env, HF_HUB_OFFLINE: '1', PYTHONUTF8: '1' },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        }
      );
      child = proc;

      const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl = reader;

      const startupTimer = setTimeout(() => {
        failWorker(proc, new SttError('STT_START_TIMEOUT', 504, '本地语音识别模型加载超时'));
      }, startupTimeoutMs);
      startupTimer.unref?.();
      rejectStartup = err => {
        clearTimeout(startupTimer);
        rejectReady(err);
      };

      reader.on('line', line => {
        if (child !== proc) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return;
        if (rejectStartup && Object.prototype.hasOwnProperty.call(msg, 'ready')) {
          if (typeof msg.ready !== 'boolean') return failWorker(proc);
          if (msg.ready) {
            clearTimeout(startupTimer);
            rejectStartup = null;
            resolveReady(proc);
          } else {
            failWorker(proc, new SttError('STT_MODEL_UNAVAILABLE', 503, '本地语音模型初始化失败'));
          }
          return;
        }
        if (activeJob && msg.id === activeJob.id) {
          if (typeof msg.ok !== 'boolean') return failWorker(proc);
          const job = activeJob;
          activeJob = null;
          clearTimeout(job.timer);
          job.resolve(msg);
          pumpQueue();
        }
      });

      const onWorkerFailure = () => failWorker(proc);
      reader.on('error', onWorkerFailure);
      reader.on('close', onWorkerFailure);
      proc.stdout.on('error', onWorkerFailure);
      proc.stdout.on('close', onWorkerFailure);
      proc.stderr.on('error', onWorkerFailure);
      proc.stdin.on('error', onWorkerFailure);
      proc.on('error', onWorkerFailure);
      proc.on('close', onWorkerFailure);
      proc.stderr.resume();
    });

    return readyPromise;
  };

  const pumpQueue = () => {
    if (activeJob || queue.length === 0) {
      if (!activeJob && queue.length === 0) armIdleTimer();
      return;
    }
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null || !proc.stdin?.writable) {
      failWorker(proc);
      return;
    }
    const next = queue.shift();
    clearIdleTimer();
    const timer = setTimeout(() => {
      if (activeJob === next) {
        activeJob = null;
        stopWorker();
        next.reject(Object.assign(new Error('语音识别超时，请缩短录音后重试'), { status: 504 }));
        failActiveAndQueued(Object.assign(new Error('语音识别工作进程已重置，请重试'), { status: 503 }));
      }
    }, requestTimeoutMs);
    timer.unref?.();
    next.timer = timer;
    activeJob = next;
    try {
      proc.stdin.write(JSON.stringify(next.payload) + '\n', 'utf8');
    } catch {
      failWorker(proc);
    }
  };

  return {
    getStatus() {
      const rt = getRuntime();
      return {
        available: rt.available,
        engine: 'faster-whisper-local',
        model: rt.modelName,
        languages: ['zh', 'en', 'auto'],
        maxBytes: MAX_AUDIO_BYTES,
        workerRunning: Boolean(child && child.exitCode === null && child.signalCode === null),
        ...(rt.available ? {} : { reason: rt.reason })
      };
    },

    async transcribe({ buffer, ext = 'webm', language = 'zh' }) {
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw Object.assign(new Error('音频数据不能为空'), { status: 400 });
      }
      if (buffer.length > MAX_AUDIO_BYTES) {
        throw Object.assign(new Error('语音文件超过 10 MB 限制'), { status: 413 });
      }
      if (queue.length + pendingStarts >= MAX_PENDING_QUEUE) {
        throw Object.assign(new Error('语音识别排队较多，请稍后重试'), { status: 429 });
      }

      pendingStarts += 1;
      let countedAsPendingStart = true;
      let tempAudioPath = null;
      let workerReady = false;

      try {
        const proc = await ensureWorkerReady();
        if (child !== proc) throw workerFailure();
        workerReady = true;

        const tmpDir = join(dataDir, 'tmp-runs');
        mkdirSync(tmpDir, { recursive: true });
        const safeExt = detectAudioFormat(buffer)?.ext ||
          (/^[a-z0-9]{2,5}$/i.test(String(ext)) ? String(ext).toLowerCase() : 'webm');
        tempAudioPath = join(tmpDir, `stt-${randomUUID()}.${safeExt}`);
        writeFileSync(tempAudioPath, buffer, { flag: 'wx' });

        const id = randomUUID();
        const lang = normalizeSttLanguage(language);
        const resp = await new Promise((resolveJob, rejectJob) => {
          if (countedAsPendingStart) {
            pendingStarts = Math.max(0, pendingStarts - 1);
            countedAsPendingStart = false;
          }
          queue.push({
            id,
            payload: { id, audioPath: tempAudioPath, language: lang },
            resolve: resolveJob,
            reject: rejectJob,
            timer: null
          });
          pumpQueue();
        });
        if (!resp?.ok) {
          throw jobFailure(resp?.error);
        }
        return {
          ok: true,
          text: String(resp.text ?? '').trim(),
          language: String(resp.language || lang),
          durationSec: Number(resp.durationSec || 0),
          elapsedMs: Number(resp.elapsedMs || 0),
          model: String(resp.model || getRuntime().modelName),
          engine: 'faster-whisper-local'
        };
      } catch (err) {
        if (err instanceof SttError) throw err;
        if (!workerReady || err?.status === 503) throw workerFailure();
        if (err?.status === 504) throw new SttError('STT_REQUEST_TIMEOUT', 504, '语音识别请求超时');
        // Filesystem and stream exceptions may contain the temporary audio path.
        throw jobFailure();
      } finally {
        if (countedAsPendingStart) {
          pendingStarts = Math.max(0, pendingStarts - 1);
          countedAsPendingStart = false;
        }
        if (tempAudioPath) {
          try { unlinkSync(tempAudioPath); } catch {}
        }
      }
    },

    close() {
      closed = true;
      failWorker(child, new SttError('STT_CLOSED', 503, '语音识别服务已关闭'));
    }
  };
}

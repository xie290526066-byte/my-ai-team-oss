// Optional user-configured Windows process Game-Guard (zero-VRAM, fail-closed Win32 snapshot polling).
import { execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_GAME_PROCESSES = Object.freeze([]);
export const WOW_VARIANTS = DEFAULT_GAME_PROCESSES;

const TASKLIST_CSV_ROW = /^"((?:[^"]|"")+)"\s*,\s*"(\d+)"(?:\s*,\s*"(?:[^"]|"")*"){3}$/;

export function toAsciiLower(value) {
  return String(value ?? '').replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function normalizeMatched(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const item of list) {
    const lower = toAsciiLower(String(item ?? '').trim());
    if (lower && !seen.has(lower)) seen.add(lower);
  }
  return [...seen];
}

export function resolveConfiguredGameProcesses(opts = {}) {
  if (Array.isArray(opts.processNames)) {
    return normalizeMatched(opts.processNames);
  }
  if (typeof opts.processNames === 'string') {
    return normalizeMatched(opts.processNames.split(/[,;\r\n]+/));
  }
  const envVal = process.env.MY_AI_TEAM_GAME_GUARD_PROCESSES;
  if (typeof envVal === 'string' && envVal.trim()) {
    return normalizeMatched(envVal.split(/[,;\r\n]+/));
  }
  return [...DEFAULT_GAME_PROCESSES];
}

export function parseTasklistCsv(stdout, processNames = null) {
  if (typeof stdout !== 'string') {
    return { ok: false, matched: [], error: 'non-string tasklist output' };
  }
  const clean = stdout.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { ok: false, matched: [], error: 'empty tasklist output' };
  }

  const targetSet = new Set(
    processNames !== null
      ? resolveConfiguredGameProcesses({ processNames })
      : resolveConfiguredGameProcesses()
  );
  const matched = new Set();
  for (const line of lines) {
    const m = TASKLIST_CSV_ROW.exec(line);
    if (!m) {
      return { ok: false, matched: [], error: 'malformed tasklist CSV output' };
    }
    const imageName = m[1].replaceAll('""', '"').trim();
    if (!imageName) {
      return { ok: false, matched: [], error: 'empty image name in tasklist CSV' };
    }
    const normalized = toAsciiLower(imageName);
    if (targetSet.has(normalized)) {
      matched.add(normalized);
    }
  }

  return { ok: true, matched: [...matched] };
}

function resolveTasklistExecutable(opts = {}) {
  const hasExplicit = opts.tasklistBin !== undefined && opts.tasklistBin !== null;
  const envVal = process.env.MY_AI_TEAM_TASKLIST_BIN;
  const hasEnv = envVal !== undefined && envVal !== '';
  const rawOverride = hasExplicit ? String(opts.tasklistBin) : (hasEnv ? String(envVal) : null);

  if (rawOverride !== null) {
    const trimmed = rawOverride.trim();
    if (!trimmed || trimmed.includes('\0') || !/\.exe$/i.test(trimmed)) {
      return { ok: false, error: 'Invalid MY_AI_TEAM_TASKLIST_BIN: must be a regular non-symlink .exe file' };
    }
    const resolved = resolve(trimmed);
    try {
      const lst = lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, error: 'Invalid MY_AI_TEAM_TASKLIST_BIN: symlink or non-file rejected' };
      }
    } catch {
      return { ok: false, error: 'MY_AI_TEAM_TASKLIST_BIN executable not found' };
    }
    return { ok: true, executable: resolved };
  }

  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const full = join(sysRoot, 'System32', 'tasklist.exe');
  return { ok: true, executable: existsSync(full) ? full : 'tasklist.exe' };
}

export async function probeWowRunningOnce(opts = {}) {
  if (typeof opts.probeFn === 'function') {
    let res;
    try {
      res = await Promise.resolve().then(() => opts.probeFn());
    } catch (err) {
      return { running: true, matched: [], unknown: true, error: err?.message || 'probeFn threw' };
    }
    if (!res || typeof res !== 'object' || typeof res.running !== 'boolean') {
      return { running: true, matched: [], unknown: true, error: 'invalid probeFn result' };
    }
    if (res.unknown === true) {
      return {
        running: true,
        matched: normalizeMatched(res.matched),
        unknown: true,
        error: String(res.error || 'probe status unknown')
      };
    }
    if (res.running === true) {
      return {
        running: true,
        matched: normalizeMatched(res.matched),
        unknown: false,
        ...(res.error ? { error: String(res.error) } : {})
      };
    }
    return { running: false, matched: [], unknown: false };
  }

  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { running: false, matched: [], unknown: false };
  }

  const configuredProcesses = resolveConfiguredGameProcesses(opts);
  if (configuredProcesses.length === 0) {
    return { running: false, matched: [], unknown: false };
  }

  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 3000);
  const maxBuffer = Math.max(1024, Number(opts.maxBuffer) || 4 * 1024 * 1024);
  const execFn = opts.execFileFn ?? execFile;
  const tasklistResolved = resolveTasklistExecutable(opts);
  if (!tasklistResolved.ok) {
    return { running: true, matched: [], unknown: true, error: tasklistResolved.error };
  }
  const tasklistExe = tasklistResolved.executable;

  return await new Promise(resolvePromise => {
    try {
      execFn(
        tasklistExe,
        ['/FO', 'CSV', '/NH'],
        { encoding: 'utf8', windowsHide: true, shell: false, timeout: timeoutMs, maxBuffer },
        (err, stdout, stderr) => {
          if (err) {
            const msg = err.killed || err.code === 'ETIMEDOUT' ? 'tasklist.exec.timeout' : 'tasklist.exec.failed';
            return resolvePromise({ running: true, matched: [], unknown: true, error: msg });
          }
          if (typeof stderr === 'string' && stderr.trim() && !String(stdout ?? '').trim()) {
            return resolvePromise({ running: true, matched: [], unknown: true, error: 'tasklist.output.stderr_only' });
          }
          const parsed = parseTasklistCsv(stdout, configuredProcesses);
          if (!parsed.ok) {
            return resolvePromise({ running: true, matched: [], unknown: true, error: parsed.error });
          }
          if (parsed.matched.length > 0) {
            return resolvePromise({ running: true, matched: parsed.matched, unknown: false });
          }
          return resolvePromise({ running: false, matched: [], unknown: false });
        }
      );
    } catch {
      resolvePromise({ running: true, matched: [], unknown: true, error: 'tasklist.exec.threw' });
    }
  });
}

export function createGameGuardMonitor({ intervalMs = 200, onDetected, probeFn } = {}) {
  const pollMs = Math.max(10, Number(intervalMs) || 200);
  let controller = new AbortController();
  let started = false;
  let blocked = false;
  let tripped = false;
  let inFlight = false;
  let inFlightPromise = null;
  let timer = null;
  let generation = 0;
  let startPromise = null;
  let lastResult = null;

  async function runOnce(myGen) {
    if (!started || myGen !== generation) return lastResult;
    inFlight = true;
    const p = (async () => {
      try {
        return await probeWowRunningOnce(probeFn ? { probeFn } : undefined);
      } catch (err) {
        return { running: true, matched: [], unknown: true, error: err?.message || 'probe failed' };
      }
    })();
    inFlightPromise = p;

    const result = await p;
    inFlight = false;
    if (inFlightPromise === p) inFlightPromise = null;

    if (!started || myGen !== generation) return result;
    lastResult = result;

    if (result.running || result.unknown) {
      blocked = true;
      started = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!tripped) {
        tripped = true;
        const reason = new Error(
          result.unknown
            ? `Game-Guard fail-closed: ${result.error || 'unknown'}`
            : `Game-Guard detected: ${result.matched.join(', ')}`
        );
        reason.code = result.unknown ? 'GAME_GUARD_UNKNOWN' : 'GAME_GUARD_BLOCKED';
        reason.probe = result;
        controller.abort(reason);
        if (typeof onDetected === 'function') {
          try {
            Promise.resolve(onDetected(result)).catch(() => {});
          } catch {}
        }
      }
      return result;
    }

    if (started && myGen === generation) {
      timer = setTimeout(() => {
        timer = null;
        if (started && myGen === generation && !inFlight) {
          void runOnce(myGen);
        }
      }, pollMs);
      timer.unref?.();
    }
    return result;
  }

  function start() {
    if (started) {
      return startPromise ?? Promise.resolve(lastResult);
    }
    started = true;
    generation++;
    const myGen = generation;
    if (controller.signal.aborted) {
      controller = new AbortController();
    }
    blocked = false;
    tripped = false;
    lastResult = null;

    startPromise = (async () => {
      if (inFlightPromise) {
        await inFlightPromise.catch(() => {});
      }
      if (!started || myGen !== generation) return lastResult;
      return await runOnce(myGen);
    })();
    return startPromise;
  }

  function stop() {
    started = false;
    generation++;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    startPromise = null;
  }

  return {
    start,
    stop,
    isBlocked: () => blocked,
    getAbortSignal: () => controller.signal
  };
}

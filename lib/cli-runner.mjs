// Headless subscription CLI runner (codex, agy, grok) with strict read-only chat defaults,
// API-key env scrubbing, zero auto-retry, quota detection, and Windows process/pipe hygiene.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep, win32 } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolveToolPath, TEAM_ROOT } from './paths.mjs';
import { getExtraPrivatePatterns, isPrivatePath, scrubSecrets } from './private-path.mjs';

const SCRUB_ENV_KEYS = [
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'CURSOR_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL'
];

const SCRUB_ENV_RE = /^(?:ANTHROPIC_.*|OPENAI_.*|GEMINI_.*|XAI_.*|GROK_.*|DEEPSEEK_.*|OPENROUTER_.*|.*_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY))$/i;

export const AGY_READONLY_MCP_ALLOW = Object.freeze([
  'mcp(local_knowledge/knowledge_search)',
  'mcp(local_knowledge/knowledge_read)',
  'mcp(local_knowledge/knowledge_status)',
  'mcp(work_memory/memory_search)',
  'mcp(work_memory/memory_recall)',
  'mcp(work_memory/memory_status)',
  'mcp(work_memory/memory_grant_check)',
  'mcp(work_memory/memory_history)',
  'mcp(work_memory/memory_diff)'
]);

const AGY_MUTATING_MCP_DENY = Object.freeze([
  'mcp(codex_bridge/*)',
  'mcp(work_memory/memory_capture)',
  'mcp(work_memory/memory_grant_consume)',
  'mcp(work_memory/memory_grant_revoke)',
  'mcp(work_memory/memory_propose)',
  'mcp(work_memory/memory_revert)'
]);

const MAX_EVENTS = 5000;
const MAX_GROK_ACCUMULATED_CHARS = 2 * 1024 * 1024;
const MAX_RAW_FALLBACK_BYTES = 512 * 1024;
const MAX_RAW_TAIL_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_STREAM_PREVIEW_CHARS = 12000;

const QUOTA_PATTERNS = [
  /(?<!\b(?:no|not|never|without)\s+)quota\s*(?:exceeded|exhausted|limit|reached)/i,
  /(?<!\b(?:no|not|never|without)\s+)usage\s*limit\s*(?:reached|exceeded)/i,
  /insufficient[_\s-]*(?:quota|credits)/i,
  /(?:\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?:[\s_]*code)?["']?\s*(?:[:=]\s*["']?|\s+))429\b|\b429\s+too\s+many\s+requests\b/i,
  /(?<!\b(?:no|not|never|without)\s+)rate[_\s-]*limit[_\s-]*exceeded/i,
  /(?<!\b(?:no|not|never|without)\s+)(?:(?:5[- ]?hour|weekly|monthly|daily)\s+usage\s+limit|(?:hit|reached|exceeded|exhausted)\s+(?:your\s+|the\s+)?(?:5[- ]?hour|weekly|monthly|daily)\s+limit|(?:5[- ]?hour|weekly|monthly|daily)\s+limit\s+(?:reached|exceeded|hit|exhausted))/i,
  /you(?:'ve| have)\s*(?:hit|reached)\s*(?:your|the)\s*(?:usage|message|codex|plan)\s*limit/i,
  /out\s+of\s+(?:quota|credits|usage)/i,
  /resource_exhausted/i,
  /额度(?:已|用完|不足|耗尽)|配额(?:已|用完|不足|耗尽)|(?:额度|配额|用量|使用量|请求(?:次数)?|调用(?:次数)?|速率)[^,，;；\n]{0,12}(?<!(?:未|没|没有|尚未|并未|不曾|远未|远没有|还没|还没有|从未|并非|不是)\s*)达到上限|(?:^|[:：,，;；\n]\s*)(?<!(?:未|没|没有|尚未|并未|不曾|远未|远没有|还没|还没有|从未|并非|不是)\s*)已?达到上限/
];

export function detectQuotaExhausted(text) {
  const s = String(text ?? '');
  return QUOTA_PATTERNS.some(re => re.test(s));
}

function buildScrubbedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) {
    if (SCRUB_ENV_RE.test(k)) {
      env[k] = '';
    }
  }
  for (const k of SCRUB_ENV_KEYS) {
    env[k] = '';
  }
  return env;
}

export function isUnsafeWindowsBatchShim(executable, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(executable ?? '').trim());
}

// Mirrors CreateProcessW / JobRunner.Quote UTF-16 length limits on Windows.
export function validateWindowsArgv(executable, args = [], executor = 'cli') {
  let length = 1;
  for (const value of [executable, ...args]) {
    const str = String(value ?? '');
    if (str.includes('\0')) throw new Error(`${executor} command line contains a NUL character`);
    length += str.length + 2;
    for (const match of str.matchAll(/(\\*)"/g)) length += match[1].length + 1;
    length += /\\+$/.exec(str)?.[0].length ?? 0;
  }
  length += args.length;
  if (length > 32767) {
    throw new Error(`${executor} Windows command line exceeds 32767 UTF-16 code units (${length}); shorten the prompt or other arguments`);
  }
  return length;
}

export function readAgyGlobalPermissions(settingsPath = resolveToolPath('agyGlobalSettings')) {
  if (!settingsPath || !existsSync(settingsPath)) return { allow: [], deny: [] };
  try {
    const raw = readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const getList = k => Array.isArray(parsed?.permissions?.[k])
      ? parsed.permissions[k].filter(x => typeof x === 'string')
      : [];
    return { allow: getList('allow'), deny: getList('deny') };
  } catch {
    return { allow: [], deny: [] };
  }
}

const AGY_CHAT_STRIP_ALLOW_RE =
  /^(?:read_file|view_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|list_dir|find_by_name|grep_search|command)\s*\(/i;

function normalizeSlashPath(p) {
  return String(p ?? '').replaceAll('\\', '/').replace(/\/+$/, '');
}

function canonicalizeLocalAdminShare(p) {
  const slash = String(p ?? '').replaceAll('\\', '/');
  const m = /^\/\/(?:localhost|127\.0\.0\.1)\/([A-Za-z])\$(?:\/(.*))?$/i.exec(slash);
  if (!m) return p;
  return `${m[1].toUpperCase()}:/${m[2] ?? ''}`;
}

function stripNtfsTrailingDotsSpaces(pathStr) {
  return String(pathStr ?? '')
    .split(/([\\/]+)/)
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      if (!seg || seg === '.' || seg === '..' || /^[A-Za-z]:$/.test(seg)) return seg;
      return seg.replace(/[. ]+$/, '');
    })
    .join('');
}

function buildAgyChatReadDenies() {
  const denies = [
    `read_file(${normalizeSlashPath(join(TEAM_ROOT, 'data'))}/**)`,
    'read_file(**/_secrets/**)',
    'read_file(**/.secrets/**)',
    'read_file(**/.sandbox-secrets/**)',
    'read_file(**/private/**)',
    'read_file(**/*私人目录*)',
    'read_file(**/*私人目录*/**)',
    'read_file(**/*个人档案*)',
    'read_file(**/*个人档案*/**)',
    'read_file(**/*家庭档案*)',
    'read_file(**/*家庭档案*/**)',
    'read_file(**/*健康*)',
    'read_file(**/*健康*/**)',
    'read_file(**/*房租*)',
    'read_file(**/*房租*/**)',
    'read_file(**/*体检*)',
    'read_file(**/*体检*/**)',
    'read_file(**/*用药*)',
    'read_file(**/*用药*/**)',
    'read_file(**/*病历*)',
    'read_file(**/*病历*/**)',
    'read_file(**/*.token)',
    'read_file(**/*.sqlite*)',
    'read_file(**/.env*)',
    'read_file(**/auth.json)',
    'read_file(**/oauth_creds.json)',
    'read_file(**/*credentials*.json)',
    'read_file(**/*.pem)',
    'read_file(**/*.key)',
    'read_file(**/*.pfx)',
    'read_file(**/*.p12)',
    'read_file(**/*.kdbx)',
    'read_file(**/*.dpapi)'
  ];

  const envDataDir = process.env.MY_AI_TEAM_DATA_DIR?.trim();
  if (envDataDir) {
    denies.push(`read_file(${normalizeSlashPath(resolve(envDataDir))}/**)`);
  }

  for (const extraLit of getExtraPrivatePatterns()) {
    const safeGlob = extraLit.replace(/[*?()[\]{}\\/]/g, '');
    if (safeGlob.length >= 2) {
      denies.push(`read_file(**/*${safeGlob}*)`);
      denies.push(`read_file(**/*${safeGlob}*/**)`);
    }
  }

  const homeBase = normalizeSlashPath(homedir());
  if (homeBase) {
    for (const sub of ['.codex', '.gemini', '.ssh', '.aws', '.secrets', '.grok', '.cursor']) {
      denies.push(`read_file(${homeBase}/${sub}/**)`);
    }
  }
  return denies;
}

export const SAFE_TOOLLESS_EXECUTORS = Object.freeze(['agy', 'grok']);

const AGY_TOOLLESS_DENY = Object.freeze([
  'mcp(*)',
  'command(*)',
  'read_file(**)',
  'view_file(**)',
  'write_to_file(**)',
  'edit_file(**)',
  'replace_file_content(**)',
  'multi_replace_file_content(**)',
  'list_dir(**)',
  'find_by_name(**)',
  'grep_search(**)'
]);

function isForbiddenToollessBackend(backend) {
  if (!backend || typeof backend !== 'object') return true;
  if (backend.executor === 'codex' || !SAFE_TOOLLESS_EXECUTORS.includes(backend.executor)) return true;
  return [backend.id, backend.backendId, backend.name, backend.executor, backend.model, backend.bucket]
    .some(v => /fable|opus/i.test(String(v ?? '')));
}

export function buildAgySessionSettings({
  cwd,
  globalPerms = readAgyGlobalPermissions(),
  readOnlyChat = true,
  toolless = false
} = {}) {
  if (toolless) {
    return {
      trustedWorkspaces: [],
      permissions: { allow: [], deny: [...AGY_TOOLLESS_DENY] }
    };
  }

  const isReadOnly = readOnlyChat !== false;
  const rawAllow = globalPerms?.allow ?? [];
  const allow = isReadOnly
    ? [...AGY_READONLY_MCP_ALLOW]
    : [...new Set([...rawAllow, ...AGY_READONLY_MCP_ALLOW])];

  const chatDenies = isReadOnly ? buildAgyChatReadDenies() : [];
  const baseDenies = isReadOnly
    ? (globalPerms?.deny ?? [])
    : (globalPerms?.deny ?? []).filter(r => r !== 'mcp(*)');
  const deny = [...new Set([
    ...baseDenies,
    'command(*)',
    ...AGY_MUTATING_MCP_DENY,
    ...chatDenies
  ])];

  const canTrustCwd = Boolean(cwd && !isPrivatePath(cwd, { checkFilesystem: false }));
  const trustedField = canTrustCwd
    ? { trustedWorkspaces: [cwd] }
    : (cwd ? { trustedWorkspaces: [] } : {});

  return {
    ...trustedField,
    permissions: { allow, deny }
  };
}

function parseJsonLines(text) {
  const out = [];
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(obj);
    } catch {}
  }
  return out;
}

function extractNonAssistantRawTail(rawTail) {
  const kept = [];
  for (const line of String(rawTail ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (obj.type === 'item.completed' && obj.item?.type === 'agent_message') continue;
        if (obj.event === 'result' && obj.result?.status === 'SUCCESS') continue;
        const upd = obj.params?.update ?? obj.update ?? obj;
        if (upd?.type === 'text' || obj.type === 'delta') continue;
        if (obj.result !== undefined && !obj.is_error && obj.status !== 'ERROR') continue;
      }
    } catch {}
    kept.push(line);
  }
  return kept.join('\n');
}

export function createCliStdoutCapture(executor) {
  let firstLine = true;
  let rawFallback = '';
  let rawFallbackBytes = 0;
  let rawFallbackTruncated = false;
  let rawTail = '';
  let grokNonblankLines = 0;

  return {
    parseLine(line) {
      if (firstLine) {
        line = line.replace(/^\uFEFF/, '');
        firstLine = false;
      }
      const piece = line + '\n';
      rawTail += piece;
      if (rawTail.length > MAX_RAW_TAIL_BYTES * 2) {
        rawTail = rawTail.slice(-MAX_RAW_TAIL_BYTES);
      }
      if (rawFallbackBytes < MAX_RAW_FALLBACK_BYTES) {
        const pieceBytes = Buffer.byteLength(piece, 'utf8');
        if (rawFallbackBytes + pieceBytes <= MAX_RAW_FALLBACK_BYTES) {
          rawFallback += piece;
          rawFallbackBytes += pieceBytes;
        } else {
          rawFallbackTruncated = true;
        }
      } else {
        rawFallbackTruncated = true;
      }
      const trimmed = line.trim();
      if (!trimmed) return null;
      // Malformed lines count too: retained events alone cannot prove a standalone frame.
      if (executor === 'grok') grokNonblankLines++;
      try {
        const obj = JSON.parse(trimmed);
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
      } catch {
        return null;
      }
    },
    snapshot() {
      return {
        rawFallback,
        rawTail: rawTail.slice(-MAX_RAW_TAIL_BYTES),
        ...(executor === 'grok' ? { rawFallbackTruncated, grokNonblankLines } : {})
      };
    }
  };
}

export function parseCliOutput(executor, stdoutOrStream, stderr = '', runDir = '') {
  const isStreamObj = stdoutOrStream && typeof stdoutOrStream === 'object';
  const evs = isStreamObj
    ? (Array.isArray(stdoutOrStream.events) ? stdoutOrStream.events : [])
    : parseJsonLines(stdoutOrStream);
  const rawFallback = isStreamObj
    ? String(stdoutOrStream.rawFallback ?? '')
    : String(stdoutOrStream ?? '');
  const rawTail = isStreamObj
    ? String(stdoutOrStream.rawTail ?? rawFallback.slice(-400))
    : String(stdoutOrStream ?? '').slice(-400);
  const hasExitCode = isStreamObj && typeof stdoutOrStream.exitCode === 'number';
  const nonZeroExit = hasExitCode && stdoutOrStream.exitCode !== 0;
  const exitNote = nonZeroExit ? `exit=${stdoutOrStream.exitCode}` : '';

  if (executor === 'agy') {
    const init = evs.find(x => x.event === 'init');
    const res = evs.filter(x => x.event === 'result').at(-1)?.result;
    const actualModel = init?.init?.model ?? null;
    const text = String(res?.response ?? '').trim();
    const denied = Array.isArray(res?.denied_actions) && res.denied_actions.length > 0;
    const ok = !nonZeroExit && res?.status === 'SUCCESS' && !denied && !!text;
    const denyNote = denied ? `denied_actions=${JSON.stringify(res.denied_actions)}` : '';
    const emptyNote = (!denied && res?.status === 'SUCCESS' && !text) ? 'empty_response' : '';
    const errText = ok
      ? ''
      : `${res?.status ?? 'missing_result'} ${exitNote} ${denyNote} ${emptyNote} ${res?.error ?? ''} ${stderr}`.replace(/\s+/g, ' ').trim();
    return { ok, text, actualModel, errorText: errText };
  }

  if (executor === 'codex') {
    const done = evs.some(x => x.type === 'turn.completed');
    const fail = evs.find(x => x.type === 'turn.failed' || x.type === 'error');
    const lastFile = runDir ? join(runDir, 'codex-last-message.txt') : '';
    const fileText = (lastFile && existsSync(lastFile))
      ? readFileSync(lastFile, 'utf8').replace(/^\uFEFF/, '').trim()
      : '';
    const msgText = evs
      .filter(x => x.type === 'item.completed' && x.item?.type === 'agent_message')
      .at(-1)?.item?.text ?? '';
    const text = (fileText || msgText).trim();
    const ok = !nonZeroExit && done && !fail && !!text;
    const errText = fail
      ? JSON.stringify(fail)
      : (ok ? '' : `${exitNote} ${String(stderr || extractNonAssistantRawTail(rawTail)).trim()}`.trim());
    return { ok, text, actualModel: null, errorText: errText };
  }

  if (executor === 'grok') {
    const ups = evs.map(x => x.params?.update ?? x.update ?? x);
    const end = ups.filter(x => x.type === 'end').at(-1);
    const grokTextTruncated = Boolean(typeof stdoutOrStream === 'object' && stdoutOrStream?.grokTextTruncated);
    const hasAccumulatedText = typeof stdoutOrStream === 'object' && typeof stdoutOrStream?.grokAccumulatedText === 'string';
    const eventsDroppedCount = typeof stdoutOrStream === 'object' ? Number(stdoutOrStream?.eventsDroppedCount || 0) : 0;
    if (grokTextTruncated) {
      return {
        ok: false,
        text: '',
        actualModel: end?.model ?? null,
        errorText: `output_truncated_max_limit ${exitNote} ${stderr}`.replace(/\s+/g, ' ').trim()
      };
    }
    if (end) {
      if (!hasAccumulatedText && eventsDroppedCount > 0) {
        return {
          ok: false,
          text: '',
          actualModel: end.model ?? null,
          errorText: `output_events_truncated(${eventsDroppedCount}) ${exitNote} ${stderr}`.replace(/\s+/g, ' ').trim()
        };
      }
      const text = hasAccumulatedText
        ? stdoutOrStream.grokAccumulatedText.trim()
        : ups.filter(x => x.type === 'text').map(x => x.data ?? '').join('').trim();
      const ok = !nonZeroExit && end.stopReason === 'end_turn' && !!text;
      return {
        ok,
        text,
        actualModel: end.model ?? null,
        errorText: ok ? '' : `${end.stopReason ?? 'error'} ${exitNote} ${stderr}`.replace(/\s+/g, ' ').trim()
      };
    }
    let singleObj = null;
    if (isStreamObj && stdoutOrStream.rawFallbackTruncated) {
      if (stdoutOrStream.grokNonblankLines === 1 && evs.length === 1 && eventsDroppedCount === 0) {
        singleObj = evs[0];
      }
    } else if (!isStreamObj || (evs.length <= 1 && eventsDroppedCount === 0)) {
      try {
        const parsed = JSON.parse(rawFallback.replace(/^\uFEFF/, '').trim());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          singleObj = parsed;
        }
      } catch {}
    }
    const body = singleObj?.result ?? singleObj?.response;
    if (typeof body === 'string' && body.length > MAX_GROK_ACCUMULATED_CHARS) {
      return {
        ok: false,
        text: '',
        actualModel: singleObj.model ?? null,
        errorText: `output_truncated_max_limit ${exitNote} ${stderr}`.replace(/\s+/g, ' ').trim()
      };
    }
    const text = typeof body === 'string' ? body.trim() : '';
    if (text || singleObj?.is_error || singleObj?.status === 'ERROR') {
      const ok = !nonZeroExit && !singleObj.is_error && singleObj.status !== 'ERROR' && !!text;
      const singleErr = (singleObj.is_error || singleObj.status === 'ERROR')
        ? String(singleObj.error?.message ?? singleObj.error ?? singleObj.result ?? singleObj.response ?? '').trim().slice(-MAX_RAW_TAIL_BYTES)
        : '';
      return {
        ok,
        text,
        actualModel: singleObj.model ?? null,
        errorText: ok ? '' : `${exitNote} ${String(stderr || singleErr).trim()}`.trim()
      };
    }
    return {
      ok: false,
      text: '',
      actualModel: null,
      errorText: `${exitNote} ${String(stderr || extractNonAssistantRawTail(rawTail) || 'missing_end').trim()}`.trim()
    };
  }

  return { ok: false, text: '', actualModel: null, errorText: `Unknown executor: ${executor}` };
}

function getPowershellBin() {
  return resolveToolPath('pwsh') || 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
}

function parseIsoMs(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function queryProcessStartTimeMs(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise(resolvePromise => {
    try {
      execFile(
        getPowershellBin(),
        ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;if($p){$p.StartTime.ToUniversalTime().ToString('o')}`],
        { encoding: 'utf8', windowsHide: true, timeout: 2000 },
        (err, stdout) => {
          if (err) return resolvePromise(null);
          resolvePromise(parseIsoMs(stdout));
        }
      );
    } catch {
      resolvePromise(null);
    }
  });
}

export function queryProcessStartTimeMsSync(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync(
      getPowershellBin(),
      ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;if($p){$p.StartTime.ToUniversalTime().ToString('o')}`],
      { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return parseIsoMs(out);
  } catch {
    return null;
  }
}

function defaultTaskkill(pid) {
  return spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
}

export function killProcessTree(
  pid,
  {
    expectedStartMs = null,
    queryStartTimeSync = queryProcessStartTimeMsSync,
    killSync = defaultTaskkill,
    child = null,
    platform = process.platform
  } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const isChildAlive = () => Boolean(
    child && typeof child.kill === 'function' && child.exitCode === null && child.signalCode === null
  );
  try {
    if (platform === 'win32') {
      if (Number.isFinite(expectedStartMs)) {
        let actualStartMs = null;
        try { actualStartMs = queryStartTimeSync(pid); } catch {}
        if (Number.isFinite(actualStartMs)) {
          if (actualStartMs !== expectedStartMs) return false;
          try {
            const result = killSync(pid);
            if (result?.status === 0 && !result.error) return true;
            // Verified calls to injected doubles may return true or use void-on-success, throw-on-failure.
            if (killSync !== defaultTaskkill && (result === true || result === undefined)) return true;
          } catch {}
        }
      }
      if (isChildAlive() && child.pid === pid) {
        try { child.kill('SIGKILL'); } catch {}
      }
      return false;
    }
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      if (isChildAlive()) {
        try {
          return child.kill('SIGKILL') !== false;
        } catch {}
      }
      return false;
    }
  } catch {
    return false;
  }
}

export function extractStreamDelta(obj, executor = null, state = null) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const st = state ?? { fullText: '', codexItemId: null, codexItemBaseLen: 0, codexItemText: '' };

  const appendDelta = (delta) => {
    if (typeof delta !== 'string' || delta.length === 0) return null;
    const remaining = MAX_STREAM_PREVIEW_CHARS - st.fullText.length;
    if (remaining <= 0) return null;
    const clipped = delta.length > remaining ? delta.slice(0, remaining) : delta;
    st.fullText += clipped;
    return { phase: 'streaming', textDelta: clipped, fullText: st.fullText };
  };

  const applyCodexCumulative = (itemId, rawText) => {
    const text = String(rawText ?? '');
    if (!text) return null;
    if (itemId && st.codexItemId && itemId !== st.codexItemId) {
      if (st.fullText.length > 0 && st.fullText.length < MAX_STREAM_PREVIEW_CHARS && !st.fullText.endsWith('\n')) {
        st.fullText += '\n';
      }
      st.codexItemBaseLen = st.fullText.length;
      st.codexItemText = '';
      st.codexItemId = itemId;
    } else if (!st.codexItemId) {
      st.codexItemId = itemId || '__default__';
      if (st.fullText.length > 0 && text === st.fullText) {
        st.codexItemBaseLen = 0;
        st.codexItemText = text;
        return null;
      }
      if (st.fullText.length > 0 && text.startsWith(st.fullText)) {
        st.codexItemBaseLen = 0;
        st.codexItemText = st.fullText;
      } else {
        st.codexItemBaseLen = st.fullText.length;
        st.codexItemText = '';
      }
    }
    if (text === st.codexItemText) return null;
    const textDelta = text.startsWith(st.codexItemText) ? text.slice(st.codexItemText.length) : text;
    st.codexItemText = text;
    const combined = st.fullText.slice(0, st.codexItemBaseLen) + text;
    st.fullText = combined.length > MAX_STREAM_PREVIEW_CHARS
      ? combined.slice(0, MAX_STREAM_PREVIEW_CHARS)
      : combined;
    if (!textDelta) return null;
    return { phase: 'streaming', textDelta, fullText: st.fullText };
  };

  // Grok streaming-json: { params: { update: { type: 'text', data: '...' } } } or { update: ... } or flat
  if (!executor || executor === 'grok') {
    const upd = obj.params?.update ?? obj.update ?? obj;
    if (upd && typeof upd === 'object' && upd.type === 'text' && typeof upd.data === 'string' && upd.data.length > 0) {
      return appendDelta(upd.data);
    }
  }

  // Agy stream-json delta events
  if (!executor || executor === 'agy') {
    if (
      obj.event === 'delta' ||
      obj.type === 'delta' ||
      obj.event === 'content_block_delta' ||
      obj.type === 'content_block_delta' ||
      obj.event === 'message_delta' ||
      obj.type === 'message_delta'
    ) {
      if (
        obj.delta?.type === 'thinking' ||
        obj.delta?.type === 'thought' ||
        obj.kind === 'thinking' ||
        obj.role === 'user'
      ) {
        return null;
      }
      let chunk = null;
      if (typeof obj.delta === 'string') chunk = obj.delta;
      else if (typeof obj.delta?.text === 'string') chunk = obj.delta.text;
      else if (typeof obj.delta?.content === 'string') chunk = obj.delta.content;
      else if (typeof obj.text === 'string') chunk = obj.text;
      else if (typeof obj.content === 'string') chunk = obj.content;
      else if (typeof obj.data === 'string') chunk = obj.data;
      if (chunk && chunk.length > 0) {
        return appendDelta(chunk);
      }
      return null;
    }
  }

  // Codex exec --json events
  if (!executor || executor === 'codex') {
    if ((obj.type === 'item.updated' || obj.type === 'item.completed') && obj.item?.type === 'agent_message') {
      let itemText = '';
      if (typeof obj.item.text === 'string') {
        itemText = obj.item.text;
      } else if (Array.isArray(obj.item.content)) {
        itemText = obj.item.content
          .filter(c => c && (c.type === 'output_text' || c.type === 'text' || typeof c.text === 'string'))
          .map(c => String(c.text ?? ''))
          .join('');
      }
      return applyCodexCumulative(obj.item.id ?? null, itemText);
    }
    if (
      obj.type === 'item.agent_message.delta' ||
      obj.type === 'agent_message.delta' ||
      obj.type === 'response.output_text.delta' ||
      (obj.type === 'item.delta' && (!obj.item_type || obj.item_type === 'agent_message'))
    ) {
      let chunk = null;
      if (typeof obj.delta === 'string') chunk = obj.delta;
      else if (typeof obj.delta?.text === 'string') chunk = obj.delta.text;
      else if (typeof obj.text === 'string') chunk = obj.text;
      if (chunk && chunk.length > 0) {
        return appendDelta(chunk);
      }
    }
  }

  return null;
}

export async function executeSpawnedCli({
  executable,
  args = [],
  cwd = TEAM_ROOT,
  env = buildScrubbedEnv(),
  stdinPayload = null,
  signal,
  timeoutMs = 240000,
  executor = null,
  onProgress = null,
  onDelta = null
}) {
  if (signal?.aborted) {
    return {
      cancelled: true,
      timedOut: false,
      exitCode: null,
      events: [],
      rawFallback: '',
      rawTail: '',
      stderr: ''
    };
  }

  return await new Promise(resolvePromise => {
    let settled = false;
    let exited = false;
    let terminated = false;
    let cancelled = false;
    let timedOut = false;
    let childClosed = false;
    let rlClosed = false;
    let exitCode = null;
    let pidStartedAtMs = null;
    let forceSettleTimer = null;

    let headEvent = null;
    let initEvent = null;
    let tailEvents = [];
    let eventsDroppedCount = 0;
    const grokTextParts = [];
    let grokTextChars = 0;
    let grokTextTruncated = false;
    const stdoutCapture = createCliStdoutCapture(executor);
    let stderrTail = '';
    const hasStreamCb = typeof onProgress === 'function' || typeof onDelta === 'function';
    const streamState = hasStreamCb
      ? { fullText: '', codexItemId: null, codexItemBaseLen: 0, codexItemText: '' }
      : null;

    const child = spawn(executable, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    if (process.platform === 'win32' && child.pid) {
      void queryProcessStartTimeMs(child.pid).then(ms => { pidStartedAtMs = ms; });
    }

    child.on('exit', () => {
      exited = true;
    });

    const rl = createInterface({
      input: child.stdout,
      crlfDelay: Infinity
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const tryResolve = () => {
      if (settled || !childClosed || !rlClosed) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }
      if (exitCode === null && child.exitCode !== null) {
        exitCode = child.exitCode;
      }
      if (signal) signal.removeEventListener('abort', onAbort);

      const tailCap = MAX_EVENTS - (headEvent ? 1 : 0) - (initEvent && initEvent !== headEvent ? 1 : 0);
      if (tailEvents.length > Math.max(0, tailCap)) {
        eventsDroppedCount += tailEvents.length - Math.max(0, tailCap);
      }
      const tailSlice = tailEvents.slice(-Math.max(0, tailCap));
      const events = [];
      if (headEvent) events.push(headEvent);
      if (initEvent && initEvent !== headEvent && !tailSlice.includes(initEvent)) {
        events.push(initEvent);
      }
      events.push(...tailSlice);
      resolvePromise({
        cancelled,
        timedOut,
        exitCode,
        events,
        eventsDroppedCount,
        ...(executor === 'grok' ? { grokAccumulatedText: grokTextParts.join(''), grokTextTruncated } : {}),
        ...stdoutCapture.snapshot(),
        stderr: stderrTail.slice(-MAX_STDERR_BYTES)
      });
    };

    const terminate = () => {
      if (terminated || settled) return;
      terminated = true;
      clearTimeout(timer);
      if (!exited && child.exitCode === null && child.signalCode === null && child.pid) {
        killProcessTree(child.pid, { expectedStartMs: pidStartedAtMs, child });
      }
      try { rl.close(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      forceSettleTimer = setTimeout(() => {
        if (settled) return;
        childClosed = true;
        rlClosed = true;
        tryResolve();
      }, 1500);
      forceSettleTimer.unref?.();
    };

    const timer = setTimeout(() => {
      if (settled || terminated) return;
      timedOut = true;
      terminate();
    }, Math.max(50, Number(timeoutMs) || 240000));

    const onAbort = () => {
      if (settled || terminated) return;
      cancelled = true;
      terminate();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    rl.on('line', rawLine => {
      try {
        const obj = stdoutCapture.parseLine(rawLine);
        if (obj) {
          if ((obj.event === 'init' || obj.type === 'init') && !initEvent) {
            initEvent = obj;
          }
          if (executor === 'grok') {
            const upd = obj.params?.update ?? obj.update ?? obj;
            if (upd?.type === 'text' && typeof upd.data === 'string' && upd.data.length > 0) {
              if (grokTextChars + upd.data.length <= MAX_GROK_ACCUMULATED_CHARS) {
                grokTextParts.push(upd.data);
                grokTextChars += upd.data.length;
              } else {
                grokTextTruncated = true;
              }
            }
          }
          if (!headEvent) {
            headEvent = obj;
          } else {
            tailEvents.push(obj);
            if (tailEvents.length > MAX_EVENTS * 1.5) {
              const keepCount = MAX_EVENTS - 1;
              eventsDroppedCount += tailEvents.length - keepCount;
              tailEvents = tailEvents.slice(-keepCount);
            }
          }
          if (hasStreamCb && !cancelled && !timedOut && !terminated && !settled) {
            const deltaEvt = extractStreamDelta(obj, executor, streamState);
            if (deltaEvt) {
              if (typeof onProgress === 'function') {
                try { onProgress(deltaEvt); } catch {}
              }
              if (typeof onDelta === 'function') {
                try { onDelta(deltaEvt); } catch {}
              }
            }
          }
        }
      } catch {}
    });

    rl.on('close', () => {
      rlClosed = true;
      tryResolve();
    });

    child.stderr.on('data', chunk => {
      stderrTail += chunk;
      if (stderrTail.length > MAX_STDERR_BYTES * 2) {
        stderrTail = stderrTail.slice(-MAX_STDERR_BYTES);
      }
    });

    child.stdin?.on('error', () => {});
    if (stdinPayload !== null && child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.write(stdinPayload, 'utf8');
      } catch {}
    }
    if (child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.end();
      } catch {}
    }

    child.on('error', err => {
      stderrTail += `\n${err.message}`;
      childClosed = true;
      exitCode = -1;
      try { rl.close(); } catch {}
      tryResolve();
    });

    child.on('close', code => {
      childClosed = true;
      exitCode = code;
      tryResolve();
    });
  });
}

function isWithinDir(targetPath, parentDir) {
  const resTarget = resolve(targetPath);
  const resParent = resolve(parentDir);
  if (process.platform === 'win32') {
    const lt = resTarget.toLowerCase();
    const lp = resParent.toLowerCase();
    const prefix = lp.endsWith(sep.toLowerCase()) ? lp : lp + sep.toLowerCase();
    return lt === lp || lt.startsWith(prefix);
  }
  const prefix = resParent.endsWith(sep) ? resParent : resParent + sep;
  return resTarget === resParent || resTarget.startsWith(prefix);
}

function isStrictlyWithinDir(targetPath, parentDir) {
  const resTarget = resolve(targetPath);
  const resParent = resolve(parentDir);
  if (process.platform === 'win32') {
    const lt = resTarget.toLowerCase();
    const lp = resParent.toLowerCase();
    const prefix = lp.endsWith(sep.toLowerCase()) ? lp : lp + sep.toLowerCase();
    return lt !== lp && lt.startsWith(prefix);
  }
  const prefix = resParent.endsWith(sep) ? resParent : resParent + sep;
  return resTarget !== resParent && resTarget.startsWith(prefix);
}

function loadRuntimeTeamConfig() {
  const cfgPath = resolve(process.env.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json'));
  const raw = readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function stripUncOrDeviceNamespace(p) {
  let s = String(p ?? '').trim();
  if (/^[/\\]{2}[?.][/\\]UNC[/\\]/i.test(s)) {
    s = '\\\\' + s.slice(8);
  } else if (/^[/\\]{2}[?.][/\\]/.test(s)) {
    s = s.slice(4);
  }
  return stripNtfsTrailingDotsSpaces(canonicalizeLocalAdminShare(s));
}

function resolveValidGuestSandboxesDir(baseDataDir, realTeamRoot) {
  if (!baseDataDir || typeof baseDataDir !== 'string' || baseDataDir.includes('\0')) return null;
  let resolvedDataDir;
  let realDataDir;
  try {
    resolvedDataDir = resolve(baseDataDir);
    if (isWithinDir(TEAM_ROOT, resolvedDataDir)) return null;
    if (!existsSync(resolvedDataDir) || lstatSync(resolvedDataDir).isSymbolicLink()) return null;
    realDataDir = realpathSync.native(resolvedDataDir);
    if (!statSync(realDataDir).isDirectory() || isWithinDir(realTeamRoot, realDataDir)) return null;
    const guestSandboxesDir = resolve(resolvedDataDir, 'guest-sandboxes');
    if (!existsSync(guestSandboxesDir) || lstatSync(guestSandboxesDir).isSymbolicLink()) return null;
    const realGuestSandboxesDir = realpathSync.native(guestSandboxesDir);
    if (!statSync(realGuestSandboxesDir).isDirectory()) return null;
    if (!isStrictlyWithinDir(realGuestSandboxesDir, realDataDir)) return null;
    return { guestSandboxesDir, realGuestSandboxesDir };
  } catch {
    return null;
  }
}

function resolveValidatedToollessCwd(cwd, dataDir = null) {
  const rawCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (
    !rawCwd ||
    rawCwd.includes('\0') ||
    /^[/\\]{2}/.test(rawCwd) ||
    isPrivatePath(cwd) ||
    isPrivatePath(rawCwd)
  ) {
    return null;
  }
  const canonRawCwd = stripUncOrDeviceNamespace(rawCwd);
  if (/^[/\\]{2}/.test(canonRawCwd) || isPrivatePath(canonRawCwd)) {
    return null;
  }
  let resolvedInputCwd;
  try {
    resolvedInputCwd = resolve(rawCwd);
  } catch {
    return null;
  }
  const canonInputCwd = stripUncOrDeviceNamespace(resolvedInputCwd);
  if (
    /^[/\\]{2}/.test(resolvedInputCwd) ||
    /^[/\\]{2}/.test(canonInputCwd) ||
    isPrivatePath(resolvedInputCwd) ||
    isPrivatePath(canonInputCwd)
  ) {
    return null;
  }
  let realCwd;
  try {
    if (!existsSync(resolvedInputCwd) || !statSync(resolvedInputCwd).isDirectory()) {
      return null;
    }
    realCwd = realpathSync.native(resolvedInputCwd);
    if (!statSync(realCwd).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  const canonRealCwd = stripUncOrDeviceNamespace(realCwd);
  if (
    /^[/\\]{2}/.test(realCwd) ||
    /^[/\\]{2}/.test(canonRealCwd) ||
    isPrivatePath(realCwd) ||
    isPrivatePath(canonRealCwd)
  ) {
    return null;
  }
  let teamCfg;
  try {
    teamCfg = loadRuntimeTeamConfig();
  } catch {
    return null;
  }

  let realTeamRoot;
  try {
    realTeamRoot = realpathSync.native(TEAM_ROOT);
  } catch {
    realTeamRoot = resolve(TEAM_ROOT);
  }

  const sandboxRoots = [];
  const defaultSandboxes = resolveValidGuestSandboxesDir(resolve(TEAM_ROOT, 'data'), realTeamRoot);
  if (defaultSandboxes) sandboxRoots.push(defaultSandboxes);
  const activeDataDir = dataDir || process.env.MY_AI_TEAM_DATA_DIR || '';
  if (activeDataDir) {
    const activeSandboxes = resolveValidGuestSandboxesDir(activeDataDir, realTeamRoot);
    if (activeSandboxes) sandboxRoots.push(activeSandboxes);
  }

  const inTeamRoot =
    isWithinDir(resolvedInputCwd, TEAM_ROOT) ||
    isWithinDir(realCwd, TEAM_ROOT) ||
    isWithinDir(resolvedInputCwd, realTeamRoot) ||
    isWithinDir(realCwd, realTeamRoot);
  const strictlyInGuestSandboxes = sandboxRoots.some(
    root =>
      isStrictlyWithinDir(resolvedInputCwd, root.guestSandboxesDir) &&
      isStrictlyWithinDir(realCwd, root.realGuestSandboxesDir)
  );
  if (inTeamRoot && !strictlyInGuestSandboxes) {
    return null;
  }

  const resolvedHome = resolve(homedir());
  let realHome = resolvedHome;
  try {
    realHome = realpathSync.native(resolvedHome);
  } catch {}
  if (
    isSameCanonicalPath(resolvedInputCwd, resolvedHome) ||
    isSameCanonicalPath(realCwd, realHome) ||
    isWithinDir(resolvedHome, resolvedInputCwd) ||
    isWithinDir(realHome, realCwd)
  ) {
    return null;
  }

  const workspaceDirs = [
    ...Object.values(teamCfg?.workspaces || {}).filter(Boolean).map(ws => resolve(TEAM_ROOT, ws)),
    join(TEAM_ROOT, 'workspace')
  ];
  for (const ws of workspaceDirs) {
    let realWs = null;
    try {
      if (existsSync(ws)) realWs = realpathSync.native(resolve(ws));
    } catch {}
    if (
      isWithinDir(resolvedInputCwd, ws) ||
      isWithinDir(realCwd, ws) ||
      (realWs && (isWithinDir(resolvedInputCwd, realWs) || isWithinDir(realCwd, realWs)))
    ) {
      return null;
    }
  }

  const obsidianRoot = teamCfg?.sourcesReadOnly?.obsidianRoot;
  let realObsidianRoot = null;
  if (obsidianRoot) {
    try {
      if (existsSync(obsidianRoot)) realObsidianRoot = realpathSync.native(resolve(obsidianRoot));
    } catch {}
  }
  const obsidianRe = /(?:^|[\\/])Obsidian(?:$|[\\/])/i;
  if (
    obsidianRe.test(rawCwd) ||
    obsidianRe.test(resolvedInputCwd) ||
    obsidianRe.test(realCwd) ||
    (obsidianRoot && (isWithinDir(resolvedInputCwd, obsidianRoot) || isWithinDir(realCwd, obsidianRoot))) ||
    (realObsidianRoot && (isWithinDir(resolvedInputCwd, realObsidianRoot) || isWithinDir(realCwd, realObsidianRoot)))
  ) {
    return null;
  }

  const isEmptyDir = (dirPath) => {
    try {
      return readdirSync(dirPath).length === 0;
    } catch {
      return false;
    }
  };

  if (strictlyInGuestSandboxes) {
    return isEmptyDir(realCwd) ? realCwd : null;
  }

  const resolvedTmpRoot = resolve(tmpdir());
  let realTmpRoot = resolvedTmpRoot;
  try {
    realTmpRoot = realpathSync.native(resolvedTmpRoot);
  } catch {}
  const strictlyInTmpdir =
    isStrictlyWithinDir(resolvedInputCwd, resolvedTmpRoot) &&
    isStrictlyWithinDir(realCwd, realTmpRoot);
  if (strictlyInTmpdir) {
    return isEmptyDir(realCwd) ? realCwd : null;
  }

  return null;
}

function isAllowedToollessCwd(cwd, dataDir = null) {
  return Boolean(resolveValidatedToollessCwd(cwd, dataDir));
}

const ALLOWED_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const UPLOAD_ID_RE = /^[a-f0-9-]{8,64}\.(?:png|jpe?g|webp|gif)$/i;
const MAX_CLI_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CLI_IMAGES_PER_TURN = 6;

function isSameCanonicalPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function resolveValidatedImagePaths(images, uploadsDir) {
  if (!Array.isArray(images) || images.length === 0) return [];
  if (images.length > MAX_CLI_IMAGES_PER_TURN) {
    throw new Error(`图片数量超过单轮上限（最多 ${MAX_CLI_IMAGES_PER_TURN} 张）`);
  }
  const baseUploadsDir = uploadsDir || join(process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'), 'uploads');
  if (!existsSync(baseUploadsDir)) {
    throw new Error('图片上传目录不存在');
  }
  const realUploadsDir = realpathSync.native(resolve(baseUploadsDir));
  if (!statSync(realUploadsDir).isDirectory()) {
    throw new Error('图片上传目录无效');
  }

  const seen = new Set();
  const validated = [];
  for (const item of images) {
    const raw = typeof item === 'string'
      ? item
      : (typeof item?.path === 'string' ? item.path : (typeof item?.id === 'string' ? item.id : ''));
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      throw new Error('图片路径不能为空');
    }
    if (trimmed.includes('\0')) {
      throw new Error('图片路径包含非法空字符');
    }
    if (/^\s*file:/i.test(trimmed)) {
      throw new Error('禁止使用 file:// URI 作为图片路径');
    }
    if (/^[/\\]{2}/.test(trimmed)) {
      throw new Error('禁止使用 UNC 或设备前缀路径');
    }
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
      throw new Error('图片路径禁止包含 .. 越界段');
    }
    if (/:/.test(trimmed.replace(/^[A-Za-z]:/, ''))) {
      throw new Error('图片路径禁止包含 NTFS 备用数据流');
    }

    let candidate;
    if (UPLOAD_ID_RE.test(trimmed)) {
      candidate = join(realUploadsDir, trimmed);
    } else {
      if (!isAbsolute(trimmed)) {
        throw new Error('非安全上传 ID 的图片路径必须为绝对路径');
      }
      const resolvedCandidate = resolve(trimmed);
      let normalizedCandidate = resolvedCandidate;
      try {
        const realParent = realpathSync.native(dirname(resolvedCandidate));
        normalizedCandidate = join(realParent, basename(resolvedCandidate));
      } catch {}
      candidate = normalizedCandidate;
      if (
        (!isWithinDir(candidate, realUploadsDir) && !isWithinDir(resolvedCandidate, resolve(baseUploadsDir))) ||
        isSameCanonicalPath(candidate, realUploadsDir)
      ) {
        throw new Error('图片路径越界：必须位于 uploads 目录内');
      }
    }

    if (!ALLOWED_IMAGE_EXT_RE.test(candidate) || !ALLOWED_IMAGE_EXT_RE.test(extname(candidate))) {
      throw new Error('不支持的 CLI 图片扩展名');
    }
    if (isPrivatePath(candidate)) {
      throw new Error('图片路径命中私密路径保护');
    }

    let lst;
    try {
      lst = lstatSync(candidate);
    } catch {
      throw new Error('图片文件不存在或不可读');
    }
    if (lst.isSymbolicLink()) {
      throw new Error('禁止使用符号链接图片文件');
    }

    const realTarget = realpathSync.native(candidate);
    if (!isWithinDir(realTarget, realUploadsDir) || isSameCanonicalPath(realTarget, realUploadsDir)) {
      throw new Error('图片真实路径越界：必须位于 uploads 目录内');
    }
    if (!ALLOWED_IMAGE_EXT_RE.test(realTarget)) {
      throw new Error('图片真实路径扩展名不合法');
    }
    if (isPrivatePath(realTarget)) {
      throw new Error('图片真实路径命中私密路径保护');
    }

    const st = statSync(realTarget);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CLI_IMAGE_BYTES) {
      throw new Error('图片文件类型或大小不合法');
    }

    const dedupKey = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      validated.push(realTarget);
    }
  }
  return validated;
}

export function buildCliInvocation({
  backend,
  prompt,
  images = [],
  safeCwd = TEAM_ROOT,
  execCwd = safeCwd,
  runDir,
  uploadsDir,
  toolless = false,
  readOnlyChatDefault = true
}) {
  if (toolless) {
    if (isForbiddenToollessBackend(backend)) {
      throw new Error(`访客沙箱仅允许安全无工具后端，已拦截：${backend?.id || backend?.executor || 'unknown'}`);
    }
  }
  const canAttachImages = !toolless && backend?.supportsImages === true && backend?.executor === 'codex';
  const effectiveImages = (canAttachImages && Array.isArray(images) && images.length > 0)
    ? resolveValidatedImagePaths(images, uploadsDir)
    : [];

  let args = [];
  let stdinPayload = null;
  let agySettings = null;
  const promptFile = join(runDir, 'prompt.txt');
  const settingsFile = join(runDir, 'agy-settings.json');

  const effectiveReadOnlyChat = backend.readOnlyChat === undefined
    ? readOnlyChatDefault !== false
    : backend.readOnlyChat !== false;

  if (backend.executor === 'codex') {
    const imageArgs = effectiveImages.flatMap(imgPath => ['-i', imgPath]);
    args = [
      'exec',
      '-s', effectiveReadOnlyChat ? 'read-only' : 'workspace-write',
      '-C', execCwd,
      '--skip-git-repo-check',
      '--disable', 'multi_agent',
      '--disable', 'multi_agent_v2',
      '--ephemeral',
      '--json',
      '-o', join(runDir, 'codex-last-message.txt'),
      ...imageArgs,
      '-m', backend.model,
      '-c', `model_reasoning_effort=${JSON.stringify(backend.reasoningEffort ?? 'high')}`,
      '-c', 'model_verbosity="medium"',
      '-'
    ];
    stdinPayload = prompt;
  } else if (backend.executor === 'agy') {
    agySettings = buildAgySessionSettings({
      cwd: safeCwd,
      readOnlyChat: effectiveReadOnlyChat,
      toolless
    });
    args = [
      '--mode', 'plan',
      '--model', backend.model,
      '--disable-slash-commands',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--print-timeout', '0',
      '--settings', settingsFile
    ];
    stdinPayload = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  } else if (backend.executor === 'grok') {
    args = [
      '--cwd', safeCwd,
      '--session-id', randomUUID(),
      '--model', backend.model,
      '--reasoning-effort', backend.reasoningEffort ?? 'high',
      '--no-subagents',
      '--no-auto-update',
      '--permission-mode', 'plan',
      '--deny', 'Read',
      '--deny', 'Grep',
      '--deny', 'Glob',
      '--deny', 'LS',
      '--deny', 'Bash',
      '--deny', 'Edit',
      '--deny', 'Write',
      ...(toolless ? ['--deny', 'mcp(*)', '--deny', 'WebFetch', '--deny', 'WebSearch'] : []),
      '--disallowed-tools',
      toolless
        ? 'Read,Grep,Glob,LS,Bash,Edit,Write,mcp(*),WebFetch,WebSearch'
        : 'Read,Grep,Glob,LS,Bash,Edit,Write',
      '--max-turns', '12',
      '--prompt-file', promptFile,
      '--output-format', 'streaming-json'
    ];
  }

  return { args, stdinPayload, effectiveImages, agySettings, settingsFile, promptFile };
}

function resolveCodexSandboxDir(tmpRoot) {
  const explicit = process.env.MY_AI_TEAM_CODEX_SANDBOX_DIR?.trim();
  if (explicit) {
    const dir = resolve(explicit);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const envDataDir = process.env.MY_AI_TEAM_DATA_DIR?.trim();
  const defaultDataDir = resolve(join(TEAM_ROOT, 'data'));
  if (envDataDir && resolve(envDataDir).toLowerCase() !== defaultDataDir.toLowerCase()) {
    const dir = join(resolve(envDataDir), 'codex-sandbox');
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (tmpRoot && !isWithinDir(tmpRoot, TEAM_ROOT)) {
    const dir = join(dirname(resolve(tmpRoot)), 'codex-sandbox');
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const dir = join(TEAM_ROOT, 'workspace', 'codex-sandbox');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function isPublicIdentifier(value, grammar) {
  return typeof value === 'string' && grammar.test(value) && isIP(value) === 0 && scrubSecrets(value) === value;
}

export const safeModelId = model => isPublicIdentifier(model, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/) ? model : null;

export async function runBackendPrompt(options, dependencies) {
  const requestedModel = safeModelId(options?.backend?.model);
  const result = await runBackendPromptInternal(options, dependencies).catch(() => ({}));
  const ok = result.ok === true;
  const cancelled = !ok && result.cancelled === true;
  const quotaExhausted = !ok && result.quotaExhausted === true;
  const exitCode = Number.isSafeInteger(result.exitCode) ? result.exitCode : null;
  // Project, don't spread: even a failed parse can contain assistant text and provider metadata.
  return {
    ok,
    cancelled,
    quotaExhausted,
    ...(result.exitCode !== undefined ? { exitCode } : {}),
    requestedModel,
    actualModel: ok ? safeModelId(result.actualModel) : (result.actualModel === requestedModel ? requestedModel : null),
    ...(requestedModel && typeof result.actualModel === 'string' && result.actualModel && result.actualModel !== requestedModel ? { modelMismatch: true } : {}),
    text: ok ? result.text : '',
    error: ok ? '' : cancelled ? '已被用户手动暂停' : quotaExhausted ? '配额已耗尽' :
      result.publicError ?? (exitCode === null ? '执行失败' : `执行失败（exit=${exitCode}）`)
  };
}

async function runBackendPromptInternal({
  backend,
  prompt,
  images = [],
  cwd,
  signal,
  dataDir = null,
  uploadsDir = null,
  tmpRoot = join(process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'), 'tmp-runs'),
  onProgress = null,
  onDelta = null,
  toolless = false,
  readOnlyChatDefault = true
}, { resolvePath = resolveToolPath, execute = executeSpawnedCli, parse = parseCliOutput } = {}) {
  if (signal?.aborted) {
    return {
      ok: false,
      quotaExhausted: false,
      cancelled: true,
      requestedModel: backend.model,
      actualModel: null,
      text: '',
      error: '已被用户手动暂停'
    };
  }

  let validatedToollessCwd = null;
  if (toolless) {
    if (isForbiddenToollessBackend(backend)) {
      return {
        ok: false,
        quotaExhausted: false,
        cancelled: false,
        requestedModel: backend?.model ?? null,
        actualModel: null,
        text: '',
        publicError: '访客沙箱禁止调用具备本地文件或代码执行能力的后端'
      };
    }
    validatedToollessCwd = resolveValidatedToollessCwd(cwd, dataDir);
    if (!validatedToollessCwd) {
      return {
        ok: false,
        quotaExhausted: false,
        cancelled: false,
        requestedModel: backend.model,
        actualModel: null,
        text: '',
        publicError: '访客沙箱必须使用独立的空工作目录（禁止回退到主仓库或主工作区）'
      };
    }
  }

  let executable = null;
  try {
    executable = resolvePath(backend.executor);
  } catch {
    return {
      ok: false,
      quotaExhausted: false,
      cancelled: false,
      requestedModel: backend.model,
      actualModel: null,
      text: '',
      publicError: '加载工具路径配置失败'
    };
  }
  if (!executable || !existsSync(executable)) {
    return {
      ok: false,
      quotaExhausted: false,
      cancelled: false,
      requestedModel: backend.model,
      actualModel: null,
      text: '',
      publicError: '未找到本地可执行程序'
    };
  }

  if (isUnsafeWindowsBatchShim(executable)) {
    return {
      ok: false,
      quotaExhausted: false,
      cancelled: false,
      requestedModel: backend.model,
      actualModel: null,
      text: '',
      publicError: '安全拦截（CVE-2024-27980）：禁止直接执行 Windows 批处理包装'
    };
  }

  const runId = `run_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const runDir = join(tmpRoot, runId);
  mkdirSync(runDir, { recursive: true });

  try {
    if (!toolless && cwd && isWithinDir(cwd, join(TEAM_ROOT, 'workspace')) && !existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true });
    }
    const safeCwd = toolless
      ? validatedToollessCwd
      : (cwd && existsSync(cwd) ? cwd : TEAM_ROOT);
    const effectiveReadOnlyChat = backend.readOnlyChat === undefined
      ? readOnlyChatDefault !== false
      : backend.readOnlyChat !== false;
    const execCwd = (backend.executor === 'codex' && effectiveReadOnlyChat)
      ? resolveCodexSandboxDir(tmpRoot)
      : safeCwd;
    const resolvedUploadsDir = uploadsDir || (dataDir ? join(dataDir, 'uploads') : join(process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'), 'uploads'));

    let invocation;
    try {
      invocation = buildCliInvocation({
        backend,
        prompt,
        images,
        safeCwd,
        execCwd,
        runDir,
        uploadsDir: resolvedUploadsDir,
        toolless,
        readOnlyChatDefault
      });
    } catch (err) {
      return {
        ok: false,
        quotaExhausted: false,
        cancelled: false,
        requestedModel: backend.model,
        actualModel: null,
        text: '',
        error: scrubSecrets(err?.message ?? '图片参数校验失败')
      };
    }

    const { args, stdinPayload, agySettings, settingsFile, promptFile } = invocation;
    writeFileSync(promptFile, prompt, 'utf8');
    if (agySettings) {
      writeFileSync(settingsFile, JSON.stringify(agySettings), 'utf8');
    }

    if (process.platform === 'win32') {
      try {
        validateWindowsArgv(executable, args, backend.executor);
      } catch (err) {
        return {
          ok: false,
          quotaExhausted: false,
          cancelled: false,
          requestedModel: backend.model,
          actualModel: null,
          text: '',
          error: err.message
        };
      }
    }

    const timeoutMs = Math.max(30, backend.timeoutSec ?? 240) * 1000;
    const execResult = await execute({
      executable,
      args,
      cwd: execCwd,
      env: buildScrubbedEnv(),
      stdinPayload,
      signal,
      timeoutMs,
      executor: backend.executor,
      onProgress,
      onDelta
    });

    if (execResult.cancelled) {
      return {
        ok: false,
        quotaExhausted: false,
        cancelled: true,
        requestedModel: backend.model,
        actualModel: null,
        text: '',
        error: '已被用户手动暂停'
      };
    }

    if (execResult.timedOut) {
      return {
        ok: false,
        quotaExhausted: false,
        cancelled: false,
        requestedModel: backend.model,
        actualModel: null,
        text: '',
        publicError: Number.isFinite(timeoutMs) ? `执行超时（>${timeoutMs / 1000}s）` : '执行超时'
      };
    }

    const parsed = parse(backend.executor, execResult, execResult.stderr, runDir);
    const hasPrimaryErr =
      Boolean(execResult.stderr.trim()) ||
      Boolean(parsed.errorText && !/^(?:exit=-?\d+|missing_result|missing_end|SUCCESS\b.*)$/.test(parsed.errorText));
    const safeRawFallback = (!parsed.ok && !hasPrimaryErr && !execResult.stderr.trim())
      ? extractNonAssistantRawTail(execResult.rawTail).slice(-500)
      : '';
    const combinedErr = `${parsed.errorText}\n${execResult.stderr}\n${safeRawFallback}`;
    const quotaExhausted = !parsed.ok && detectQuotaExhausted(combinedErr);

    return {
      ok: parsed.ok,
      quotaExhausted,
      cancelled: false,
      exitCode: execResult.exitCode,
      requestedModel: backend.model,
      actualModel: parsed.actualModel,
      text: parsed.ok ? scrubSecrets(parsed.text) : ''
    };
  } finally {
    try { rmSync(runDir, { recursive: true, force: true }); } catch {}
  }
}

export const runCliTurn = runBackendPrompt;

function runProbeExec(bin, args) {
  return new Promise(resolvePromise => {
    try {
      const cp = execFile(
        bin,
        args,
        {
          encoding: 'utf8',
          timeout: 20000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          env: buildScrubbedEnv()
        },
        (err, stdout, stderr) => {
          const exitCode = !err
            ? 0
            : (typeof err.code === 'number'
                ? err.code
                : (typeof err.status === 'number' ? err.status : null));
          const ok = !err && exitCode === 0;
          resolvePromise({
            ok, exitCode,
            timedOut: err?.killed === true && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            rawStdout: ok ? String(stdout ?? '') : '',
            rawStderr: ok ? String(stderr ?? '') : ''
          });
        }
      );
      cp?.stdin?.on?.('error', () => {});
      cp?.stdin?.end?.();
    } catch {
      resolvePromise({ ok: false, exitCode: null });
    }
  });
}

// Zero-quota probes (never spend model quota!)
export async function runZeroQuotaProbes(teamConfig = null, { resolvePath = resolveToolPath, execute = runProbeExec } = {}) {
  const probes = [
    { tool: 'agy', label: '反重力配额 (/quota)', args: ['-p', '/quota', '--output-format', 'json'] },
    { tool: 'codex', label: 'Codex 健康检查 (doctor)', args: ['doctor', '--json'] },
    { tool: 'grok', label: 'Grok 状态检查 (inspect)', args: ['inspect', '--json'] }
  ];

  return await Promise.all(
    probes.map(async p => {
      const base = { tool: p.tool, label: p.label };
      const fail = (diagnostic, summary, exitCode = null) => ({ ...base, ok: false, exitCode, diagnostic, summary });
      let bin;
      try {
        bin = resolvePath(p.tool);
      } catch {
        return fail('path_config', '路径配置异常');
      }
      if (!bin || !existsSync(bin)) return fail('not_found', '未找到本地可执行文件');
      if (isUnsafeWindowsBatchShim(bin)) return fail('batch_refused', '安全拦截：禁止批处理包装');
      if (process.platform === 'win32') {
        try {
          validateWindowsArgv(bin, p.args, p.tool);
        } catch {
          return fail('invalid_argv', 'Windows 命令行参数无效');
        }
      }

      let res;
      try { res = await execute(bin, p.args); } catch { return fail('exec_failed', '检查异常'); }
      const exitCode = Number.isSafeInteger(res.exitCode) ? res.exitCode : null;
      if (!res.ok) return res.timedOut ? fail('timeout', '探测超时 (>20s)', exitCode) : fail('exec_failed', '检查异常', exitCode);
      const success = { ...base, ok: true, exitCode, diagnostic: 'ok' };
      let parsed;
      try { parsed = JSON.parse((res.rawStdout.trim() || res.rawStderr).trim()); } catch {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ...success, diagnostic: 'invalid_output', summary: '未返回有效诊断对象' };
      }
      if (p.tool === 'agy') {
        const typed = readTypedQuotaGroups(parsed);
        const quotaGroups = projectQuotaGroups(typed);
        const summary = quotaGroups.map(g => `${g.name}（5小时 ${g.pct5h ?? '?'}% / 周余量 ${g.pctWeekly ?? '?'}%）`).join(' · ');
        const probe = { ...success, quotaGroups, summary: summary || '反重力配额接口正常' };
        privateProbeQuotas.set(probe, typed);
        if (teamConfig) probe.quotaSnapshots = extractQuotaSnapshots([probe], teamConfig);
        return probe;
      }
      const version = p.tool === 'codex' ? parsed.codexVersion : parsed.version;
      const ver = isPublicIdentifier(version, /^\d{1,6}(?:\.\d{1,6}){1,3}$/) ? `v${version}` : '在线';
      if (p.tool === 'grok') {
        const mcpCount = Array.isArray(parsed.mcpServers) ? parsed.mcpServers.length : 0;
        return { ...success, mcpCount, summary: mcpCount ? `${ver} · 已接 MCP: ${mcpCount}` : ver };
      }
      const status = ['ok', 'warn', 'warning', 'error', 'failed'].includes(parsed.overallStatus) ? parsed.overallStatus : null;
      return { ...success, status, summary: status ? `${ver} · 体检状态 ${status}` : ver };
    })
  );
}

function safeQuotaReset(bucket) {
  const value = bucket?.reset_at ?? bucket?.resetAt ?? bucket?.reset_time;
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && /^(?:\d{1,16}|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?)$/.test(value) ? value : null;
}

// Config can arrive after the probe. Keep match keys off the public record.
const privateProbeQuotas = new WeakMap();

function readTypedQuotaGroups(parsed) {
  const groups = parsed?.command?.data?.groups;
  const typed = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    if (typeof g?.name !== 'string') continue;
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const window = key => buckets.find(b => typeof b?.window === 'string' && b.window.trim().toLowerCase() === key);
    const short = window('5h');
    const weekly = window('weekly');
    typed.push({ rawName: g.name.trim().toLowerCase(), pct5h: normalizeQuotaPct(short?.remaining_fraction), pctWeekly: normalizeQuotaPct(weekly?.remaining_fraction), reset5h: safeQuotaReset(short), resetWeekly: safeQuotaReset(weekly) });
  }
  return typed;
}

function projectQuotaGroups(typed, bucketEntries = []) {
  const projected = new Map();
  for (const { rawName, ...quota } of typed) {
    const known = /gemini/.test(rawName) ? 'Gemini' : /claude|opus/.test(rawName) ? 'Claude/Opus' : null;
    const match = bucketEntries.find(([, cfg]) => {
      const qg = cfg?.quotaGroup?.trim().toLowerCase();
      return qg && (qg === known?.toLowerCase() || qg === rawName);
    });
    const name = match ? match[1].quotaGroup.trim() : known;
    if (name) projected.set(name, { name, ...quota });
  }
  return [...projected.values()];
}

function normalizeQuotaPct(fraction) {
  if (typeof fraction !== 'number' && !(typeof fraction === 'string' && fraction.trim())) return null;
  const num = Number(fraction);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num * 100)));
}

export function extractQuotaSnapshots(probes, teamConfig = null) {
  const byBucketId = new Map();
  const bucketEntries = Object.entries(teamConfig?.quotaBuckets ?? {});
  const nowIso = new Date().toISOString();

  for (const probe of Array.isArray(probes) ? probes : []) {
    if (!probe || typeof probe !== 'object') continue;
    if (Array.isArray(probe.quotaSnapshots)) {
      for (const snap of probe.quotaSnapshots) {
        if (!snap || typeof snap.bucketId !== 'string' || !snap.bucketId) continue;
        byBucketId.set(snap.bucketId, {
          bucketId: snap.bucketId,
          pct5h: snap.pct5h ?? null,
          pctWeekly: snap.pctWeekly ?? null,
          reset5h: snap.reset5h ?? null,
          resetWeekly: snap.resetWeekly ?? null,
          quotaUpdatedAt: snap.quotaUpdatedAt || nowIso
        });
      }
    }
    if (probe.tool !== 'agy' || !probe.ok) continue;
    const typed = privateProbeQuotas.get(probe);
    const groups = typed ? projectQuotaGroups(typed, bucketEntries) :
      Array.isArray(probe.quotaGroups) ? probe.quotaGroups : projectQuotaGroups(readTypedQuotaGroups(probe.parsed), bucketEntries);
    for (const g of groups) {
      if (typeof g?.name !== 'string' || !g.name) continue;
      const match = bucketEntries.find(([, cfg]) => String(cfg?.quotaGroup || '').trim().toLowerCase() === g.name.toLowerCase());
      if (!match) continue;
      const [bucketId] = match;
      byBucketId.set(bucketId, {
        bucketId, pct5h: g.pct5h, pctWeekly: g.pctWeekly,
        reset5h: g.reset5h, resetWeekly: g.resetWeekly, quotaUpdatedAt: nowIso
      });
    }
  }

  return [...byBucketId.values()];
}

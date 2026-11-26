// 0-VRAM PC Console status probes, read-only dropbox/APK inspection,
// and streaming Mode A/Mode B file push helpers.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync
} from 'node:fs';
import { open } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, extname, join, resolve } from 'node:path';
import { listGuestLinks } from './db.mjs';
import { probeWowRunningOnce } from './game-guard.mjs';
import {
  DANGEROUS_ARTIFACT_EXT_RE,
  isWithinDir,
  MAX_ARTIFACT_BYTES,
  sanitizeArtifactDisplayName,
  validateContainedDropboxFile,
  validateDropboxRootDir
} from './media-artifacts.mjs';
import { TEAM_ROOT } from './paths.mjs';
import { isPrivatePath } from './private-path.mjs';

export const TEMP_DROPBOX_FILE_RE = /^(?:\.|~)|(?:\.(?:tmp|temp|part|crdownload|partial|download))$/i;

const VALID_ARTIFACT_EXT_RE = /^\.[a-z0-9]{1,12}$/i;
const MAX_MULTIPART_PREAMBLE_BYTES = 16 * 1024;
const MAX_MULTIPART_HEADER_BYTES = 16 * 1024;
const MAX_MULTIPART_TEXT_FIELD_BYTES = 64 * 1024;
const DEFAULT_REMOTE_DOMAIN = '';
const GMAIL_RECEIVER_TASK_NAME = process.env.MY_AI_TEAM_MAIL_TASK || 'MyAITeam-Mail-Receiver';

export function httpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export function isSkipLivePc(env = process.env) {
  return env?.CI === 'true' || env?.MY_AI_TEAM_SKIP_LIVE_PC === '1';
}

export function safeDecodeUriComponent(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonFileSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 1024 * 1024) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function decodeConsoleOutput(input) {
  if (typeof input === 'string') return input.replace(/^\uFEFF/, '');
  if (!input || input.length === 0) return '';
  const bytes = Buffer.isBuffer(input) || ArrayBuffer.isView(input)
    ? input
    : Buffer.from(String(input), 'utf8');
  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      decoded = new TextDecoder('gbk').decode(bytes);
    } catch {
      decoded = new TextDecoder('utf-8').decode(bytes);
    }
  }
  return decoded.replace(/^\uFEFF/, '');
}

function execFilePromise(file, args, options, execFileFn = execFile) {
  return new Promise((resolveExec, rejectExec) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      rejectExec(err);
    };
    const finishOk = (stdout, stderr) => {
      if (settled) return;
      settled = true;
      const isBuf = options?.encoding === 'buffer';
      resolveExec({
        stdout: isBuf
          ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8'))
          : String(stdout ?? ''),
        stderr: isBuf
          ? (Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? ''), 'utf8'))
          : String(stderr ?? '')
      });
    };
    try {
      const ret = execFileFn(file, args, options, (err, stdout, stderr) => {
        if (err) {
          finishErr(err);
          return;
        }
        finishOk(stdout, stderr);
      });
      if (ret && typeof ret.then === 'function') {
        ret.then(
          (res) => {
            if (res && typeof res === 'object' && 'stdout' in res) {
              finishOk(res.stdout, res.stderr);
            } else {
              finishOk(res, '');
            }
          },
          (err) => finishErr(err)
        );
      }
    } catch (err) {
      finishErr(err);
    }
  });
}

function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cols.push(cur.trim());
  return cols;
}

function normalizeSchtasksStatus(rawStatus) {
  const s = String(rawStatus ?? '').trim();
  const lower = s.toLowerCase();
  if (!s) return { status: 'unavailable', available: false };
  if (lower === 'running' || s === '正在运行') {
    return { status: 'Running', available: true };
  }
  if (lower === 'ready' || s === '就绪') {
    return { status: 'Ready', available: true };
  }
  if (lower === 'queued' || s === '已排队') {
    return { status: 'Queued', available: true };
  }
  if (lower === 'disabled' || s === '已禁用') {
    return { status: 'Disabled', available: false };
  }
  if (lower === 'could not start' || s === '无法启动') {
    return { status: 'Error', available: false };
  }
  return { status: s, available: true };
}

export async function probeTunnelStatus({ dataDir, skipLivePc = isSkipLivePc(), tunnelProbeFn = null } = {}) {
  if (typeof tunnelProbeFn === 'function') {
    try {
      const res = await Promise.resolve().then(() => tunnelProbeFn());
      if (res && typeof res === 'object') {
        return {
          running: Boolean(res.running),
          state: String(res.state || (res.running ? 'connected' : 'stopped')),
          httpsUrl: typeof res.httpsUrl === 'string' && res.httpsUrl ? res.httpsUrl : null,
          cloudflaredPid: Number.isInteger(res.cloudflaredPid) ? res.cloudflaredPid : null,
          supervisorPid: Number.isInteger(res.supervisorPid) ? res.supervisorPid : null
        };
      }
    } catch {
      return { running: false, state: 'unknown', httpsUrl: null, cloudflaredPid: null, supervisorPid: null };
    }
  }

  const tmpRunsDir = dataDir ? join(dataDir, 'tmp-runs') : '';
  const statusJson = tmpRunsDir ? readJsonFileSafe(join(tmpRunsDir, 'tunnel-status.json')) : null;
  const pidJson = tmpRunsDir ? readJsonFileSafe(join(tmpRunsDir, 'tunnel.pid')) : null;

  const cloudflaredPid = Number.isInteger(pidJson?.cloudflaredPid)
    ? pidJson.cloudflaredPid
    : (Number.isInteger(statusJson?.cloudflaredPid) ? statusJson.cloudflaredPid : null);
  const supervisorPid = Number.isInteger(pidJson?.supervisorPid)
    ? pidJson.supervisorPid
    : (Number.isInteger(statusJson?.supervisorPid) ? statusJson.supervisorPid : null);
  const httpsUrl = typeof statusJson?.httpsUrl === 'string' && statusJson.httpsUrl.trim()
    ? statusJson.httpsUrl.trim()
    : null;

  const cloudflaredAlive = !skipLivePc && isPidAlive(cloudflaredPid);
  const supervisorAlive = !skipLivePc && isPidAlive(supervisorPid);
  const running = Boolean(cloudflaredAlive);
  const state = typeof statusJson?.state === 'string' && statusJson.state.trim()
    ? statusJson.state.trim()
    : (running ? 'connected' : (supervisorAlive ? 'retrying' : 'stopped'));

  return {
    running,
    state,
    httpsUrl,
    cloudflaredPid,
    supervisorPid
  };
}

export async function probeLocalKnowledge({
  host = '127.0.0.1',
  port = 18975,
  timeoutMs = 400,
  skipLivePc = isSkipLivePc(),
  localKnowledgeProbeFn = null
} = {}) {
  if (typeof localKnowledgeProbeFn === 'function') {
    try {
      const res = await Promise.resolve().then(() => localKnowledgeProbeFn());
      if (res && typeof res === 'object') {
        return {
          port: Number.isInteger(res.port) ? res.port : port,
          reachable: Boolean(res.reachable)
        };
      }
    } catch {
      return { port, reachable: false };
    }
  }

  if (skipLivePc) {
    return { port, reachable: false };
  }

  return await new Promise(resolveProbe => {
    let settled = false;
    const sock = createConnection({ host, port });
    const done = (reachable) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolveProbe({ port, reachable });
    };
    sock.setTimeout(Math.max(100, Number(timeoutMs) || 400));
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

export async function probeGmailReceiver({
  skipLivePc = isSkipLivePc(),
  gmailReceiverProbeFn = null,
  execFileFn = execFile,
  platform = process.platform
} = {}) {
  const configuredTask = Boolean(process.env.MY_AI_TEAM_MAIL_TASK && process.env.MY_AI_TEAM_MAIL_TASK.trim());
  const taskName = (process.env.MY_AI_TEAM_MAIL_TASK || GMAIL_RECEIVER_TASK_NAME).trim() || 'MyAITeam-Mail-Receiver';
  if (typeof gmailReceiverProbeFn === 'function') {
    try {
      const res = await Promise.resolve().then(() => gmailReceiverProbeFn());
      if (res && typeof res === 'object') {
        return {
          name: String(res.name || taskName),
          status: String(res.status || 'unavailable'),
          available: Boolean(res.available),
          configured: res.configured !== undefined ? Boolean(res.configured) : true
        };
      }
    } catch {
      return { name: taskName, status: 'unavailable', available: false, configured: configuredTask };
    }
  }

  if (skipLivePc || platform !== 'win32' || !configuredTask) {
    return {
      name: taskName,
      status: configuredTask ? 'unavailable' : 'not_configured',
      available: false,
      configured: configuredTask
    };
  }

  try {
    const { stdout } = await execFilePromise(
      'schtasks.exe',
      ['/Query', '/TN', taskName, '/FO', 'CSV', '/NH'],
      { encoding: 'buffer', windowsHide: true, shell: false, timeout: 2500, maxBuffer: 1024 * 1024 },
      execFileFn
    );
    const decodedStdout = decodeConsoleOutput(stdout);
    const firstLine = decodedStdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
    if (!firstLine) {
      return { name: taskName, status: 'unavailable', available: false, configured: true };
    }
    const cols = parseCsvLine(firstLine);
    const rawStatus = cols[cols.length - 1] || '';
    const norm = normalizeSchtasksStatus(rawStatus);
    return {
      name: taskName,
      status: norm.status,
      available: norm.available,
      configured: true
    };
  } catch {
    return { name: taskName, status: 'unavailable', available: false, configured: true };
  }
}

export async function probeGpuStatus({
  skipLivePc = isSkipLivePc(),
  gpuProbeFn = null,
  execFileFn = execFile
} = {}) {
  const unavailable = {
    available: false,
    name: null,
    memoryUsedMiB: null,
    memoryTotalMiB: null,
    utilizationPct: null
  };

  if (typeof gpuProbeFn === 'function') {
    try {
      const res = await Promise.resolve().then(() => gpuProbeFn());
      if (!res || typeof res !== 'object' || !res.available) {
        return unavailable;
      }
      return {
        available: true,
        name: typeof res.name === 'string' && res.name ? res.name : 'GPU',
        memoryUsedMiB: Number.isFinite(Number(res.memoryUsedMiB)) ? Number(res.memoryUsedMiB) : 0,
        memoryTotalMiB: Number.isFinite(Number(res.memoryTotalMiB)) ? Number(res.memoryTotalMiB) : 0,
        utilizationPct: Number.isFinite(Number(res.utilizationPct)) ? Number(res.utilizationPct) : 0
      };
    } catch {
      return unavailable;
    }
  }

  if (skipLivePc) {
    return unavailable;
  }

  try {
    const { stdout } = await execFilePromise(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', windowsHide: true, shell: false, timeout: 2500, maxBuffer: 1024 * 1024 },
      execFileFn
    );
    const firstLine = stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
    if (!firstLine) return unavailable;
    const parts = firstLine.split(',').map(s => s.trim());
    if (parts.length < 4) return unavailable;
    if (!parts[0] || !parts[1] || !parts[2] || !parts[3]) return unavailable;
    const memUsed = Number(parts[1]);
    const memTotal = Number(parts[2]);
    const util = Number(parts[3]);
    if (!Number.isFinite(memUsed) || !Number.isFinite(memTotal) || !Number.isFinite(util)) {
      return unavailable;
    }
    return {
      available: true,
      name: parts[0],
      memoryUsedMiB: memUsed,
      memoryTotalMiB: memTotal,
      utilizationPct: util
    };
  } catch {
    return unavailable;
  }
}

export async function probeWowGuard({ wowProbeFn = null, skipLivePc = isSkipLivePc() } = {}) {
  if (typeof wowProbeFn === 'function') {
    return await probeWowRunningOnce({ probeFn: wowProbeFn });
  }
  if (skipLivePc) {
    return { running: false, matched: [], unknown: false };
  }
  return await probeWowRunningOnce({ timeoutMs: 1500 });
}

export async function scanDropboxReadOnly({
  dropboxDir,
  maxArtifactBytes = MAX_ARTIFACT_BYTES,
  dropboxProbeFn = null
} = {}) {
  if (typeof dropboxProbeFn === 'function') {
    try {
      const res = hasDropboxDir(dropboxDir)
        ? await Promise.resolve().then(() => dropboxProbeFn())
        : null;
      if (res && typeof res === 'object') {
        return {
          exists: Boolean(res.exists),
          dirName: String(res.dirName || 'dropbox'),
          files: Array.isArray(res.files) ? res.files : []
        };
      }
    } catch {
      return { exists: false, dirName: 'dropbox', files: [] };
    }
  }

  const effectiveMaxBytes = Number.isFinite(Number(maxArtifactBytes)) && Number(maxArtifactBytes) > 0
    ? Math.floor(Number(maxArtifactBytes))
    : MAX_ARTIFACT_BYTES;
  if (!hasDropboxDir(dropboxDir)) {
    return { exists: false, dirName: 'dropbox', files: [] };
  }
  const resolvedRoot = resolve(dropboxDir);
  const dirName = sanitizeArtifactDisplayName(basename(resolvedRoot), '') || 'dropbox';

  if (!resolvedRoot || isPrivatePath(resolvedRoot, { checkFilesystem: false })) {
    return { exists: false, dirName, files: [] };
  }

  let rootLst;
  try {
    rootLst = lstatSync(resolvedRoot);
  } catch {
    return { exists: false, dirName, files: [] };
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return { exists: false, dirName, files: [] };
  }

  let dropboxReal;
  try {
    dropboxReal = realpathSync.native(resolvedRoot);
  } catch {
    return { exists: false, dirName, files: [] };
  }
  if (isPrivatePath(dropboxReal, { checkFilesystem: true })) {
    return { exists: false, dirName, files: [] };
  }

  let entries;
  try {
    entries = readdirSync(dropboxReal, { withFileTypes: true });
  } catch {
    return { exists: false, dirName, files: [] };
  }

  const files = [];
  for (const entry of entries) {
    const name = String(entry?.name ?? '');
    if (!name) continue;
    if (TEMP_DROPBOX_FILE_RE.test(name)) continue;
    if (DANGEROUS_ARTIFACT_EXT_RE.test(name)) continue;
    if (isPrivatePath(name, { checkFilesystem: false })) continue;
    const ext = extname(name).toLowerCase();
    if (!VALID_ARTIFACT_EXT_RE.test(ext)) continue;

    const fullPath = join(dropboxReal, name);
    let lst;
    try {
      lst = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) continue;
    if (lst.size <= 0 || lst.size > effectiveMaxBytes) continue;

    let fileReal;
    try {
      fileReal = realpathSync.native(fullPath);
    } catch {
      continue;
    }
    if (!isWithinDir(fileReal, dropboxReal)) continue;
    if (isPrivatePath(fileReal, { checkFilesystem: true })) continue;

    files.push({
      name,
      size: lst.size,
      mtimeMs: Math.floor(lst.mtimeMs)
    });
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return { exists: true, dirName, files };
}

export function getActiveGuestLinksSummary(teamDb) {
  const links = listGuestLinks(teamDb);
  const activeRooms = links
    .filter(l => l.status === 'active')
    .map(l => ({
      room_id: l.room_id,
      short_title: l.room_short_title || l.label || l.room_id,
      label: l.label || '',
      expires_at: l.expires_at
    }));
  return {
    activeCount: activeRooms.length,
    activeRooms
  };
}

function isRegularNonEmptyApk(filePath) {
  try {
    const lst = lstatSync(filePath);
    return !lst.isSymbolicLink() && lst.isFile() && lst.nlink === 1 && lst.size > 0;
  } catch {
    return false;
  }
}

export async function probeApkStatus({
  dataDir,
  apkGradlePath = null,
  apkProbeFn = null
} = {}) {
  if (typeof apkProbeFn === 'function') {
    try {
      const res = await Promise.resolve().then(() => apkProbeFn());
      if (res && typeof res === 'object') {
        return {
          versionName: typeof res.versionName === 'string' ? res.versionName : null,
          versionCode: Number.isInteger(res.versionCode) ? res.versionCode : null,
          stagedRelease: Boolean(res.stagedRelease),
          stagedDebug: Boolean(res.stagedDebug)
        };
      }
    } catch {
      return { versionName: null, versionCode: null, stagedRelease: false, stagedDebug: false };
    }
  }

  const gradlePath = apkGradlePath || join(TEAM_ROOT, 'android', 'app', 'build.gradle.kts');
  let versionName = null;
  let versionCode = null;
  try {
    if (existsSync(gradlePath)) {
      const lst = lstatSync(gradlePath);
      if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= 512 * 1024) {
        const text = readFileSync(gradlePath, 'utf8');
        const nameMatch = /\bversionName\s*=\s*"([^"]+)"/.exec(text);
        if (nameMatch) versionName = nameMatch[1];
        const codeMatch = /\bversionCode\s*=\s*(\d+)/.exec(text);
        if (codeMatch) versionCode = Number(codeMatch[1]);
      }
    }
  } catch {}

  const previewDir = dataDir ? join(dataDir, 'apk-preview') : '';
  let previewDirValid = false;
  if (previewDir) {
    try {
      const previewStat = lstatSync(previewDir);
      previewDirValid = !previewStat.isSymbolicLink() && previewStat.isDirectory();
    } catch {
      previewDirValid = false;
    }
  }
  const stagedRelease = previewDirValid ? isRegularNonEmptyApk(join(previewDir, 'app-release.apk')) : false;
  const stagedDebug = previewDirValid ? isRegularNonEmptyApk(join(previewDir, 'app-debug.apk')) : false;

  return {
    versionName,
    versionCode,
    stagedRelease,
    stagedDebug
  };
}

function resolveRemoteDomain({ tunnel, resolveAllowedHosts }) {
  if (typeof tunnel?.httpsUrl === 'string' && /^https?:\/\//i.test(tunnel.httpsUrl.trim())) {
    return tunnel.httpsUrl.trim();
  }
  const envPublicUrl = typeof process.env.MY_AI_TEAM_PUBLIC_URL === 'string'
    ? process.env.MY_AI_TEAM_PUBLIC_URL.trim()
    : '';
  if (envPublicUrl) {
    return /^https?:\/\//i.test(envPublicUrl) ? envPublicUrl : `https://${envPublicUrl}`;
  }
  const hosts = typeof resolveAllowedHosts === 'function' ? resolveAllowedHosts() : [];
  if (Array.isArray(hosts) && hosts.length > 0) {
    const first = String(hosts[0] ?? '').trim();
    if (first) {
      return /^https?:\/\//i.test(first) ? first : `https://${first}`;
    }
  }
  return DEFAULT_REMOTE_DOMAIN || null;
}

export function createDesktopConsoleService({
  cacheMs = 3000,
  dataDir,
  teamDb,
  dropboxDir,
  maxArtifactBytes = MAX_ARTIFACT_BYTES,
  resolveAllowedHosts,
  getGatewayMeta,
  desktopConsoleProbes = {},
  wowProbeFn = null
} = {}) {
  const effectiveCacheMs = Number.isFinite(Number(cacheMs)) && Number(cacheMs) >= 0
    ? Math.floor(Number(cacheMs))
    : 3000;
  const probes = desktopConsoleProbes && typeof desktopConsoleProbes === 'object'
    ? desktopConsoleProbes
    : {};

  let cachedEntry = null;
  let generation = 0;
  let inFlightPromise = null;
  let inFlightGeneration = -1;

  async function computeSnapshot(flightGen) {
    const skipLivePc = isSkipLivePc();
    const effectiveWowProbeFn = typeof probes.wowProbeFn === 'function'
      ? probes.wowProbeFn
      : wowProbeFn;

    const [tunnel, localKnowledge, gmailReceiver, gpu, wowGuard, dropbox, apk] = await Promise.all([
      probeTunnelStatus({
        dataDir,
        skipLivePc,
        tunnelProbeFn: probes.tunnelProbeFn
      }),
      probeLocalKnowledge({
        skipLivePc,
        localKnowledgeProbeFn: probes.localKnowledgeProbeFn
      }),
      probeGmailReceiver({
        skipLivePc,
        gmailReceiverProbeFn: probes.gmailReceiverProbeFn
      }),
      probeGpuStatus({
        skipLivePc,
        gpuProbeFn: probes.gpuProbeFn
      }),
      probeWowGuard({
        wowProbeFn: effectiveWowProbeFn,
        skipLivePc
      }),
      scanDropboxReadOnly({
        dropboxDir,
        maxArtifactBytes,
        dropboxProbeFn: probes.dropboxProbeFn
      }),
      probeApkStatus({
        dataDir,
        apkGradlePath: probes.apkGradlePath,
        apkProbeFn: probes.apkProbeFn
      })
    ]);

    const guestLinks = getActiveGuestLinksSummary(teamDb);
    const gwMeta = typeof getGatewayMeta === 'function' ? getGatewayMeta() : {};
    const remoteDomain = resolveRemoteDomain({ tunnel, resolveAllowedHosts });

    const snapshot = {
      ok: true,
      cached: false,
      checkedAt: new Date().toISOString(),
      gateway: {
        pid: process.pid,
        port: Number(gwMeta?.port ?? 0),
        sseClients: Number(gwMeta?.sseClients ?? 0),
        ownerSseClients: Number(gwMeta?.ownerSseClients ?? 0),
        guestSseClients: Number(gwMeta?.guestSseClients ?? 0),
        remoteDomain
      },
      tunnel,
      localKnowledge,
      gmailReceiver,
      gpu,
      wowGuard,
      dropbox,
      guestLinks,
      apk
    };

    if (flightGen === generation) {
      if (effectiveCacheMs > 0) {
        cachedEntry = {
          snapshot,
          expiresAt: Date.now() + effectiveCacheMs
        };
      } else {
        cachedEntry = null;
      }
    }

    return snapshot;
  }

  return {
    async getStatus({ refresh = false } = {}) {
      if (!refresh && effectiveCacheMs > 0 && cachedEntry && Date.now() < cachedEntry.expiresAt) {
        return {
          ...cachedEntry.snapshot,
          cached: true
        };
      }

      if (!refresh && effectiveCacheMs > 0 && inFlightPromise && inFlightGeneration === generation) {
        const shared = await inFlightPromise;
        return { ...shared };
      }

      if (refresh) {
        generation += 1;
        cachedEntry = null;
        inFlightPromise = null;
      }

      const flightGen = generation;
      const promise = computeSnapshot(flightGen).finally(() => {
        if (inFlightGeneration === flightGen) {
          inFlightPromise = null;
        }
      });

      if (effectiveCacheMs > 0) {
        inFlightGeneration = flightGen;
        inFlightPromise = promise;
      }

      const result = await promise;
      return { ...result };
    },
    resetCache() {
      generation += 1;
      cachedEntry = null;
      inFlightPromise = null;
    }
  };
}

// ===========================================================================
// POST /api/desktop/push-file Helpers (Mode A JSON + Mode B Streaming)
// ===========================================================================

export function resolveTargetRoom(teamDb, rawRoomId) {
  if (rawRoomId === undefined || rawRoomId === null) {
    return null;
  }
  if (typeof rawRoomId !== 'string') {
    throw httpError(400, 'roomId 必须为字符串', 'INVALID_ROOM_ID');
  }
  const trimmed = rawRoomId.trim();
  if (!trimmed) {
    return null;
  }
  const room = teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(trimmed);
  if (!room) {
    throw httpError(404, 'Room not found', 'ROOM_NOT_FOUND');
  }
  return room.room_id;
}

export function validateJsonDropboxFileName(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw httpError(400, '缺少 dropboxFileName 参数', 'MISSING_DROPBOX_FILE_NAME');
  }
  const trimmed = rawName.trim();
  if (
    /[\x00-\x1f\x7f]/.test(rawName) ||
    /[\\/:]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)
  ) {
    throw httpError(400, 'dropboxFileName 只能为投放箱内的安全文件名', 'INVALID_DROPBOX_FILE_NAME');
  }
  if (TEMP_DROPBOX_FILE_RE.test(trimmed)) {
    throw httpError(400, '禁止发布临时下载中的文件', 'TEMP_DROPBOX_FILE');
  }
  if (DANGEROUS_ARTIFACT_EXT_RE.test(trimmed)) {
    throw httpError(400, '禁止发布危险扩展名文件', 'DANGEROUS_EXT_FORBIDDEN');
  }
  if (isPrivatePath(trimmed, { checkFilesystem: false })) {
    throw httpError(403, '文件名命中私密保护规则，已拒绝', 'PRIVATE_PATH_FORBIDDEN');
  }
  return trimmed;
}

export function validateRawUploadFileName(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw httpError(400, '缺少上传文件名（X-File-Name 或 filename）', 'MISSING_FILE_NAME');
  }
  const trimmed = rawName.trim();
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    throw httpError(400, '文件名包含非法控制字符', 'INVALID_FILE_NAME');
  }
  const privateCheckTarget = trimmed.replace(/^[A-Za-z]:/, '').replace(/:[^\\/]*$/, '');
  if (privateCheckTarget && isPrivatePath(privateCheckTarget, { checkFilesystem: false })) {
    throw httpError(403, '文件名命中私密保护规则，已拒绝', 'PRIVATE_PATH_FORBIDDEN');
  }
  if (
    /^[A-Za-z]:/.test(trimmed) ||
    /[\\/:]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)
  ) {
    throw httpError(400, '上传文件名禁止包含路径分隔符、上级目录、盘符或 ADS 流标识', 'INVALID_FILE_NAME');
  }
  if (TEMP_DROPBOX_FILE_RE.test(trimmed)) {
    throw httpError(400, '禁止上传临时文件命名', 'TEMP_DROPBOX_FILE');
  }
  if (DANGEROUS_ARTIFACT_EXT_RE.test(trimmed)) {
    throw httpError(400, '禁止上传危险扩展名文件', 'DANGEROUS_EXT_FORBIDDEN');
  }

  const rawExt = extname(trimmed).toLowerCase();
  if (!VALID_ARTIFACT_EXT_RE.test(rawExt)) {
    throw httpError(400, '不支持的文件扩展名', 'INVALID_EXT');
  }
  const rawStem = trimmed.slice(0, trimmed.length - rawExt.length);
  const truncatedStem = rawStem.slice(0, Math.max(1, 120 - rawExt.length));
  const safeBase = sanitizeArtifactDisplayName(truncatedStem, rawExt);
  if (!safeBase) {
    throw httpError(400, '无效的上传文件名', 'INVALID_FILE_NAME');
  }
  if (TEMP_DROPBOX_FILE_RE.test(safeBase)) {
    throw httpError(400, '禁止上传临时文件命名', 'TEMP_DROPBOX_FILE');
  }
  if (DANGEROUS_ARTIFACT_EXT_RE.test(safeBase)) {
    throw httpError(400, '禁止上传危险扩展名文件', 'DANGEROUS_EXT_FORBIDDEN');
  }
  if (isPrivatePath(safeBase, { checkFilesystem: false })) {
    throw httpError(403, '文件名命中私密保护规则，已拒绝', 'PRIVATE_PATH_FORBIDDEN');
  }

  const ext = extname(safeBase).toLowerCase();
  if (!VALID_ARTIFACT_EXT_RE.test(ext)) {
    throw httpError(400, '不支持的文件扩展名', 'INVALID_EXT');
  }
  return safeBase;
}

function hasDropboxDir(dropboxDir) {
  return typeof dropboxDir === 'string' && dropboxDir.trim() !== '';
}

export function ensureDropboxDirReady(dropboxDir) {
  const resolved = hasDropboxDir(dropboxDir) ? resolve(dropboxDir) : null;
  if (!resolved || isPrivatePath(resolved, { checkFilesystem: false })) {
    throw httpError(400, '投放箱目录配置无效或命中私密保护规则', 'DROPBOX_INVALID');
  }

  let existed = false;
  try {
    const lst = lstatSync(resolved);
    existed = true;
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw httpError(400, '投放箱根目录不能为符号链接且必须是真实目录', 'DROPBOX_SYMLINK_FORBIDDEN');
    }
  } catch (err) {
    if (err?.status) throw err;
    existed = false;
  }

  if (!existed) {
    mkdirSync(resolved, { recursive: true });
  }
  return validateDropboxRootDir(resolved);
}

export async function openExclusiveDropboxFile(dropboxReal, safeFileName) {
  const ext = extname(safeFileName).toLowerCase();
  const stem = safeFileName.slice(0, safeFileName.length - ext.length) || 'artifact';
  for (let attempt = 0; attempt <= 20; attempt++) {
    const suffix = attempt === 0 ? '' : `-${Date.now()}-${attempt}`;
    const maxStemLen = Math.max(1, 120 - ext.length - suffix.length);
    const candidateName = `${stem.slice(0, maxStemLen)}${suffix}${ext}`;
    const candidatePath = join(dropboxReal, candidateName);
    try {
      const fh = await open(
        candidatePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600
      );
      const writeStream = fh.createWriteStream({ autoClose: true });
      const state = {
        fh,
        destPath: candidatePath,
        writeStream,
        streamClosed: false,
        streamError: null
      };
      writeStream.once('close', () => {
        state.streamClosed = true;
      });
      writeStream.on('error', (err) => {
        state.streamError = err;
      });
      return state;
    } catch (err) {
      if (err?.code === 'EEXIST' && attempt < 20) {
        continue;
      }
      throw httpError(409, '创建投放箱文件失败或文件冲突', 'DROPBOX_FILE_CREATE_FAILED');
    }
  }
  throw httpError(409, '创建投放箱文件冲突重试次数超限', 'DROPBOX_FILE_CONFLICT');
}

export async function closeAndUnlinkPartial(opened) {
  if (!opened) return;
  const { fh, writeStream, destPath } = opened;
  if (writeStream && !opened.streamClosed && !writeStream.closed) {
    try {
      writeStream.destroy();
    } catch {}
    await new Promise(resolveClose => {
      if (opened.streamClosed || writeStream.closed) {
        resolveClose();
        return;
      }
      writeStream.once('close', resolveClose);
      const timer = setTimeout(resolveClose, 500);
      timer.unref?.();
    });
  }
  if (fh) {
    try {
      await fh.close();
    } catch {}
  }
  if (destPath) {
    try {
      unlinkSync(destPath);
    } catch {}
  }
}

function parseStrictContentLength(req) {
  const raw = req.headers['content-length'];
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw httpError(400, 'Invalid Content-Length header', 'INVALID_CONTENT_LENGTH');
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw httpError(400, 'Invalid Content-Length header', 'INVALID_CONTENT_LENGTH');
  }
  return n;
}

export function normalizePushResult(res) {
  if (res?.ok !== true) {
    throw httpError(500, 'Artifact publication not confirmed', 'PUBLISH_NOT_CONFIRMED');
  }
  return {
    ...res,
    deduped: Boolean(res.deduped ?? res.duplicate ?? res.skipped)
  };
}

function defaultParsePartHeaders(headerText) {
  const headers = {};
  for (const line of headerText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = val;
  }
  return headers;
}

function findHeaderEnd(buf) {
  const crlf = buf.indexOf('\r\n\r\n', 0, 'latin1');
  const lf = buf.indexOf('\n\n', 0, 'latin1');
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
    return { index: crlf, sepLen: 4 };
  }
  if (lf !== -1) {
    return { index: lf, sepLen: 2 };
  }
  return { index: -1, sepLen: 0 };
}

function findEarliestBodyDelim(buf, crlfDelim, lfDelim) {
  const idxCrlf = buf.indexOf(crlfDelim);
  const idxLf = buf.indexOf(lfDelim);
  if (idxCrlf !== -1 && (idxLf === -1 || idxCrlf <= idxLf)) {
    return { idx: idxCrlf, delim: crlfDelim };
  }
  if (idxLf !== -1) {
    return { idx: idxLf, delim: lfDelim };
  }
  return { idx: -1, delim: null };
}

async function writeChunkToStream(opened, slice) {
  if (!slice || slice.length === 0) return;
  if (opened.streamError) throw opened.streamError;
  if (!opened.writeStream.write(slice)) {
    await once(opened.writeStream, 'drain');
  }
  if (opened.streamError) throw opened.streamError;
}

async function handleRawBinaryPush({
  req,
  urlObj,
  ledgers,
  orchestrator,
  effectiveDropboxDir,
  effectiveMaxArtifactBytes
}) {
  const rawNameHeader = req.headers['x-file-name'] ?? req.headers['x-filename'];
  const rawFileName = safeDecodeUriComponent(rawNameHeader);
  const safeFileName = validateRawUploadFileName(rawFileName);

  const queryRoomId = urlObj.searchParams.get('roomId');
  const headerRoomId = req.headers['x-room-id'] !== undefined
    ? safeDecodeUriComponent(req.headers['x-room-id'])
    : null;
  const targetRoomId = resolveTargetRoom(ledgers.teamDb, queryRoomId ?? headerRoomId);

  const queryCaption = urlObj.searchParams.get('caption');
  const headerCaption = req.headers['x-caption'] !== undefined
    ? safeDecodeUriComponent(req.headers['x-caption'])
    : '';
  const caption = queryCaption !== null ? queryCaption : headerCaption;

  const declaredLen = parseStrictContentLength(req);
  if (declaredLen !== null) {
    if (declaredLen === 0) {
      throw httpError(400, '上传文件内容为空', 'EMPTY_FILE');
    }
    if (declaredLen > effectiveMaxArtifactBytes) {
      throw httpError(413, '文件大小超过上限', 'FILE_TOO_LARGE');
    }
  }

  const { dropboxReal } = ensureDropboxDirReady(effectiveDropboxDir);
  const opened = await openExclusiveDropboxFile(dropboxReal, safeFileName);
  let aborted = false;
  const onAborted = () => { aborted = true; };
  const onClose = () => { if (!req.complete) aborted = true; };
  req.on('aborted', onAborted);
  req.on('close', onClose);

  let bytesWritten = 0;
  try {
    try {
      for await (const chunk of req) {
        if (aborted) {
          throw httpError(499, '客户端已中止上传', 'UPLOAD_ABORTED');
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) continue;
        bytesWritten += buf.length;
        if (bytesWritten > effectiveMaxArtifactBytes) {
          throw httpError(413, '文件大小超过上限', 'FILE_TOO_LARGE');
        }
        await writeChunkToStream(opened, buf);
      }
    } catch (err) {
      if (err?.status) throw err;
      throw httpError(499, '上传流中断', 'UPLOAD_ABORTED');
    }

    if (aborted || !req.complete) {
      throw httpError(499, '客户端已中止上传', 'UPLOAD_ABORTED');
    }
    if (bytesWritten <= 0) {
      throw httpError(400, '上传文件内容为空', 'EMPTY_FILE');
    }

    opened.writeStream.end();
    await once(opened.writeStream, 'close');
    opened.streamClosed = true;

    const result = await orchestrator.publishArtifactFromDropbox({
      filePath: opened.destPath,
      roomId: targetRoomId,
      caption,
      dedup: true
    });
    return normalizePushResult(result);
  } catch (err) {
    await closeAndUnlinkPartial(opened);
    throw err;
  } finally {
    req.off('aborted', onAborted);
    req.off('close', onClose);
  }
}

async function handleMultipartPush({
  req,
  rawCt,
  urlObj,
  ledgers,
  orchestrator,
  effectiveDropboxDir,
  effectiveMaxArtifactBytes,
  parsePartHeaders,
  parseContentDisposition
}) {
  const boundaryMatch = /(?:^|;)\s*boundary=(?:"([^"]*)"|([^;\s]+))/i.exec(rawCt);
  const boundary = boundaryMatch ? (boundaryMatch[1] ?? boundaryMatch[2] ?? '') : '';
  if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
    throw httpError(400, '无效的 multipart boundary', 'INVALID_BOUNDARY');
  }

  const declaredLen = parseStrictContentLength(req);
  if (declaredLen !== null) {
    if (declaredLen === 0) {
      throw httpError(400, '上传请求体为空', 'EMPTY_MULTIPART');
    }
    if (declaredLen > effectiveMaxArtifactBytes + 256 * 1024) {
      throw httpError(413, '上传大小超过上限', 'FILE_TOO_LARGE');
    }
  }

  const queryRoomId = urlObj.searchParams.get('roomId');
  const headerRoomId = req.headers['x-room-id'] !== undefined
    ? safeDecodeUriComponent(req.headers['x-room-id'])
    : null;
  const fallbackRawRoomId = queryRoomId ?? headerRoomId;
  if (fallbackRawRoomId !== null && fallbackRawRoomId !== undefined) {
    resolveTargetRoom(ledgers.teamDb, fallbackRawRoomId);
  }
  const queryCaption = urlObj.searchParams.get('caption');
  const headerCaption = req.headers['x-caption'] !== undefined
    ? safeDecodeUriComponent(req.headers['x-caption'])
    : '';
  const fallbackCaption = queryCaption !== null ? queryCaption : headerCaption;

  const dashBoundary = Buffer.from(`--${boundary}`, 'latin1');
  const crlfDelim = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const lfDelim = Buffer.from(`\n--${boundary}`, 'latin1');

  let state = 'PREAMBLE';
  let buf = Buffer.alloc(0);
  let fileSeen = false;
  let fileBytes = 0;
  let totalStreamedBytes = 0;
  let epilogueBytes = 0;
  let opened = null;
  let currentPart = null;
  let formRoomId = null;
  let formCaption = null;

  let aborted = false;
  const onAborted = () => { aborted = true; };
  const onClose = () => { if (!req.complete) aborted = true; };
  req.on('aborted', onAborted);
  req.on('close', onClose);

  async function writePartBytes(slice) {
    if (!slice || slice.length === 0) return;
    if (currentPart.kind === 'file') {
      fileBytes += slice.length;
      if (fileBytes > effectiveMaxArtifactBytes) {
        throw httpError(413, '文件大小超过上限', 'FILE_TOO_LARGE');
      }
      await writeChunkToStream(opened, slice);
    } else {
      currentPart.bytes += slice.length;
      if (currentPart.bytes > MAX_MULTIPART_TEXT_FIELD_BYTES) {
        throw httpError(400, '表单文本字段过长', 'FIELD_TOO_LARGE');
      }
      currentPart.chunks.push(Buffer.from(slice));
    }
  }

  async function finalizeCurrentPart() {
    if (!currentPart) return;
    if (currentPart.kind === 'file') {
      opened.writeStream.end();
      await once(opened.writeStream, 'close');
      opened.streamClosed = true;
    } else {
      const val = Buffer.concat(currentPart.chunks).toString('utf8');
      if (currentPart.name === 'roomId') {
        formRoomId = val.trim();
        resolveTargetRoom(ledgers.teamDb, formRoomId);
      } else if (currentPart.name === 'caption') {
        formCaption = val;
      }
    }
    currentPart = null;
  }

  try {
    try {
      for await (const chunk of req) {
        if (aborted) {
          throw httpError(499, '客户端已中止上传', 'UPLOAD_ABORTED');
        }
        const inBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (inBuf.length === 0) continue;

        totalStreamedBytes += inBuf.length;
        if (totalStreamedBytes > effectiveMaxArtifactBytes + 256 * 1024) {
          throw httpError(413, '上传大小超过上限', 'FILE_TOO_LARGE');
        }

        if (state === 'DONE') {
          epilogueBytes += inBuf.length;
          if (epilogueBytes > MAX_MULTIPART_PREAMBLE_BYTES) {
            throw httpError(400, 'Multipart epilogue 过长', 'MALFORMED_MULTIPART');
          }
          continue;
        }

        buf = buf.length === 0 ? inBuf : Buffer.concat([buf, inBuf]);

        let progress = true;
        while (progress && state !== 'DONE') {
          progress = false;

          if (state === 'PREAMBLE') {
            let searchFrom = 0;
            let foundPos = -1;
            while (searchFrom <= buf.length - dashBoundary.length) {
              const cand = buf.indexOf(dashBoundary, searchFrom);
              if (cand === -1) break;
              if (cand === 0 || buf[cand - 1] === 0x0a) {
                foundPos = cand;
                break;
              }
              searchFrom = cand + 1;
            }
            if (foundPos === -1) {
              if (buf.length > MAX_MULTIPART_PREAMBLE_BYTES) {
                throw httpError(400, 'Multipart preamble 过长或缺少起始边界', 'MALFORMED_MULTIPART');
              }
              break;
            }
            const after = foundPos + dashBoundary.length;
            if (buf.length < after + 1) {
              break;
            }
            if (buf[after] === 0x0a) {
              buf = buf.subarray(after + 1);
              state = 'PART_HEADERS';
              progress = true;
              continue;
            }
            if (buf.length < after + 2) {
              break;
            }
            if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
              epilogueBytes += buf.length - (after + 2);
              buf = Buffer.alloc(0);
              state = 'DONE';
              if (epilogueBytes > MAX_MULTIPART_PREAMBLE_BYTES) {
                throw httpError(400, 'Multipart epilogue 过长', 'MALFORMED_MULTIPART');
              }
              progress = true;
              continue;
            }
            if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
              buf = buf.subarray(after + 2);
              state = 'PART_HEADERS';
              progress = true;
              continue;
            }
            // False dashBoundary in preamble: advance past it
            buf = buf.subarray(foundPos + 1);
            if (buf.length > MAX_MULTIPART_PREAMBLE_BYTES) {
              throw httpError(400, 'Multipart preamble 过长', 'MALFORMED_MULTIPART');
            }
            progress = true;
            continue;
          }

          if (state === 'PART_HEADERS') {
            const { index: hdrEnd, sepLen } = findHeaderEnd(buf);
            if (hdrEnd === -1) {
              if (buf.length > MAX_MULTIPART_HEADER_BYTES) {
                throw httpError(400, 'Multipart part header 过长', 'MALFORMED_MULTIPART_HEADERS');
              }
              break;
            }
            if (hdrEnd > MAX_MULTIPART_HEADER_BYTES) {
              throw httpError(400, 'Multipart part header 过长', 'MALFORMED_MULTIPART_HEADERS');
            }
            const headerText = buf.subarray(0, hdrEnd).toString('utf8');
            buf = buf.subarray(hdrEnd + sepLen);
            const headers = parsePartHeaders(headerText);
            const disp = parseContentDisposition(headers['content-disposition'] || '');
            const isFilePart = (Array.isArray(disp.filenames) && disp.filenames.length > 0) || disp.filename !== undefined;

            if (isFilePart) {
              if (fileSeen) {
                throw httpError(400, '每次仅支持上传单个文件', 'MULTIPLE_FILES_NOT_ALLOWED');
              }
              fileSeen = true;
              const candidates = Array.isArray(disp.filenames) && disp.filenames.length > 0
                ? disp.filenames
                : [disp.filename ?? ''];
              for (const candidateName of candidates) {
                validateRawUploadFileName(candidateName);
              }
              const safeFileName = validateRawUploadFileName(disp.filename ?? candidates[0] ?? '');
              const { dropboxReal } = ensureDropboxDirReady(effectiveDropboxDir);
              opened = await openExclusiveDropboxFile(dropboxReal, safeFileName);
              currentPart = { kind: 'file', disp };
            } else {
              currentPart = { kind: 'field', name: disp.name || '', chunks: [], bytes: 0 };
            }
            state = 'PART_BODY';
            progress = true;
            continue;
          }

          if (state === 'PART_BODY') {
            const { idx, delim } = findEarliestBodyDelim(buf, crlfDelim, lfDelim);
            if (idx === -1) {
              const holdback = crlfDelim.length + 4;
              if (buf.length > holdback) {
                const flushLen = buf.length - holdback;
                await writePartBytes(buf.subarray(0, flushLen));
                buf = buf.subarray(flushLen);
              }
              break;
            }

            const after = idx + delim.length;
            if (buf.length < after + 1) {
              if (idx > 0) {
                await writePartBytes(buf.subarray(0, idx));
                buf = buf.subarray(idx);
              }
              break;
            }

            if (buf[after] === 0x0a) {
              if (idx > 0) {
                await writePartBytes(buf.subarray(0, idx));
              }
              await finalizeCurrentPart();
              buf = buf.subarray(after + 1);
              state = 'PART_HEADERS';
              progress = true;
              continue;
            }

            if (buf.length < after + 2) {
              if (idx > 0) {
                await writePartBytes(buf.subarray(0, idx));
                buf = buf.subarray(idx);
              }
              break;
            }

            if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
              if (idx > 0) {
                await writePartBytes(buf.subarray(0, idx));
              }
              await finalizeCurrentPart();
              epilogueBytes += buf.length - (after + 2);
              buf = Buffer.alloc(0);
              state = 'DONE';
              if (epilogueBytes > MAX_MULTIPART_PREAMBLE_BYTES) {
                throw httpError(400, 'Multipart epilogue 过长', 'MALFORMED_MULTIPART');
              }
              progress = true;
              continue;
            }

            if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
              if (idx > 0) {
                await writePartBytes(buf.subarray(0, idx));
              }
              await finalizeCurrentPart();
              buf = buf.subarray(after + 2);
              state = 'PART_HEADERS';
              progress = true;
              continue;
            }

            // False boundary match inside payload bytes
            await writePartBytes(buf.subarray(0, after));
            buf = buf.subarray(after);
            progress = true;
          }
        }
      }
    } catch (err) {
      if (err?.status) throw err;
      throw httpError(499, '上传流中断', 'UPLOAD_ABORTED');
    }

    if (aborted || !req.complete) {
      throw httpError(499, '客户端已中止上传', 'UPLOAD_ABORTED');
    }
    if (state !== 'DONE') {
      throw httpError(400, 'Multipart 表单不完整或缺少结束边界', 'INCOMPLETE_MULTIPART');
    }
    if (!fileSeen || fileBytes <= 0 || !opened) {
      throw httpError(400, '上传文件内容为空', 'EMPTY_FILE');
    }

    const targetRoomId = resolveTargetRoom(ledgers.teamDb, formRoomId ?? fallbackRawRoomId);
    const finalCaption = formCaption !== null ? formCaption : fallbackCaption;
    const result = await orchestrator.publishArtifactFromDropbox({
      filePath: opened.destPath,
      roomId: targetRoomId,
      caption: finalCaption,
      dedup: true
    });
    return normalizePushResult(result);
  } catch (err) {
    await closeAndUnlinkPartial(opened);
    throw err;
  } finally {
    req.off('aborted', onAborted);
    req.off('close', onClose);
  }
}

export async function handleDesktopPushFile({
  req,
  urlObj,
  ledgers,
  orchestrator,
  effectiveDropboxDir,
  maxArtifactBytes = MAX_ARTIFACT_BYTES,
  parsePartHeaders = defaultParsePartHeaders,
  parseContentDisposition,
  readJsonBody
}) {
  const effectiveMaxArtifactBytes = Number.isFinite(Number(maxArtifactBytes)) && Number(maxArtifactBytes) > 0
    ? Math.floor(Number(maxArtifactBytes))
    : MAX_ARTIFACT_BYTES;
  const rawCt = String(req.headers['content-type'] ?? '');
  const baseCt = rawCt.split(';')[0].trim().toLowerCase();
  const hasRawFileNameHeader =
    req.headers['x-file-name'] !== undefined || req.headers['x-filename'] !== undefined;

  // Mode A: JSON publish existing dropbox file
  if (baseCt === 'application/json' && !hasRawFileNameHeader) {
    const body = await readJsonBody(req);
    const dropboxFileName = validateJsonDropboxFileName(body.dropboxFileName);
    if (body.caption !== undefined && body.caption !== null && typeof body.caption !== 'string') {
      throw httpError(400, 'caption 必须为字符串', 'INVALID_CAPTION');
    }
    const cleanCaption = typeof body.caption === 'string' ? body.caption : '';
    const targetRoomId = resolveTargetRoom(ledgers.teamDb, body.roomId);

    validateContainedDropboxFile(dropboxFileName, effectiveDropboxDir);
    const result = await orchestrator.publishArtifactFromDropbox({
      filePath: dropboxFileName,
      roomId: targetRoomId,
      caption: cleanCaption,
      dedup: true
    });
    return normalizePushResult(result);
  }

  // Mode B2: Streaming multipart/form-data
  if (baseCt === 'multipart/form-data') {
    return await handleMultipartPush({
      req,
      rawCt,
      urlObj,
      ledgers,
      orchestrator,
      effectiveDropboxDir,
      effectiveMaxArtifactBytes,
      parsePartHeaders,
      parseContentDisposition
    });
  }

  // Mode B1: Streaming raw binary with X-File-Name
  return await handleRawBinaryPush({
    req,
    urlObj,
    ledgers,
    orchestrator,
    effectiveDropboxDir,
    effectiveMaxArtifactBytes
  });
}

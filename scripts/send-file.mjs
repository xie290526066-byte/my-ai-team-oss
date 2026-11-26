#!/usr/bin/env node
// Local loopback-only CLI to push media/files from PC dropbox to mobile/web chat.
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync
} from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDropboxWatcher,
  DANGEROUS_ARTIFACT_EXT_RE,
  DEFAULT_DROPBOX_DIR,
  matchesValidatedFileIdentity,
  MAX_ARTIFACT_BYTES,
  resolveDropboxDir,
  sanitizeArtifactDisplayName,
  validateDropboxRootDir
} from '../lib/media-artifacts.mjs';
import { TEAM_ROOT } from '../lib/paths.mjs';
import { isPrivatePath } from '../lib/private-path.mjs';

function makeCliError(message, exitCode = 1) {
  const err = new Error(message);
  err.exitCode = exitCode;
  return err;
}

export function assertLoopbackBaseUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw makeCliError(`Invalid server URL: ${rawUrl}`);
  }
  if (u.protocol !== 'http:') {
    throw makeCliError(`Only local http:// loopback URLs are allowed (got ${u.protocol})`);
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw makeCliError(`Refusing non-loopback target host "${host}": send-file only connects to loopback`);
  }
  return u.origin;
}

export function parseSendFileArgs(argv = []) {
  const opts = {
    file: '',
    room: '',
    caption: '',
    port: null,
    url: '',
    tokenFile: '',
    dataDir: '',
    dropboxDir: '',
    copyToDropbox: false,
    waitStable: false,
    dedup: false,
    watch: '',
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--copy-to-dropbox') {
      opts.copyToDropbox = true;
    } else if (arg === '--wait-stable') {
      opts.waitStable = true;
    } else if (arg === '--dedup') {
      opts.dedup = true;
    } else if (arg === '--file' || arg === '-f') {
      opts.file = String(argv[++i] ?? '');
    } else if (arg.startsWith('--file=')) {
      opts.file = arg.slice(7);
    } else if (arg === '--room' || arg === '-r') {
      opts.room = String(argv[++i] ?? '');
    } else if (arg.startsWith('--room=')) {
      opts.room = arg.slice(7);
    } else if (arg === '--caption' || arg === '-c') {
      opts.caption = String(argv[++i] ?? '');
    } else if (arg.startsWith('--caption=')) {
      opts.caption = arg.slice(10);
    } else if (arg === '--port' || arg === '-p') {
      opts.port = String(argv[++i] ?? '');
    } else if (arg.startsWith('--port=')) {
      opts.port = arg.slice(7);
    } else if (arg === '--url' || arg === '-u') {
      opts.url = String(argv[++i] ?? '');
    } else if (arg.startsWith('--url=')) {
      opts.url = arg.slice(6);
    } else if (arg === '--token-file') {
      opts.tokenFile = String(argv[++i] ?? '');
    } else if (arg.startsWith('--token-file=')) {
      opts.tokenFile = arg.slice(13);
    } else if (arg === '--data-dir') {
      opts.dataDir = String(argv[++i] ?? '');
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice(11);
    } else if (arg === '--dropbox-dir') {
      opts.dropboxDir = String(argv[++i] ?? '');
    } else if (arg.startsWith('--dropbox-dir=')) {
      opts.dropboxDir = arg.slice(14);
    } else if (arg === '--watch' || arg === '-w') {
      opts.watch = String(argv[++i] ?? '');
    } else if (arg.startsWith('--watch=')) {
      opts.watch = arg.slice(8);
    } else if (arg.startsWith('-')) {
      throw makeCliError(`Unknown option: ${arg}`);
    } else if (!opts.file) {
      opts.file = arg;
    } else {
      throw makeCliError(`Unexpected positional argument: ${arg}`);
    }
  }
  return opts;
}

function readLoopbackToken({ tokenFile, dataDir, env = process.env, readFileFn = readFileSync }) {
  const candidates = [];
  if (tokenFile) {
    candidates.push(resolve(tokenFile));
  } else {
    const baseDataDir = dataDir || env?.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data');
    candidates.push(join(resolve(baseDataDir), 'session.token'));
  }
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const raw = String(readFileFn(p, 'utf8') ?? '').trim();
    if (raw.length >= 32) return { token: raw, tokenPath: p };
  }
  throw makeCliError(`Missing or invalid session token at ${candidates[0]}`);
}

async function copySourceIntoDropboxViaFd(srcPath, dropboxDir) {
  const resolvedSrc = resolve(srcPath);
  if (isPrivatePath(resolvedSrc, { checkFilesystem: true })) {
    throw makeCliError('Refusing private path source file');
  }
  let lst;
  try {
    lst = lstatSync(resolvedSrc, { bigint: true });
  } catch {
    throw makeCliError(`Source file not found: ${srcPath}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makeCliError('Source path must be a regular non-symlink file');
  }
  if (lst.nlink !== 1n) {
    throw makeCliError('Refusing hardlinked source file (nlink > 1)');
  }
  if (lst.size <= 0n) {
    throw makeCliError('Source file must be non-empty');
  }
  const maxBytesBig = BigInt(MAX_ARTIFACT_BYTES);
  if (lst.size > maxBytesBig) {
    throw makeCliError(`Source file exceeds max artifact size (${MAX_ARTIFACT_BYTES} bytes)`);
  }
  const srcReal = realpathSync.native(resolvedSrc);
  if (isPrivatePath(srcReal, { checkFilesystem: true })) {
    throw makeCliError('Refusing private real path');
  }
  const baseName = basename(srcReal);
  if (DANGEROUS_ARTIFACT_EXT_RE.test(baseName)) {
    throw makeCliError(`Dangerous file extension rejected: ${baseName}`);
  }
  const ext = extname(baseName).toLowerCase();
  if (!/^\.[a-z0-9]{1,12}$/i.test(ext)) {
    throw makeCliError(`Unsupported extension: ${baseName}`);
  }

  mkdirSync(dropboxDir, { recursive: true });
  const { dropboxReal } = validateDropboxRootDir(dropboxDir);
  const safeBase = sanitizeArtifactDisplayName(baseName, ext);
  const stem = safeBase.slice(0, safeBase.length - ext.length) || 'artifact';

  let destPath = join(dropboxReal, safeBase);
  let attempt = 0;
  let srcFh = null;
  let destFh = null;
  let created = false;
  try {
    srcFh = await open(srcReal, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await srcFh.stat({ bigint: true });
    if (
      !st.isFile() ||
      st.nlink !== 1n ||
      st.size <= 0n ||
      st.size > maxBytesBig ||
      !(await matchesValidatedFileIdentity(srcReal, lst, st))
    ) {
      throw makeCliError('Source file changed, exceeded size limit, or failed fd identity verification');
    }
    while (true) {
      try {
        destFh = await open(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
        created = true;
        break;
      } catch (err) {
        if (err?.code === 'EEXIST' && attempt < 20) {
          attempt += 1;
          destPath = join(dropboxReal, `${stem}-${Date.now()}-${attempt}${ext}`);
          continue;
        }
        throw err;
      }
    }
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalWritten = 0;
    while (true) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalWritten += bytesRead;
      if (totalWritten > MAX_ARTIFACT_BYTES) {
        throw makeCliError(`Source file exceeded max artifact size (${MAX_ARTIFACT_BYTES} bytes) during copy`);
      }
      const chunk = buf.subarray(0, bytesRead);
      let written = 0;
      while (written < bytesRead) {
        const res = await destFh.write(chunk, written, bytesRead - written, null);
        written += res.bytesWritten;
      }
    }
    return destPath;
  } catch (err) {
    if (created) {
      try { await destFh?.close(); } catch {}
      destFh = null;
      try { unlinkSync(destPath); } catch {}
    }
    throw err;
  } finally {
    try { await destFh?.close(); } catch {}
    try { await srcFh?.close(); } catch {}
  }
}

export async function runSendFileCli(argv = [], deps = {}) {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const readFileFn = deps.readFileFn ?? readFileSync;
  const createWatcherFn = deps.createWatcherFn ?? createDropboxWatcher;
  let failure = 'Invalid arguments';
  // Only diagnostics created by this publish path may cross the error boundary.
  const publishFailures = new WeakMap();

  try {
    const opts = parseSendFileArgs(argv);
    if (opts.help) {
      const usage = [
        'Usage: node scripts/send-file.mjs --file <path> [options]',
        'Options:',
        '  --file, -f <path>       File inside dropbox (or source path with --copy-to-dropbox)',
        '  --room, -r <id>         Target roomId (default: main)',
        '  --caption, -c <text>    Optional caption shown above card',
        '  --port, -p <port>       Loopback port (default: 18980)',
        '  --url, -u <url>         Loopback URL (http://127.0.0.1:<port>)',
        '  --token-file <path>     Path to session.token',
        '  --data-dir <path>       Data dir containing session.token',
        '  --dropbox-dir <path>    Dropbox directory override',
        '  --copy-to-dropbox       Copy external safe file into dropbox before publishing',
        '  --wait-stable           Wait for file size/mtime stability before publish',
        '  --dedup                 Skip duplicate SHA-256 in target room',
        '  --watch <dir>           Watch dropbox directory and auto-publish stable files'
      ].join('\n');
      stdout?.write?.(usage + '\n');
      return { ok: true, exitCode: 0, help: true };
    }

    failure = 'Invalid port';
    const defaultPort = Number(env?.MY_AI_TEAM_PORT || 18980);
    const portNum = opts.port !== null && opts.port !== '' ? Number(opts.port) : defaultPort;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw makeCliError(failure);
    }
    failure = 'Invalid loopback server URL';
    const baseUrl = assertLoopbackBaseUrl(opts.url || `http://127.0.0.1:${portNum}`);
    failure = 'Missing or invalid session token';
    const { token } = readLoopbackToken({
      tokenFile: opts.tokenFile,
      dataDir: opts.dataDir,
      env,
      readFileFn
    });

    const publishOne = async (targetFilePath, { waitStable = opts.waitStable, dedup = opts.dedup } = {}) => {
      const body = {
        filePath: targetFilePath,
        ...(opts.room ? { roomId: opts.room } : {}),
        ...(opts.caption ? { caption: opts.caption } : {}),
        waitStable: Boolean(waitStable),
        dedup: Boolean(dedup)
      };
      let res;
      let json;
      try {
        res = await fetchFn(`${baseUrl}/api/artifacts/publish`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify(body)
        });
        if (res.ok) json = await res.json();
      } catch {
        // A rejected request or unreadable response is not a successful publish.
      }
      if (json?.ok !== true) {
        const status = res?.status;
        const message = Number.isInteger(status) && status >= 100 && status <= 599
          ? `Publish failed with HTTP ${status}`
          : 'Publish failed';
        const err = makeCliError(message);
        publishFailures.set(err, message);
        throw err;
      }
      return json;
    };

    if (opts.watch) {
      failure = 'Watch failed';
      const watchDir = resolveDropboxDir(opts.watch, null, env);
      const watcher = createWatcherFn({
        dropboxDir: watchDir,
        keepAlive: true,
        onStableFile: async (stablePath) => {
          const published = await publishOne(stablePath, { waitStable: false, dedup: true });
          stdout?.write?.(JSON.stringify(published) + '\n');
        },
        onError: (err) => {
          stderr?.write?.(`[send-file] watch error: ${publishFailures.get(err) ?? 'Watch failed'}\n`);
        }
      });
      watcher.start();
      if (deps.signal) {
        await new Promise(resolveWait => {
          if (deps.signal.aborted) return resolveWait();
          deps.signal.addEventListener('abort', resolveWait, { once: true });
        });
        await watcher.stop();
      } else {
        await new Promise(resolveWait => {
          const onSig = async () => {
            await watcher.stop();
            resolveWait();
          };
          process.once('SIGINT', onSig);
          process.once('SIGTERM', onSig);
        });
      }
      return { ok: true, exitCode: 0, watchedDir: watchDir };
    }

    if (!opts.file) {
      failure = 'Missing required --file <path> argument';
      throw makeCliError(failure);
    }

    let targetFile = opts.file;
    let copiedTargetFile = null;
    if (opts.copyToDropbox) {
      failure = 'Copy to dropbox failed';
      const effectiveDropbox = resolveDropboxDir(opts.dropboxDir || null, null, env);
      targetFile = typeof deps.copyToDropboxFn === 'function'
        ? await deps.copyToDropboxFn(opts.file, effectiveDropbox)
        : await copySourceIntoDropboxViaFd(opts.file, effectiveDropbox);
      copiedTargetFile = targetFile;
    }

    failure = 'Publish failed';
    let result;
    try {
      result = await publishOne(targetFile);
    } catch (publishErr) {
      if (copiedTargetFile && existsSync(copiedTargetFile)) {
        try { unlinkSync(copiedTargetFile); } catch {}
      }
      throw publishErr;
    }
    stdout?.write?.(JSON.stringify(result) + '\n');
    return { ok: true, exitCode: 0, result };
  } catch (err) {
    const msg = publishFailures.get(err) ?? failure;
    stderr?.write?.(`[send-file] ${msg}\n`);
    return { ok: false, exitCode: 1, error: msg };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await runSendFileCli(process.argv.slice(2));
  process.exit(out.exitCode);
}

// Secure 0-VRAM PC->mobile media/artifact ingest, RFC 7233 Range streaming,
// dropbox watcher, and Game-Guard protected ffmpeg/ffprobe execution.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  watch
} from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isUnsafeWindowsBatchShim, killProcessTree, validateWindowsArgv } from './cli-runner.mjs';
import { createGameGuardMonitor, probeWowRunningOnce } from './game-guard.mjs';
import { resolveToolPath, TEAM_ROOT } from './paths.mjs';
import { isPrivatePath } from './private-path.mjs';

export const DEFAULT_DROPBOX_DIR = join(TEAM_ROOT, 'data', 'dropbox');
export const MAX_ARTIFACT_BYTES = 500 * 1024 * 1024;
export const DEFAULT_MEDIA_TOOL_TIMEOUT_MS = 15_000;

export const ARTIFACT_ID_RE = /^[a-f0-9-]{8,64}$/i;
export const STORED_ARTIFACT_NAME_RE = /^[a-f0-9-]{8,64}\.[a-z0-9]{1,12}$/i;
export const POSTER_NAME_RE = /^[a-f0-9-]{8,64}\.poster\.jpg$/i;

export const MEDIA_FORMAT_WHITELIST = 'mov,mp4,matroska,webm';
export const MEDIA_PROBE_FORMAT_WHITELIST = 'mov,mp4,matroska,webm,mp3,wav,flac,ogg,aac';
export const MEDIA_PROTOCOL_WHITELIST_PIPE = 'pipe';
export const MEDIA_PROTOCOL_WHITELIST_FILE = 'file,pipe';
export const FORBIDDEN_GPU_FLAG_RE =
  /\b(?:cuda|nvdec|nvenc|cuvid|qsv|d3d11va|d3d12va|dxva2|vulkan|opencl|vaapi|amf)\b/i;

export const DANGEROUS_ARTIFACT_EXT_RE =
  /\.(?:html?|xhtml|svg|xml|xsl|xslt|js|mjs|cjs|ts|jsx|tsx|exe|bat|cmd|ps1|psm1|psd1|sh|bash|zsh|vbs|vbe|jse|wsf|wsh|msi|msp|dll|com|scr|pif|hta|jar|php|py|rb|pl|lnk|url|reg|inf|scf|cpl|chm|application|gadget)$/i;

const VIDEO_EXT_MIME = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4'
};

const AUDIO_EXT_MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus'
};

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

const DOC_EXT_MIME = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.lua': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8'
};

const ARCHIVE_EXT_MIME = {
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip'
};

const DEFAULT_SHIM_DIRS = [];

function makeHttpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function defaultSleep(ms) {
  return new Promise(resolveSleep => {
    const t = setTimeout(resolveSleep, Math.max(0, ms));
    t.unref?.();
  });
}

function expandEnvVars(str, env = process.env) {
  return String(str ?? '').replace(/%([^%]+)%/g, (_, key) => {
    const val = env?.[key];
    return typeof val === 'string' && val.length > 0 ? val : `%${key}%`;
  });
}

function hasWindowsAdsToken(seg) {
  const s = String(seg ?? '');
  return s.includes(':');
}

export function isWithinDir(targetPath, parentDir) {
  const resTarget = resolve(targetPath);
  const resParent = resolve(parentDir);
  if (process.platform === 'win32') {
    const lt = resTarget.toLowerCase();
    const lp = resParent.toLowerCase();
    const prefix = lp.endsWith(sep.toLowerCase()) ? lp : lp + sep.toLowerCase();
    return lt.startsWith(prefix);
  }
  const prefix = resParent.endsWith(sep) ? resParent : resParent + sep;
  return resTarget.startsWith(prefix);
}

export function classifyArtifactExt(ext) {
  const norm = String(ext ?? '').trim().toLowerCase();
  if (VIDEO_EXT_MIME[norm]) return { kind: 'video', mime: VIDEO_EXT_MIME[norm], isMedia: true };
  if (AUDIO_EXT_MIME[norm]) return { kind: 'audio', mime: AUDIO_EXT_MIME[norm], isMedia: true };
  if (IMAGE_EXT_MIME[norm]) return { kind: 'image', mime: IMAGE_EXT_MIME[norm], isMedia: true };
  if (DOC_EXT_MIME[norm]) return { kind: 'doc', mime: DOC_EXT_MIME[norm], isMedia: false };
  if (ARCHIVE_EXT_MIME[norm]) return { kind: 'archive', mime: ARCHIVE_EXT_MIME[norm], isMedia: false };
  return { kind: 'file', mime: 'application/octet-stream', isMedia: false };
}

export function getDocMimeForExt(ext) {
  const norm = String(ext ?? '').trim().toLowerCase();
  return DOC_EXT_MIME[norm] || 'application/octet-stream';
}

function sliceWellFormedChars(str, maxChars) {
  const input = String(str ?? '');
  const wellFormed = typeof input.toWellFormed === 'function' ? input.toWellFormed() : input;
  if (maxChars <= 0 || !wellFormed) return '';
  if (wellFormed.length <= maxChars) return wellFormed;
  let end = maxChars;
  const code = wellFormed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end--;
  }
  return wellFormed.slice(0, end);
}

export function sanitizeArtifactDisplayName(rawName, ext = '') {
  const normExt = ext ? (String(ext).startsWith('.') ? String(ext).toLowerCase() : `.${String(ext).toLowerCase()}`) : '';
  const cleaned = String(rawName ?? '')
    .replace(/^[A-Za-z]:[\\/]?/, '')
    .replace(/^.*[\\/]/, '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*;]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const stripped = sliceWellFormedChars(cleaned, 120);
  let base = stripped;
  if (!base || isPrivatePath(base, { checkFilesystem: false }) || /[A-Za-z]:/.test(base)) {
    base = normExt ? `artifact${normExt}` : 'artifact';
  }
  if (normExt && !base.toLowerCase().endsWith(normExt)) {
    base = `${base}${normExt}`;
  }
  return base;
}

export function formatContentDispositionAttachment(filename = 'download') {
  const safeUtf8 = sanitizeArtifactDisplayName(filename, '').replace(/["\\;\r\n]/g, '_') || 'download';
  const asciiFallback = safeUtf8
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;\r\n/]/g, '_')
    .trim() || 'download';
  const encoded = encodeURIComponent(safeUtf8).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function detectImageMagicMime(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr === 'GIF87a' || hdr === 'GIF89a') {
      return 'image/gif';
    }
  }
  return null;
}

export function resolveDropboxDir(explicitDir, teamConfig = null, env = process.env) {
  const raw =
    (typeof explicitDir === 'string' && explicitDir.trim()) ||
    (typeof env?.MY_AI_TEAM_DROPBOX_DIR === 'string' && env.MY_AI_TEAM_DROPBOX_DIR.trim()) ||
    (typeof teamConfig?.artifacts?.dropboxDir === 'string' && teamConfig.artifacts.dropboxDir.trim()) ||
    DEFAULT_DROPBOX_DIR;
  return resolve(raw);
}

export function validateDropboxRootDir(dropboxDir) {
  if (typeof dropboxDir !== 'string' || !dropboxDir.trim()) {
    throw makeHttpError(400, '投放箱目录配置无效', 'DROPBOX_INVALID');
  }
  const resolvedRoot = resolve(dropboxDir);
  if (!resolvedRoot || isPrivatePath(resolvedRoot, { checkFilesystem: false })) {
    throw makeHttpError(400, '投放箱目录配置无效或命中私密保护规则', 'DROPBOX_INVALID');
  }
  let rootLst;
  try {
    rootLst = lstatSync(resolvedRoot);
  } catch {
    throw makeHttpError(404, '投放箱目录不存在', 'DROPBOX_MISSING');
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    throw makeHttpError(400, '投放箱根目录不能为符号链接且必须是真实目录', 'DROPBOX_SYMLINK_FORBIDDEN');
  }
  let dropboxReal;
  try {
    dropboxReal = realpathSync.native(resolvedRoot);
  } catch {
    throw makeHttpError(400, '无法解析投放箱真实路径', 'DROPBOX_REALPATH_FAILED');
  }
  if (isPrivatePath(dropboxReal, { checkFilesystem: true })) {
    throw makeHttpError(400, '投放箱真实路径命中私密保护规则', 'DROPBOX_PRIVATE');
  }
  return { absDropbox: resolvedRoot, dropboxReal };
}

export function validateContainedDropboxFile(rawFilePath, dropboxDir, { bigint = false } = {}) {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw makeHttpError(400, '缺少文件路径', 'MISSING_FILE_PATH');
  }
  if (rawFilePath.includes('\0') || /^[A-Za-z]:(?![\\/])/.test(rawFilePath.trim())) {
    throw makeHttpError(400, '文件路径包含非法空字符或盘符相对路径', 'INVALID_FILE_PATH');
  }
  if (isPrivatePath(rawFilePath, { checkFilesystem: false })) {
    throw makeHttpError(403, '文件路径命中私密保护规则，已拒绝', 'PRIVATE_PATH_FORBIDDEN');
  }

  const { absDropbox, dropboxReal } = validateDropboxRootDir(dropboxDir);
  const trimmed = rawFilePath.trim();
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(dropboxReal, trimmed);

  let rel = '';
  if (isWithinDir(candidate, dropboxReal)) {
    rel = relative(dropboxReal, candidate);
  } else if (isWithinDir(candidate, absDropbox)) {
    rel = relative(absDropbox, candidate);
  } else {
    throw makeHttpError(403, '文件路径必须严格位于投放箱根目录内', 'PATH_OUTSIDE_DROPBOX');
  }

  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw makeHttpError(403, '文件路径越界：禁止访问投放箱外路径', 'PATH_OUTSIDE_DROPBOX');
  }

  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    throw makeHttpError(400, '无效的文件路径', 'INVALID_FILE_PATH');
  }

  let cursor = dropboxReal;
  let finalLst = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '.' || seg === '..' || hasWindowsAdsToken(seg)) {
      throw makeHttpError(400, '路径包含非法片段或备用数据流', 'INVALID_PATH_SEGMENT');
    }
    cursor = join(cursor, seg);
    if (isPrivatePath(cursor, { checkFilesystem: false })) {
      throw makeHttpError(403, '路径命中私密保护规则，已拒绝', 'PRIVATE_PATH_FORBIDDEN');
    }
    let lst;
    try {
      lst = lstatSync(cursor, { bigint });
    } catch {
      throw makeHttpError(404, '目标文件不存在', 'FILE_NOT_FOUND');
    }
    if (lst.isSymbolicLink()) {
      throw makeHttpError(403, '禁止通过符号链接或 NTFS 联接发布文件', 'SYMLINK_FORBIDDEN');
    }
    if (i < segments.length - 1) {
      if (!lst.isDirectory()) {
        throw makeHttpError(400, '中间路径不是有效目录', 'NOT_A_DIRECTORY');
      }
    } else {
      finalLst = lst;
    }
  }

  if (!finalLst || !finalLst.isFile() || finalLst.isSymbolicLink()) {
    throw makeHttpError(400, '目标路径不是普通文件', 'NOT_REGULAR_FILE');
  }
  if (finalLst.nlink !== (bigint ? 1n : 1)) {
    throw makeHttpError(403, '禁止发布硬链接文件（nlink > 1）', 'HARDLINK_FORBIDDEN');
  }

  let targetReal;
  try {
    targetReal = realpathSync.native(cursor);
  } catch {
    throw makeHttpError(400, '无法解析目标文件真实路径', 'REALPATH_FAILED');
  }
  if (!isWithinDir(targetReal, dropboxReal)) {
    throw makeHttpError(403, '目标真实路径越界：必须位于投放箱内', 'PATH_OUTSIDE_DROPBOX');
  }
  if (isPrivatePath(targetReal, { checkFilesystem: true })) {
    throw makeHttpError(403, '目标真实路径命中私密保护规则', 'PRIVATE_PATH_FORBIDDEN');
  }

  const baseName = basename(targetReal);
  if (DANGEROUS_ARTIFACT_EXT_RE.test(baseName) || DANGEROUS_ARTIFACT_EXT_RE.test(trimmed)) {
    throw makeHttpError(400, '禁止发布危险扩展名文件', 'DANGEROUS_EXT_FORBIDDEN');
  }
  const ext = extname(baseName).toLowerCase();
  if (!/^\.[a-z0-9]{1,12}$/i.test(ext)) {
    throw makeHttpError(400, '不支持的文件扩展名', 'INVALID_EXT');
  }

  return {
    dropboxReal,
    targetReal,
    lstat: finalLst,
    baseName,
    ext,
    displayName: sanitizeArtifactDisplayName(baseName, ext)
  };
}

function sameRegularFileSnapshot(a, b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
    typeof a.ino === 'bigint' && a.ino > 0n && a.ino === b.ino &&
    typeof a.size === 'bigint' && a.size === b.size &&
    typeof a.mtimeNs === 'bigint' && a.mtimeNs === b.mtimeNs;
}

// fileReal must be the canonical pathname already approved by the caller.
export async function matchesValidatedFileIdentity(fileReal, before, opened, platform = process.platform) {
  if (!sameRegularFileSnapshot(before, opened) ||
      typeof before.dev !== 'bigint' || before.dev < 0n ||
      typeof opened.dev !== 'bigint' || opened.dev < 0n) return false;
  if (platform !== 'win32' || before.dev !== 0n) return before.dev === opened.dev;
  if (opened.dev === 0n) return false;

  // Some Windows path stats omit the volume ID. Compare two handle stats
  // while the original handle is pinned, and recheck the validated pathname.
  try {
    if (realpathSync.native(fileReal) !== fileReal) return false;
    const witness = await open(fileReal, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    try {
      const pinned = await witness.stat({ bigint: true });
      const current = lstatSync(fileReal, { bigint: true });
      return pinned.dev === opened.dev && sameRegularFileSnapshot(pinned, opened) &&
        (current.dev === 0n || current.dev === opened.dev) && sameRegularFileSnapshot(current, opened) &&
        realpathSync.native(fileReal) === fileReal;
    } finally {
      await witness.close();
    }
  } catch {
    return false;
  }
}

export async function copyDropboxFileViaFd({
  filePath,
  dropboxDir,
  artifactsDir,
  maxBytes = MAX_ARTIFACT_BYTES,
  signal
}) {
  const checked = validateContainedDropboxFile(filePath, dropboxDir, { bigint: true });
  const effectiveMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.floor(Number(maxBytes))
    : MAX_ARTIFACT_BYTES;

  const { kind, mime, isMedia } = classifyArtifactExt(checked.ext);
  const artifactId = randomUUID();
  const storedName = `${artifactId}${checked.ext}`;

  mkdirSync(artifactsDir, { recursive: true });
  const artLst = lstatSync(artifactsDir);
  if (artLst.isSymbolicLink() || !artLst.isDirectory()) {
    throw makeHttpError(500, 'artifacts 存储目录异常', 'ARTIFACTS_DIR_INVALID');
  }
  const artifactsReal = realpathSync.native(artifactsDir);
  const destPath = join(artifactsReal, storedName);

  let srcFh = null;
  let destFh = null;
  let destCreated = false;
  try {
    srcFh = await open(checked.targetReal, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const srcStat = await srcFh.stat({ bigint: true });
    if (!srcStat.isFile()) {
      throw makeHttpError(400, '目标文件描述符不是普通文件', 'NOT_REGULAR_FILE');
    }
    if (srcStat.nlink !== 1n) {
      throw makeHttpError(403, '禁止发布硬链接文件（fstat nlink > 1）', 'HARDLINK_FORBIDDEN');
    }
    if (!(await matchesValidatedFileIdentity(checked.targetReal, checked.lstat, srcStat))) {
      throw makeHttpError(409, '检测到文件在读取前被替换或修改', 'TOCTOU_MISMATCH');
    }
    if (srcStat.size <= 0n) {
      throw makeHttpError(400, '文件内容为空，无法发布', 'EMPTY_FILE');
    }
    if (srcStat.size > BigInt(effectiveMaxBytes)) {
      throw makeHttpError(413, '文件大小超过上限', 'FILE_TOO_LARGE');
    }

    destFh = await open(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600
    );
    destCreated = true;

    const hash = createHash('sha256');
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let firstHeader = null;
    let totalRead = 0;

    while (true) {
      if (signal?.aborted) {
        throw makeHttpError(499, '文件读取已中止', 'ABORTED');
      }
      const { bytesRead } = await srcFh.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > effectiveMaxBytes) {
        throw makeHttpError(413, '文件大小超过上限', 'FILE_TOO_LARGE');
      }
      const slice = chunkBuf.subarray(0, bytesRead);
      if (!firstHeader) {
        firstHeader = Buffer.from(slice.subarray(0, Math.min(32, bytesRead)));
      }
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const res = await destFh.write(slice, written, bytesRead - written, null);
        written += res.bytesWritten;
      }
    }

    if (totalRead <= 0) {
      throw makeHttpError(400, '文件内容为空', 'EMPTY_FILE');
    }

    let finalMime = mime;
    if (kind === 'image') {
      const detectedImg = detectImageMagicMime(firstHeader);
      if (!detectedImg) {
        throw makeHttpError(400, '图片文件魔数无效或内容伪装，已拒绝', 'INVALID_IMAGE_MAGIC');
      }
      finalMime = detectedImg;
    }

    const sha256 = hash.digest('hex');
    return {
      artifactId,
      storedName,
      destPath,
      artifactsReal,
      kind,
      isMedia,
      ext: checked.ext,
      mimeType: finalMime,
      originalName: checked.displayName,
      byteSize: totalRead,
      sha256,
      sourceSha256: sha256
    };
  } catch (err) {
    if (destCreated) {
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

export function resolveContainedArtifactFile(artifactsDir, expectedFileName, { maxBytes = MAX_ARTIFACT_BYTES } = {}) {
  if (typeof expectedFileName !== 'string' || !expectedFileName) return null;
  if (!STORED_ARTIFACT_NAME_RE.test(expectedFileName) && !POSTER_NAME_RE.test(expectedFileName)) {
    return null;
  }
  const baseDir = resolve(String(artifactsDir ?? ''));
  if (!existsSync(baseDir)) return null;
  let dirLst;
  try {
    dirLst = lstatSync(baseDir);
  } catch {
    return null;
  }
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return null;

  let dirReal;
  try {
    dirReal = realpathSync.native(baseDir);
  } catch {
    return null;
  }

  const candidate = join(dirReal, expectedFileName);
  let fileLst;
  try {
    fileLst = lstatSync(candidate);
  } catch {
    return null;
  }
  if (fileLst.isSymbolicLink() || !fileLst.isFile() || fileLst.nlink !== 1) return null;

  let fileReal;
  try {
    fileReal = realpathSync.native(candidate);
  } catch {
    return null;
  }
  if (!isWithinDir(fileReal, dirReal)) return null;
  if (isPrivatePath(fileReal, { checkFilesystem: true })) return null;
  if (fileLst.size <= 0 || fileLst.size > maxBytes) return null;
  return { fileReal, size: fileLst.size };
}

export async function openContainedArtifactFile(baseDir, expectedFileName, { maxBytes = MAX_ARTIFACT_BYTES } = {}) {
  if (!baseDir || !expectedFileName || typeof expectedFileName !== 'string') return null;
  if (expectedFileName.includes('/') || expectedFileName.includes('\\') || expectedFileName.includes('..') || expectedFileName.includes('\0')) {
    return null;
  }
  let dirLst;
  try {
    dirLst = lstatSync(baseDir);
  } catch {
    return null;
  }
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return null;

  let dirReal;
  try {
    dirReal = realpathSync.native(baseDir);
  } catch {
    return null;
  }

  const candidate = join(dirReal, expectedFileName);
  let fileLst;
  try {
    fileLst = lstatSync(candidate, { bigint: true });
  } catch {
    return null;
  }
  if (fileLst.isSymbolicLink() || !fileLst.isFile() || fileLst.nlink !== 1n) return null;

  let fileReal;
  try {
    fileReal = realpathSync.native(candidate);
  } catch {
    return null;
  }
  if (!isWithinDir(fileReal, dirReal)) return null;
  if (isPrivatePath(fileReal, { checkFilesystem: true })) return null;
  const maxBig = BigInt(maxBytes);
  if (fileLst.size <= 0n || fileLst.size > maxBig) return null;

  let fh = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
    fh = await open(fileReal, flags);
    const st = await fh.stat({ bigint: true });
    if (
      !st.isFile() ||
      st.nlink !== 1n ||
      st.size <= 0n ||
      st.size > maxBig ||
      !(await matchesValidatedFileIdentity(fileReal, fileLst, st))
    ) {
      await fh.close().catch(() => {});
      return null;
    }
    return { fh, fileReal, size: Number(st.size), stat: st };
  } catch {
    if (fh) {
      await fh.close().catch(() => {});
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// F2.2 — RFC 7233 Range parsing & fd-backed streaming
// ---------------------------------------------------------------------------
export function parseRfc7233Range(rangeHeader, totalSize) {
  if (rangeHeader === undefined || rangeHeader === null || String(rangeHeader).trim() === '') {
    return { kind: 'none' };
  }
  const size = Number(totalSize);
  if (!Number.isSafeInteger(size) || size < 0) {
    return { kind: 'unsatisfiable', totalSize: 0 };
  }
  const raw = String(rangeHeader).trim();
  if (!/^bytes=/i.test(raw)) {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  if (size === 0) {
    return { kind: 'unsatisfiable', totalSize: 0 };
  }
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) {
    return { kind: 'unsatisfiable', totalSize: size };
  }

  if (!startStr && endStr) {
    let suffixLenBig;
    try {
      suffixLenBig = BigInt(endStr);
    } catch {
      return { kind: 'unsatisfiable', totalSize: size };
    }
    if (suffixLenBig <= 0n) {
      return { kind: 'unsatisfiable', totalSize: size };
    }
    const sizeBig = BigInt(size);
    const start = suffixLenBig >= sizeBig ? 0 : Number(sizeBig - suffixLenBig);
    const end = size - 1;
    return { kind: 'range', start, end, totalSize: size, length: end - start + 1 };
  }

  let startBig;
  try {
    startBig = BigInt(startStr);
  } catch {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  if (startBig < 0n || startBig >= BigInt(size)) {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  const start = Number(startBig);

  if (!endStr) {
    const end = size - 1;
    return { kind: 'range', start, end, totalSize: size, length: end - start + 1 };
  }

  let rawEndBig;
  try {
    rawEndBig = BigInt(endStr);
  } catch {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  if (rawEndBig < startBig) {
    return { kind: 'unsatisfiable', totalSize: size };
  }
  const end = rawEndBig >= BigInt(size) ? size - 1 : Number(rawEndBig);
  return { kind: 'range', start, end, totalSize: size, length: end - start + 1 };
}

function normalizeStrongEtag(rawEtag) {
  if (typeof rawEtag !== 'string') return '';
  const trimmed = rawEtag.trim();
  if (!trimmed || /^W\//i.test(trimmed)) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed;
  }
  return `"${trimmed.replace(/"/g, '')}"`;
}

function doesIfRangeMatch(ifRangeHeader, effectiveEtag, mtimeMs) {
  if (ifRangeHeader === undefined || ifRangeHeader === null) return true;
  const raw = String(ifRangeHeader).trim();
  if (!raw) return true;
  if (raw.startsWith('"') || /^W\//i.test(raw)) {
    if (/^W\//i.test(raw) || !effectiveEtag) return false;
    return raw === effectiveEtag;
  }
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return false;
  const resourceSecMs = Math.floor(Number(mtimeMs || 0) / 1000) * 1000;
  return parsedMs === resourceSecMs;
}

export async function serveFdWithRange(req, res, {
  fh: preOpenedFh = null,
  filePath = null,
  maxBytes = MAX_ARTIFACT_BYTES,
  contentType = 'application/octet-stream',
  disposition = 'inline',
  filename = 'download',
  etag = null
}) {
  let fh = preOpenedFh || null;
  let handedOff = false;
  try {
    let preLst = null;
    let fileReal = null;
    if (!fh) {
      try {
        preLst = lstatSync(filePath, { bigint: true });
        if (!preLst.isSymbolicLink() && preLst.isFile() && preLst.nlink === 1n) {
          fileReal = realpathSync.native(filePath);
        }
      } catch {}
      if (!fileReal) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store, no-transform',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(JSON.stringify({ ok: false, error: 'File not available' }));
        return;
      }
      fh = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    }
    const stBig = await fh.stat({ bigint: true });
    const maxBig = BigInt(maxBytes);
    const identityMismatch = preLst && !(await matchesValidatedFileIdentity(fileReal, preLst, stBig));
    if (!stBig.isFile() || stBig.nlink !== 1n || stBig.size <= 0n || stBig.size > maxBig || identityMismatch) {
      await fh.close();
      fh = null;
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(JSON.stringify({ ok: false, error: 'File not available' }));
      return;
    }

    const totalSize = Number(stBig.size);
    const mtimeMs = Number(stBig.mtimeMs);
    const effectiveEtag = normalizeStrongEtag(etag) ||
      `"${createHash('sha256').update(`${totalSize}:${Math.trunc(mtimeMs)}:${stBig.ino}`).digest('hex').slice(0, 24)}"`;
    const lastModifiedStr = new Date(mtimeMs).toUTCString();
    const contentDisposition = disposition === 'attachment'
      ? formatContentDispositionAttachment(filename)
      : 'inline';
    const securityHeaders = {
      'Cache-Control': 'private, no-store, no-transform',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'bytes',
      ETag: effectiveEtag,
      'Last-Modified': lastModifiedStr
    };

    const allowRange = doesIfRangeMatch(req.headers['if-range'], effectiveEtag, mtimeMs);
    const parsedRange = allowRange
      ? parseRfc7233Range(req.headers.range, totalSize)
      : { kind: 'none' };
    if (parsedRange.kind === 'unsatisfiable') {
      await fh.close();
      fh = null;
      res.writeHead(416, {
        ...securityHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': '0'
      });
      res.end();
      return;
    }

    const isHead = req.method === 'HEAD';
    if (parsedRange.kind === 'range') {
      res.writeHead(206, {
        ...securityHeaders,
        'Content-Type': contentType,
        'Content-Disposition': contentDisposition,
        'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
        'Content-Length': String(parsedRange.length)
      });
      if (isHead) {
        await fh.close();
        fh = null;
        res.end();
        return;
      }
      handedOff = true;
      const stream = fh.createReadStream({
        start: parsedRange.start,
        end: parsedRange.end,
        autoClose: true
      });
      stream.on('error', () => {
        if (!res.writableEnded) {
          try { res.destroy(); } catch {}
        }
      });
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...securityHeaders,
      'Content-Type': contentType,
      'Content-Disposition': contentDisposition,
      'Content-Length': String(totalSize)
    });
    if (isHead || totalSize === 0) {
      await fh.close();
      fh = null;
      res.end();
      return;
    }
    handedOff = true;
    const stream = fh.createReadStream({
      start: 0,
      end: totalSize - 1,
      autoClose: true
    });
    stream.on('error', () => {
      if (!res.writableEnded) {
        try { res.destroy(); } catch {}
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(res);
  } finally {
    if (fh && !handedOff) {
      try { await fh.close(); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// F2.4 — Strict 0-VRAM ffmpeg / ffprobe resolution, args & Game-Guard
// ---------------------------------------------------------------------------
export function unwrapWindowsCmdShim(shimPath, {
  platform = process.platform,
  env = process.env,
  readFileFn = readFileSync,
  existsFn = existsSync,
  statFn = statSync
} = {}) {
  if (typeof shimPath !== 'string' || !shimPath.trim()) return null;
  const resolvedShim = resolve(shimPath.trim());
  if (!existsFn(resolvedShim)) return null;
  let lst;
  try {
    lst = lstatSync(resolvedShim);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 64 * 1024) return null;
  } catch {
    return null;
  }
  let text;
  try {
    text = String(readFileFn(resolvedShim, 'utf8') ?? '');
  } catch {
    return null;
  }
  const matches = [];
  for (const m of text.matchAll(/"([^"\r\n]+\.exe)"/gi)) {
    matches.push(m[1]);
  }
  for (const m of text.matchAll(/(?:^|[\s=])([A-Za-z]:[\\/][^\r\n"\s]+\.exe)\b/gim)) {
    matches.push(m[1]);
  }
  for (const rawCandidate of matches) {
    const expanded = expandEnvVars(rawCandidate.trim(), env);
    if (!expanded || isUnsafeWindowsBatchShim(expanded, platform)) continue;
    if (isPrivatePath(expanded, { checkFilesystem: false })) continue;
    try {
      if (existsFn(expanded) && statFn(expanded).isFile()) {
        return resolve(expanded);
      }
    } catch {}
  }
  return null;
}

export function resolveSafeMediaBinary(toolName, {
  env = process.env,
  platform = process.platform,
  shimDirs = DEFAULT_SHIM_DIRS,
  resolveToolPathFn = resolveToolPath,
  existsFn = existsSync,
  statFn = statSync,
  readFileFn = readFileSync
} = {}) {
  if (toolName !== 'ffmpeg' && toolName !== 'ffprobe') return null;

  const envKey = toolName === 'ffmpeg' ? 'MY_AI_TEAM_FFMPEG' : 'MY_AI_TEAM_FFPROBE';
  if (env && Object.prototype.hasOwnProperty.call(env, envKey)) {
    const raw = String(env[envKey] ?? '');
    if (raw.length > 0) {
      const trimmed = expandEnvVars(raw.trim(), env);
      if (!trimmed) return null;
      if (isUnsafeWindowsBatchShim(trimmed, platform)) {
        const unwrapped = unwrapWindowsCmdShim(trimmed, { platform, env, readFileFn, existsFn, statFn });
        return unwrapped && !isUnsafeWindowsBatchShim(unwrapped, platform) ? unwrapped : null;
      }
      try {
        if (existsFn(trimmed) && statFn(trimmed).isFile()) {
          return resolve(trimmed);
        }
      } catch {}
      return null;
    }
  }

  let fromPaths = null;
  try {
    fromPaths = resolveToolPathFn(toolName);
  } catch {
    fromPaths = null;
  }
  if (fromPaths) {
    if (isUnsafeWindowsBatchShim(fromPaths, platform)) {
      const unwrapped = unwrapWindowsCmdShim(fromPaths, { platform, env, readFileFn, existsFn, statFn });
      if (unwrapped && !isUnsafeWindowsBatchShim(unwrapped, platform)) {
        return unwrapped;
      }
    } else {
      try {
        if (existsFn(fromPaths) && statFn(fromPaths).isFile()) {
          return resolve(fromPaths);
        }
      } catch {}
    }
  }

  for (const dir of shimDirs || []) {
    if (!dir) continue;
    const exeName = platform === 'win32' ? `${toolName}.exe` : toolName;
    const exeCandidate = join(dir, exeName);
    try {
      if (existsFn(exeCandidate) && statFn(exeCandidate).isFile() && !isUnsafeWindowsBatchShim(exeCandidate, platform)) {
        return resolve(exeCandidate);
      }
    } catch {}
    if (platform === 'win32') {
      for (const ext of ['.cmd', '.bat']) {
        const shimCandidate = join(dir, `${toolName}${ext}`);
        const unwrapped = unwrapWindowsCmdShim(shimCandidate, { platform, env, readFileFn, existsFn, statFn });
        if (unwrapped && !isUnsafeWindowsBatchShim(unwrapped, platform)) {
          return unwrapped;
        }
      }
    }
  }

  return null;
}

export function buildZeroVramEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    CUDA_VISIBLE_DEVICES: '',
    HIP_VISIBLE_DEVICES: '',
    ROCR_VISIBLE_DEVICES: '',
    VK_ICD_FILENAMES: '',
    LIBVA_DRIVER_NAME: ''
  };
}

// Note: ffprobe 9.0.2 rejects `-hwaccel none` (exits 1: Option not found),
// so `-hwaccel none` is passed to ffmpeg while ffprobe uses `-threads 2` + strict whitelists + zero-VRAM env.
export function buildFfprobeArgs(inputRef, { usePipe = false } = {}) {
  const protocolWhitelist = usePipe ? MEDIA_PROTOCOL_WHITELIST_PIPE : MEDIA_PROTOCOL_WHITELIST_FILE;
  return [
    '-v', 'error',
    '-threads', '2',
    '-format_whitelist', MEDIA_PROBE_FORMAT_WHITELIST,
    '-protocol_whitelist', protocolWhitelist,
    '-show_format',
    '-show_streams',
    '-of', 'json',
    usePipe ? 'pipe:0' : String(inputRef)
  ];
}

export function buildFfmpegPosterArgs(inputRef, outputRef, { seekSec = 0.2, usePipe = false } = {}) {
  const protocolWhitelist = usePipe ? MEDIA_PROTOCOL_WHITELIST_PIPE : MEDIA_PROTOCOL_WHITELIST_FILE;
  const safeSeek = Number.isFinite(Number(seekSec)) && Number(seekSec) >= 0 ? String(Number(seekSec)) : '0.2';
  return [
    '-y',
    '-v', 'error',
    '-hwaccel', 'none',
    '-threads', '2',
    '-format_whitelist', MEDIA_FORMAT_WHITELIST,
    '-protocol_whitelist', protocolWhitelist,
    '-ss', safeSeek,
    '-i', usePipe ? 'pipe:0' : String(inputRef),
    '-frames:v', '1',
    '-vf', "scale='min(640,iw)':-2:force_original_aspect_ratio=decrease",
    ...(usePipe ? ['-f', 'image2', '-c:v', 'mjpeg'] : []),
    '-q:v', '4',
    usePipe ? 'pipe:1' : String(outputRef)
  ];
}

export async function runZeroVramMediaTool({
  toolName,
  executable,
  args = [],
  timeoutMs = DEFAULT_MEDIA_TOOL_TIMEOUT_MS,
  signal,
  wowProbeFn,
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  spawnFn = spawn,
  stdinBuffer = null,
  killProcessTreeFn = killProcessTree,
  gameGuardIntervalMs = 200
}) {
  if (!executable || isUnsafeWindowsBatchShim(executable, platform)) {
    throw makeHttpError(500, `${toolName} binary missing or unsafe batch shim rejected (CVE-2024-27980)`, 'UNSAFE_MEDIA_BINARY');
  }
  const joinedArgs = args.map(a => String(a ?? '')).join(' ');
  if (FORBIDDEN_GPU_FLAG_RE.test(joinedArgs)) {
    throw makeHttpError(500, `${toolName} arguments contain forbidden GPU acceleration flag`, 'FORBIDDEN_GPU_FLAG');
  }
  validateWindowsArgv(executable, args, toolName);

  const preCheck = await probeWowRunningOnce(wowProbeFn ? { probeFn: wowProbeFn } : undefined);
  if (preCheck.running || preCheck.unknown) {
    return {
      ok: false,
      deferredGameActive: true,
      matched: preCheck.matched,
      unknown: preCheck.unknown,
      stdout: '',
      stderr: ''
    };
  }

  const guard = createGameGuardMonitor({
    intervalMs: gameGuardIntervalMs,
    ...(wowProbeFn ? { probeFn: wowProbeFn } : {})
  });
  await guard.start();
  if (guard.isBlocked() || guard.getAbortSignal().aborted || signal?.aborted) {
    guard.stop();
    return {
      ok: false,
      deferredGameActive: guard.isBlocked(),
      aborted: Boolean(signal?.aborted),
      stdout: '',
      stderr: ''
    };
  }

  const childEnv = buildZeroVramEnv(env);
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.floor(Number(timeoutMs))
    : DEFAULT_MEDIA_TOOL_TIMEOUT_MS;

  try {
    return await new Promise(resolveRun => {
      let settled = false;
      let timedOut = false;
      let gameAborted = false;
      let callerAborted = false;
      let timer = null;
      let child = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        guard.getAbortSignal().removeEventListener('abort', onGuardAbort);
        signal?.removeEventListener?.('abort', onCallerAbort);
        resolveRun(result);
      };

      const killChild = () => {
        if (!child) return;
        if (child.pid) {
          try {
            killProcessTreeFn(child.pid, { child });
          } catch {
            try { child.kill?.('SIGKILL'); } catch {}
          }
        } else {
          try { child.kill?.('SIGKILL'); } catch {}
        }
      };

      const onGuardAbort = () => {
        gameAborted = true;
        killChild();
      };
      const onCallerAbort = () => {
        callerAborted = true;
        killChild();
      };

      guard.getAbortSignal().addEventListener('abort', onGuardAbort, { once: true });
      signal?.addEventListener?.('abort', onCallerAbort, { once: true });

      if (Buffer.isBuffer(stdinBuffer)) {
        child = spawnFn(executable, args, {
          windowsHide: true,
          shell: false,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe']
        });
        const outChunks = [];
        const errChunks = [];
        child.stdout?.on('data', chunk => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        child.stderr?.on('data', chunk => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        child.on('error', err => {
          finish({
            ok: false,
            deferredGameActive: gameAborted,
            aborted: callerAborted,
            timedOut,
            code: 1,
            stdout: Buffer.concat(outChunks),
            stderr: String(err?.message || err)
          });
        });
        child.on('close', code => {
          finish({
            ok: code === 0 && !gameAborted && !timedOut && !callerAborted,
            deferredGameActive: gameAborted,
            aborted: callerAborted,
            timedOut,
            code: Number.isInteger(code) ? code : 1,
            stdout: Buffer.concat(outChunks),
            stderr: Buffer.concat(errChunks).toString('utf8')
          });
        });
        try {
          child.stdin?.end(stdinBuffer);
        } catch {}
      } else {
        child = execFileFn(
          executable,
          args,
          {
            windowsHide: true,
            shell: false,
            env: childEnv,
            timeout: 0,
            maxBuffer: 4 * 1024 * 1024,
            encoding: 'utf8'
          },
          (err, stdout, stderr) => {
            finish({
              ok: !err && !gameAborted && !timedOut && !callerAborted,
              deferredGameActive: gameAborted,
              aborted: callerAborted,
              timedOut,
              code: err ? (Number.isInteger(err.code) ? err.code : 1) : 0,
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? (err?.message ?? ''))
            });
          }
        );
      }

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChild();
        finish({
          ok: false,
          deferredGameActive: gameAborted,
          aborted: callerAborted,
          timedOut: true,
          code: 1,
          stdout: '',
          stderr: `${toolName} timed out after ${effectiveTimeoutMs}ms`
        });
      }, effectiveTimeoutMs);
      timer.unref?.();
    });
  } finally {
    guard.stop();
  }
}

export async function probeAndExtractMediaMeta({
  filePath,
  posterOutPath,
  kind,
  mediaRunner = null,
  wowProbeFn,
  env = process.env,
  platform = process.platform,
  timeoutMs = DEFAULT_MEDIA_TOOL_TIMEOUT_MS,
  signal
}) {
  if (kind !== 'video' && kind !== 'audio') {
    return {
      durationSec: null,
      width: null,
      height: null,
      posterName: null,
      posterStatus: 'none',
      deferredGameActive: false
    };
  }

  const preCheck = await probeWowRunningOnce(wowProbeFn ? { probeFn: wowProbeFn } : undefined);
  if (preCheck.running || preCheck.unknown) {
    return {
      durationSec: null,
      width: null,
      height: null,
      posterName: null,
      posterStatus: 'deferred_game_active',
      deferredGameActive: true
    };
  }

  let durationSec = null;
  let width = null;
  let height = null;
  let posterName = null;
  let posterStatus = 'none';

  if (typeof mediaRunner === 'function') {
    const res = await mediaRunner({ filePath, posterOutPath, kind, wowProbeFn, signal });
    if (res?.deferredGameActive) {
      if (posterOutPath && existsSync(posterOutPath)) {
        try { unlinkSync(posterOutPath); } catch {}
      }
      return {
        durationSec: null,
        width: null,
        height: null,
        posterName: null,
        posterStatus: 'deferred_game_active',
        deferredGameActive: true
      };
    }
    if (Number.isFinite(Number(res?.durationSec))) durationSec = Math.round(Number(res.durationSec) * 100) / 100;
    if (Number.isInteger(Number(res?.width))) width = Number(res.width);
    if (Number.isInteger(Number(res?.height))) height = Number(res.height);
    if (res?.posterCreated && posterOutPath && existsSync(posterOutPath)) {
      posterName = basename(posterOutPath);
      posterStatus = 'ready';
    } else if (kind === 'video') {
      posterStatus = res?.posterStatus || 'failed';
    }
    return { durationSec, width, height, posterName, posterStatus, deferredGameActive: false };
  }

  const ffprobeBin = resolveSafeMediaBinary('ffprobe', { env, platform });
  if (ffprobeBin) {
    const probeRes = await runZeroVramMediaTool({
      toolName: 'ffprobe',
      executable: ffprobeBin,
      args: buildFfprobeArgs(filePath, { usePipe: false }),
      timeoutMs,
      signal,
      wowProbeFn,
      env,
      platform
    });
    if (probeRes.deferredGameActive) {
      return {
        durationSec: null,
        width: null,
        height: null,
        posterName: null,
        posterStatus: 'deferred_game_active',
        deferredGameActive: true
      };
    }
    if (probeRes.ok && probeRes.stdout) {
      try {
        const parsed = JSON.parse(String(probeRes.stdout));
        const dur = Number(parsed?.format?.duration);
        if (Number.isFinite(dur) && dur >= 0) {
          durationSec = Math.round(dur * 100) / 100;
        }
        const vStream = Array.isArray(parsed?.streams)
          ? parsed.streams.find(s => s?.codec_type === 'video')
          : null;
        if (vStream) {
          if (Number.isInteger(Number(vStream.width))) width = Number(vStream.width);
          if (Number.isInteger(Number(vStream.height))) height = Number(vStream.height);
        }
      } catch {}
    }
  }

  if (kind === 'video' && posterOutPath) {
    const ffmpegBin = resolveSafeMediaBinary('ffmpeg', { env, platform });
    if (!ffmpegBin) {
      posterStatus = 'deferred';
    } else {
      const seekSec = durationSec !== null && durationSec < 0.5 ? 0 : 0.2;
      let posterRes = await runZeroVramMediaTool({
        toolName: 'ffmpeg',
        executable: ffmpegBin,
        args: buildFfmpegPosterArgs(filePath, posterOutPath, { seekSec, usePipe: false }),
        timeoutMs,
        signal,
        wowProbeFn,
        env,
        platform
      });
      if (posterRes.deferredGameActive) {
        try { if (existsSync(posterOutPath)) unlinkSync(posterOutPath); } catch {}
        return {
          durationSec,
          width,
          height,
          posterName: null,
          posterStatus: 'deferred_game_active',
          deferredGameActive: true
        };
      }
      let hasPoster = existsSync(posterOutPath) && statSync(posterOutPath).size > 0;
      if (!hasPoster && seekSec > 0) {
        posterRes = await runZeroVramMediaTool({
          toolName: 'ffmpeg',
          executable: ffmpegBin,
          args: buildFfmpegPosterArgs(filePath, posterOutPath, { seekSec: 0, usePipe: false }),
          timeoutMs,
          signal,
          wowProbeFn,
          env,
          platform
        });
        if (posterRes.deferredGameActive) {
          try { if (existsSync(posterOutPath)) unlinkSync(posterOutPath); } catch {}
          return {
            durationSec,
            width,
            height,
            posterName: null,
            posterStatus: 'deferred_game_active',
            deferredGameActive: true
          };
        }
        hasPoster = existsSync(posterOutPath) && statSync(posterOutPath).size > 0;
      }
      if (posterRes.ok && hasPoster) {
        posterName = basename(posterOutPath);
        posterStatus = 'ready';
      } else {
        try { if (existsSync(posterOutPath)) unlinkSync(posterOutPath); } catch {}
        posterStatus = 'failed';
      }
    }
  }

  return { durationSec, width, height, posterName, posterStatus, deferredGameActive: false };
}

// ---------------------------------------------------------------------------
// F2.3 — Stable-size file wait & dropbox watcher
// ---------------------------------------------------------------------------
export async function waitForStableFileSize(filePath, {
  statFn = statSync,
  lstatFn = lstatSync,
  sleepFn = defaultSleep,
  nowFn = Date.now,
  pollMs = 400,
  stableChecks = 2,
  maxWaitMs = 15_000,
  signal
} = {}) {
  const requiredChecks = Math.max(2, Number(stableChecks) || 2);
  const startMs = nowFn();
  let prevSize = -1;
  let prevMtimeMs = -1;
  let consecutive = 0;

  while (true) {
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    let lst;
    try {
      lst = lstatFn(filePath);
    } catch {
      return { ok: false, reason: 'missing' };
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, reason: 'invalid_type' };
    }
    if (lst.nlink !== undefined && lst.nlink !== 1) {
      return { ok: false, reason: 'hardlink_forbidden' };
    }
    let st;
    try {
      st = statFn(filePath);
    } catch {
      return { ok: false, reason: 'missing' };
    }
    if (!st.isFile()) {
      return { ok: false, reason: 'invalid_type' };
    }
    if (st.size > 0 && st.size === prevSize && st.mtimeMs === prevMtimeMs) {
      consecutive += 1;
    } else if (st.size > 0) {
      prevSize = st.size;
      prevMtimeMs = st.mtimeMs;
      consecutive = 1;
    } else {
      prevSize = 0;
      prevMtimeMs = st.mtimeMs;
      consecutive = 0;
    }

    if (consecutive >= requiredChecks) {
      return { ok: true, size: st.size, mtimeMs: st.mtimeMs };
    }
    if (nowFn() - startMs >= maxWaitMs) {
      return { ok: false, reason: 'timeout', lastSize: st.size };
    }
    await sleepFn(pollMs);
  }
}

const TEMP_DROPBOX_FILE_RE = /^(?:\.|~)|(?:\.(?:tmp|temp|part|crdownload|partial|download))$/i;

export function createDropboxWatcher({
  dropboxDir,
  onStableFile,
  pollMs = 2000,
  stablePollMs = 300,
  stableChecks = 2,
  maxWaitMs = 10_000,
  useFsWatch = true,
  keepAlive = false,
  onError = null
} = {}) {
  let stopped = false;
  let pollTimer = null;
  let debounceTimer = null;
  let fsWatcher = null;
  let scanPromise = null;
  const controller = new AbortController();
  const processedKeys = new Set();
  const inFlight = new Set();

  const shouldIgnoreName = (name) => {
    if (!name || TEMP_DROPBOX_FILE_RE.test(name)) return true;
    if (DANGEROUS_ARTIFACT_EXT_RE.test(name)) return true;
    const ext = extname(name).toLowerCase();
    if (!/^\.[a-z0-9]{1,12}$/i.test(ext)) return true;
    if (isPrivatePath(name, { checkFilesystem: false })) return true;
    return false;
  };

  async function processCandidate(fullPath, entryName) {
    if (stopped || inFlight.has(fullPath)) return;
    inFlight.add(fullPath);
    try {
      const stable = await waitForStableFileSize(fullPath, {
        pollMs: stablePollMs,
        stableChecks,
        maxWaitMs,
        signal: controller.signal
      });
      if (!stable.ok || stopped) return;
      const key = `${entryName}:${stable.size}:${stable.mtimeMs}`;
      if (processedKeys.has(key)) return;
      if (typeof onStableFile === 'function') {
        await onStableFile(fullPath, { entryName, size: stable.size, mtimeMs: stable.mtimeMs });
      }
      processedKeys.add(key);
      if (processedKeys.size > 2000) {
        const oldest = processedKeys.values().next().value;
        if (oldest !== undefined) processedKeys.delete(oldest);
      }
    } catch (err) {
      onError?.(err, fullPath);
    } finally {
      inFlight.delete(fullPath);
    }
  }

  async function scanOnce() {
    if (stopped) return [];
    if (scanPromise) return scanPromise;
    scanPromise = (async () => {
      if (!dropboxDir || !existsSync(dropboxDir)) return [];
      let rootLst;
      try {
        rootLst = lstatSync(dropboxDir);
      } catch {
        return [];
      }
      if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return [];
      let dropboxReal;
      try {
        dropboxReal = realpathSync.native(dropboxDir);
      } catch {
        return [];
      }
      if (isPrivatePath(dropboxReal, { checkFilesystem: true })) return [];

      let entries = [];
      try {
        entries = readdirSync(dropboxReal, { withFileTypes: true });
      } catch {
        return [];
      }

      const candidates = [];
      for (const ent of entries) {
        if (stopped) break;
        if (ent.isSymbolicLink() || !ent.isFile()) continue;
        if (shouldIgnoreName(ent.name)) continue;
        const fullPath = join(dropboxReal, ent.name);
        let lst;
        try {
          lst = lstatSync(fullPath);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1 || lst.size <= 0) continue;
        const key = `${ent.name}:${lst.size}:${lst.mtimeMs}`;
        if (processedKeys.has(key) || inFlight.has(fullPath)) continue;
        candidates.push({ fullPath, entryName: ent.name });
      }

      for (const c of candidates) {
        if (stopped) break;
        await processCandidate(c.fullPath, c.entryName);
      }
      return candidates.map(c => c.entryName);
    })().finally(() => {
      scanPromise = null;
    });
    return scanPromise;
  }

  function start() {
    if (stopped) return;
    if (!pollTimer) {
      const interval = Math.max(50, Number(pollMs) || 2000);
      pollTimer = setInterval(() => {
        void scanOnce();
      }, interval);
      if (!keepAlive) pollTimer.unref?.();
    }
    if (useFsWatch && !fsWatcher && dropboxDir && existsSync(dropboxDir)) {
      try {
        const rootLst = lstatSync(dropboxDir);
        if (!rootLst.isSymbolicLink() && rootLst.isDirectory()) {
          fsWatcher = watch(dropboxDir, () => {
            if (stopped || debounceTimer) return;
            debounceTimer = setTimeout(() => {
              debounceTimer = null;
              void scanOnce();
            }, Math.min(250, Math.max(25, Number(stablePollMs) || 250)));
            if (!keepAlive) debounceTimer.unref?.();
          });
          if (!keepAlive) fsWatcher.unref?.();
          fsWatcher.on?.('error', () => {});
        }
      } catch {}
    }
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    controller.abort();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (fsWatcher) {
      try { fsWatcher.close(); } catch {}
      fsWatcher = null;
    }
    if (scanPromise) {
      try { await scanPromise; } catch {}
    }
  }

  return {
    start,
    stop,
    scanOnce
  };
}

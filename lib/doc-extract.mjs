// Safe 0-VRAM CPU-only document/PDF/code/log validation, extraction, and containment helpers.
// Zero GPU usage, strict extension whitelist, NUL/magic validation, secret & private-path scrubbing.
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { killProcessTree } from './cli-runner.mjs';
import {
  extractDrivePathSpans,
  extractSlashPathSpans,
  extractUncPathSpans,
  extractUrlSpans,
  isPrivatePath,
  scrubSecrets,
  splitTrailingDelimiters
} from './private-path.mjs';

export const MAX_DOC_BYTES = 5 * 1024 * 1024;
export const MAX_DOC_CHARS = 12_000;
export const MAX_DOCS_PER_BATCH = 3;
export const MAX_DOC_BATCH_BYTES = 15 * 1024 * 1024;
export const DEFAULT_PDF_TIMEOUT_MS = 10_000;
export const DEFAULT_PYMUPDF_PYTHON = '';

export const ALLOWED_DOC_EXTS = Object.freeze(
  new Set(['.txt', '.md', '.lua', '.json', '.log', '.csv', '.pdf'])
);

export const DANGEROUS_DOC_EXT_RE =
  /\.(?:svg|html?|xhtml|js|mjs|cjs|exe|bat|cmd|ps1|sh|vbs|msi|dll|com|scr|pif|hta|jar|php|py|rb)$/i;

export const DOC_ID_RE = /^[a-f0-9-]{8,64}\.(?:txt|md|lua|json|log|csv|pdf)$/i;

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const PYMUPDF_EXTRACT_SCRIPT = [
  'import sys',
  'try:',
  '    import pymupdf as fitz',
  'except ImportError:',
  '    import fitz',
  'path = sys.argv[1]',
  'limit = int(sys.argv[2])',
  'parts = []',
  'total = 0',
  'with fitz.open(path) as doc:',
  '    for idx, page in enumerate(doc):',
  '        txt = (page.get_text("text") or "").strip()',
  '        if txt:',
  '            chunk = f"--- Page {idx + 1} ---\\n{txt}"',
  '            parts.append(chunk)',
  '            total += len(chunk)',
  '            if total >= limit + 1024:',
  '                break',
  'sys.stdout.write("\\n\\n".join(parts))'
].join('\n');

function makeHttpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function sliceWellFormed(str, maxChars) {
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

export function sanitizeDocDisplayName(rawName, ext = '.txt') {
  const normExt = String(ext || '.txt').startsWith('.') ? String(ext).toLowerCase() : `.${String(ext).toLowerCase()}`;
  const cleaned = String(rawName ?? '')
    .replace(/^.*[\\/]/, '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '')
    .trim();
  const base = sliceWellFormed(cleaned, 120);
  if (!base) return `document${normExt}`;
  return base.toLowerCase().endsWith(normExt) ? base : `${base}${normExt}`;
}

export function scrubPrivatePathsInDocText(text) {
  let out = String(text ?? '');
  if (!out) return '';
  const replaceSpans = (str, extractor) => {
    const spans = extractor(str);
    if (!spans.length) return str;
    const chunks = [];
    let cursor = 0;
    for (const sp of spans) {
      if (sp.start < cursor) continue;
      const { token, trail } = splitTrailingDelimiters(sp.text);
      if (token && isPrivatePath(token, { checkFilesystem: false })) {
        chunks.push(str.slice(cursor, sp.start), '[PRIVATE]', trail);
        cursor = sp.end;
      }
    }
    if (chunks.length === 0) return str;
    chunks.push(str.slice(cursor));
    return chunks.join('');
  };

  out = replaceSpans(out, s => extractUrlSpans(s, { protocols: ['file'] }));
  out = replaceSpans(out, extractDrivePathSpans);
  out = replaceSpans(out, extractUncPathSpans);
  out = replaceSpans(out, extractSlashPathSpans);
  return out;
}

export function cleanExtractedDocText(rawText, maxChars = MAX_DOC_CHARS) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : MAX_DOC_CHARS;
  const normalized = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

  // Scrub secrets & private paths BEFORE truncating so boundary-spanning secrets never leak.
  const scrubbed = scrubPrivatePathsInDocText(scrubSecrets(normalized));
  const trimmed = scrubbed.trim();
  const wellFormed = typeof trimmed.toWellFormed === 'function' ? trimmed.toWellFormed() : trimmed;

  if (wellFormed.length <= limit) {
    return { text: wellFormed, truncated: false };
  }
  const suffix = '\n…（文档内容已截断）';
  const bodyLimit = Math.max(0, limit - suffix.length);
  const clipped = sliceWellFormed(wellFormed, bodyLimit) + (bodyLimit > 0 ? suffix : '');
  return { text: clipped, truncated: true };
}

export function buildDocPreview(text, maxChars = 160) {
  const singleLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.length <= maxChars) return singleLine;
  return `${sliceWellFormed(singleLine, Math.max(1, maxChars - 1))}…`;
}

export function validateDocFilenameAndExt(filename, explicitExt = '') {
  const rawName = String(filename ?? '').trim();
  if (rawName.includes('\0') || String(explicitExt ?? '').includes('\0')) {
    throw makeHttpError(400, '文档名包含非法空字符', 'INVALID_DOC_NAME');
  }
  const candidateName = rawName || (explicitExt ? `document.${String(explicitExt).replace(/^\./, '')}` : '');
  if (!candidateName) {
    throw makeHttpError(400, '缺少文档文件名或扩展名', 'MISSING_DOC_NAME');
  }
  const baseName = basename(candidateName.replaceAll('\\', '/'));
  if (DANGEROUS_DOC_EXT_RE.test(baseName) || DANGEROUS_DOC_EXT_RE.test(rawName)) {
    throw makeHttpError(400, '禁止上传危险扩展名文件', 'DANGEROUS_DOC_EXT');
  }
  const detectedExt = (explicitExt
    ? `.${String(explicitExt).trim().replace(/^\./, '').toLowerCase()}`
    : extname(baseName).toLowerCase());
  if (!ALLOWED_DOC_EXTS.has(detectedExt)) {
    throw makeHttpError(
      400,
      '仅支持 .txt、.md、.lua、.json、.log、.csv、.pdf 文档格式',
      'UNSUPPORTED_DOC_EXT'
    );
  }
  if (isPrivatePath(rawName, { checkFilesystem: false }) || isPrivatePath(baseName, { checkFilesystem: false })) {
    throw makeHttpError(400, '文档路径或文件名命中私密保护规则，已拒绝上传', 'PRIVATE_DOC_NAME');
  }
  return {
    ext: detectedExt,
    safeName: sanitizeDocDisplayName(baseName, detectedExt)
  };
}

export function hasBinaryGarbageInTextBuffer(buf) {
  if (!Buffer.isBuffer(buf)) return true;
  if (buf.includes(0x00)) return true;
  let badControl = 0;
  const sampleLen = Math.min(buf.length, 65536);
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if ((b < 0x09) || (b >= 0x0e && b <= 0x1f) || b === 0x7f) {
      badControl++;
    }
  }
  if (sampleLen >= 16 && badControl / sampleLen > 0.1) return true;
  return false;
}

export async function extractPdfWithPyMuPdf(buffer, {
  pythonBin = null,
  timeoutMs = DEFAULT_PDF_TIMEOUT_MS,
  maxChars = MAX_DOC_CHARS,
  execFileFn = execFile,
  killProcessTreeFn = killProcessTree
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5 || !buffer.subarray(0, 5).equals(PDF_MAGIC)) {
    throw makeHttpError(400, '无效的 PDF 文件头（缺少 %PDF- 标识）', 'INVALID_PDF_HEADER');
  }
  const pyExe = pythonBin || process.env.MY_AI_TEAM_PDF_PYTHON || DEFAULT_PYMUPDF_PYTHON;
  if (!pyExe || !existsSync(pyExe)) {
    throw makeHttpError(
      503,
      '当前环境未安装本地 CPU PDF 解析组件（PyMuPDF），请改传 .txt/.md 或在桌面端解析',
      'PDF_EXTRACTOR_UNAVAILABLE'
    );
  }

  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.floor(Number(timeoutMs))
    : DEFAULT_PDF_TIMEOUT_MS;
  const tmpDir = await mkdtemp(join(tmpdir(), 'my-ai-team-pdf-'));
  const tmpPdfPath = join(tmpDir, `${randomUUID()}.pdf`);
  try {
    await writeFile(tmpPdfPath, buffer, { flag: 'wx' });
    const stdout = await new Promise((resolveOut, rejectOut) => {
      let settled = false;
      let timedOut = false;
      let timer = null;

      const finish = (err, out = '') => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (err) rejectOut(err);
        else resolveOut(out);
      };

      const child = execFileFn(
        pyExe,
        ['-X', 'utf8', '-c', PYMUPDF_EXTRACT_SCRIPT, tmpPdfPath, String(maxChars)],
        {
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          encoding: 'utf8',
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            CUDA_VISIBLE_DEVICES: '',
            HIP_VISIBLE_DEVICES: ''
          }
        },
        (err, out, stderr) => {
          if (timedOut) {
            const timeoutErr = new Error('PDF extraction timed out');
            timeoutErr.code = 'ETIMEDOUT';
            timeoutErr.killed = true;
            finish(timeoutErr);
            return;
          }
          if (err) {
            if (stderr && !err.stderr) err.stderr = stderr;
            finish(err);
            return;
          }
          finish(null, out);
        }
      );

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        if (child?.pid) {
          try {
            killProcessTreeFn(child.pid, { child });
          } catch {
            try { child.kill('SIGKILL'); } catch {}
          }
        } else {
          try { child?.kill?.('SIGKILL'); } catch {}
        }
        try { child?.stdout?.destroy?.(); } catch {}
        try { child?.stderr?.destroy?.(); } catch {}
        const timeoutErr = new Error('PDF extraction timed out');
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.killed = true;
        finish(timeoutErr);
      }, effectiveTimeoutMs);
      timer.unref?.();
    });
    return String(stdout ?? '');
  } catch (err) {
    if (err?.code === 'ETIMEDOUT' || (err?.killed && err?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
      throw makeHttpError(504, 'PDF 文本提取超时（超过 10 秒）', 'PDF_EXTRACT_TIMEOUT');
    }
    const detail = String(err?.stderr ?? err?.message ?? '');
    if (/ModuleNotFoundError|No module named ['"](?:pymupdf|fitz)['"]/i.test(detail)) {
      throw makeHttpError(
        503,
        '当前环境缺少 PyMuPDF 依赖，无法解析 PDF（0-VRAM CPU 模式）',
        'PDF_EXTRACTOR_UNAVAILABLE'
      );
    }
    throw makeHttpError(400, 'PDF 解析失败（文件可能损坏、加密或无可提取文本）', 'PDF_EXTRACT_FAILED');
  } finally {
    try {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

export async function extractDocumentText({
  buffer,
  filename = '',
  ext = '',
  maxBytes = MAX_DOC_BYTES,
  maxChars = MAX_DOC_CHARS,
  pdfExtractor = null,
  pythonBin = null,
  pdfTimeoutMs = DEFAULT_PDF_TIMEOUT_MS,
  execFileFn = null,
  killProcessTreeFn = null
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw makeHttpError(400, '文档文件不能为空', 'EMPTY_DOC');
  }
  if (buffer.length > maxBytes) {
    throw makeHttpError(413, `单个文档不能超过 ${Math.floor(maxBytes / (1024 * 1024))} MB`, 'DOC_TOO_LARGE');
  }

  const { ext: normExt, safeName } = validateDocFilenameAndExt(filename, ext);
  let rawText = '';

  if (normExt === '.pdf') {
    if (buffer.length < 5 || !buffer.subarray(0, 5).equals(PDF_MAGIC)) {
      throw makeHttpError(400, '无效的 PDF 文件头（缺少 %PDF- 标识）', 'INVALID_PDF_HEADER');
    }
    if (typeof pdfExtractor === 'function') {
      const extracted = await pdfExtractor(buffer, { filename: safeName, maxChars });
      rawText = typeof extracted === 'string'
        ? extracted
        : (extracted && typeof extracted.text === 'string' ? extracted.text : '');
    } else {
      rawText = await extractPdfWithPyMuPdf(buffer, {
        pythonBin,
        timeoutMs: pdfTimeoutMs,
        maxChars,
        ...(typeof execFileFn === 'function' ? { execFileFn } : {}),
        ...(typeof killProcessTreeFn === 'function' ? { killProcessTreeFn } : {})
      });
    }
  } else {
    if (hasBinaryGarbageInTextBuffer(buffer)) {
      throw makeHttpError(400, '文本文档包含空字节或二进制乱码，已拒绝', 'BINARY_IN_TEXT');
    }
    try {
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      throw makeHttpError(400, '文档不是有效的 UTF-8 文本，已拒绝', 'INVALID_UTF8_TEXT');
    }
  }

  const { text, truncated } = cleanExtractedDocText(rawText, maxChars);
  const preview = buildDocPreview(text, 160);
  return {
    name: safeName,
    ext: normExt,
    size: buffer.length,
    text,
    charCount: text.length,
    truncated,
    preview
  };
}

function isWithinDir(targetPath, parentDir) {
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

export function saveValidatedDoc(uploadsDir, {
  buffer,
  ext,
  name,
  text,
  charCount,
  truncated = false,
  preview = '',
  roomId = null
}) {
  mkdirSync(uploadsDir, { recursive: true });
  const extNoDot = String(ext || '').replace(/^\./, '').toLowerCase();
  const id = `${randomUUID()}.${extNoDot}`;
  if (!DOC_ID_RE.test(id)) {
    throw makeHttpError(400, '非法文档扩展名', 'INVALID_DOC_ID');
  }
  const rawPath = join(uploadsDir, id);
  const txtPath = join(uploadsDir, `${id}.txt`);
  const metaPath = join(uploadsDir, `${id}.meta.json`);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const createdAt = new Date().toISOString();
  const meta = {
    id,
    kind: 'doc',
    name,
    ext: `.${extNoDot}`,
    size: buffer.length,
    charCount: Number.isFinite(Number(charCount)) ? Number(charCount) : String(text ?? '').length,
    truncated: Boolean(truncated),
    preview,
    sha256,
    roomId: roomId ?? null,
    createdAt
  };

  const written = [];
  try {
    writeFileSync(rawPath, buffer, { flag: 'wx' });
    written.push(rawPath);
    writeFileSync(txtPath, String(text ?? ''), { encoding: 'utf8', flag: 'wx' });
    written.push(txtPath);
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), { encoding: 'utf8', flag: 'wx' });
    written.push(metaPath);
  } catch (err) {
    for (const fp of written) {
      try { unlinkSync(fp); } catch {}
    }
    throw err;
  }

  return {
    id: meta.id,
    kind: 'doc',
    name: meta.name,
    ext: meta.ext,
    size: meta.size,
    charCount: meta.charCount,
    preview: meta.preview
  };
}

const DOC_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);

function sameDocSnapshot(a, b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
    typeof a.ino === 'bigint' && a.ino > 0n && a.ino === b.ino &&
    typeof a.size === 'bigint' && a.size === b.size &&
    typeof a.mtimeNs === 'bigint' && a.mtimeNs === b.mtimeNs;
}

// fileReal is the approved canonical path; the descriptor for opened is still pinned.
export function matchesValidatedDocFileIdentity(fileReal, before, opened, platform = process.platform) {
  if (!sameDocSnapshot(before, opened) ||
      typeof before.dev !== 'bigint' || before.dev < 0n ||
      typeof opened.dev !== 'bigint' || opened.dev < 0n) return false;
  if (platform !== 'win32' || before.dev !== 0n) return before.dev === opened.dev;
  if (opened.dev === 0n) return false;

  // A Windows path stat can omit the volume ID. Confirm it with a second handle.
  try {
    if (realpathSync.native(fileReal) !== fileReal) return false;
    const witness = openSync(fileReal, DOC_READ_FLAGS);
    try {
      const pinned = fstatSync(witness, { bigint: true });
      const current = lstatSync(fileReal, { bigint: true });
      return pinned.dev === opened.dev && sameDocSnapshot(pinned, opened) &&
        (current.dev === 0n || current.dev === opened.dev) && sameDocSnapshot(current, opened) &&
        realpathSync.native(fileReal) === fileReal;
    } finally {
      closeSync(witness);
    }
  } catch {
    return false;
  }
}

function loadContainedDocFile(uploadsReal, fullPath, maxBytes, { readText = false, optional = false } = {}) {
  if (isPrivatePath(fullPath, { checkFilesystem: false })) {
    throw makeHttpError(400, '文档路径命中私密保护规则', 'PRIVATE_DOC_PATH');
  }
  let lst;
  try {
    lst = lstatSync(fullPath, { bigint: true });
  } catch (err) {
    if (optional && err.code === 'ENOENT') return null;
    throw makeHttpError(400, '文档附件不存在或已失效', 'DOC_NOT_FOUND');
  }
  if (lst.isSymbolicLink()) {
    throw makeHttpError(400, '禁止使用符号链接文档附件', 'DOC_SYMLINK_FORBIDDEN');
  }
  let realTarget;
  try {
    realTarget = realpathSync.native(fullPath);
  } catch {
    throw makeHttpError(400, '文档附件不存在或已失效', 'DOC_NOT_FOUND');
  }
  if (!isWithinDir(realTarget, uploadsReal)) {
    throw makeHttpError(400, '文档路径越界：必须位于 uploads 目录内', 'DOC_PATH_ESCAPE');
  }
  if (isPrivatePath(realTarget, { checkFilesystem: false })) {
    throw makeHttpError(400, '文档真实路径命中私密保护规则', 'PRIVATE_DOC_PATH');
  }
  if (!lst.isFile() || lst.nlink !== 1n || lst.size < 0n || lst.size > BigInt(maxBytes)) {
    throw makeHttpError(400, '文档附件大小或类型不合法', 'DOC_SIZE_INVALID');
  }
  try {
    const fd = openSync(realTarget, DOC_READ_FLAGS);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!matchesValidatedDocFileIdentity(realTarget, lst, opened)) throw new Error('Document changed');
      const size = Number(opened.size);
      if (!readText) return { size };
      const bytes = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        const count = readSync(fd, bytes, offset, size - offset, offset);
        if (!count) throw new Error('Short document read');
        offset += count;
      }
      const after = fstatSync(fd, { bigint: true });
      if (after.dev !== opened.dev || !sameDocSnapshot(opened, after)) throw new Error('Document changed');
      return { size, text: bytes.toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw makeHttpError(400, '文档附件不存在或已失效', 'DOC_NOT_FOUND');
  }
}

export function resolveValidatedDocAttachment(uploadsDir, rawItem) {
  if (!uploadsDir || !existsSync(uploadsDir)) {
    throw makeHttpError(400, '文档上传目录不存在', 'UPLOADS_DIR_MISSING');
  }
  const id = typeof rawItem === 'string'
    ? rawItem.trim()
    : (typeof rawItem?.id === 'string' ? rawItem.id.trim() : '');
  if (!id || !DOC_ID_RE.test(id)) {
    throw makeHttpError(400, '无效的文档附件 ID', 'INVALID_DOC_ID');
  }
  let uploadsReal;
  try {
    const dir = realpathSync.native(resolve(uploadsDir));
    if (statSync(dir).isDirectory()) uploadsReal = dir;
  } catch {}
  if (!uploadsReal) {
    throw makeHttpError(400, '文档上传目录无效', 'UPLOADS_DIR_INVALID');
  }

  const rawPath = join(uploadsReal, id);
  const txtPath = join(uploadsReal, `${id}.txt`);
  const metaPath = join(uploadsReal, `${id}.meta.json`);

  const rawInfo = loadContainedDocFile(uploadsReal, rawPath, MAX_DOC_BYTES);
  if (rawInfo.size <= 0) {
    throw makeHttpError(400, '文档附件为空', 'EMPTY_DOC');
  }
  const { text: rawExtracted } = loadContainedDocFile(uploadsReal, txtPath, MAX_DOC_CHARS * 4 + 4096, { readText: true });
  const metaInfo = loadContainedDocFile(uploadsReal, metaPath, 64 * 1024, { readText: true, optional: true });
  let storedMeta = null;
  if (metaInfo) {
    try {
      storedMeta = JSON.parse(metaInfo.text);
    } catch {}
  }
  const { text } = cleanExtractedDocText(rawExtracted, MAX_DOC_CHARS);
  const ext = extname(id).toLowerCase();
  const safeName = sanitizeDocDisplayName(
    storedMeta?.name || (typeof rawItem?.name === 'string' ? rawItem.name : id),
    ext
  );
  const preview = buildDocPreview(storedMeta?.preview || text, 160);

  return {
    id,
    kind: 'doc',
    name: safeName,
    ext,
    size: Number.isFinite(Number(storedMeta?.size)) ? Number(storedMeta.size) : rawInfo.size,
    charCount: text.length,
    preview,
    text,
    roomId: typeof storedMeta?.roomId === 'string' && storedMeta.roomId ? storedMeta.roomId : null
  };
}

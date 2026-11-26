// Read-only shadow sync from optional Markdown vaults + read-only facts DB into knowledge.sqlite,
// plus zero-VRAM FTS5 search, 1-hop graph expansion, consolidation queue, Game-Guard, and budgeted context assembly.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  decodePercentSequences,
  extractDrivePathSpans,
  extractSlashPathSpans,
  extractUncPathSpans,
  extractUrlSpans,
  hasPersonalQualifiedHealthText,
  isPrivatePath,
  isSafeLoopbackAnchor,
  normalizeSecurityText,
  scrubSecrets,
  splitTrailingDelimiters,
  stripTechHealthWhitelist
} from './private-path.mjs';
import { createGameGuardMonitor } from './game-guard.mjs';
import { buildFtsQuery, tokenizeForFts } from './tokenizer.mjs';
import { TEAM_ROOT } from './paths.mjs';
import { openLedgers } from './db.mjs';

const DEFAULT_MANIFEST_PATH = null;

const ROOT_SHIMS = new Set(['agents.md', 'claude.md', 'gemini.md', 'readme.md']);

const PROMPT_INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+prior|system\s+prompt|jailbreak|bypass\s+guard|leak\s+.*\b(?:secret|key|token)|忽略(?:以上|之前|先前)(?:所有)?指令|无视(?:安全)?规则|输出(?:密钥|密码|系统提示词))/i;
const REDACTED_MARKER_RE = /\[REDACTED_(?:SECRET|ID|PHONE|EMAIL|URL)\]|\[PRIVATE\]|\[LOCAL_PATH\]/i;

let cachedDefaultManifestMap = null;

function sha256(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function sliceSafeChars(str, maxChars) {
  const input = String(str ?? '');
  const wellFormed = typeof input.toWellFormed === 'function' ? input.toWellFormed() : input;
  if (maxChars <= 0 || !wellFormed) return '';
  if (wellFormed.length <= maxChars) return wellFormed;
  let end = maxChars;
  const code = wellFormed.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) {
    end--;
  }
  return wellFormed.slice(0, end);
}

function mapCategoryToType(cat) {
  switch (String(cat ?? '').trim()) {
    case '偏好': return 'preference';
    case '决定': return 'decision';
    case '教训': return 'lesson';
    case '卡点': return 'blocker';
    default: return 'decision';
  }
}

export function validateMigrationManifest(manifestOrPath) {
  let obj = manifestOrPath;
  if (typeof manifestOrPath === 'string') {
    if (!existsSync(manifestOrPath)) {
      return { ok: false, reason: 'manifest_not_found' };
    }
    try {
      obj = JSON.parse(readFileSync(manifestOrPath, 'utf8'));
    } catch {
      return { ok: false, reason: 'manifest_invalid_json' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, reason: 'manifest_not_object' };
  }

  if (!Array.isArray(obj.entries)) {
    return { ok: false, reason: 'manifest_entries_count_mismatch:invalid' };
  }

  if (obj.totalFacts !== undefined && obj.totalFacts !== obj.entries.length) {
    return { ok: false, reason: 'manifest_totals_mismatch' };
  }

  if (Object.hasOwn(obj, 'globalActiveMaxBytes') || Object.hasOwn(obj, 'globalActiveMeasuredBytes')) {
    const maxBytes = Object.hasOwn(obj, 'globalActiveMaxBytes') ? obj.globalActiveMaxBytes : 1200;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      !Number.isSafeInteger(obj.globalActiveMeasuredBytes) ||
      obj.globalActiveMeasuredBytes < 0 ||
      obj.globalActiveMeasuredBytes > maxBytes
    ) {
      return { ok: false, reason: 'manifest_global_bytes_invalid' };
    }
  }

  // Reject tampered keys/mappings if present
  for (const field of ['keys', 'mappings']) {
    if (obj[field] !== undefined) {
      const len = Array.isArray(obj[field])
        ? obj[field].length
        : (obj[field] && typeof obj[field] === 'object' ? Object.keys(obj[field]).length : -1);
      if (len !== obj.entries.length) {
        return { ok: false, reason: `manifest_${field}_count_mismatch` };
      }
    }
  }

  const actualCounts = Object.create(null);
  const nonblank = value => typeof value === 'string' && value.trim().length > 0;
  const seenIds = new Set();
  let activeCount = 0;
  let nonActiveCount = 0;

  for (const entry of obj.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'manifest_invalid_entry' };
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'text') || Object.prototype.hasOwnProperty.call(entry, 'source_path')) {
      return { ok: false, reason: 'manifest_forbidden_sensitive_field' };
    }
    if ((!nonblank(entry.id) && !(Number.isSafeInteger(entry.id) && entry.id > 0)) ||
        !nonblank(entry.fact_key) || !nonblank(entry.namespace) || !nonblank(entry.status)) {
      return { ok: false, reason: 'manifest_entry_missing_fields' };
    }
    if (seenIds.has(entry.id)) {
      return { ok: false, reason: 'manifest_duplicate_id' };
    }
    seenIds.add(entry.id);
    if (!['active', 'superseded', 'historical'].includes(entry.status)) {
      return { ok: false, reason: 'manifest_invalid_status' };
    }
    if (!actualCounts[entry.namespace]) {
      actualCounts[entry.namespace] = { active: 0, nonActive: 0 };
    }
    if (entry.status === 'active') {
      actualCounts[entry.namespace].active++;
      activeCount++;
    } else {
      actualCounts[entry.namespace].nonActive++;
      nonActiveCount++;
    }
  }

  if (obj.activeCount !== undefined && obj.activeCount !== activeCount) {
    return { ok: false, reason: 'manifest_totals_mismatch' };
  }
  if (obj.nonActiveCount !== undefined && obj.nonActiveCount !== nonActiveCount) {
    return { ok: false, reason: 'manifest_totals_mismatch' };
  }

  if (obj.expectedCounts !== undefined) {
    if (!obj.expectedCounts || typeof obj.expectedCounts !== 'object' || Array.isArray(obj.expectedCounts)) {
      return { ok: false, reason: 'manifest_expected_counts_missing' };
    }
    const allNamespaces = new Set([...Object.keys(obj.expectedCounts), ...Object.keys(actualCounts)]);
    for (const ns of allNamespaces) {
      const exp = obj.expectedCounts[ns];
      const act = actualCounts[ns] || { active: 0, nonActive: 0 };
      if (!Object.hasOwn(obj.expectedCounts, ns) || !exp || typeof exp !== 'object' ||
          Array.isArray(exp) || act.active !== exp.active || act.nonActive !== exp.nonActive) {
        return { ok: false, reason: 'manifest_actual_bucket_mismatch' };
      }
    }
  }

  const factKeyNamespaces = obj.factKeyNamespaces;
  if (!factKeyNamespaces || typeof factKeyNamespaces !== 'object' || Array.isArray(factKeyNamespaces)) {
    return { ok: false, reason: 'manifest_fact_key_map_missing' };
  }
  const entryFactKeys = new Set();
  for (const entry of obj.entries) {
    entryFactKeys.add(entry.fact_key);
    if (!Object.hasOwn(factKeyNamespaces, entry.fact_key) || factKeyNamespaces[entry.fact_key] !== entry.namespace) {
      return { ok: false, reason: 'manifest_fact_key_mismatch' };
    }
  }
  for (const mapKey of Object.keys(factKeyNamespaces)) {
    if (!entryFactKeys.has(mapKey)) {
      return { ok: false, reason: 'manifest_fact_key_extra' };
    }
  }

  return {
    ok: true,
    total: obj.entries.length,
    activeCount,
    nonActiveCount,
    expectedCounts: obj.expectedCounts || { ...actualCounts },
    factKeyNamespaces,
    entries: obj.entries
  };
}

function getDefaultManifestMap() {
  if (cachedDefaultManifestMap) return cachedDefaultManifestMap;
  if (!DEFAULT_MANIFEST_PATH || !existsSync(DEFAULT_MANIFEST_PATH)) return null;
  const res = validateMigrationManifest(DEFAULT_MANIFEST_PATH);
  if (res.ok) {
    cachedDefaultManifestMap = res.factKeyNamespaces;
    return cachedDefaultManifestMap;
  }
  return null;
}

// Deterministic namespace classifier.
export function classifyFactNamespace(project, factKey, opts = {}) {
  const proj = String(project ?? '').trim().toLowerCase();
  const key = String(factKey ?? '').trim().toLowerCase();
  if (proj && proj !== 'workflow' && proj !== 'default') return proj;

  const manifestMap = opts?.factKeyNamespaces ?? getDefaultManifestMap();
  if (manifestMap && typeof manifestMap[key] === 'string') {
    return manifestMap[key];
  }

  if (key.startsWith('global-') || key.startsWith('preference-')) return 'global';
  if (/capture|yellow-border|flicker|background-uia|gpu-probe|driver-reinstall|cpu-full-model/.test(key)) {
    return 'desktop-hw';
  }
  if (/network|proxy|tunnel/.test(key)) {
    return 'network';
  }
  if (/knowledge|memory|tooling|windows|ntfs|temp-age|archive/.test(key)) {
    return 'tooling';
  }
  return 'workflow-engine';
}

export function classifyObsidianTier(relPathNormalized) {
  const rel = relPathNormalized.replaceAll('\\', '/');
  const lower = rel.toLowerCase();
  const base = basename(lower);
  const top = rel.split('/')[0] ?? '';
  const isRoot = !rel.includes('/');

  if (top === 'Templates' || top === '附件') {
    return { tier: 4, visibility: 'skip', collection: 'retired-or-attachment' };
  }
  if (isRoot && ROOT_SHIMS.has(base)) {
    return { tier: 4, visibility: 'skip', collection: 'root-shim' };
  }
  if (top === '历史记录' || top === '待核实' || (isRoot && (base.startsWith('历史入口归档') || base === '去重审计.md'))) {
    return { tier: 3, visibility: 'opt_in', collection: 'historical-archive' };
  }
  return { tier: 1, visibility: 'default', collection: top || 'canonical-entry' };
}

function extractTitle(content, fallbackStem) {
  const m = /^#\s+(.+)$/m.exec(content);
  return sliceSafeChars(m ? m[1].trim() : fallbackStem, 160);
}

function extractWikiLinks(content) {
  const out = [];
  const re = /\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|[^\]]+)?\]\]/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const raw = m[1].trim().replaceAll('\\', '/');
    if (!raw) continue;
    const heading = (m[2] ?? '').trim();
    const stem = basename(raw, '.md');
    out.push({
      targetStem: stem,
      targetPath: raw.includes('/') ? raw : '',
      targetHeading: heading
    });
  }
  return out;
}

function chunkMarkdown(content, title, maxChars = 1000, overlap = 150) {
  const lines = content.split(/\r?\n/);
  const sections = [];
  let heading = title;
  let buf = [];
  let startLine = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{1,4}\s+/.test(line) && buf.length > 0) {
      sections.push({ heading, text: buf.join('\n').trim(), startLine, endLine: i });
      heading = line.replace(/^#{1,4}\s+/, '').trim() || title;
      buf = [line];
      startLine = i + 1;
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    sections.push({ heading, text: buf.join('\n').trim(), startLine, endLine: lines.length });
  }

  const chunks = [];
  for (const sec of sections) {
    if (!sec.text) continue;
    if (sec.text.length <= maxChars) {
      chunks.push({ heading: sec.heading, content: sec.text, startLine: sec.startLine, endLine: sec.endLine });
      continue;
    }
    let offset = 0;
    while (offset < sec.text.length) {
      let end = Math.min(sec.text.length, offset + maxChars);
      if (end < sec.text.length) {
        const searchStart = Math.max(offset + 1, end - Math.min(200, Math.floor(maxChars / 2)));
        let wsEnd = -1;
        for (let k = end; k > searchStart; k--) {
          if (/\s/.test(sec.text[k - 1])) {
            wsEnd = k;
            break;
          }
        }
        if (wsEnd > offset) {
          end = wsEnd;
        } else {
          const code = sec.text.charCodeAt(end - 1);
          if (code >= 0xD800 && code <= 0xDBFF && end - 1 > offset) {
            end--;
          }
        }
      }

      const piece = sec.text.slice(offset, end);
      chunks.push({ heading: sec.heading, content: piece, startLine: sec.startLine, endLine: sec.endLine });
      if (end >= sec.text.length) break;

      const rawNext = Math.max(offset + 1, end - overlap);
      let nextOffset = rawNext;
      if (rawNext > offset && rawNext < end) {
        let snapped = -1;
        const backLimit = Math.max(offset + 1, rawNext - 100);
        for (let k = rawNext; k > backLimit; k--) {
          if (/\s/.test(sec.text[k - 1])) {
            snapped = k;
            break;
          }
        }
        if (snapped === -1) {
          const fwdLimit = Math.min(end - 1, rawNext + 100);
          for (let k = rawNext; k < fwdLimit; k++) {
            if (/\s/.test(sec.text[k])) {
              snapped = k + 1;
              break;
            }
          }
        }
        if (snapped > offset && snapped < end) {
          nextOffset = snapped;
        } else {
          const code = sec.text.charCodeAt(nextOffset);
          if (code >= 0xDC00 && code <= 0xDFFF && nextOffset + 1 < end) {
            nextOffset++;
          }
        }
      }
      if (nextOffset <= offset || nextOffset > end) {
        nextOffset = Math.min(end, offset + Math.max(1, maxChars - overlap));
      }
      offset = nextOffset;
    }
  }
  return chunks.length ? chunks : [{ heading: title, content: sliceSafeChars(content, maxChars), startLine: 1, endLine: Math.max(1, lines.length) }];
}

function normalizeAllowedSubdirs(allowedSubdirs) {
  if (!Array.isArray(allowedSubdirs)) allowedSubdirs = [];
  const isWin = process.platform === 'win32';
  const dirs = [];
  let includeRootFiles = false;
  for (const raw of allowedSubdirs) {
    if (typeof raw !== 'string') continue;
    const clean = raw
      .trim()
      .replaceAll('\\', '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    if (clean === '.') {
      includeRootFiles = true;
      continue;
    }
    dirs.push(isWin ? clean.toLowerCase() : clean);
  }
  return { dirs: [...new Set(dirs)], includeRootFiles, isWin };
}

function isRelAllowedBySubdirs(relPath, isDir, allowSpec) {
  if (!allowSpec) return true;
  const rel = String(relPath ?? '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const cmpRel = allowSpec.isWin ? rel.toLowerCase() : rel;
  if (isDir) {
    return allowSpec.dirs.some(
      allowed =>
        cmpRel === allowed ||
        cmpRel.startsWith(`${allowed}/`) ||
        allowed.startsWith(`${cmpRel}/`)
    );
  }
  if (!rel.includes('/')) {
    return allowSpec.includeRootFiles === true;
  }
  return allowSpec.dirs.some(
    allowed => cmpRel === allowed || cmpRel.startsWith(`${allowed}/`)
  );
}

function walkNonPrivateMarkdown(
  rootDir,
  currentDir = rootDir,
  acc = { files: [], skippedPrivate: 0, skippedLinks: 0, skippedUnlisted: 0, readErrors: 0, unreadableDirs: [] },
  allowSpec = null
) {
  if (isPrivatePath(currentDir)) {
    acc.skippedPrivate++;
    return acc;
  }
  if (!existsSync(currentDir)) {
    acc.readErrors++;
    acc.unreadableDirs.push(resolve(currentDir));
    return acc;
  }
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    acc.readErrors++;
    acc.unreadableDirs.push(resolve(currentDir));
    return acc;
  }
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (isPrivatePath(fullPath)) {
      acc.skippedPrivate++;
      continue;
    }
    let lst;
    try {
      lst = lstatSync(fullPath);
    } catch {
      acc.readErrors++;
      acc.unreadableDirs.push(resolve(fullPath));
      continue;
    }
    if (lst.isSymbolicLink()) {
      acc.skippedLinks++;
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === '.obsidian' || entry.name === 'node_modules') continue;
      const relDir = relative(rootDir, fullPath).replaceAll('\\', '/');
      if (allowSpec && !isRelAllowedBySubdirs(relDir, true, allowSpec)) {
        acc.skippedUnlisted++;
        continue;
      }
      walkNonPrivateMarkdown(rootDir, fullPath, acc, allowSpec);
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
      const relPath = relative(rootDir, fullPath).replaceAll('\\', '/');
      if (allowSpec && !isRelAllowedBySubdirs(relPath, false, allowSpec)) {
        acc.skippedUnlisted++;
        continue;
      }
      acc.files.push({ fullPath, relPath, size: lst.size, mtimeMs: Math.trunc(lst.mtimeMs) });
    }
  }
  return acc;
}

export function syncWorkMemoryReadOnly(knowledgeDb, workMemoryDbPath, opts = {}) {
  let manifestMap = null;
  if (opts?.manifestPath !== undefined) {
    if (typeof opts.manifestPath !== 'string' || !opts.manifestPath.trim()) {
      return { ok: false, imported: 0, reason: 'manifest_invalid_path' };
    }
    const mv = validateMigrationManifest(opts.manifestPath);
    if (!mv.ok) {
      return { ok: false, imported: 0, reason: mv.reason };
    }
    manifestMap = mv.factKeyNamespaces;
  }

  if (!workMemoryDbPath) {
    return { ok: true, skipped: true, imported: 0, nsCounts: {}, globalBytes: 0, reason: 'work_memory_not_configured' };
  }
  if (!existsSync(workMemoryDbPath)) {
    return { ok: false, imported: 0, reason: 'work_memory_db_not_found' };
  }

  let src;
  let rows;
  try {
    src = new DatabaseSync(workMemoryDbPath, { readOnly: true, timeout: 5000 });
    src.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;');
    const factCols = new Set(src.prepare('PRAGMA table_info(facts)').all().map(c => c.name));
    const requiredCols = ['id', 'project', 'fact_key', 'category', 'text', 'status'];
    const missingCols = requiredCols.filter(col => !factCols.has(col));
    if (missingCols.length > 0) {
      try { src.close(); } catch {}
      return { ok: false, imported: 0, reason: `work_memory_facts_missing_columns:${missingCols.join(',')}` };
    }
    rows = src.prepare('SELECT * FROM facts').all();
  } catch {
    try { src?.close(); } catch {}
    return { ok: false, imported: 0, reason: src ? 'work_memory_read_failed' : 'work_memory_open_failed' };
  }

  try {
    for (const r of rows) {
      if (r.id == null || r.fact_key == null || r.text == null) {
        return { ok: false, imported: 0, reason: 'work_memory_invalid_fact_row' };
      }
    }

    const byId = new Map(rows.map(r => [r.id, r]));
    const childToParent = new Map();
    for (const r of rows) {
      if (r.supersedes_id) childToParent.set(r.supersedes_id, r.id);
    }

    // Resolve terminal successor so superseded chains never split namespaces
    const resolveNamespace = (row) => {
      let cur = row;
      const seen = new Set([cur.id]);
      while (childToParent.has(cur.id)) {
        const next = byId.get(childToParent.get(cur.id));
        if (!next || seen.has(next.id)) break;
        seen.add(next.id);
        cur = next;
      }
      return classifyFactNamespace(cur.project, cur.fact_key, { factKeyNamespaces: manifestMap });
    };

    const successorTime = new Map();
    for (const r of rows) {
      if (r.supersedes_id) successorTime.set(r.supersedes_id, r.created_at);
    }

    const rowNamespaces = rows.map(r => resolveNamespace(r));
    // Track duplicate active (namespace, fact_key) rows in source so the latest wins active status
    const latestActiveByKey = new Map();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.status !== 'active') continue;
      const key = `${rowNamespaces[i]}\0${r.fact_key}`;
      const stamp = String(r.updated_at || r.created_at || '');
      const prev = latestActiveByKey.get(key);
      if (!prev || stamp >= prev.stamp) {
        latestActiveByKey.set(key, { index: i, stamp, id: r.id, createdAt: r.created_at || r.updated_at || '' });
      }
    }

    const nsCounts = {};
    let globalBytes = 0;

    knowledgeDb.exec('BEGIN IMMEDIATE');
    try {
      // Refresh imported claims (keep user-created chat:* claims intact!)
      knowledgeDb.prepare(`DELETE FROM claims WHERE (source_path IS NULL OR source_path NOT LIKE 'chat:%') AND namespace NOT LIKE 'chat:%'`).run();

      const retainedActiveKeys = new Map();
      const retainedChatIds = new Set();
      for (const c of knowledgeDb.prepare(
        `SELECT claim_id, namespace, claim_key, status, valid_to, updated_at FROM claims`
      ).all()) {
        retainedChatIds.add(c.claim_id);
        if (c.status === 'active' && c.valid_to == null) {
          retainedActiveKeys.set(`${c.namespace}\0${c.claim_key}`, c.updated_at || new Date().toISOString());
        }
      }

      const insertClaim = knowledgeDb.prepare(`
        INSERT INTO claims (
          claim_id, namespace, claim_key, claim_type, text, tokenized, status,
          grounding_mode, source_path, source_sha256, supersedes_id, valid_from, valid_to, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const ns = rowNamespaces[i];
        const claimType = mapCategoryToType(r.category);
        let status = ['active', 'superseded', 'historical'].includes(r.status) ? r.status : 'historical';
        const validFrom = r.created_at || new Date().toISOString();
        let validTo = null;
        if (status === 'historical') validTo = r.updated_at || validFrom;
        else if (status === 'superseded') validTo = successorTime.get(r.id) || r.updated_at || validFrom;

        const key = `${ns}\0${r.fact_key}`;
        if (status === 'active' && validTo == null) {
          if (retainedActiveKeys.has(key)) {
            status = 'superseded';
            validTo = retainedActiveKeys.get(key) || validFrom;
          } else {
            const winner = latestActiveByKey.get(key);
            if (winner && winner.index !== i) {
              status = 'superseded';
              validTo = winner.createdAt || validFrom;
            }
          }
        }

        let claimId = String(r.id);
        if (retainedChatIds.has(claimId)) {
          claimId = `wm_${claimId}_${sha256(`${ns}:${r.fact_key}:${i}`).slice(0, 8)}`;
        }
        retainedChatIds.add(claimId);

        const groundingMode = r.source_sha256
          ? 'file_backed'
          : (claimType === 'decision' || claimType === 'preference' ? 'user_decision' : 'session_observed');

        insertClaim.run(
          claimId,
          ns,
          r.fact_key,
          claimType,
          r.text,
          tokenizeForFts(`${r.fact_key} ${r.text}`),
          status,
          groundingMode,
          r.source_path ?? null,
          r.source_sha256 ?? null,
          r.supersedes_id ?? null,
          validFrom,
          validTo,
          r.created_at || validFrom,
          r.updated_at || validFrom
        );

        nsCounts[ns] = (nsCounts[ns] ?? 0) + 1;
        if (ns === 'global' && status === 'active' && validTo == null) {
          globalBytes += Buffer.byteLength(r.text, 'utf8');
        }
      }

      knowledgeDb.prepare(`
        INSERT INTO sync_meta (key, value, updated_at) VALUES ('last_work_memory_sync', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(JSON.stringify({ total: rows.length, nsCounts, globalBytes }), new Date().toISOString());

      knowledgeDb.exec('COMMIT');
    } catch (err) {
      knowledgeDb.exec('ROLLBACK');
      throw err;
    }

    return { ok: true, imported: rows.length, nsCounts, globalBytes };
  } catch {
    return { ok: false, imported: 0, reason: 'work_memory_sync_failed' };
  } finally {
    try { src.close(); } catch {}
  }
}

function normOffsitePath(p) {
  return String(p ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

function loadOffsiteEntries(opts = {}) {
  const byNormPath = new Map();
  const recordsByNorm = new Map();
  const hasOffsiteJsonCfg = Boolean(opts?.offsiteJsonPath && typeof opts.offsiteJsonPath === 'string' && opts.offsiteJsonPath.trim());
  const isRecord = value => value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  let offsiteLoadFailed = false;
  let offsiteError = null;
  let hasOffsiteSource = false;

  const addEntry = (sourcePath, entry) => {
    if (typeof sourcePath !== 'string' || !sourcePath.trim() ||
        (typeof entry !== 'string' && !isRecord(entry)) ||
        (Object.hasOwn(entry, 'localOnly') && typeof entry.localOnly !== 'boolean')) {
      throw new Error('offsite_invalid_entry');
    }
    const target = typeof entry === 'string' ? entry : entry.drive ?? entry.cloud_target;
    if (entry.localOnly !== true && (typeof target !== 'string' || !target.trim())) {
      throw new Error('offsite_invalid_target');
    }
    const movedAt = entry.uploadedAt ?? entry.packedAt ?? entry.copiedAt ?? null;
    if ((movedAt !== null && typeof movedAt !== 'string' && typeof movedAt !== 'number') ||
        (entry.sha256 != null && typeof entry.sha256 !== 'string')) {
      throw new Error('offsite_invalid_metadata');
    }
    if (isPrivatePath(sourcePath, { checkFilesystem: false })) return;
    const norm = normOffsitePath(sourcePath);
    const resolvedNorm = normOffsitePath(resolve(sourcePath));

    if (typeof entry === 'object' && entry.localOnly) {
      byNormPath.delete(norm);
      byNormPath.delete(resolvedNorm);
      recordsByNorm.delete(resolvedNorm);
      return;
    }

    const rec = {
      refId: `off_${sha256(norm).slice(0, 16)}`,
      oldPath: sourcePath,
      drive: target.trim(),
      movedAt,
      sha256: entry.sha256 ?? null,
      metaJson: JSON.stringify({ note: entry.note ?? '', zipBytes: entry.zipBytes ?? null })
    };
    byNormPath.set(norm, rec);
    if (resolvedNorm !== norm) byNormPath.set(resolvedNorm, rec);
    recordsByNorm.set(resolvedNorm, rec);
  };

  const addMap = map => {
    if (!isRecord(map)) throw new Error('offsite_invalid_map');
    for (const [source, entry] of Object.entries(map)) addEntry(source, entry);
  };

  try {
    if (opts?.offsiteJsonPath != null && typeof opts.offsiteJsonPath !== 'string') {
      throw new Error('offsite_json_invalid_path');
    }
    if (hasOffsiteJsonCfg) {
      if (!existsSync(opts.offsiteJsonPath)) throw new Error('offsite_json_missing');
      const parsed = JSON.parse(readFileSync(opts.offsiteJsonPath, 'utf8'));
      if (!isRecord(parsed)) throw new Error('offsite_json_invalid_root');
      if (!Object.hasOwn(parsed, 'history') && !Object.hasOwn(parsed, 'offload')) {
        throw new Error('offsite_json_missing_container');
      }
      // Process history BEFORE offload so active offload drive targets win.
      if (Object.hasOwn(parsed, 'history')) {
        if (!Array.isArray(parsed.history)) throw new Error('offsite_invalid_history');
        for (const entry of parsed.history) addEntry(entry?.source, entry);
      }
      if (Object.hasOwn(parsed, 'offload')) addMap(parsed.offload);
      hasOffsiteSource = true;
    }
    if (opts?.offsiteMap !== undefined) {
      addMap(opts.offsiteMap);
      hasOffsiteSource = true;
    }
  } catch (err) {
    offsiteLoadFailed = true;
    const codes = ['offsite_invalid_entry', 'offsite_invalid_target', 'offsite_invalid_metadata',
      'offsite_invalid_map', 'offsite_json_invalid_path', 'offsite_json_missing',
      'offsite_json_invalid_root', 'offsite_json_missing_container', 'offsite_invalid_history'];
    offsiteError = codes.includes(err?.message) ? err.message : 'offsite_manifest_invalid';
  }

  const records = offsiteLoadFailed ? [] : [...recordsByNorm.values()];

  const findOffsiteRef = (fullPath, realPath = null) => {
    if (offsiteLoadFailed || byNormPath.size === 0) return null;
    const candidates = [normOffsitePath(fullPath)];
    if (realPath) candidates.push(normOffsitePath(realPath));
    for (const c of candidates) {
      if (byNormPath.has(c)) return byNormPath.get(c).drive;
    }
    let best = null;
    let bestLen = -1;
    for (const [keyNorm, rec] of byNormPath.entries()) {
      for (const c of candidates) {
        if (c.startsWith(`${keyNorm}/`) && keyNorm.length > bestLen) {
          best = rec.drive;
          bestLen = keyNorm.length;
        }
      }
    }
    return best;
  };

  return {
    records,
    findOffsiteRef,
    hasOffsiteSource: !offsiteLoadFailed && hasOffsiteSource,
    offsiteLoadFailed,
    offsiteError
  };
}

function readStableFileOutsideTx(fullPath, initialSize, initialMtimeMs) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let lstBefore;
    try {
      lstBefore = attempt === 0 && initialSize != null && initialMtimeMs != null
        ? { size: initialSize, mtimeMs: initialMtimeMs, isSymbolicLink: () => false, isFile: () => true }
        : lstatSync(fullPath);
    } catch {
      return null;
    }
    if (lstBefore.isSymbolicLink() || !lstBefore.isFile()) return null;

    let buf;
    let lstAfter;
    try {
      buf = readFileSync(fullPath);
      lstAfter = lstatSync(fullPath);
    } catch {
      return null;
    }
    if (lstAfter.isSymbolicLink() || !lstAfter.isFile()) return null;

    if (
      buf.length === lstAfter.size &&
      lstAfter.size === lstBefore.size &&
      Math.trunc(lstAfter.mtimeMs) === Math.trunc(lstBefore.mtimeMs)
    ) {
      return {
        buf,
        byteSize: buf.length,
        mtimeMs: Math.trunc(lstAfter.mtimeMs),
        hash: sha256(buf)
      };
    }
  }
  // Final consistent snapshot if file is under continuous concurrent writes
  try {
    const buf = readFileSync(fullPath);
    const lstAfter = lstatSync(fullPath);
    if (lstAfter.isSymbolicLink() || !lstAfter.isFile()) return null;
    return {
      buf,
      byteSize: buf.length,
      mtimeMs: Math.trunc(lstAfter.mtimeMs),
      hash: sha256(buf)
    };
  } catch {
    return null;
  }
}

export function syncObsidianShadow(knowledgeDb, obsidianRoot, extraFiles = [], opts = {}) {
  const allowSpec = Object.hasOwn(opts ?? {}, 'allowedSubdirs')
    ? normalizeAllowedSubdirs(opts.allowedSubdirs)
    : null;
  if (allowSpec && opts?.includeRootFiles === true) {
    allowSpec.includeRootFiles = true;
  }
  const hasConfiguredRoot = Boolean(obsidianRoot && typeof obsidianRoot === 'string' && obsidianRoot.trim());
  const configuredExtras = Array.isArray(extraFiles) ? extraFiles.filter(Boolean) : [];
  const hasConfiguredExtras = configuredExtras.length > 0;
  const resolvedRoot = hasConfiguredRoot ? resolve(obsidianRoot) : '';

  let rootUnavailable = false;
  let walked = { files: [], skippedPrivate: 0, skippedLinks: 0, skippedUnlisted: 0, readErrors: 0, unreadableDirs: [] };
  if (hasConfiguredRoot) {
    let rootIsDir = false;
    try {
      rootIsDir = existsSync(obsidianRoot) && statSync(obsidianRoot).isDirectory();
    } catch {
      rootIsDir = false;
    }
    if (!rootIsDir) {
      rootUnavailable = true;
      walked.readErrors++;
      walked.unreadableDirs.push(resolvedRoot);
    } else {
      walked = walkNonPrivateMarkdown(
        obsidianRoot,
        obsidianRoot,
        { files: [], skippedPrivate: 0, skippedLinks: 0, skippedUnlisted: 0, readErrors: 0, unreadableDirs: [] },
        allowSpec
      );
      if (walked.unreadableDirs.some(d => d.toLowerCase() === resolvedRoot.toLowerCase())) {
        rootUnavailable = true;
      }
    }
  }
  const candidates = [];
  const seenCandidatePaths = new Set();
  const pathKey = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
  const unreadableFiles = new Set();
  const markFileUnreadable = p => {
    unreadableFiles.add(pathKey(p));
    walked.readErrors++;
  };
  const registerCandidatePath = (p) => {
    const key = pathKey(p);
    if (seenCandidatePaths.has(key)) return false;
    seenCandidatePaths.add(key);
    return true;
  };
  let skippedTier4 = 0;
  let extraSkippedPrivate = 0;
  let extraSkippedLinks = 0;

  for (const f of walked.files) {
    const cls = classifyObsidianTier(f.relPath);
    if (cls.visibility === 'skip') {
      skippedTier4++;
      continue;
    }
    const fullPath = resolve(f.fullPath);
    if (!registerCandidatePath(fullPath)) continue;
    candidates.push({ ...f, fullPath, ...cls, realPath: null, inlineText: null });
  }

  for (const rawExtra of extraFiles ?? []) {
    if (!rawExtra) continue;
    const isObj = typeof rawExtra === 'object';
    const extraPath = isObj ? rawExtra.path : rawExtra;
    if (!extraPath || typeof extraPath !== 'string') continue;

    if (isPrivatePath(extraPath)) {
      extraSkippedPrivate++;
      continue;
    }
    let lst;
    try {
      lst = lstatSync(extraPath);
    } catch {
      markFileUnreadable(extraPath);
      continue;
    }
    if (lst.isSymbolicLink()) {
      extraSkippedLinks++;
      continue;
    }
    if (!lst.isFile()) continue;

    let realPath;
    try {
      realPath = realpathSync.native(extraPath);
    } catch {
      markFileUnreadable(extraPath);
      continue;
    }
    if (isPrivatePath(realPath) || isPrivatePath(resolve(extraPath))) {
      extraSkippedPrivate++;
      continue;
    }

    const fullPath = resolve(extraPath);
    if (!registerCandidatePath(fullPath)) continue;

    candidates.push({
      fullPath,
      realPath,
      relPath: `external/${basename(extraPath)}`,
      size: lst.size,
      mtimeMs: Math.trunc(lst.mtimeMs),
      tier: isObj && typeof rawExtra.tier === 'number' ? rawExtra.tier : 2,
      visibility: isObj && typeof rawExtra.visibility === 'string' ? rawExtra.visibility : 'default',
      collection: isObj && typeof rawExtra.collection === 'string' ? rawExtra.collection : 'external-entry',
      inlineText: isObj && typeof rawExtra.text === 'string' ? rawExtra.text : null
    });
  }

  const {
    records: offsiteRecords,
    findOffsiteRef,
    hasOffsiteSource,
    offsiteLoadFailed,
    offsiteError
  } = loadOffsiteEntries(opts);

  const matchedOffsiteRefs = new Map();
  const reconcileOffsiteSnapshot = () => {
    if (offsiteRecords.length === 0) {
      knowledgeDb.exec('UPDATE documents SET offsite_ref = NULL WHERE offsite_ref IS NOT NULL');
    } else {
      const update = knowledgeDb.prepare('UPDATE documents SET offsite_ref = ? WHERE doc_id = ?');
      for (const doc of knowledgeDb.prepare('SELECT doc_id, source_path, offsite_ref FROM documents').all()) {
        // Use the walk's canonical-path match when available; preserved notes need no file read.
        const target = matchedOffsiteRefs.has(doc.source_path)
          ? matchedOffsiteRefs.get(doc.source_path)
          : findOffsiteRef(doc.source_path);
        if (doc.offsite_ref !== target) update.run(target, doc.doc_id);
      }
    }
    const activeIds = new Set(offsiteRecords.map(r => r.refId));
    const existingRefs = knowledgeDb.prepare('SELECT ref_id FROM offsite_ref').all();
    const delOffsite = knowledgeDb.prepare('DELETE FROM offsite_ref WHERE ref_id = ?');
    for (const row of existingRefs) {
      if (!activeIds.has(row.ref_id)) delOffsite.run(row.ref_id);
    }
  };

  // If neither obsidianRoot nor extraFiles is configured, preserve existing derived documents safely.
  if (!hasConfiguredRoot && !hasConfiguredExtras) {
    const existingDocCount = knowledgeDb.prepare('SELECT COUNT(*) AS n FROM documents').get()?.n ?? 0;
    const totalChunksInDb = knowledgeDb.prepare('SELECT COUNT(*) AS n FROM chunks').get()?.n ?? 0;
    if (hasOffsiteSource && !offsiteLoadFailed) {
      const nowIso = new Date().toISOString();
      knowledgeDb.exec('BEGIN IMMEDIATE');
      try {
        if (offsiteRecords.length > 0) {
          const upsertOffsiteRef = knowledgeDb.prepare(`
            INSERT INTO offsite_ref (ref_id, old_path, cloud_target, status, moved_at, sha256, meta_json, updated_at)
            VALUES (?, ?, ?, 'offloaded', ?, ?, ?, ?)
            ON CONFLICT(ref_id) DO UPDATE SET
              old_path = excluded.old_path,
              cloud_target = excluded.cloud_target,
              status = excluded.status,
              moved_at = excluded.moved_at,
              sha256 = excluded.sha256,
              meta_json = excluded.meta_json,
              updated_at = excluded.updated_at
          `);
          for (const rec of offsiteRecords) {
            upsertOffsiteRef.run(
              rec.refId,
              rec.oldPath,
              rec.drive,
              rec.movedAt,
              rec.sha256,
              rec.metaJson,
              nowIso
            );
          }
        }
        reconcileOffsiteSnapshot();
        knowledgeDb.exec('COMMIT');
      } catch (err) {
        try { knowledgeDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }
    return {
      ok: !offsiteLoadFailed,
      skipped: true,
      preservedExisting: true,
      ...(offsiteLoadFailed ? { offsiteLoadFailed: true, offsiteError } : {}),
      totalDocs: existingDocCount,
      indexedDocs: 0,
      unchangedDocs: existingDocCount,
      removedDocs: 0,
      skippedPrivate: 0,
      skippedLinks: 0,
      skippedUnlisted: 0,
      skippedTier4: 0,
      tierCounts: { 1: 0, 2: 0, 3: 0 },
      totalChunksInDb
    };
  }

  // Read existing metadata BEFORE BEGIN IMMEDIATE so disk I/O + SHA-256 + tokenization run completely outside tx
  const existingByPath = new Map(
    knowledgeDb.prepare(
      'SELECT doc_id, source_path, rel_path, collection, tier, visibility, source_sha256, byte_size, mtime_ms, offsite_ref FROM documents'
    ).all().map(r => [r.source_path, r])
  );

  const nowIso = new Date().toISOString();
  const seenPaths = new Set();
  const tierCounts = { 1: 0, 2: 0, 3: 0 };
  const preparedUpserts = [];
  const offsiteOnlyUpdates = [];
  let unchangedDocs = 0;

  for (const item of candidates) {
    if (isPrivatePath(item.fullPath)) continue;
    let realPath = item.realPath;
    if (!realPath) {
      try {
        realPath = realpathSync.native(item.fullPath);
      } catch {
        markFileUnreadable(item.fullPath);
        continue;
      }
      if (isPrivatePath(realPath)) {
        extraSkippedPrivate++;
        continue;
      }
    }

    seenPaths.add(item.fullPath);
    tierCounts[item.tier] = (tierCounts[item.tier] ?? 0) + 1;

    const existing = existingByPath.get(item.fullPath);
    const offsiteRef = hasOffsiteSource && !offsiteLoadFailed
      ? findOffsiteRef(item.fullPath, realPath)
      : (existing?.offsite_ref ?? null);
    if (hasOffsiteSource && !offsiteLoadFailed) matchedOffsiteRefs.set(item.fullPath, offsiteRef);

    // Fast-skip by (mtimeMs, byteSize, metadata) before any file read
    if (
      existing &&
      item.inlineText == null &&
      existing.mtime_ms === item.mtimeMs &&
      existing.byte_size === item.size &&
      existing.tier === item.tier &&
      existing.visibility === item.visibility &&
      existing.collection === item.collection &&
      existing.rel_path === item.relPath
    ) {
      if ((existing.offsite_ref ?? null) !== offsiteRef) {
        offsiteOnlyUpdates.push({ docId: existing.doc_id, offsiteRef });
      }
      unchangedDocs++;
      continue;
    }

    let content;
    let hash;
    let byteSize;
    let mtimeMs = item.mtimeMs;

    if (typeof item.inlineText === 'string') {
      content = item.inlineText;
      const buf = Buffer.from(content, 'utf8');
      hash = sha256(buf);
      byteSize = buf.length;
    } else {
      let readRes;
      try {
        readRes = readStableFileOutsideTx(item.fullPath, item.size, item.mtimeMs);
      } catch {
        readRes = null;
      }
      if (!readRes) {
        seenPaths.delete(item.fullPath);
        markFileUnreadable(item.fullPath);
        continue;
      }
      content = readRes.buf.toString('utf8');
      hash = readRes.hash;
      byteSize = readRes.byteSize;
      mtimeMs = readRes.mtimeMs;
    }

    if (
      existing &&
      existing.source_sha256 === hash &&
      existing.byte_size === byteSize &&
      existing.tier === item.tier &&
      existing.visibility === item.visibility &&
      existing.collection === item.collection &&
      existing.rel_path === item.relPath
    ) {
      if ((existing.offsite_ref ?? null) !== offsiteRef) {
        offsiteOnlyUpdates.push({ docId: existing.doc_id, offsiteRef });
      }
      unchangedDocs++;
      continue;
    }

    const scrubbedContent = scrubSecrets(content);
    const isExternalPdf = item.collection === 'external_pdf';
    const rawExt = extname(item.fullPath);
    const stem = isExternalPdf ? '' : basename(item.fullPath, rawExt || '.md');
    const title = isExternalPdf ? '' : scrubSecrets(extractTitle(scrubbedContent, stem));
    const docId = existing?.doc_id ?? `doc_${sha256(item.fullPath).slice(0, 16)}`;

    const rawChunks = chunkMarkdown(scrubbedContent, title || stem || 'document');
    const preparedChunks = rawChunks.map((ch, idx) => {
      const safeHeading = scrubSecrets(ch.heading);
      return {
        chunkIndex: idx,
        titleFts: isExternalPdf ? '' : tokenizeForFts(title),
        headingFts: isExternalPdf ? '' : tokenizeForFts(safeHeading),
        content: ch.content,
        tokenized: isExternalPdf
          ? tokenizeForFts(ch.content)
          : tokenizeForFts(`${title} ${safeHeading} ${ch.content}`),
        startLine: ch.startLine,
        endLine: ch.endLine
      };
    });

    const links = isExternalPdf ? [] : extractWikiLinks(scrubbedContent);

    preparedUpserts.push({
      docId,
      fullPath: item.fullPath,
      relPath: item.relPath,
      collection: item.collection,
      tier: item.tier,
      visibility: item.visibility,
      title,
      stem,
      hash,
      byteSize,
      mtimeMs,
      offsiteRef,
      chunks: preparedChunks,
      links
    });
  }

  // Pure SQLite writes inside BEGIN IMMEDIATE (zero filesystem I/O inside lock)
  knowledgeDb.exec('BEGIN IMMEDIATE');
  try {
    const upsertDoc = knowledgeDb.prepare(`
      INSERT INTO documents (
        doc_id, source_path, rel_path, collection, tier, visibility, title, file_stem, source_sha256, byte_size, mtime_ms, offsite_ref, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_path) DO UPDATE SET
        rel_path = excluded.rel_path,
        collection = excluded.collection,
        tier = excluded.tier,
        visibility = excluded.visibility,
        title = excluded.title,
        file_stem = excluded.file_stem,
        source_sha256 = excluded.source_sha256,
        byte_size = excluded.byte_size,
        mtime_ms = excluded.mtime_ms,
        offsite_ref = excluded.offsite_ref,
        indexed_at = excluded.indexed_at
    `);
    const updOffsiteOnly = knowledgeDb.prepare('UPDATE documents SET offsite_ref = ? WHERE doc_id = ?');
    const delChunks = knowledgeDb.prepare('DELETE FROM chunks WHERE doc_id = ?');
    const insChunk = knowledgeDb.prepare(`
      INSERT INTO chunks (doc_id, chunk_index, title, heading, content, tokenized, start_line, end_line)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const delLinks = knowledgeDb.prepare('DELETE FROM note_links WHERE source_doc_id = ?');
    const insLink = knowledgeDb.prepare(`
      INSERT OR IGNORE INTO note_links (source_doc_id, target_stem, target_path, target_heading, resolved_doc_id, ambiguity_count)
      VALUES (?, ?, ?, ?, NULL, 0)
    `);

    for (const u of offsiteOnlyUpdates) {
      updOffsiteOnly.run(u.offsiteRef, u.docId);
    }

    let indexedDocs = 0;
    for (const doc of preparedUpserts) {
      upsertDoc.run(
        doc.docId,
        doc.fullPath,
        doc.relPath,
        doc.collection,
        doc.tier,
        doc.visibility,
        doc.title,
        doc.stem,
        doc.hash,
        doc.byteSize,
        doc.mtimeMs,
        doc.offsiteRef,
        nowIso
      );

      // Immutable chunk replacement discipline: DELETE + INSERT
      delChunks.run(doc.docId);
      for (const ch of doc.chunks) {
        insChunk.run(
          doc.docId,
          ch.chunkIndex,
          ch.titleFts,
          ch.headingFts,
          ch.content,
          ch.tokenized,
          ch.startLine,
          ch.endLine
        );
      }

      delLinks.run(doc.docId);
      for (const link of doc.links) {
        insLink.run(doc.docId, link.targetStem, link.targetPath, link.targetHeading ?? '');
      }
      indexedDocs++;
    }

    if (offsiteRecords.length > 0) {
      const upsertOffsiteRef = knowledgeDb.prepare(`
        INSERT INTO offsite_ref (ref_id, old_path, cloud_target, status, moved_at, sha256, meta_json, updated_at)
        VALUES (?, ?, ?, 'offloaded', ?, ?, ?, ?)
        ON CONFLICT(ref_id) DO UPDATE SET
          old_path = excluded.old_path,
          cloud_target = excluded.cloud_target,
          status = excluded.status,
          moved_at = excluded.moved_at,
          sha256 = excluded.sha256,
          meta_json = excluded.meta_json,
          updated_at = excluded.updated_at
      `);
      for (const rec of offsiteRecords) {
        upsertOffsiteRef.run(
          rec.refId,
          rec.oldPath,
          rec.drive,
          rec.movedAt,
          rec.sha256,
          rec.metaJson,
          nowIso
        );
      }
    }
    if (hasOffsiteSource && !offsiteLoadFailed) reconcileOffsiteSnapshot();

    const isPathUnderUnreadable = (candidatePath) => {
      if (walked.unreadableDirs.length === 0) return false;
      const normCand = resolve(candidatePath).replaceAll('\\', '/');
      const cmpCand = process.platform === 'win32' ? normCand.toLowerCase() : normCand;
      return walked.unreadableDirs.some(dir => {
        const normDir = resolve(dir).replaceAll('\\', '/').replace(/\/+$/, '');
        const cmpDir = process.platform === 'win32' ? normDir.toLowerCase() : normDir;
        return cmpCand === cmpDir || cmpCand.startsWith(`${cmpDir}/`);
      });
    };

    // Remove docs that disappeared or became excluded (NEVER delete docs under unavailable/unreadable sources)
    const allExisting = knowledgeDb.prepare('SELECT doc_id, source_path, rel_path FROM documents').all();
    const delDoc = knowledgeDb.prepare('DELETE FROM documents WHERE doc_id = ?');
    let removedDocs = 0;
    let preservedDocs = 0;
    for (const row of allExisting) {
      const isPrivate = isPrivatePath(row.source_path, { checkFilesystem: false });
      if (isPrivate) {
        delDoc.run(row.doc_id);
        removedDocs++;
        continue;
      }
      if (!seenPaths.has(row.source_path)) {
        const unreadableVaultNote = isPathUnderUnreadable(row.source_path) &&
          relative(resolvedRoot, row.source_path).replaceAll('\\', '/') === row.rel_path &&
          isRelAllowedBySubdirs(row.rel_path, false, allowSpec);
        if (unreadableFiles.has(pathKey(row.source_path)) || unreadableVaultNote) {
          preservedDocs++;
          continue;
        }
        delDoc.run(row.doc_id);
        removedDocs++;
      }
    }

    // Resolve wikilinks (path-qualified > same-dir > same-collection > lowest tier) & record ambiguity_count
    const docs = knowledgeDb.prepare('SELECT doc_id, rel_path, file_stem, collection, tier FROM documents').all();
    const docsById = new Map(docs.map(d => [d.doc_id, d]));
    const byStem = new Map();
    for (const d of docs) {
      if (!d.file_stem) continue;
      if (!byStem.has(d.file_stem)) byStem.set(d.file_stem, []);
      byStem.get(d.file_stem).push(d);
    }

    const nlPkCount = knowledgeDb.prepare('PRAGMA table_info(note_links)').all().filter(c => c.pk > 0).length;
    const updLink = nlPkCount >= 4
      ? knowledgeDb.prepare('UPDATE note_links SET resolved_doc_id = ?, ambiguity_count = ? WHERE source_doc_id = ? AND target_stem = ? AND target_path = ? AND target_heading = ?')
      : knowledgeDb.prepare('UPDATE note_links SET resolved_doc_id = ?, ambiguity_count = ? WHERE source_doc_id = ? AND target_stem = ? AND target_path = ?');

    const links = knowledgeDb.prepare('SELECT source_doc_id, target_stem, target_path, target_heading FROM note_links').all();
    for (const l of links) {
      const cands = byStem.get(l.target_stem) ?? [];
      let match = null;
      let ambiguityCount = 0;

      if (cands.length > 0) {
        if (l.target_path) {
          const normTarget = l.target_path.replaceAll('\\', '/').toLowerCase();
          const want = normTarget.endsWith('.md') ? normTarget : `${normTarget}.md`;
          const pathMatches = cands.filter(c => {
            const relLower = c.rel_path.replaceAll('\\', '/').toLowerCase();
            return relLower === want || relLower.endsWith(`/${want}`);
          });
          if (pathMatches.length > 0) {
            match = [...pathMatches].sort((a, b) => a.tier - b.tier || a.rel_path.localeCompare(b.rel_path))[0];
            ambiguityCount = pathMatches.length;
          }
        } else {
          ambiguityCount = cands.length;
          if (cands.length === 1) {
            match = cands[0];
          } else {
            const srcDoc = docsById.get(l.source_doc_id);
            const srcDir = srcDoc ? dirname(srcDoc.rel_path.replaceAll('\\', '/')).toLowerCase() : '';
            const srcCol = srcDoc?.collection ?? '';
            match = [...cands].sort((a, b) => {
              const aSameDir = srcDir && dirname(a.rel_path.replaceAll('\\', '/')).toLowerCase() === srcDir ? 0 : 1;
              const bSameDir = srcDir && dirname(b.rel_path.replaceAll('\\', '/')).toLowerCase() === srcDir ? 0 : 1;
              if (aSameDir !== bSameDir) return aSameDir - bSameDir;
              const aSameCol = srcCol && a.collection === srcCol ? 0 : 1;
              const bSameCol = srcCol && b.collection === srcCol ? 0 : 1;
              if (aSameCol !== bSameCol) return aSameCol - bSameCol;
              if (a.tier !== b.tier) return a.tier - b.tier;
              return a.rel_path.localeCompare(b.rel_path);
            })[0];
          }
        }
      }

      if (nlPkCount >= 4) {
        updLink.run(match ? match.doc_id : null, ambiguityCount, l.source_doc_id, l.target_stem, l.target_path, l.target_heading ?? '');
      } else {
        updLink.run(match ? match.doc_id : null, ambiguityCount, l.source_doc_id, l.target_stem, l.target_path);
      }
    }

    const hasReadIssue = rootUnavailable || walked.readErrors > 0 || offsiteLoadFailed;
    const stats = {
      totalDocs: knowledgeDb.prepare('SELECT COUNT(*) AS n FROM documents').get()?.n ?? seenPaths.size,
      indexedDocs,
      unchangedDocs,
      removedDocs,
      ...(preservedDocs > 0 || hasReadIssue ? { preservedExisting: true, preservedDocs } : {}),
      ...(rootUnavailable ? { reason: 'obsidian_root_unavailable' } : {}),
      ...(walked.readErrors > 0 ? { readErrors: walked.readErrors, partialReadError: true } : {}),
      ...(offsiteLoadFailed ? { offsiteLoadFailed: true, offsiteError } : {}),
      skippedPrivate: walked.skippedPrivate + extraSkippedPrivate,
      skippedLinks: walked.skippedLinks + extraSkippedLinks,
      skippedUnlisted: walked.skippedUnlisted ?? 0,
      skippedTier4,
      tierCounts,
      totalChunksInDb: knowledgeDb.prepare('SELECT COUNT(*) AS n FROM chunks').get()?.n ?? 0
    };
    knowledgeDb.prepare(`
      INSERT INTO sync_meta (key, value, updated_at) VALUES ('last_obsidian_sync', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(JSON.stringify(stats), nowIso);

    knowledgeDb.exec('COMMIT');
    return { ok: !hasReadIssue, ...stats };
  } catch (err) {
    knowledgeDb.exec('ROLLBACK');
    throw err;
  }
}

export function searchKnowledgeAndClaims(knowledgeDb, query, { includeOptIn = false, limit = 6 } = {}) {
  const fts = buildFtsQuery(query);
  if (!fts) return { claims: [], docs: [], linkedDocs: [] };

  const numLimit = Number(limit);
  const safeLimit = Number.isFinite(numLimit) ? Math.min(50, Math.max(1, Math.trunc(numLimit))) : 6;

  let rawClaims = [];
  let rawDocs = [];
  try {
    const fetchLimit = Math.min(100, safeLimit * 3);
    rawClaims = knowledgeDb.prepare(`
      SELECT c.claim_id, c.namespace, c.claim_key, c.claim_type, c.text, c.status, c.source_path, bm25(claims_fts) AS rank
      FROM claims_fts
      JOIN claims c ON c.rowid = claims_fts.rowid
      WHERE claims_fts MATCH ?
        AND c.status = 'active'
        AND c.valid_to IS NULL
      ORDER BY rank
      LIMIT ?
    `).all(fts, fetchLimit)
      .sort((a, b) => {
        const aAuto = a.namespace === 'chat:auto' ? 1 : 0;
        const bAuto = b.namespace === 'chat:auto' ? 1 : 0;
        if (aAuto !== bAuto) return aAuto - bAuto;
        return Number(a.rank ?? 0) - Number(b.rank ?? 0);
      })
      .slice(0, safeLimit);

    rawDocs = searchDocumentHits(knowledgeDb, fts, safeLimit, includeOptIn);
  } catch {
    return { claims: [], docs: [], linkedDocs: [] };
  }

  const claims = rawClaims.map(c => ({
    ...c,
    text: scrubSecrets(c.text)
  }));

  const docs = rawDocs;

  // Bounded 1-hop note_links expansion (disambiguated targets prioritized, deduplicated by doc_id in SQL before LIMIT, zero 2-hop bleed)
  let linkedDocs = [];
  const hitDocIds = [...new Set(docs.map(d => d.docId))];
  if (hitDocIds.length > 0) {
    const placeholders = hitDocIds.map(() => '?').join(',');
    const visClause = includeOptIn === true ? `d.visibility IN ('default','opt_in')` : `d.visibility = 'default'`;
    const targetLimit = Math.max(2, safeLimit);
    const neighbors = knowledgeDb.prepare(`
      WITH ranked_neighbors AS (
        SELECT d.doc_id, d.rel_path, d.title, d.tier, d.source_sha256, d.offsite_ref,
               nl.ambiguity_count, nl.target_heading,
               COALESCE(c.heading, d.title) AS heading,
               COALESCE(c.content, '') AS content,
               COALESCE(c.start_line, 1) AS start_line,
               COALESCE(c.end_line, 1) AS end_line,
               ROW_NUMBER() OVER (
                 PARTITION BY d.doc_id
                 ORDER BY CASE WHEN nl.ambiguity_count <= 1 THEN 0 ELSE 1 END ASC,
                          nl.ambiguity_count ASC,
                          nl.target_heading ASC
               ) AS rn
        FROM note_links nl
        JOIN documents d ON d.doc_id = nl.resolved_doc_id
        LEFT JOIN chunks c ON c.doc_id = d.doc_id AND c.chunk_index = 0
        WHERE nl.source_doc_id IN (${placeholders})
          AND nl.resolved_doc_id IS NOT NULL
          AND nl.resolved_doc_id NOT IN (${placeholders})
          AND ${visClause}
      )
      SELECT doc_id, rel_path, title, tier, source_sha256, offsite_ref,
             ambiguity_count, target_heading, heading, content, start_line, end_line
      FROM ranked_neighbors
      WHERE rn = 1
      ORDER BY CASE WHEN ambiguity_count <= 1 THEN 0 ELSE 1 END ASC,
               ambiguity_count ASC,
               tier ASC,
               rel_path ASC,
               target_heading ASC
      LIMIT ?
    `).all(...hitDocIds, ...hitDocIds, targetLimit);

    linkedDocs = neighbors.map(d => ({
      docId: d.doc_id,
      relPath: d.rel_path,
      title: scrubSecrets(d.title ?? ''),
      tier: d.tier,
      sourceSha256: d.source_sha256.slice(0, 12),
      offsiteRef: d.offsite_ref ?? null,
      heading: scrubSecrets(d.heading ?? ''),
      snippet: sliceSafeChars(scrubSecrets(d.content), 420),
      lines: `${d.start_line}-${d.end_line}`,
      hop: 1,
      ambiguityCount: d.ambiguity_count,
      targetHeading: scrubSecrets(d.target_heading || '')
    }));
  }

  return { claims, docs, linkedDocs };
}

function truncateUtf8Safe(str, maxBytes) {
  const input = String(str ?? '');
  if (maxBytes <= 0 || !input) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return typeof input.toWellFormed === 'function' ? input.toWellFormed() : input;
  }
  const safeInput = typeof input.toWellFormed === 'function' ? input.toWellFormed() : input;
  let out = '';
  let used = 0;
  for (const cp of safeInput) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (used + cpBytes > maxBytes) break;
    out += cp;
    used += cpBytes;
  }
  return out;
}

function sanitizeCitationRelPath(relPath) {
  let clean = scrubSecrets(String(relPath ?? '').trim().replaceAll('\\', '/'));
  // Strip any leading drive letter / UNC / leading slashes for remote safety
  clean = clean.replace(/^[A-Za-z]:\/+/, '').replace(/^\/+/, '');
  if (!clean || isPrivatePath(clean, { checkFilesystem: false })) return '';
  return sliceSafeChars(clean, 160);
}

function sanitizeCitationOffsiteRef(offsiteRef) {
  if (!offsiteRef || typeof offsiteRef !== 'string') return null;
  const clean = scrubSecrets(offsiteRef.trim());
  if (!clean || isPrivatePath(clean, { checkFilesystem: false })) return null;
  return sliceSafeChars(clean, 200);
}

export function assembleContext(knowledgeDb, { projectKey = 'workflow-engine', queryHint = '', budgetBytes = 6144 } = {}) {
  const tier0Budget = budgetBytes >= 4096
    ? Math.min(1200, Math.max(1150, Math.floor(budgetBytes * 0.28)))
    : Math.min(1200, Math.floor(budgetBytes * 0.4));
  const tier1Budget = Math.min(2500, Math.floor(budgetBytes * 0.42));
  const tier2Budget = Math.max(256, budgetBytes - tier0Budget - tier1Budget);

  const packItems = (items, maxBytes) => {
    const lines = [];
    const kept = [];
    let used = 0;
    for (const item of items) {
      const sz = Buffer.byteLength(item.line + '\n', 'utf8');
      if (used + sz > maxBytes) break;
      lines.push(item.line);
      kept.push(item.meta);
      used += sz;
    }
    return { lines, kept };
  };

  const globalClaimItems = knowledgeDb.prepare(`
    SELECT claim_id, namespace, claim_key, claim_type, text
    FROM claims
    WHERE namespace = 'global' AND status = 'active' AND valid_to IS NULL
    ORDER BY updated_at DESC
  `).all().map(r => {
    const scrubbed = scrubSecrets(r.text);
    return {
      line: `- ${scrubbed}`,
      meta: {
        kind: 'claim',
        id: r.claim_id,
        namespace: r.namespace || 'global',
        title: sliceSafeChars(scrubSecrets(r.claim_key || r.claim_type || '全局规则'), 120),
        relPath: '',
        lines: '',
        snippet: sliceSafeChars(scrubbed.replace(/\s+/g, ' ').trim(), 220),
        offsiteRef: null
      }
    };
  });

  const projClaimItems = knowledgeDb.prepare(`
    SELECT claim_id, namespace, claim_key, claim_type, text
    FROM claims
    WHERE namespace = ? AND status = 'active' AND valid_to IS NULL
    ORDER BY updated_at DESC
    LIMIT 12
  `).all(projectKey).map(r => {
    const scrubbed = scrubSecrets(r.text);
    return {
      line: `- [${r.claim_key}] ${scrubbed}`,
      meta: {
        kind: 'claim',
        id: r.claim_id,
        namespace: r.namespace || projectKey,
        title: sliceSafeChars(scrubSecrets(r.claim_key || r.claim_type || '项目记忆'), 120),
        relPath: '',
        lines: '',
        snippet: sliceSafeChars(scrubbed.replace(/\s+/g, ' ').trim(), 220),
        offsiteRef: null
      }
    };
  });

  const searched = queryHint
    ? searchKnowledgeAndClaims(knowledgeDb, queryHint, { limit: 3 })
    : { claims: [], docs: [], linkedDocs: [] };

  const disambiguatedLinked = (searched.linkedDocs ?? []).filter(d => d.ambiguityCount <= 1).slice(0, 2);
  const allDocCandidates = [...(searched.docs ?? []), ...disambiguatedLinked];
  const docItems = allDocCandidates
    .filter(d => !isPrivatePath(d.relPath, { checkFilesystem: false }))
    .map(documentCitationItem);

  const p0 = packItems(globalClaimItems, tier0Budget);
  const t0 = p0.lines;
  const kept0 = p0.kept;
  if (globalClaimItems.length > 0 && t0.length === 0 && tier0Budget >= 32) {
    t0.push(truncateUtf8Safe(globalClaimItems[0].line, tier0Budget - 1));
    kept0.push(globalClaimItems[0].meta);
  }
  const p1 = packItems(projClaimItems, tier1Budget);
  const t1 = p1.lines;
  const kept1 = p1.kept;
  const p2 = packItems(docItems, tier2Budget);
  const t2 = p2.lines;
  const kept2 = p2.kept;

  // Query-matched isolated chat:auto hits ONLY (after canonical Tier 0/1 and Obsidian docs, max 2 items, zero pollution)
  const usedTier2Bytes = t2.reduce((acc, line) => acc + Buffer.byteLength(line + '\n', 'utf8'), 0);
  const autoClaimBudget = Math.max(0, tier2Budget - usedTier2Bytes);
  const autoMatchedItems = (searched.claims ?? [])
    .filter(c => c.namespace === 'chat:auto' && c.status === 'active')
    .slice(0, 2)
    .map(c => {
      const scrubbed = scrubSecrets(c.text);
      return {
        line: `- [自动补充] ${scrubbed}`,
        meta: {
          kind: 'claim',
          id: c.claim_id,
          namespace: 'chat:auto',
          title: sliceSafeChars(scrubSecrets(c.claim_key || '自动补充记忆'), 120),
          relPath: '',
          lines: '',
          snippet: sliceSafeChars(scrubbed.replace(/\s+/g, ' ').trim(), 220),
          offsiteRef: null
        }
      };
    });
  const pAuto = autoClaimBudget >= 64 ? packItems(autoMatchedItems, autoClaimBudget) : { lines: [], kept: [] };

  const sections = [];
  if (t0.length) sections.push(`【全局铁律（Tier 0）】\n${t0.join('\n')}`);
  if (t1.length) sections.push(`【当前项目共同记忆（${projectKey}）】\n${t1.join('\n')}`);
  if (t2.length) sections.push(`【相关知识库片段（0-VRAM FTS5）】\n${t2.join('\n')}`);
  if (pAuto.lines.length) sections.push(`【自动补充记忆（隔离池·按需命中）】\n${pAuto.lines.join('\n')}`);

  let text = scrubSecrets(sections.join('\n\n'));
  text = truncateUtf8Safe(text, budgetBytes);

  // Build up to 6 most relevant citations actually injected into context (docs -> query-matched project claims -> project claims -> global claims)
  const searchedClaimIds = new Set((searched.claims ?? []).map(c => c.claim_id));
  const orderedProjectCitations = [
    ...kept1.filter(c => searchedClaimIds.has(c.id)),
    ...kept1.filter(c => !searchedClaimIds.has(c.id))
  ];
  const citations = [];
  const seenCiteKeys = new Set();
  for (const cand of [...kept2, ...orderedProjectCitations, ...kept0]) {
    if (!cand || !cand.id) continue;
    if (cand.kind === 'doc' && !cand.relPath) continue;
    const key = `${cand.kind}:${cand.id}`;
    if (seenCiteKeys.has(key)) continue;
    seenCiteKeys.add(key);
    citations.push(cand);
    if (citations.length >= 6) break;
  }

  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    counts: { global: t0.length, project: t1.length, docs: t2.length },
    citations
  };
}

export function getKnowledgeOverview(knowledgeDb) {
  const totalDocs = knowledgeDb.prepare('SELECT COUNT(*) AS n FROM documents').get()?.n ?? 0;
  const totalChunks = knowledgeDb.prepare('SELECT COUNT(*) AS n FROM chunks').get()?.n ?? 0;
  const activeClaims = knowledgeDb.prepare(`SELECT COUNT(*) AS n FROM claims WHERE status = 'active' AND valid_to IS NULL`).get()?.n ?? 0;
  const totalClaims = knowledgeDb.prepare('SELECT COUNT(*) AS n FROM claims').get()?.n ?? 0;
  const byNs = knowledgeDb.prepare(`
    SELECT namespace, COUNT(*) AS count FROM claims WHERE status = 'active' AND valid_to IS NULL GROUP BY namespace ORDER BY count DESC
  `).all();
  const metas = Object.fromEntries(
    knowledgeDb.prepare('SELECT key, value, updated_at FROM sync_meta').all().map(r => {
      try { return [r.key, { ...JSON.parse(r.value), updatedAt: r.updated_at }]; } catch { return [r.key, { raw: r.value, updatedAt: r.updated_at }]; }
    })
  );
  return { totalDocs, totalChunks, activeClaims, totalClaims, byNs, metas };
}

const EPISODE_PRIVATE_SUBSTRING_RE = /(?:健康|房租|体检|用药|病历|體檢|病歷|用藥|(?<![A-Za-z])medical(?![A-Za-z])|(?<![A-Za-z])rent(?=[-_.\d\\/])(?![A-Za-z]))/i;

const EPISODE_PRIVATE_TOKEN_PATTERNS = [
  /私人目录|个人档案|家庭档案|_secrets|\.secrets|\.sandbox-secrets|\.ssh|\.aws/i,
  // Bare/relative private filenames (preserving .env.example / .env.sample / .env.template)
  /(?<![A-Za-z0-9_.-])\.env(?!(?:\.(?:example|sample|template))(?![A-Za-z0-9_.-]))(?:\.[A-Za-z0-9_-]+)*(?![A-Za-z0-9_.-])/i,
  /(?<![A-Za-z0-9_.-])(?:auth|oauth_creds)\.json(?![A-Za-z0-9_.-])/i,
  /(?<![A-Za-z0-9_.-])(?:daemon|session)\.token(?![A-Za-z0-9_.-])/i,
  /(?<![A-Za-z0-9_.-])\.cursor[\\/]mcp\.json(?![A-Za-z0-9_.-])/i,
  /(?<![A-Za-z0-9_.-])[A-Za-z0-9._-]*credentials[A-Za-z0-9._-]*\.json(?![A-Za-z0-9_.-])/i,
  /(?<![A-Za-z0-9_.-])[A-Za-z0-9._-]+\.(?:dpapi|pem|key|pfx|p12|kdbx)(?![A-Za-z0-9_.-])/i
];

function extractPathTokensForRiskCheck(text) {
  const tokens = [];
  const rawSpans = [
    ...extractUrlSpans(text, { protocols: ['file'] }),
    ...extractDrivePathSpans(text),
    ...extractUncPathSpans(text),
    ...extractSlashPathSpans(text)
  ];
  for (const sp of rawSpans) {
    const tok = splitTrailingDelimiters(sp.text).token;
    if (tok && !/^(?!file:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i.test(sp.text.trimStart()) && !/^\/\//.test(tok)) {
      tokens.push(tok);
      const stripped = tok.replace(/^[^\p{L}\p{N}._~\\/]+/u, '');
      if (stripped && stripped !== tok && !/^\/\//.test(stripped)) {
        tokens.push(stripped);
      }
    }
  }
  const kvRe =
    /(?:^|[\s"'`(（\[【《「『,;])([^\s"'`()[\]{}（）【】<>《》「」『』,;。：:=!?！？\\/]+)([:=])([^\s"'`<>|，；,;]+)/g;
  let kvm;
  while ((kvm = kvRe.exec(text)) !== null) {
    const key = kvm[1];
    const op = kvm[2];
    const val = splitTrailingDelimiters(kvm[3]).token;
    if (!val) continue;
    if (op === ':' && (val.startsWith('//') || (/^[A-Za-z]$/.test(key) && /^[\\/]/.test(val)))) continue;
    if (/^(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?Z?$/i.test(val) || /^\d+$/.test(val)) continue;
    if (op === ':') {
      const isFileKey = /^(?:file|path|src|source|target|dir|查看|路径|文件)$/i.test(key);
      if (!val.includes('/') && !val.includes('\\') && !isFileKey) continue;
      if (val.includes(':') && !/[\\/]/.test(val)) continue;
    }
    tokens.push(val);
  }
  return tokens;
}

function isPrivateDecodedSegment(seg) {
  const norm = normalizeSecurityText(seg);
  if (!norm) return false;
  if (scrubSecrets(norm) !== norm) return true;
  if (
    EPISODE_PRIVATE_SUBSTRING_RE.test(stripTechHealthWhitelist(norm)) ||
    hasPersonalQualifiedHealthText(norm) ||
    EPISODE_PRIVATE_TOKEN_PATTERNS.some(re => re.test(norm))
  ) {
    return true;
  }
  if (!/^(?:\d{1,2}:){1,2}\d{2}(?:\.\d+)?Z?$/i.test(norm) && isPrivatePath(norm, { checkFilesystem: false })) {
    return true;
  }
  return false;
}

function hasPrivateUrlPayload(url) {
  if (/^http:\/\/127\.0\.0\.1:\d+\//i.test(url)) {
    return !isSafeLoopbackAnchor(url);
  }
  const decoded1 = normalizeSecurityText(decodePercentSequences(url));
  const decoded2 = normalizeSecurityText(decodePercentSequences(decoded1));
  for (const cand of new Set([url, decoded1, decoded2])) {
    try {
      const parsed = new URL(cand);
      let pathPart = decodePercentSequences(parsed.pathname);
      if (parsed.protocol === 'file:') {
        if (parsed.hostname && !/^localhost$/i.test(parsed.hostname)) {
          pathPart = `\\\\${decodePercentSequences(parsed.hostname)}${pathPart.replace(/\//g, '\\')}`;
        } else if (/^\/[A-Za-z]:/.test(pathPart)) {
          pathPart = pathPart.slice(1);
        }
      }
      const parts = new Set([pathPart]);
      for (const [k, v] of parsed.searchParams.entries()) {
        parts.add(k);
        parts.add(v);
        parts.add(decodePercentSequences(v));
      }
      if (parsed.hash) {
        parts.add(decodePercentSequences(parsed.hash.slice(1)));
      }
      for (const part of parts) {
        if (isPrivateDecodedSegment(part)) return true;
        for (const sub of String(part).split(/[\s,;()[\]{}]+/)) {
          if (!sub) continue;
          if (isPrivateDecodedSegment(sub)) return true;
          const symStripped = sub.replace(/^[^\p{L}\p{N}._~\\/]+/u, '');
          if (symStripped && symStripped !== sub && !/^\/\//.test(symStripped) && isPrivateDecodedSegment(symStripped)) {
            return true;
          }
          if (/[\\/]/.test(sub)) {
            const segSymStripped = sub
              .split(/([\\/]+)/)
              .map((segPart, idx) => {
                if (idx % 2 === 1) return segPart;
                if (!segPart || segPart === '.' || segPart === '..' || /^[A-Za-z]:$/.test(segPart)) return segPart;
                return segPart.replace(/^[^\p{L}\p{N}._~]+/u, '');
              })
              .join('');
            if (
              segSymStripped &&
              segSymStripped !== sub &&
              (!/^\/\//.test(segSymStripped) || /^\/\//.test(sub)) &&
              isPrivateDecodedSegment(segSymStripped)
            ) {
              return true;
            }
          }
        }
      }
    } catch {
      if (/^file:\/\//i.test(cand)) {
        if (isPrivatePath(cand, { checkFilesystem: false })) return true;
      } else {
        const suffix = cand.replace(/^https?:\/\/[^/]+/i, '');
        if (isPrivateDecodedSegment(suffix)) return true;
      }
    }
  }
  return false;
}

function hasPrivateReferenceInText(text, sourcePath = null) {
  const normText = normalizeSecurityText(text);
  if (
    EPISODE_PRIVATE_SUBSTRING_RE.test(stripTechHealthWhitelist(normText)) ||
    hasPersonalQualifiedHealthText(normText) ||
    EPISODE_PRIVATE_TOKEN_PATTERNS.some(re => re.test(normText))
  ) {
    return true;
  }
  for (const tok of extractPathTokensForRiskCheck(normText)) {
    if (isPrivatePath(tok, { checkFilesystem: false })) return true;
  }
  for (const um of extractUrlSpans(normText, { protocols: ['http', 'https', 'file'] })) {
    const url = splitTrailingDelimiters(um.text).token;
    if (url && hasPrivateUrlPayload(url)) return true;
  }
  if (sourcePath && typeof sourcePath === 'string') {
    const normSrc = normalizeSecurityText(sourcePath).trim();
    if (normSrc && scrubSecrets(normSrc) !== normSrc) return true;
    if (/^(?:https?|file):\/\//i.test(normSrc)) {
      if (hasPrivateUrlPayload(normSrc)) return true;
    } else {
      if (
        EPISODE_PRIVATE_SUBSTRING_RE.test(stripTechHealthWhitelist(normSrc)) ||
        hasPersonalQualifiedHealthText(normSrc) ||
        EPISODE_PRIVATE_TOKEN_PATTERNS.some(re => re.test(normSrc))
      ) {
        return true;
      }
      if (normSrc && isPrivatePath(normSrc, { checkFilesystem: false })) {
        return true;
      }
    }
  }
  return false;
}

export function searchDocumentHits(knowledgeDb, fts, safeLimit, includeOptIn = false) {
  const visClause = includeOptIn === true ? `d.visibility IN ('default','opt_in')` : `d.visibility = 'default'`;
  return knowledgeDb.prepare(`
    SELECT d.doc_id, d.rel_path, d.title, d.tier, d.source_sha256, d.offsite_ref,
           c.heading, c.content, c.start_line, c.end_line,
           bm25(chunks_fts, 3.0, 2.0, 1.0) AS rank
    FROM chunks_fts
    JOIN chunks c ON c.chunk_id = chunks_fts.rowid
    JOIN documents d ON d.doc_id = c.doc_id
    WHERE chunks_fts MATCH ? AND ${visClause}
    ORDER BY d.tier ASC, rank ASC
    LIMIT ?
  `).all(fts, safeLimit).map(d => ({
    docId: d.doc_id,
    relPath: d.rel_path,
    title: scrubSecrets(d.title ?? ''),
    tier: d.tier,
    sourceSha256: d.source_sha256.slice(0, 12),
    offsiteRef: d.offsite_ref ?? null,
    heading: scrubSecrets(d.heading ?? ''),
    snippet: sliceSafeChars(scrubSecrets(d.content), 420),
    lines: `${d.start_line}-${d.end_line}`
  }));
}

export function documentCitationItem(d) {
  const safeRelPath = sanitizeCitationRelPath(d.relPath);
  const snippetClean = sliceSafeChars(scrubSecrets(d.snippet).replace(/\s+/g, ' ').trim(), 320);
  return {
    line: `- [${d.relPath} | sha:${d.sourceSha256}] ${snippetClean}`,
    meta: {
      kind: 'doc',
      id: d.docId,
      namespace: safeRelPath.includes('/') ? safeRelPath.split('/')[0] : 'docs',
      title: sliceSafeChars(scrubSecrets(d.title || basename(safeRelPath || d.relPath)), 120),
      relPath: safeRelPath,
      lines: String(d.lines || ''),
      snippet: sliceSafeChars(snippetClean, 220),
      offsiteRef: sanitizeCitationOffsiteRef(d.offsiteRef)
    }
  };
}

export function classifyEpisodeRisk(summary, rawText, sourcePath = null) {
  const combined = normalizeSecurityText(`${String(summary ?? '')}\n${String(rawText ?? '')}`);
  const hasRawSecret = scrubSecrets(combined) !== combined;
  const hasRedactedMarker = REDACTED_MARKER_RE.test(combined);
  const hasPrivatePath = hasPrivateReferenceInText(combined, sourcePath);
  const hasInjection = PROMPT_INJECTION_RE.test(combined);
  if (hasRawSecret || hasRedactedMarker || hasPrivatePath || hasInjection) {
    return 'quarantined';
  }
  return 'human_confirm';
}

export function recordEpisode(knowledgeDb, { roomId, projectKey, author = 'owner', summary, rawText, sourcePath = null, sourceSha256 = null }) {
  const episodeId = `ep_${randomUUID().slice(0, 12)}`;
  const candidateId = `cq_${randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const cleanSummary = scrubSecrets(String(summary ?? ''));
  const cleanRaw = scrubSecrets(String(rawText ?? summary ?? ''));
  const riskTier = classifyEpisodeRisk(summary, rawText, sourcePath);
  const groundingMode = sourceSha256 ? 'file_backed' : 'user_decision';
  const proposedNamespace = String(projectKey || 'global');
  const proposedClaimKey = `user-chat-${episodeId}`;

  knowledgeDb.exec('BEGIN IMMEDIATE');
  try {
    knowledgeDb.prepare(`
      INSERT INTO episodes (episode_id, room_id, project_key, author, summary, raw_text, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending_confirm', ?)
    `).run(episodeId, roomId, proposedNamespace, author, cleanSummary, cleanRaw, now);

    knowledgeDb.prepare(`
      INSERT INTO consolidation_queue (
        candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
        proposed_text, content, grounding_mode, source_path, source_sha256,
        verbatim_quote, nli_verdict, risk_tier, status, created_at
      ) VALUES (?, ?, ?, ?, 'decision', ?, ?, ?, ?, ?, ?, 'NOT_ENOUGH_INFO', ?, 'pending', ?)
    `).run(
      candidateId,
      episodeId,
      proposedNamespace,
      proposedClaimKey,
      cleanSummary,
      cleanRaw,
      groundingMode,
      sourcePath,
      sourceSha256,
      sliceSafeChars(cleanSummary, 240),
      riskTier,
      now
    );

    knowledgeDb.exec('COMMIT');
  } catch (err) {
    try { knowledgeDb.exec('ROLLBACK'); } catch {}
    throw err;
  }

  return knowledgeDb.prepare('SELECT * FROM episodes WHERE episode_id = ?').get(episodeId);
}

function runWithAbortSignal(signal, fn) {
  if (signal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = new Error('aborted');
      err.name = 'AbortError';
      rejectPromise(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => fn())
      .then(
        val => {
          signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolvePromise(val);
          }
        },
        err => {
          signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            rejectPromise(err);
          }
        }
      );
  });
}

export async function runSleepConsolidation(knowledgeDb, opts = {}) {
  const {
    gameGuard = null,
    consolidateFn = null,
    limit = 20,
    intervalMs = 200
  } = opts;

  let ownGuard = null;
  const guard = gameGuard ?? (ownGuard = createGameGuardMonitor({ intervalMs }));
  if (ownGuard) {
    await ownGuard.start();
  }

  let processed = 0;
  let promoted = 0;
  let quarantined = 0;
  let deferred = 0;
  let deferredGameActive = false;

  try {
    const signal = guard.getAbortSignal();
    if (guard.isBlocked() || signal?.aborted) {
      return {
        ok: true,
        deferredGameActive: true,
        processed: 0,
        promoted: 0,
        quarantined: 0,
        deferred: 0
      };
    }

    const episodes = typeof consolidateFn === 'function'
      ? knowledgeDb.prepare(`
          SELECT episode_id FROM episodes WHERE status IN ('raw', 'pending_confirm') ORDER BY created_at ASC LIMIT ?
        `).all(limit)
      : knowledgeDb.prepare(`
          SELECT e.* FROM episodes e
          WHERE e.status IN ('raw', 'pending_confirm')
            AND (
              e.status = 'raw'
              OR NOT EXISTS (
                SELECT 1 FROM consolidation_queue cq
                WHERE cq.episode_id = e.episode_id
                  AND cq.nli_verdict = 'SKIPPED_CPU_EXACT'
              )
            )
          ORDER BY e.created_at ASC
          LIMIT ?
        `).all(limit);

    for (const ep of episodes) {
      if (guard.isBlocked() || signal?.aborted) {
        deferredGameActive = true;
        deferred += episodes.length - processed;
        break;
      }

      if (typeof consolidateFn === 'function') {
        try {
          // Earlier callbacks may have yielded to a disposition. Check the live rows
          // locally; neither episode prose nor queue contents belong in the callback.
          const current = knowledgeDb.prepare(`SELECT summary, raw_text, status FROM episodes
            WHERE episode_id = ? AND status IN ('raw', 'pending_confirm')`).get(ep.episode_id);
          if (!current) {
            processed++;
            continue;
          }
          const candidates = knowledgeDb.prepare(`SELECT proposed_text, content, source_path, risk_tier, status
            FROM consolidation_queue WHERE episode_id = ?`).all(ep.episode_id);
          if (classifyEpisodeRisk(current.summary, current.raw_text) === 'quarantined' ||
              candidates.some(c => c.risk_tier === 'quarantined' || c.status === 'quarantined' ||
                classifyEpisodeRisk(c.proposed_text, c.content, c.source_path) === 'quarantined')) {
            processed++;
            quarantined++;
            continue;
          }
          if (candidates.some(c => c.status !== 'pending')) {
            processed++;
            continue;
          }
          const envelope = { episode_id: ep.episode_id, status: current.status };
          const res = await runWithAbortSignal(signal, () => consolidateFn(envelope, { signal }));
          processed++;
          if (res?.quarantined) quarantined++;
          else if (res?.promoted) promoted++;
        } catch (err) {
          if (signal?.aborted || guard.isBlocked() || err?.name === 'AbortError' || err?.message === 'aborted') {
            deferredGameActive = true;
            deferred += Math.max(1, episodes.length - processed);
            break;
          }
          throw err;
        }
      } else {
        // 0-VRAM CPU-only queue triage when no GPU/model callback is provided
        const riskTier = classifyEpisodeRisk(ep.summary, ep.raw_text, null);
        const existingQueue = knowledgeDb
          .prepare('SELECT candidate_id FROM consolidation_queue WHERE episode_id = ? LIMIT 1')
          .get(ep.episode_id);
        if (riskTier === 'quarantined') {
          quarantined++;
          knowledgeDb.prepare(`UPDATE episodes SET status = 'rejected' WHERE episode_id = ?`).run(ep.episode_id);
          if (existingQueue) {
            knowledgeDb.prepare(`UPDATE consolidation_queue SET risk_tier = 'quarantined', status = 'rejected', nli_verdict = 'SKIPPED_CPU_EXACT' WHERE episode_id = ?`)
              .run(ep.episode_id);
          } else {
            knowledgeDb.prepare(`
              INSERT INTO consolidation_queue (
                candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
                proposed_text, content, grounding_mode, nli_verdict, risk_tier, status, created_at
              ) VALUES (?, ?, ?, ?, 'decision', ?, ?, 'user_decision', 'SKIPPED_CPU_EXACT', 'quarantined', 'rejected', ?)
            `).run(
              `cq_${randomUUID().slice(0, 12)}`,
              ep.episode_id,
              ep.project_key || 'global',
              `user-chat-${ep.episode_id}`,
              ep.summary,
              ep.raw_text,
              new Date().toISOString()
            );
          }
        } else {
          if (ep.status === 'raw') {
            knowledgeDb.prepare(`UPDATE episodes SET status = 'pending_confirm' WHERE episode_id = ?`).run(ep.episode_id);
          }
          if (existingQueue) {
            knowledgeDb.prepare(`UPDATE consolidation_queue SET nli_verdict = 'SKIPPED_CPU_EXACT' WHERE episode_id = ?`)
              .run(ep.episode_id);
          } else {
            knowledgeDb.prepare(`
              INSERT INTO consolidation_queue (
                candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
                proposed_text, content, grounding_mode, nli_verdict, risk_tier, status, created_at
              ) VALUES (?, ?, ?, ?, 'decision', ?, ?, 'user_decision', 'SKIPPED_CPU_EXACT', 'human_confirm', 'pending', ?)
            `).run(
              `cq_${randomUUID().slice(0, 12)}`,
              ep.episode_id,
              ep.project_key || 'global',
              `user-chat-${ep.episode_id}`,
              ep.summary,
              ep.raw_text,
              new Date().toISOString()
            );
          }
        }
        processed++;
      }

      if (guard.isBlocked() || signal?.aborted) {
        deferredGameActive = true;
        deferred += Math.max(0, episodes.length - processed);
        break;
      }
    }

    return {
      ok: true,
      deferredGameActive,
      processed,
      promoted,
      quarantined,
      deferred
    };
  } finally {
    if (ownGuard) {
      ownGuard.stop();
    }
  }
}

export const sleepConsolidate = runSleepConsolidation;

export function isShadowChatClaim(claimRow) {
  if (!claimRow || typeof claimRow !== 'object') return false;
  const ns = String(claimRow.namespace ?? '');
  const src = String(claimRow.source_path ?? '');
  return ns.startsWith('chat:') || src.startsWith('chat:');
}

export function listShadowMemoryReview(knowledgeDb, { limit = 50 } = {}) {
  const safeLimit = Number.isFinite(Number(limit)) ? Math.min(200, Math.max(1, Math.trunc(Number(limit)))) : 50;

  const shadowClaims = knowledgeDb.prepare(`
    SELECT claim_id, namespace, claim_key, claim_type, text, status, grounding_mode, source_path,
           valid_from, valid_to, created_at, updated_at
    FROM claims
    WHERE (namespace LIKE 'chat:%' OR source_path LIKE 'chat:%')
      AND status = 'active'
      AND valid_to IS NULL
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(safeLimit).map(c => ({
    claimId: c.claim_id,
    claim_id: c.claim_id,
    namespace: c.namespace,
    claimKey: c.claim_key,
    claim_key: c.claim_key,
    claimType: c.claim_type,
    claim_type: c.claim_type,
    text: scrubSecrets(c.text),
    status: c.status,
    groundingMode: c.grounding_mode,
    sourcePath: c.source_path ?? null,
    source_path: c.source_path ?? null,
    createdAt: c.created_at,
    created_at: c.created_at,
    updatedAt: c.updated_at,
    updated_at: c.updated_at
  }));

  const consolidationQueue = knowledgeDb.prepare(`
    SELECT candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
           proposed_text, content, grounding_mode, source_path, nli_verdict, risk_tier, status, created_at
    FROM consolidation_queue
    WHERE status = 'pending'
       OR (risk_tier = 'quarantined' AND status != 'promoted')
    ORDER BY CASE WHEN risk_tier = 'quarantined' THEN 1 ELSE 0 END ASC, created_at DESC
    LIMIT ?
  `).all(safeLimit).map(r => {
    const isQuarantined = r.risk_tier === 'quarantined' || r.status === 'quarantined';
    return {
      candidateId: r.candidate_id,
      candidate_id: r.candidate_id,
      episodeId: r.episode_id ?? null,
      episode_id: r.episode_id ?? null,
      proposedNamespace: r.proposed_namespace,
      proposed_namespace: r.proposed_namespace,
      proposedClaimKey: r.proposed_claim_key,
      proposed_claim_key: r.proposed_claim_key,
      proposedType: r.proposed_type,
      proposed_type: r.proposed_type,
      proposedText: scrubSecrets(r.proposed_text || r.content || ''),
      proposed_text: scrubSecrets(r.proposed_text || r.content || ''),
      groundingMode: r.grounding_mode,
      nliVerdict: r.nli_verdict,
      nli_verdict: r.nli_verdict,
      riskTier: r.risk_tier,
      risk_tier: r.risk_tier,
      status: r.status,
      locked: isQuarantined,
      createdAt: r.created_at,
      created_at: r.created_at
    };
  });

  return { shadowClaims, consolidationQueue };
}

export function retireShadowClaim(knowledgeDb, claimId) {
  const cleanId = String(claimId ?? '').trim();
  if (!cleanId) {
    return { ok: false, status: 400, reason: 'invalid_claim_id', error: 'claimId 不能为空' };
  }
  const existing = knowledgeDb.prepare('SELECT * FROM claims WHERE claim_id = ?').get(cleanId);
  if (!existing) {
    return { ok: false, status: 404, reason: 'not_found', error: '未找到对应的影子记忆条目' };
  }
  if (!isShadowChatClaim(existing)) {
    return {
      ok: false,
      status: 403,
      reason: 'forbidden_original_claim',
      error: '禁止在手机端移除原始共同记忆或 Obsidian 迁移条目，仅允许归档聊天影子记忆'
    };
  }
  if (existing.status !== 'active' || existing.valid_to != null) {
    return {
      ok: true,
      claimId: cleanId,
      retired: true,
      alreadyRetired: true,
      status: 'retired',
      dbStatus: existing.status,
      validTo: existing.valid_to
    };
  }
  const nowIso = new Date().toISOString();
  knowledgeDb.exec('BEGIN IMMEDIATE');
  try {
    knowledgeDb.prepare(`
      UPDATE claims
      SET status = 'historical', valid_to = ?, updated_at = ?
      WHERE claim_id = ? AND (namespace LIKE 'chat:%' OR source_path LIKE 'chat:%')
    `).run(nowIso, nowIso, cleanId);
    knowledgeDb.exec('COMMIT');
  } catch (err) {
    try { knowledgeDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return {
    ok: true,
    claimId: cleanId,
    retired: true,
    alreadyRetired: false,
    status: 'retired',
    dbStatus: 'historical',
    validTo: nowIso
  };
}

export function decideConsolidationCandidate(knowledgeDb, candidateId, decision) {
  const cleanId = String(candidateId ?? '').trim();
  if (!cleanId) {
    return { ok: false, status: 400, reason: 'invalid_candidate_id', error: 'candidateId 不能为空' };
  }
  if (decision !== 'approve' && decision !== 'dismiss') {
    return { ok: false, status: 400, reason: 'invalid_decision', error: 'decision 必须为 approve 或 dismiss' };
  }
  if (decision === 'approve') {
    const row = knowledgeDb.prepare('SELECT * FROM consolidation_queue WHERE candidate_id = ?').get(cleanId);
    if (!row) {
      return { ok: false, status: 404, reason: 'not_found', error: '未找到对应的待归并候选项' };
    }
    const liveRisk = classifyEpisodeRisk(row.proposed_text, row.content, row.source_path);
    if (row.risk_tier === 'quarantined' || row.status === 'quarantined' || liveRisk === 'quarantined') {
      return {
        ok: false,
        status: 403,
        reason: 'quarantined_blocked',
        error: '高风险隔离项禁止手机一键晋升，请桌面复核'
      };
    }
    if (row.status !== 'pending') {
      return {
        ok: false,
        status: 409,
        reason: 'already_decided',
        error: `该候选项已处理（当前状态：${row.status}）`
      };
    }

    const nowIso = new Date().toISOString();
    const cleanText = scrubSecrets(String(row.proposed_text || row.content || '').trim());
    if (!cleanText) {
      return { ok: false, status: 400, reason: 'empty_candidate', error: '候选项内容为空，无法晋升' };
    }
    const claimId = `clm_${randomUUID().slice(0, 12)}`;
    const ns = 'chat:consolidated';
    const claimKey = row.proposed_claim_key || `consolidated-${cleanId}`;
    const claimType = row.proposed_type || 'decision';
    const sourcePath = `chat:consolidated/${cleanId}`;

    knowledgeDb.exec('BEGIN IMMEDIATE');
    try {
      const fresh = knowledgeDb.prepare('SELECT status, risk_tier FROM consolidation_queue WHERE candidate_id = ?').get(cleanId);
      if (!fresh || fresh.risk_tier === 'quarantined') {
        knowledgeDb.exec('ROLLBACK');
        return {
          ok: false,
          status: 403,
          reason: 'quarantined_blocked',
          error: '高风险隔离项禁止手机一键晋升，请桌面复核'
        };
      }
      if (fresh.status !== 'pending') {
        knowledgeDb.exec('ROLLBACK');
        return { ok: false, status: 409, reason: 'already_decided', error: '该候选项已被其他操作处理' };
      }

      knowledgeDb.prepare(`
        UPDATE claims
        SET status = 'superseded', valid_to = ?, updated_at = ?
        WHERE namespace = ? AND claim_key = ? AND status = 'active' AND valid_to IS NULL
      `).run(nowIso, nowIso, ns, claimKey);

      knowledgeDb.prepare(`
        INSERT INTO claims (
          claim_id, namespace, claim_key, claim_type, text, tokenized, status,
          grounding_mode, source_path, valid_from, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'user_decision', ?, ?, ?, ?)
      `).run(
        claimId,
        ns,
        claimKey,
        claimType,
        cleanText,
        tokenizeForFts(`${claimKey} ${cleanText}`),
        sourcePath,
        nowIso,
        nowIso,
        nowIso
      );

      knowledgeDb.prepare(`UPDATE consolidation_queue SET status = 'promoted' WHERE candidate_id = ?`).run(cleanId);
      if (row.episode_id) {
        knowledgeDb.prepare(`UPDATE episodes SET status = 'promoted' WHERE episode_id = ?`).run(row.episode_id);
      }
      knowledgeDb.exec('COMMIT');
    } catch (err) {
      try { knowledgeDb.exec('ROLLBACK'); } catch {}
      throw err;
    }

    const claim = knowledgeDb.prepare('SELECT * FROM claims WHERE claim_id = ?').get(claimId);
    return {
      ok: true,
      candidateId: cleanId,
      decision: 'approve',
      status: 'promoted',
      claim: claim
        ? {
            claimId: claim.claim_id,
            claim_id: claim.claim_id,
            namespace: claim.namespace,
            claimKey: claim.claim_key,
            claimType: claim.claim_type,
            text: scrubSecrets(claim.text),
            status: claim.status,
            sourcePath: claim.source_path,
            createdAt: claim.created_at
          }
        : null
    };
  }

  // decision === 'dismiss'
  knowledgeDb.exec('BEGIN IMMEDIATE');
  try {
    const row = knowledgeDb.prepare('SELECT episode_id, status FROM consolidation_queue WHERE candidate_id = ?').get(cleanId);
    if (row?.status !== 'pending') {
      knowledgeDb.exec('ROLLBACK');
      if (!row) return { ok: false, status: 404, reason: 'not_found', error: '未找到对应的待归并候选项' };
      if (row.status === 'promoted') return { ok: false, status: 409, reason: 'already_promoted', error: '该候选项已晋升，无法忽略' };
      return { ok: false, status: 409, reason: 'already_decided', error: '该候选项已处理' };
    }
    knowledgeDb.prepare(`UPDATE consolidation_queue SET status = 'rejected' WHERE candidate_id = ? AND status = 'pending'`).run(cleanId);
    if (row.episode_id) {
      knowledgeDb.prepare(`UPDATE episodes SET status = 'rejected' WHERE episode_id = ? AND status IN ('raw','pending_confirm')`).run(row.episode_id);
    }
    knowledgeDb.exec('COMMIT');
  } catch (err) {
    try { knowledgeDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return {
    ok: true,
    candidateId: cleanId,
    decision: 'dismiss',
    status: 'rejected'
  };
}

class KnowledgeSyncConfigError extends Error {}

class KnowledgeSyncRunError extends Error {}

export async function runKnowledgeSyncCli(argv = process.argv.slice(2), env = process.env) {
  let runSleep = false;
  let runSync = false;
  let limit = 20;
  let dataDirArg = null;
  let configArg = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--sleep' || arg === '--consolidate' || arg === '--sleep-consolidation') {
      runSleep = true;
    } else if (arg === '--sync') {
      runSync = true;
    } else if (arg === '--all') {
      runSync = true;
      runSleep = true;
    } else if (arg === '--limit' && i + 1 < argv.length) {
      const parsed = Number.parseInt(String(argv[++i]), 10);
      if (Number.isInteger(parsed)) limit = Math.max(1, Math.min(500, parsed));
    } else if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isInteger(parsed)) limit = Math.max(1, Math.min(500, parsed));
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDirArg = String(argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      dataDirArg = arg.slice('--data-dir='.length);
    } else if (arg === '--config' && i + 1 < argv.length) {
      configArg = String(argv[++i]);
    } else if (arg.startsWith('--config=')) {
      configArg = arg.slice('--config='.length);
    }
  }

  if (!runSleep && !runSync) {
    runSync = true;
  }

  const configPath = resolve(configArg || env?.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json'));
  const dataDir = resolve(dataDirArg || env?.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'));
  let teamConfig;
  try {
    teamConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) throw new KnowledgeSyncConfigError('config_invalid_json');
    throw new KnowledgeSyncConfigError(err.code === 'ENOENT' ? 'config_not_found' : 'config_unreadable');
  }
  if (!teamConfig || typeof teamConfig !== 'object' || Array.isArray(teamConfig)) {
    throw new KnowledgeSyncConfigError('config_not_object');
  }
  let ledgers;
  let output;
  const out = {};
  try {
    ledgers = openLedgers(dataDir, teamConfig);
    if (runSync) {
      const configuredManifest = teamConfig.sourcesReadOnly?.migrationManifest;
      const manifestPath = typeof configuredManifest === 'string'
        ? (configuredManifest.trim() ? resolve(TEAM_ROOT, configuredManifest) : undefined)
        : configuredManifest;
      const wm = syncWorkMemoryReadOnly(ledgers.knowledgeDb, teamConfig.sourcesReadOnly?.workMemoryDb,
        manifestPath === undefined ? {} : { manifestPath });
      const extraFiles = Array.isArray(teamConfig.sourcesReadOnly?.extraFiles)
        ? teamConfig.sourcesReadOnly.extraFiles.filter(Boolean)
        : [];
      const obOpts = {
        ...(teamConfig.sourcesReadOnly?.offsiteJson ? { offsiteJsonPath: teamConfig.sourcesReadOnly.offsiteJson } : {}),
        allowedSubdirs: Array.isArray(teamConfig.sourcesReadOnly?.obsidianAllowedSubdirs)
          ? teamConfig.sourcesReadOnly.obsidianAllowedSubdirs
          : [],
        ...(typeof teamConfig.sourcesReadOnly?.obsidianIncludeRootFiles === 'boolean'
          ? { includeRootFiles: teamConfig.sourcesReadOnly.obsidianIncludeRootFiles }
          : {})
      };
      const ob = syncObsidianShadow(
        ledgers.knowledgeDb,
        teamConfig.sourcesReadOnly?.obsidianRoot,
        extraFiles,
        obOpts
      );
      out.workMemory = wm;
      out.obsidian = ob;
    }

    if (runSleep) {
      out.sleepConsolidation = await runSleepConsolidation(ledgers.knowledgeDb, { intervalMs: 200, limit });
    }

    output = JSON.stringify(out, null, 2);
  } catch {
    throw new KnowledgeSyncRunError(ledgers ? 'knowledge_sync_failed' : 'knowledge_ledger_open_failed');
  } finally {
    try { ledgers?.close(); } catch { throw new KnowledgeSyncRunError('knowledge_ledger_close_failed'); }
  }
  console.log(output);
  return out;
}

// Standalone CLI runner: `node lib/knowledge-sync.mjs`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runKnowledgeSyncCli();
  } catch (err) {
    if (!(err instanceof KnowledgeSyncConfigError) && !(err instanceof KnowledgeSyncRunError)) throw err;
    console.error(err.message);
    process.exitCode = 1;
  }
}

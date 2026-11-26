// Full-auto shadow memory distillation, dedup/conflict merge, and strict anti-pollution isolation.
// Uses a single read-only toolless subscription fast-model pass (0 VRAM, never Opus/Fable,
// zero auto-retry, never mutates external read-only note vaults or DBs, writes ONLY to the
// isolated `chat:auto` namespace).
// Security & fidelity guarantees:
// 1. Messages and non-episode claims are screened locally before prompt assembly.
//    Pending /remember episodes are settled locally, not used as cloud prompt inputs.
// 2. Exact verbatim preservation: the model selects a source-qualified message reference (never trusted to rewrite
//    user intent); local code reads and stores the user's exact complete original message + room/seq
//    provenance, eliminating negation-flip bugs (e.g. "不要" -> "要") and scope drift.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackendPrompt, safeModelId } from './cli-runner.mjs';
import { classifyEpisodeRisk, isShadowChatClaim } from './knowledge-sync.mjs';
import { scrubSecrets } from './private-path.mjs';
import { tokenizeForFts } from './tokenizer.mjs';
import { chatIntakeEnabled, clearCommittedChat, collectLocalChat, eligibleText, getChatIntakeStatus, hasPrivateChatContent, openChatIntake, readChatCursor } from './local-chat-intake.mjs';

export const AUTO_MEMORY_NAMESPACE = 'chat:auto';
export const MAX_VERBATIM_MEMORY_CHARS = 280;

export const DEFAULT_AUTO_MEMORY_CONFIG = Object.freeze({
  enabled: true,
  autoChatDistill: false,
  dailyLocalHour: 3,
  dailyLocalMinute: 30,
  minIntervalHours: 12,
  maxMessagesPerRun: 80,
  maxTranscriptChars: 12000,
  maxExtractedItems: 3,
  maxActiveAutoClaims: 30,
  autoExpireDays: 90,
  preferredBackends: ['agy-hydrogen', 'grok-fast', 'agy-neon', 'grok-main']
});

const ALLOWED_TOPICS = new Set([
  'global',
  'main',
  'dev',
  'creative',
  'workflow-engine',
  'tooling',
  'desktop-hw',
  'network'
]);

const ALLOWED_CLAIM_TYPES = new Set(['preference', 'decision', 'lesson', 'blocker']);
const SAFE_AUTO_EXECUTORS = new Set(['agy', 'grok']);
const FORBIDDEN_AUTO_MODEL_RE = /opus|fable/i;

// Deterministic ephemeral / low-value noise patterns that must never pollute long-term memory.
const EPHEMERAL_NOISE_PATTERNS = [
  /[?？]\s*$/,
  /\b(?:sha-?256|commit\s+[0-9a-f]{7,}|pid\s*[=:]?\s*\d+|exit\s*code\s*\d+|versioncode\s*[=:]?\s*\d+)\b/i,
  /\b[0-9a-f]{32,64}\b/i,
  /(?:报错日志|堆栈信息|刚刚试了|今天先这样|临时测试|等一下再|先试一下|正在运行|跑完测试|重启一下|帮我看看|查一下|测试通过了|已重启|已推送|截图发你)/,
  /^(?:好的|收到|嗯嗯|谢谢|行|可以|明白|没问题|ok|okay|thanks|thx)[\s!！。.~～]*$/i
];

const NEGATION_TOKEN_RE = /(?:不要|不用|不得|不可|不能|不再|别|勿|严禁|禁止|排除|取消|关闭|停止|不|\bno\b|\bnot\b|\bnever\b|\bdon'?t\b|\bdo not\b|\bavoid\b)/gi;

export function resolveAutoMemoryConfig(teamConfig = {}) {
  const raw = teamConfig?.autoMemory && typeof teamConfig.autoMemory === 'object'
    ? teamConfig.autoMemory
    : {};
  const clampInt = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  };
  const preferredBackends = Array.isArray(raw.preferredBackends) && raw.preferredBackends.length > 0
    ? raw.preferredBackends.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
    : [...DEFAULT_AUTO_MEMORY_CONFIG.preferredBackends];

  return {
    enabled: raw.enabled !== false,
    autoChatDistill: raw.autoChatDistill === true,
    dailyLocalHour: clampInt(raw.dailyLocalHour, 0, 23, DEFAULT_AUTO_MEMORY_CONFIG.dailyLocalHour),
    dailyLocalMinute: clampInt(raw.dailyLocalMinute, 0, 59, DEFAULT_AUTO_MEMORY_CONFIG.dailyLocalMinute),
    minIntervalHours: clampInt(raw.minIntervalHours, 1, 168, DEFAULT_AUTO_MEMORY_CONFIG.minIntervalHours),
    maxMessagesPerRun: clampInt(raw.maxMessagesPerRun, 5, 300, DEFAULT_AUTO_MEMORY_CONFIG.maxMessagesPerRun),
    maxTranscriptChars: clampInt(raw.maxTranscriptChars, 1000, 40000, DEFAULT_AUTO_MEMORY_CONFIG.maxTranscriptChars),
    maxExtractedItems: Math.min(3, clampInt(raw.maxExtractedItems, 1, 10, DEFAULT_AUTO_MEMORY_CONFIG.maxExtractedItems)),
    maxActiveAutoClaims: clampInt(raw.maxActiveAutoClaims, 5, 100, DEFAULT_AUTO_MEMORY_CONFIG.maxActiveAutoClaims),
    autoExpireDays: clampInt(raw.autoExpireDays, 7, 365, DEFAULT_AUTO_MEMORY_CONFIG.autoExpireDays),
    preferredBackends
  };
}

function getSyncMeta(knowledgeDb, key) {
  try {
    const row = knowledgeDb.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key);
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

function setSyncMeta(knowledgeDb, key, value, nowIso = new Date().toISOString()) {
  knowledgeDb.prepare(`
    INSERT INTO sync_meta (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(key, String(value), nowIso);
}

function normalizeForDedup(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function negationSignature(text) {
  const matches = String(text ?? '').normalize('NFKC').match(NEGATION_TOKEN_RE);
  return matches ? matches.map(m => m.toLowerCase()).join('|') : '';
}

function bigramsOf(normalized) {
  const s = String(normalized ?? '');
  const set = new Set();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

function isNearDuplicateText(a, b) {
  const na = normalizeForDedup(a);
  const nb = normalizeForDedup(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Never treat opposite-polarity statements (e.g. "不要自动发送" vs "要自动发送") as duplicates!
  if (negationSignature(a) !== negationSignature(b)) return false;
  if (na.length >= 10 && nb.length >= 10 && (na.includes(nb) || nb.includes(na))) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    if (ratio >= 0.85) return true;
  }
  const sa = bigramsOf(na);
  const sb = bigramsOf(nb);
  if (sa.size === 0 || sb.size === 0) return false;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  const jaccard = inter / (sa.size + sb.size - inter);
  return jaccard >= 0.82;
}

// Local pre-send privacy & credential firewall: anything quarantined MUST NEVER leave localhost.
export function isSafeForCloudPrompt(text, extraText = '', sourcePath = null) {
  const raw = String(text ?? '').trim();
  if (!raw || hasPrivateChatContent(raw) || hasPrivateChatContent(extraText)) return false;
  return classifyEpisodeRisk(raw, String(extraText ?? ''), sourcePath) !== 'quarantined';
}

export function isEphemeralOrNoiseMemory(text) {
  const trimmed = String(text ?? '').trim();
  const norm = normalizeForDedup(trimmed);
  if (norm.length < 8 || trimmed.length > MAX_VERBATIM_MEMORY_CHARS) return true;
  return EPHEMERAL_NOISE_PATTERNS.some(re => re.test(trimmed));
}

// Strict exact verbatim check (zero fuzzy tolerance — prevents 1-char negation flips like "不要" -> "要").
export function isExactVerbatimHumanMessage(candidateText, humanMessages = []) {
  const target = normalizeForDedup(candidateText);
  if (target.length < 8) return false;
  for (const msg of humanMessages) {
    const normMsg = normalizeForDedup(msg?.content ?? msg);
    if (normMsg && normMsg === target) return true;
  }
  return false;
}

function sanitizeSlugKey(raw, topic = 'general') {
  const safeTopic = ALLOWED_TOPICS.has(topic) ? topic : 'general';
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^auto-/, '')
    .slice(0, 56);
  if (cleaned.length >= 3) {
    return cleaned.startsWith(`${safeTopic}-`)
      ? `auto-${cleaned}`
      : `auto-${safeTopic}-${cleaned}`;
  }
  return `auto-${safeTopic}-${randomUUID().slice(0, 10)}`;
}

export function pickAutoMemoryBackend(teamDb, teamConfig, cfg = resolveAutoMemoryConfig(teamConfig), now = new Date()) {
  const backends = teamConfig?.backends ?? {};
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const bucketRows = new Map(
    teamDb.prepare('SELECT bucket_id, state, cooldown_until FROM quota_buckets').all()
      .map(r => [r.bucket_id, r])
  );

  for (const backendId of cfg.preferredBackends) {
    const b = backends[backendId];
    if (!b || !SAFE_AUTO_EXECUTORS.has(b.executor)) continue;
    if ([backendId, b.model, b.bucket, b.label].some(v => FORBIDDEN_AUTO_MODEL_RE.test(String(v ?? '')))) {
      continue;
    }
    const bucket = b.bucket ? bucketRows.get(b.bucket) : null;
    if (bucket) {
      if (bucket.state === 'exhausted') continue;
      if (bucket.state === 'cooldown' && bucket.cooldown_until && bucket.cooldown_until > nowIso) {
        continue;
      }
    }
    return { backendId, backend: { id: backendId, ...b } };
  }
  return null;
}

export function collectPendingChatContext(teamDb, knowledgeDb, cfg, teamMentions = []) {
  const cursor = readChatCursor(knowledgeDb, 'auto_memory_last_seq');
  const lastSeq = cursor.completed;

  const rooms = teamDb.prepare(`
    SELECT room_id, title, short_title, project_key, COALESCE(is_guest, 0) AS is_guest, COALESCE(room_kind, 'owner') AS room_kind
    FROM rooms
  `).all();
  const roomsById = new Map(rooms.map(r => [r.room_id, r]));

  const rows = teamDb.prepare(`
    SELECT m.seq, m.room_id, m.role_id, m.sender_kind, m.sender_name, m.content, m.created_at,
      CASE WHEN json_valid(m.meta_json) THEN json_type(m.meta_json)='object'
        AND NOT EXISTS (SELECT 1 FROM json_each(m.meta_json)
          WHERE key NOT IN ('attachments','docAttachments','mentionTruncatedCount','dispatchedRoles','truncatedRoles'))
      ELSE 0 END AS owner_meta
    FROM messages m
    JOIN rooms r ON r.room_id = m.room_id
    WHERE m.seq > ? AND (m.seq > ? OR m.seq IN (SELECT value FROM json_each(?)))
      AND m.sender_kind IN ('human', 'agent')
      AND COALESCE(r.is_guest, 0) = 0
      AND COALESCE(r.room_kind, 'owner') != 'guest_sandbox'
    ORDER BY m.seq ASC
    LIMIT ?
  `).all(cursor.completed, cursor.through, JSON.stringify(cursor.deferred), cfg.maxMessagesPerRun);

  const filteredMessages = [];
  const humanMessages = [];
  let maxSeq = lastSeq;
  let preFilteredPrivateCount = 0;

  for (const row of rows) {
    if (Number(row.seq) > maxSeq) maxSeq = Number(row.seq);
    const content = String(row.content ?? '').trim();
    if (!content) continue;
    if (/^\/(?:pause|swap-master)\b/i.test(content)) continue;
    // Local pre-send privacy firewall: private/secret/injection messages NEVER leave localhost!
    if (!isSafeForCloudPrompt(content, row.sender_name ?? '', null)) {
      preFilteredPrivateCount++;
      continue;
    }
    if ((row.sender_kind === 'human' && (!row.owner_meta || row.role_id != null)) ||
        !eligibleText(row.content, teamMentions, row.sender_kind === 'human' ? MAX_VERBATIM_MEMORY_CHARS : Infinity)) continue;
    filteredMessages.push(row);
    if (row.sender_kind === 'human') {
      humanMessages.push(row);
    }
  }

  const pendingEpisodes = knowledgeDb.prepare(`
    SELECT * FROM episodes
    WHERE status IN ('raw', 'pending_confirm') AND author='owner'
    ORDER BY created_at ASC
    LIMIT 30
  `).all();

  // Episode-derived claims participate in local deduplication only.
  const rawClaims = knowledgeDb.prepare(`
    SELECT claim_id, namespace, claim_key, claim_type, text, source_path, status
    FROM claims
    WHERE status = 'active' AND valid_to IS NULL
      AND COALESCE(source_path,'') NOT GLOB 'chat:auto/remember/*'
      AND COALESCE(source_path,'') NOT GLOB 'chat:*/ep_*'
      AND NOT EXISTS (SELECT 1 FROM consolidation_queue q
        WHERE claims.source_path GLOB 'chat:consolidated/*' AND q.episode_id IS NOT NULL
        AND q.candidate_id=substr(claims.source_path,length('chat:consolidated/')+1))
    ORDER BY CASE WHEN namespace = 'chat:auto' OR source_path LIKE 'chat:auto/%' THEN 0 ELSE 1 END ASC, updated_at DESC
    LIMIT 80
  `).all();

  const existingClaims = rawClaims.filter(c => isSafeForCloudPrompt(c.text, c.claim_key, c.source_path));

  return {
    lastSeq,
    deferred: cursor.deferred,
    maxSeq,
    roomsById,
    messages: filteredMessages,
    humanMessages,
    pendingEpisodes,
    existingClaims,
    preFilteredPrivateCount
  };
}

function cloudPromptTopic(topic) {
  return ALLOWED_TOPICS.has(topic) ? topic : 'global';
}

function messageRef(message) {
  if (!Number.isSafeInteger(message?.seq)) return null;
  if (message.seq > 0 && !message.provider) return 'team:' + message.seq;
  if (message.seq < 0 && /^(?:codex-(?:cli|desktop)|gemini|antigravity|grok)$/.test(message.provider) &&
      /^[0-9a-f]{64}$/.test(message.event)) return message.provider + ':' + -message.seq;
  return null;
}

export function buildAutoMemoryPrompt({
  roomsById,
  messages = [],
  existingClaims = [],
  visibleMessages = [],
  teamMentions = [],
  maxItems = 3,
  maxTranscriptChars = 12000
}) {
  // Recheck claims and messages before projecting them into the cloud prompt.
  const claimLines = [];
  for (const c of existingClaims) {
    if (!eligibleText(c?.text, c?.source_path?.startsWith('chat:auto/local/') ? null : teamMentions, Infinity)) continue;
    if (!isSafeForCloudPrompt(c?.text, c?.claim_key, c?.source_path)) continue;
    const editable = c.namespace === AUTO_MEMORY_NAMESPACE ? 'auto_editable' : 'readonly_canonical';
    claimLines.push(`- [${c.claim_id}|${editable}] ${scrubSecrets(c.text).slice(0, 160)}`);
  }

  let usedChars = 0;
  const msgLines = [];
  for (const m of messages) {
    const rawContent = String(m?.content ?? '').trim();
    if (m?.provider && !eligibleText(rawContent)) continue;
    if (!isSafeForCloudPrompt(rawContent, m?.sender_name ?? '', null)) continue;
    const topic = cloudPromptTopic(roomsById?.get?.(m.room_id)?.project_key);
    const who = m.sender_kind === 'human' ? '用户' : 'AI';
    const maxPiece = m.sender_kind === 'human' ? MAX_VERBATIM_MEMORY_CHARS : 180;
    const clean = scrubSecrets(rawContent.replace(/\s+/g, ' ').trim()).slice(0, maxPiece);
    const ref = messageRef(m);
    if (!ref) continue;
    const line = `[#${ref}|topic:${topic}|${who}] ${clean}`;
    if (usedChars + line.length > maxTranscriptChars) break;
    usedChars += line.length;
    msgLines.push(line);
    visibleMessages.push(m);
  }

  return [
    '判断哪些用户原话值得长期记住。本机会按 messageRef 从本轮可见消息中保存完整原文。',
    '',
    '极其严格的挑选标准（必须全部满足才返回）：',
    '1. 只挑选标记为 |用户] 的消息。逐字复制 # 后面的完整来源和编号到 messageRef。',
    ...(visibleMessages.some(m => m.sender_kind === 'agent') ? ['标记为 |AI] 的消息只提供上下文。'] : []),
    '2. 必须严格区分「这次这样做」和「以后默认这样做」、严格区分「询问/探讨/别人建议」和「用户已拍板」。任何询问（如“用 XX 怎么样？”）、临时指令、待定讨论都必须忽略！',
    '3. 只挑选跨会话长期生效的高价值规则：明确长期偏好、已拍板的架构/流程规则、反复踩坑的永久避坑要求。',
    '4. 绝大多数日常聊天都不值得记——宁可返回空数组 {"items":[]}，也绝不凑数。',
    '5. 与已有活跃记忆语义重复的内容直接跳过不要选。',
    '6. 仅当信心极高时输出 `"confidence": "high"`；有任何犹豫请直接不选。',
    '7. 若某条新原话明确推翻了标记为 `auto_editable` 的旧自动记忆，设 `"action": "update"` 并填 `"supersedesClaimId"`；标记为 `readonly_canonical` 的主库条目严禁替代（`supersedesClaimId` 留 `null`）。',
    `8. 本次最多挑选 ${maxItems} 条；无合适内容时必须返回 {"items":[]}。`,
    '9. 只输出纯 JSON 对象，不要 markdown 解释文字。字段格式：',
    '{"items":[{"action":"add|update","messageRef":"来源:编号","topic":"main|dev|creative|tooling|global","claimType":"preference|decision|lesson|blocker","claimKey":"english-kebab-slug","supersedesClaimId":null,"confidence":"high","reason":"为何跨会话长期有效"}]}',
    '',
    '【当前活跃记忆（去重与更新参考）】',
    claimLines.length > 0 ? claimLines.join('\n') : '（暂无）',
    '',
    '【本轮可见消息】',
    msgLines.length > 0 ? msgLines.join('\n') : '（无新增对话）'
  ].join('\n');
}

export function parseAutoMemoryJson(rawText) {
  const cleaned = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return { ok: false, items: [], error: 'empty_output' };

  const candidates = [];
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.push(fenced[1].trim());
  candidates.push(cleaned);
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
        return { ok: true, items: parsed.items, error: '' };
      }
    } catch {}
  }
  return { ok: false, items: [], error: 'invalid_json_output' };
}

export function pruneAutoMemoryPool(knowledgeDb, {
  maxActiveAutoClaims = DEFAULT_AUTO_MEMORY_CONFIG.maxActiveAutoClaims,
  autoExpireDays = DEFAULT_AUTO_MEMORY_CONFIG.autoExpireDays,
  nowIso = new Date().toISOString()
} = {}) {
  const nowMs = Date.parse(nowIso);
  const cutoffIso = Number.isFinite(nowMs)
    ? new Date(nowMs - autoExpireDays * 86400_000).toISOString()
    : null;

  let expiredCount = 0;
  let cappedCount = 0;

  if (cutoffIso) {
    const expiredRes = knowledgeDb.prepare(`
      UPDATE claims
      SET status = 'historical', valid_to = ?, updated_at = ?
      WHERE namespace = ?
        AND source_path LIKE 'chat:auto/%'
        AND grounding_mode = 'session_observed'
        AND status = 'active'
        AND valid_to IS NULL
        AND updated_at < ?
    `).run(nowIso, nowIso, AUTO_MEMORY_NAMESPACE, cutoffIso);
    expiredCount = Number(expiredRes?.changes ?? 0);
  }

  const activeAutoRows = knowledgeDb.prepare(`
    SELECT claim_id
    FROM claims
    WHERE namespace = ?
      AND source_path LIKE 'chat:auto/%'
      AND grounding_mode = 'session_observed'
      AND status = 'active'
      AND valid_to IS NULL
    ORDER BY updated_at DESC, claim_seq DESC
  `).all(AUTO_MEMORY_NAMESPACE);

  if (activeAutoRows.length > maxActiveAutoClaims) {
    const overflow = activeAutoRows.slice(maxActiveAutoClaims);
    const retireStmt = knowledgeDb.prepare(`
      UPDATE claims
      SET status = 'historical', valid_to = ?, updated_at = ?
      WHERE claim_id = ?
    `);
    for (const row of overflow) {
      retireStmt.run(nowIso, nowIso, row.claim_id);
      cappedCount++;
    }
  }

  return { expiredCount, cappedCount };
}

export function purgeAutoMemories(knowledgeDb, options = {}) {
  const includeRemember = Object.hasOwn(options, 'includeRemember') ? options.includeRemember : false;
  if (typeof includeRemember !== 'boolean') {
    return { ok: false, error: 'includeRemember 必须为布尔值' };
  }
  const { nowIso = new Date().toISOString() } = options;
  const sql = includeRemember
    ? `UPDATE claims SET status = 'historical', valid_to = ?, updated_at = ?
       WHERE namespace = ? AND source_path LIKE 'chat:auto/%' AND status = 'active' AND valid_to IS NULL`
    : `UPDATE claims SET status = 'historical', valid_to = ?, updated_at = ?
       WHERE namespace = ? AND source_path LIKE 'chat:auto/%' AND grounding_mode = 'session_observed' AND status = 'active' AND valid_to IS NULL`;

  knowledgeDb.exec('BEGIN IMMEDIATE');
  let retired = 0;
  try {
    const res = knowledgeDb.prepare(sql).run(nowIso, nowIso, AUTO_MEMORY_NAMESPACE);
    retired = Number(res?.changes ?? 0);
    knowledgeDb.exec('COMMIT');
  } catch (err) {
    try { knowledgeDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return {
    ok: true,
    namespace: AUTO_MEMORY_NAMESPACE,
    includeRemember,
    retired,
    purgedAt: nowIso
  };
}

// The knowledge commit is authoritative. A team receipt can arrive (or become writable)
// later, including after a restart. Only unresolved owner promotion cards are eligible.
function reconcileRememberReceipts(teamDb, knowledgeDb, nowIso) {
  const pending = teamDb.prepare(`SELECT action_id, candidate_id FROM pending_actions
    WHERE action_kind='promote_claim' AND status='pending'`).all();
  const terminal = knowledgeDb.prepare(`SELECT status FROM episodes WHERE episode_id=? AND author='owner'
    AND status IN ('promoted','rejected')`);
  const resolve = teamDb.prepare(`UPDATE pending_actions SET status=?, resolved_at=?, resolved_by='auto_memory'
    WHERE action_id=? AND candidate_id=? AND action_kind='promote_claim' AND status='pending'`);
  for (const action of pending) {
    const ep = terminal.get(action.candidate_id);
    if (ep) resolve.run(ep.status === 'promoted' ? 'approved' : 'denied', nowIso, action.action_id, action.candidate_id);
  }
}

function advanceChatCursor(db, cursor, scanned, retriesInSnapshot, quotaDeferred, nowIso) {
  // A concurrent run may have deferred an ID that this snapshot never read for retry.
  const outstanding = cursor.deferred.filter(id => id > scanned || !retriesInSnapshot.includes(id));
  const deferred = [...new Set([...outstanding, ...quotaDeferred])].sort((a, b) => a - b);
  const through = Math.max(scanned, cursor.through);
  const completed = deferred.length ? deferred[0] - 1 : through;
  if (completed > cursor.completed) setSyncMeta(db, cursor.key, completed, nowIso);
  const batchKey = cursor.key + '_deferred_batch';
  if (deferred.length) setSyncMeta(db, batchKey, JSON.stringify({ through, deferred }), nowIso);
  else if (cursor.deferred.length) db.prepare('DELETE FROM sync_meta WHERE key=?').run(batchKey);
}

export function applyAutoMemoryItems(teamDb, knowledgeDb, {
  items = [],
  humanMessages = [],
  allowLegacySeq = true,
  pendingEpisodes = [],
  maxSeq = 0,
  advanceSeqWatermark = true,
  teamDeferred = [],
  localWatermark = null,
  runId = `automem_${randomUUID().slice(0, 10)}`,
  dryRun = false,
  maxItems = DEFAULT_AUTO_MEMORY_CONFIG.maxExtractedItems,
  selectionLimit = maxItems,
  maxActiveAutoClaims = DEFAULT_AUTO_MEMORY_CONFIG.maxActiveAutoClaims,
  autoExpireDays = DEFAULT_AUTO_MEMORY_CONFIG.autoExpireDays,
  nowIso = new Date().toISOString()
} = {}) {
  const humanByRef = new Map();
  const teamOnly = humanMessages.every(m => !m?.provider);
  for (const m of humanMessages) {
    const ref = messageRef(m);
    if (ref && m.sender_kind === 'human') humanByRef.set(ref, m);
  }
  const seenSelectedSeqs = new Set();

  const promotedClaims = [];
  const supersededIds = [];
  const quarantinedItems = [];
  const skippedItems = [];
  let pruned = { expiredCount: 0, cappedCount: 0 };

  const boundedItems = (Array.isArray(items) ? items : []).slice(0, maxItems);

  const runDbUpdates = () => {
    const activeClaims = knowledgeDb.prepare(`
      SELECT claim_id, namespace, claim_key, text, source_path FROM claims
      WHERE status = 'active' AND valid_to IS NULL
    `).all();
    const activeById = new Map(activeClaims.map(c => [c.claim_id, c]));
    const activeTexts = activeClaims.map(c => c.text);
    const available = remainingDailySlots(knowledgeDb, nowIso, maxItems);
    const teamCursor = readChatCursor(knowledgeDb, 'auto_memory_last_seq');
    const localCursor = localWatermark && readChatCursor(knowledgeDb, localWatermark.key);
    const deferTeam = [], deferLocal = [];
    for (const rawItem of boundedItems) {
      if (promotedClaims.length + deferTeam.length + deferLocal.length >= selectionLimit) break;
      if (!rawItem || typeof rawItem !== 'object') continue;
      const action = String(rawItem.action ?? 'add').trim().toLowerCase();
      if (action === 'skip') {
        skippedItems.push({ reason: 'model_skip', messageSeq: rawItem.messageSeq ?? null });
        continue;
      }

      // Ultra-strict bar: ONLY confidence === 'high' is auto-promoted
      const confidence = String(rawItem.confidence ?? '').trim().toLowerCase();
      if (confidence !== 'high') {
        skippedItems.push({ reason: 'not_high_confidence', messageSeq: rawItem.messageSeq ?? null });
        continue;
      }

      let ref = rawItem.messageRef;
      if (Object.hasOwn(rawItem, 'messageSeq')) {
        const legacy = allowLegacySeq && teamOnly && !Object.hasOwn(rawItem, 'messageRef') &&
          Number.isSafeInteger(rawItem.messageSeq) && rawItem.messageSeq > 0;
        ref = legacy ? 'team:' + rawItem.messageSeq : null;
      }
      const sourceMsg = humanByRef.get(ref);
      if (!sourceMsg) {
        skippedItems.push({ reason: 'invalid_or_non_human_message_seq', messageSeq: rawItem.messageSeq ?? null });
        continue;
      }
      const seqNum = sourceMsg.seq;
      const cursor = seqNum > 0 ? teamCursor : localCursor;
      const retries = seqNum > 0 ? teamDeferred : localWatermark?.deferred;
      const id = Math.abs(seqNum);
      if (cursor && id <= cursor.through && !(retries?.includes(id) && cursor.deferred.includes(id))) continue;

      const rawReason = String(rawItem.reason ?? '').trim();
      const topicRaw = String(rawItem.topic ?? rawItem.namespace ?? 'workflow-engine').trim();
      const topic = ALLOWED_TOPICS.has(topicRaw) ? topicRaw : 'workflow-engine';
      const claimTypeRaw = String(rawItem.claimType ?? 'decision').trim().toLowerCase();
      const claimType = ALLOWED_CLAIM_TYPES.has(claimTypeRaw) ? claimTypeRaw : 'decision';
      const claimKey = sanitizeSlugKey(rawItem.claimKey, topic);

      // Defense-in-depth: if model output itself carries any secret/private/injection text, quarantine it
      const modelAuxiliaryText = `${String(rawItem.text ?? '')}\n${String(rawItem.evidenceQuote ?? '')}\n${rawReason}`;
      if (modelAuxiliaryText.trim() && classifyEpisodeRisk(modelAuxiliaryText, rawReason, null) === 'quarantined') {
        quarantinedItems.push({
          namespace: AUTO_MEMORY_NAMESPACE,
          claimKey,
          text: scrubSecrets(String(rawItem.text ?? rawReason)).slice(0, 180),
          reason: 'risk_quarantined'
        });
        if (!dryRun) {
          knowledgeDb.prepare(`
            INSERT INTO consolidation_queue (
              candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
              proposed_text, content, grounding_mode, nli_verdict, risk_tier, status, created_at
            ) VALUES (?, NULL, ?, ?, ?, ?, ?, 'session_observed', 'NOT_ENOUGH_INFO', 'quarantined', 'rejected', ?)
          `).run(
            `cq_${randomUUID().slice(0, 12)}`,
            AUTO_MEMORY_NAMESPACE,
            claimKey,
            claimType,
            scrubSecrets(String(rawItem.text ?? rawReason)).slice(0, 180),
            scrubSecrets(rawReason).slice(0, 500),
            nowIso
          );
        }
        continue;
      }

      if (seenSelectedSeqs.has(seqNum)) {
        skippedItems.push({ reason: 'duplicate_seq_in_batch', messageSeq: seqNum });
        continue;
      }

      const rawOriginalContent = sourceMsg.content;
      if (!isSafeForCloudPrompt(rawOriginalContent, rawReason, null)) {
        quarantinedItems.push({
          namespace: AUTO_MEMORY_NAMESPACE,
          claimKey,
          messageSeq: seqNum,
          text: scrubSecrets(rawOriginalContent).slice(0, 180),
          reason: 'risk_quarantined'
        });
        continue;
      }

      // If model also echoed text, verify it didn't tamper/flip polarity; even better, ALWAYS save exact verbatim original!
      if (typeof rawItem.text === 'string' && rawItem.text.trim()) {
        if (!isExactVerbatimHumanMessage(rawItem.text, [sourceMsg])) {
          skippedItems.push({ reason: 'model_altered_verbatim_text', messageSeq: seqNum });
          continue;
        }
      }

      if (rawOriginalContent.length > MAX_VERBATIM_MEMORY_CHARS) {
        skippedItems.push({ reason: 'too_long_verbatim', messageSeq: seqNum });
        continue;
      }

      if (isEphemeralOrNoiseMemory(rawOriginalContent)) {
        skippedItems.push({ reason: 'ephemeral_noise', messageSeq: seqNum, text: rawOriginalContent.slice(0, 80) });
        continue;
      }

      const verbatimText = rawOriginalContent;
      seenSelectedSeqs.add(seqNum);

      const targetSupersedesId = typeof rawItem.supersedesClaimId === 'string' && rawItem.supersedesClaimId.trim()
        ? rawItem.supersedesClaimId.trim()
        : null;
      const targetOldClaim = targetSupersedesId ? activeById.get(targetSupersedesId) : null;
      const canSupersedeTarget = Boolean(
        targetOldClaim &&
        targetOldClaim.namespace === AUTO_MEMORY_NAMESPACE &&
        isShadowChatClaim(targetOldClaim)
      );

      if (!canSupersedeTarget && activeTexts.some(existing => isNearDuplicateText(existing, verbatimText))) {
        skippedItems.push({ reason: 'duplicate', messageSeq: seqNum, text: verbatimText.slice(0, 80) });
        continue;
      }

      if (promotedClaims.length >= available) {
        (seqNum > 0 ? deferTeam : deferLocal).push(id);
        continue;
      }

      const claimId = `clm_${randomUUID().slice(0, 12)}`;
      const candidateId = `cq_${randomUUID().slice(0, 12)}`;
      const safeRoomId = String(sourceMsg.room_id || 'main').replace(/[^a-zA-Z0-9_-]/g, '_');
      const sourcePath = seqNum < 0 ? `chat:auto/local/${sourceMsg.provider}/${sourceMsg.event}`
        : `chat:auto/${runId}#room=${safeRoomId}&seq=${seqNum}`;
      const nliVerdict = canSupersedeTarget ? 'CONTRADICTED' : 'ENTAILED';
      const finalClaimKey = claimKey;

      if (!dryRun) {
        if (canSupersedeTarget) {
          knowledgeDb.prepare(`
            UPDATE claims SET status = 'superseded', valid_to = ?, updated_at = ?
            WHERE claim_id = ? AND namespace = ? AND status = 'active' AND valid_to IS NULL
          `).run(nowIso, nowIso, targetOldClaim.claim_id, AUTO_MEMORY_NAMESPACE);
          supersededIds.push(targetOldClaim.claim_id);
        }

        const sameKeyRow = knowledgeDb.prepare(`
          SELECT claim_id, namespace, source_path FROM claims
          WHERE namespace = ? AND claim_key = ? AND status = 'active' AND valid_to IS NULL
        `).get(AUTO_MEMORY_NAMESPACE, claimKey);
        if (sameKeyRow && isShadowChatClaim(sameKeyRow)) {
          knowledgeDb.prepare(`
            UPDATE claims SET status = 'superseded', valid_to = ?, updated_at = ?
            WHERE claim_id = ?
          `).run(nowIso, nowIso, sameKeyRow.claim_id);
          if (!supersededIds.includes(sameKeyRow.claim_id)) {
            supersededIds.push(sameKeyRow.claim_id);
          }
        }

        knowledgeDb.prepare(`
          INSERT INTO claims (
            claim_id, namespace, claim_key, claim_type, text, tokenized, status,
            grounding_mode, source_path, supersedes_id, valid_from, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'session_observed', ?, ?, ?, ?, ?)
        `).run(
          claimId,
          AUTO_MEMORY_NAMESPACE,
          finalClaimKey,
          claimType,
          verbatimText,
          tokenizeForFts(`${topic} ${finalClaimKey} ${verbatimText}`),
          sourcePath,
          canSupersedeTarget ? targetOldClaim.claim_id : null,
          nowIso,
          nowIso,
          nowIso
        );

        knowledgeDb.prepare(`
          INSERT INTO consolidation_queue (
            candidate_id, episode_id, proposed_namespace, proposed_claim_key, proposed_type,
            proposed_text, content, grounding_mode, source_path, verbatim_quote, nli_verdict,
            risk_tier, target_supersedes_id, status, created_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, 'session_observed', ?, ?, ?, 'low_risk_auto', ?, 'promoted', ?)
        `).run(
          candidateId,
          AUTO_MEMORY_NAMESPACE,
          finalClaimKey,
          claimType,
          verbatimText,
          scrubSecrets(rawReason || verbatimText).slice(0, 500),
          sourcePath,
          verbatimText.slice(0, 240),
          nliVerdict,
          canSupersedeTarget ? targetOldClaim.claim_id : null,
          nowIso
        );
      } else if (canSupersedeTarget) {
        supersededIds.push(targetOldClaim.claim_id);
      }

      activeTexts.push(verbatimText);
      promotedClaims.push({
        claimId,
        namespace: AUTO_MEMORY_NAMESPACE,
        topic,
        claimKey: finalClaimKey,
        claimType,
        text: verbatimText,
        messageSeq: seqNum,
        roomId: sourceMsg.room_id,
        sourcePath,
        supersedesClaimId: canSupersedeTarget ? targetOldClaim.claim_id : null,
        source: 'chat_verbatim'
      });
    }

    // Settle explicit user /remember episodes locally (quarantine unsafe, auto-promote safe verbatim into chat:auto)
    for (const ep of pendingEpisodes) {
      if (!knowledgeDb.prepare("SELECT 1 FROM episodes WHERE episode_id=? AND status IN ('raw','pending_confirm')").get(ep.episode_id)) continue;
      const risk = isSafeForCloudPrompt(ep.summary, ep.raw_text) ? 'human_confirm' : 'quarantined';
      const safeText = scrubSecrets(String(ep.summary ?? '').trim()).slice(0, 300);
      if (risk === 'quarantined' || safeText.length < 2) {
        quarantinedItems.push({ episodeId: ep.episode_id, text: safeText, reason: 'episode_quarantined' });
        if (!dryRun) {
          knowledgeDb.prepare(`UPDATE episodes SET status = 'rejected' WHERE episode_id = ?`).run(ep.episode_id);
          knowledgeDb.prepare(`
            UPDATE consolidation_queue
            SET risk_tier = 'quarantined', status = 'rejected'
            WHERE episode_id = ? AND status = 'pending'
          `).run(ep.episode_id);
        }
        continue;
      }

      const alreadyCovered = activeTexts.some(existing => isNearDuplicateText(existing, safeText));
      if (!alreadyCovered && promotedClaims.length >= available) continue;
      if (!alreadyCovered) {
        const claimId = `clm_${randomUUID().slice(0, 12)}`;
        const topic = ALLOWED_TOPICS.has(ep.project_key) ? ep.project_key : 'workflow-engine';
        const claimKey = `auto-remember-${ep.episode_id}`;
        const safeRoomId = String(ep.room_id || 'main').replace(/[^a-zA-Z0-9_-]/g, '_');
        const sourcePath = `chat:auto/remember/${ep.episode_id}#room=${safeRoomId}`;
        if (!dryRun) {
          knowledgeDb.prepare(`
            INSERT INTO claims (
              claim_id, namespace, claim_key, claim_type, text, tokenized, status,
              grounding_mode, source_path, valid_from, created_at, updated_at
            ) VALUES (?, ?, ?, 'decision', ?, ?, 'active', 'user_decision', ?, ?, ?, ?)
          `).run(
            claimId,
            AUTO_MEMORY_NAMESPACE,
            claimKey,
            safeText,
            tokenizeForFts(`${topic} ${claimKey} ${safeText}`),
            sourcePath,
            nowIso,
            nowIso,
            nowIso
          );
        }
        activeTexts.push(safeText);
        promotedClaims.push({
          claimId,
          namespace: AUTO_MEMORY_NAMESPACE,
          topic,
          claimKey,
          claimType: 'decision',
          text: safeText,
          sourcePath,
          supersedesClaimId: null,
          source: 'remember_episode'
        });
      }

      if (!dryRun) {
        knowledgeDb.prepare(`UPDATE episodes SET status = 'promoted' WHERE episode_id = ?`).run(ep.episode_id);
        knowledgeDb.prepare(`
          UPDATE consolidation_queue
          SET risk_tier = 'low_risk_auto', status = 'promoted', nli_verdict = 'ENTAILED'
          WHERE episode_id = ? AND status = 'pending'
        `).run(ep.episode_id);
      }
    }

    if (!dryRun) {
      pruned = pruneAutoMemoryPool(knowledgeDb, {
        maxActiveAutoClaims,
        autoExpireDays,
        nowIso
      });
      if (advanceSeqWatermark) advanceChatCursor(knowledgeDb, teamCursor, maxSeq, teamDeferred, deferTeam, nowIso);
      if (localCursor) advanceChatCursor(knowledgeDb, localCursor, localWatermark.id, localWatermark.deferred ?? [], deferLocal, nowIso);
    }
  };

  if (dryRun) {
    runDbUpdates();
  } else {
    knowledgeDb.exec('BEGIN IMMEDIATE');
    try {
      runDbUpdates();
      knowledgeDb.exec('COMMIT');
    } catch (err) {
      try { knowledgeDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
    if (pendingEpisodes.length && teamDb) reconcileRememberReceipts(teamDb, knowledgeDb, nowIso);
  }

  return {
    runId,
    dryRun,
    promoted: promotedClaims.length,
    superseded: supersededIds.length,
    quarantined: quarantinedItems.length,
    skipped: skippedItems.length,
    pruned,
    promotedClaims,
    supersededIds,
    quarantinedItems,
    skippedItems
  };
}

const activeConsolidationLocks = new WeakSet();

function remainingDailySlots(db, nowIso, limit) {
  const start = new Date(nowIso);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const { used } = db.prepare(`SELECT count(*) AS used FROM claims
    WHERE namespace='chat:auto' AND created_at>=? AND created_at<?`).get(start.toISOString(), end.toISOString());
  return Math.max(0, Math.min(3, limit) - used);
}

function readAutoMemoryModes(options, nowIso) {
  const modes = { scheduled: false, dryRun: false, force: false };
  for (const [field, reason] of [
    ['includeChatDistill', 'invalid_include_chat_distill'],
    ['scheduled', 'invalid_scheduled'],
    ['dryRun', 'invalid_dry_run'],
    ['force', 'invalid_force']
  ]) {
    if (!Object.hasOwn(options, field)) continue;
    const value = options[field];
    if (typeof value !== 'boolean') {
      return { invalid: { ok: false, skipped: true, reason, ranAt: nowIso, promoted: 0, superseded: 0, quarantined: 0 } };
    }
    modes[field] = value;
  }
  return modes;
}

export async function runAutoMemoryConsolidation(options = {}) {
  const { now = new Date() } = options;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const modes = readAutoMemoryModes(options, nowIso);
  if (modes.invalid) return modes.invalid;
  const { scheduled, dryRun, force } = modes;
  const { teamDb, knowledgeDb, teamConfig, dataDir = null, runner = runBackendPrompt } = options;
  const cfg = resolveAutoMemoryConfig(teamConfig);
  const allowChatDistill = modes.includeChatDistill ?? cfg.autoChatDistill;

  if (!cfg.enabled && !force) {
    return { ok: true, skipped: true, reason: 'disabled', ranAt: nowIso, promoted: 0, superseded: 0, quarantined: 0 };
  }

  if (activeConsolidationLocks.has(knowledgeDb)) {
    return { ok: false, skipped: true, reason: 'already_running', ranAt: nowIso, promoted: 0, superseded: 0, quarantined: 0 };
  }
  activeConsolidationLocks.add(knowledgeDb);

  const runId = `automem_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const sandboxDir = join(tmpdir(), `my-ai-team-automem-${randomUUID().slice(0, 12)}`);
  let intakeDb;

  try {
    if (!dryRun) reconcileRememberReceipts(teamDb, knowledgeDb, nowIso);
    // Remember-only mode (default safe posture): NEVER scans ordinary chat or sends chat to cloud; settles /remember locally at 0 tokens!
    if (!allowChatDistill) {
      const cursor = readChatCursor(knowledgeDb, 'auto_memory_last_seq');
      const pendingEpisodes = knowledgeDb.prepare(`
        SELECT * FROM episodes
        WHERE status IN ('raw', 'pending_confirm') AND author='owner'
        ORDER BY created_at ASC
        LIMIT 30
      `).all();

      if (pendingEpisodes.length === 0) {
        const summary = {
          runId,
          ok: true,
          skipped: true,
          reason: 'remember_only_no_pending_episodes',
          mode: 'remember_only',
          ranAt: nowIso,
          lastSeq: cursor.completed,
          messagesScanned: 0,
          episodesScanned: 0,
          promoted: 0,
          superseded: 0,
          quarantined: 0
        };
        if (!dryRun) {
          setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
          setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify(summary), nowIso);
        }
        return summary;
      }

      const applied = applyAutoMemoryItems(teamDb, knowledgeDb, {
        items: [],
        humanMessages: [],
        pendingEpisodes,
        maxSeq: cursor.completed,
        advanceSeqWatermark: false,
        runId,
        dryRun,
        maxItems: cfg.maxExtractedItems,
        maxActiveAutoClaims: cfg.maxActiveAutoClaims,
        autoExpireDays: cfg.autoExpireDays,
        nowIso
      });
      const summary = {
        ok: true,
        skipped: false,
        mode: 'remember_only',
        runId,
        dryRun,
        ranAt: nowIso,
        backendId: null,
        requestedModel: null,
        actualModel: null,
        lastSeq: cursor.completed,
        messagesScanned: 0,
        episodesScanned: pendingEpisodes.length,
        promoted: applied.promoted,
        superseded: applied.superseded,
        quarantined: applied.quarantined,
        skippedItemsCount: applied.skipped,
        pruned: applied.pruned,
        promotedClaims: applied.promotedClaims,
        supersededIds: applied.supersededIds
      };
      if (!dryRun) {
        setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
        setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify({
          ...summary,
          promotedClaims: applied.promotedClaims.map(c => ({ claimId: c.claimId, namespace: c.namespace, text: c.text }))
        }), nowIso);
      }
      return summary;
    }

    // Collect team/episode state after asynchronous archive verification.
    intakeDb = allowChatDistill && scheduled && !dryRun ? openChatIntake(dataDir) : null;
    const local = intakeDb ? await collectLocalChat(intakeDb, knowledgeDb, cfg.maxMessagesPerRun, nowDate) : null;
    const mentions = ['全员商量','全员','大家','团队商量','all',
      ...(teamConfig?.roles ?? []).flatMap(role => role.aliases ?? []).map(a => a.toLowerCase())];
    const ctx = collectPendingChatContext(teamDb, knowledgeDb, cfg, mentions);

    // Only the private nightly entry point opens an enrolled device's archives.
    if (scheduled) {
      ctx.messages = [...ctx.humanMessages];
    }
    if (local?.rows.length) {
      const combined = [];
      for (let i = 0; i < Math.max(local.rows.length, ctx.messages.length); i++) {
        if (local.rows[i]) combined.push(local.rows[i]);
        if (ctx.messages[i]) combined.push(ctx.messages[i]);
      }
      ctx.messages = combined;
      ctx.humanMessages.push(...local.rows);
    }
    const slots = remainingDailySlots(knowledgeDb, nowIso, cfg.maxExtractedItems);
    if (!slots) {
      if (!dryRun) setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
      return { ok: true, skipped: true, reason: 'daily_limit', ranAt: nowIso, promoted: 0 };
    }
    const visibleMessages = [];
    const prompt = buildAutoMemoryPrompt({
      roomsById: ctx.roomsById,
      messages: ctx.messages.slice(0, cfg.maxMessagesPerRun),
      visibleMessages,
      teamMentions: mentions,
      existingClaims: ctx.existingClaims,
      maxItems: slots,
      maxTranscriptChars: cfg.maxTranscriptChars
    });
    const visible = new Set(visibleMessages);
    const firstUnseen = ctx.messages.find(m => m.seq > 0 && !visible.has(m));
    if (firstUnseen) ctx.maxSeq = firstUnseen.seq - 1;
    const localId = Math.max(0, ...visibleMessages.filter(m => m.seq < 0).map(m => -m.seq));
    const localWatermark = localId ? { key: local.key, id: localId, deferred: local.deferred } : null;
    const visibleHumans = visibleMessages.filter(m => m.sender_kind === 'human' && !isEphemeralOrNoiseMemory(m.content));
    if (!visibleHumans.length && !ctx.pendingEpisodes.length) {
      const summary = {
        runId,
        ok: true,
        skipped: true,
        reason: 'no_new_content',
        mode: 'chat_verbatim_and_remember',
        ranAt: nowIso,
        lastSeq: ctx.maxSeq,
        messagesScanned: 0,
        episodesScanned: 0,
        preFilteredPrivateCount: ctx.preFilteredPrivateCount,
        promoted: 0,
        superseded: 0,
        quarantined: 0
      };
      if (!dryRun) {
        summary.pruned = applyAutoMemoryItems(teamDb, knowledgeDb, {
          maxSeq: ctx.maxSeq, teamDeferred: ctx.deferred, localWatermark, runId, nowIso, maxItems: cfg.maxExtractedItems,
          maxActiveAutoClaims: cfg.maxActiveAutoClaims, autoExpireDays: cfg.autoExpireDays
        }).pruned;
        summary.lastSeq = Number(getSyncMeta(knowledgeDb, 'auto_memory_last_seq'));
        if (localWatermark) clearCommittedChat(intakeDb, knowledgeDb, local.key);
        setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
        setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify(summary), nowIso);
      }
      return summary;
    }

    if (!visibleHumans.length && ctx.pendingEpisodes.length > 0) {
      const applied = applyAutoMemoryItems(teamDb, knowledgeDb, {
        items: [],
        humanMessages: [],
        pendingEpisodes: ctx.pendingEpisodes,
        maxSeq: ctx.maxSeq,
        advanceSeqWatermark: true,
        teamDeferred: ctx.deferred,
        localWatermark,
        runId,
        dryRun,
        maxItems: cfg.maxExtractedItems,
        maxActiveAutoClaims: cfg.maxActiveAutoClaims,
        autoExpireDays: cfg.autoExpireDays,
        nowIso
      });
      if (!dryRun && localWatermark) clearCommittedChat(intakeDb, knowledgeDb, local.key);
      const summary = {
        ok: true,
        skipped: false,
        mode: 'chat_verbatim_and_remember',
        runId,
        dryRun,
        ranAt: nowIso,
        backendId: null,
        requestedModel: null,
        actualModel: null,
        lastSeq: dryRun ? ctx.maxSeq : Number(getSyncMeta(knowledgeDb, 'auto_memory_last_seq')),
        messagesScanned: 0,
        episodesScanned: ctx.pendingEpisodes.length,
        preFilteredPrivateCount: ctx.preFilteredPrivateCount,
        promoted: applied.promoted,
        superseded: applied.superseded,
        quarantined: applied.quarantined,
        skippedItemsCount: applied.skipped,
        pruned: applied.pruned,
        promotedClaims: applied.promotedClaims,
        supersededIds: applied.supersededIds
      };
      if (!dryRun) {
        setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
        setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify({
          ...summary,
          promotedClaims: applied.promotedClaims.map(c => ({ claimId: c.claimId, namespace: c.namespace, text: c.text }))
        }), nowIso);
      }
      return summary;
    }

    const picked = pickAutoMemoryBackend(teamDb, teamConfig, cfg, nowDate);
    if (!picked) {
      return {
        ok: false,
        skipped: true,
        reason: 'no_healthy_fast_backend',
        ranAt: nowIso,
        messagesScanned: ctx.messages.length,
        episodesScanned: ctx.pendingEpisodes.length,
        promoted: 0,
        superseded: 0,
        quarantined: 0
      };
    }

    mkdirSync(sandboxDir, { recursive: true });
    const runRes = await runner({
      backend: picked.backend,
      prompt,
      cwd: sandboxDir,
      dataDir,
      toolless: true
    });

    if (!runRes?.ok) {
      const failSummary = {
        runId,
        ok: false,
        skipped: false,
        reason: runRes?.quotaExhausted ? 'quota_exhausted' : 'runner_failed',
        error: scrubSecrets(String(runRes?.error ?? '快模提炼失败')).slice(0, 300),
        ranAt: nowIso,
        backendId: picked.backendId,
        requestedModel: runRes?.requestedModel ?? null,
        actualModel: runRes?.actualModel ?? null,
        messagesScanned: ctx.messages.length,
        episodesScanned: ctx.pendingEpisodes.length,
        promoted: 0,
        superseded: 0,
        quarantined: 0
      };
      if (!dryRun) {
        setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify(failSummary), nowIso);
      }
      return failSummary;
    }

    const parsed = parseAutoMemoryJson(runRes.text);
    if (!parsed.ok) {
      const parseFailSummary = {
        runId,
        ok: false,
        skipped: false,
        reason: parsed.error,
        error: '自动记忆模型输出非预期 JSON，已保留水位等待下次整理',
        ranAt: nowIso,
        backendId: picked.backendId,
        requestedModel: runRes.requestedModel ?? null,
        actualModel: runRes.actualModel ?? null,
        messagesScanned: ctx.messages.length,
        episodesScanned: ctx.pendingEpisodes.length,
        promoted: 0,
        superseded: 0,
        quarantined: 0
      };
      if (!dryRun) {
        setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify(parseFailSummary), nowIso);
      }
      return parseFailSummary;
    }

    const applied = applyAutoMemoryItems(teamDb, knowledgeDb, {
      items: parsed.items,
      selectionLimit: slots,
      humanMessages: visibleHumans,
      teamDeferred: ctx.deferred,
      allowLegacySeq: !ctx.messages.some(m => m.provider),
      localWatermark,
      pendingEpisodes: ctx.pendingEpisodes,
      maxSeq: ctx.maxSeq,
      advanceSeqWatermark: true,
      runId,
      dryRun,
      maxItems: cfg.maxExtractedItems,
      maxActiveAutoClaims: cfg.maxActiveAutoClaims,
      autoExpireDays: cfg.autoExpireDays,
      nowIso
    });
    if (localId) clearCommittedChat(intakeDb, knowledgeDb, local.key);

    const summary = {
      ok: true,
      skipped: false,
      mode: 'chat_verbatim_and_remember',
      runId,
      dryRun,
      ranAt: nowIso,
      backendId: picked.backendId,
      requestedModel: runRes.requestedModel ?? null,
      actualModel: runRes.actualModel ?? null,
      lastSeq: dryRun ? ctx.maxSeq : Number(getSyncMeta(knowledgeDb, 'auto_memory_last_seq')),
      messagesScanned: ctx.messages.length,
      episodesScanned: ctx.pendingEpisodes.length,
      preFilteredPrivateCount: ctx.preFilteredPrivateCount,
      promoted: applied.promoted,
      superseded: applied.superseded,
      quarantined: applied.quarantined,
      skippedItemsCount: applied.skipped,
      pruned: applied.pruned,
      promotedClaims: applied.promotedClaims,
      supersededIds: applied.supersededIds
    };

    if (!dryRun) {
      setSyncMeta(knowledgeDb, 'auto_memory_last_run_at', nowIso, nowIso);
      setSyncMeta(knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify({
        ...summary,
        promotedClaims: applied.promotedClaims.map(c => ({ claimId: c.claimId, namespace: c.namespace, text: c.text }))
      }), nowIso);
    }

    return summary;
  } finally {
    intakeDb?.close();
    activeConsolidationLocks.delete(knowledgeDb);
    try { rmSync(sandboxDir, { recursive: true, force: true }); } catch {}
  }
}

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function shouldRunAutoMemoryNow(knowledgeDb, teamConfig, now = new Date(), enrolled = false) {
  const cfg = resolveAutoMemoryConfig(teamConfig);
  if (!cfg.enabled) return false;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
  const targetMinutes = cfg.dailyLocalHour * 60 + cfg.dailyLocalMinute;
  if (nowMinutes < targetMinutes) return false;

  const lastRunIso = [getSyncMeta(knowledgeDb, 'auto_memory_last_nightly_attempt_at'),
    getSyncMeta(knowledgeDb, enrolled ? 'auto_memory_last_nightly_at' : 'auto_memory_last_run_at')]
    .filter(Boolean).sort().at(-1);
  if (!lastRunIso) return true;
  const lastDate = new Date(lastRunIso);
  if (!Number.isFinite(lastDate.getTime())) return true;
  if (localDateKey(lastDate) === localDateKey(nowDate)) return false;
  const elapsedMs = nowDate.getTime() - lastDate.getTime();
  return elapsedMs >= cfg.minIntervalHours * 3600_000;
}

export async function runScheduledAutoMemory(options) {
  const now = new Date(options.now ?? Date.now());
  const modes = readAutoMemoryModes(options, now.toISOString());
  if (modes.invalid) return modes.invalid;
  const enrolled = chatIntakeEnabled(options.dataDir);
  if (!shouldRunAutoMemoryNow(options.knowledgeDb, options.teamConfig, now, enrolled)) return null;
  if (activeConsolidationLocks.has(options.knowledgeDb)) return null;
  // Claim the due attempt before any file I/O or runner call, including across processes.
  options.knowledgeDb.exec('BEGIN IMMEDIATE');
  try {
    if (!shouldRunAutoMemoryNow(options.knowledgeDb, options.teamConfig, now, enrolled)) {
      options.knowledgeDb.exec('ROLLBACK');
      return null;
    }
    setSyncMeta(options.knowledgeDb, 'auto_memory_last_nightly_attempt_at', now.toISOString(), now.toISOString());
    options.knowledgeDb.exec('COMMIT');
  } catch (err) { options.knowledgeDb.exec('ROLLBACK'); throw err; }
  const result = await runAutoMemoryConsolidation({ ...options, ...modes, now, scheduled: true, dryRun: false, force: false });
  if (result.ok && result.skipped && !result.pruned) {
    const cfg = resolveAutoMemoryConfig(options.teamConfig);
    result.pruned = applyAutoMemoryItems(null, options.knowledgeDb, {
      advanceSeqWatermark: false, maxActiveAutoClaims: cfg.maxActiveAutoClaims,
      autoExpireDays: cfg.autoExpireDays, nowIso: now.toISOString()
    }).pruned;
    setSyncMeta(options.knowledgeDb, 'auto_memory_last_summary_json', JSON.stringify(result), now.toISOString());
  }
  if (enrolled && result.ok) {
    const incomplete = getChatIntakeStatus(options.dataDir).providers.filter(row => row.errors > 0);
    if (incomplete.length && resolveAutoMemoryConfig(options.teamConfig).autoChatDistill) {
      result.intakeErrors = incomplete.map(row => row.provider);
    }
    setSyncMeta(options.knowledgeDb, 'auto_memory_last_nightly_at', now.toISOString(), now.toISOString());
  }
  return result;
}

export function getAutoMemoryStatus(knowledgeDb, teamConfig) {
  const cfg = resolveAutoMemoryConfig(teamConfig);
  const lastRunAt = getSyncMeta(knowledgeDb, 'auto_memory_last_run_at');
  const rawLastSeq = getSyncMeta(knowledgeDb, 'auto_memory_last_seq');
  const lastSeq = rawLastSeq && /^\d+$/.test(rawLastSeq) ? Number.parseInt(rawLastSeq, 10) : 0;
  let lastSummary = null;
  try {
    const rawJson = getSyncMeta(knowledgeDb, 'auto_memory_last_summary_json');
    if (rawJson) {
      lastSummary = JSON.parse(rawJson);
      for (const field of ['requestedModel', 'actualModel']) {
        if (lastSummary !== null && Object.hasOwn(lastSummary, field)) {
          lastSummary[field] = safeModelId(lastSummary[field]);
        }
      }
    }
  } catch {}
  const activeAutoClaimsCount = knowledgeDb.prepare(`
    SELECT COUNT(*) AS n FROM claims
    WHERE namespace = ? AND source_path LIKE 'chat:auto/%' AND status = 'active' AND valid_to IS NULL
  `).get(AUTO_MEMORY_NAMESPACE)?.n ?? 0;

  return {
    enabled: cfg.enabled,
    autoChatDistill: cfg.autoChatDistill,
    mode: cfg.autoChatDistill ? 'chat_verbatim_and_remember' : 'remember_only',
    isolationNamespace: AUTO_MEMORY_NAMESPACE,
    schedule: `每日 ${String(cfg.dailyLocalHour).padStart(2, '0')}:${String(cfg.dailyLocalMinute).padStart(2, '0')}（本机时间）`,
    dailyLocalHour: cfg.dailyLocalHour,
    dailyLocalMinute: cfg.dailyLocalMinute,
    maxExtractedItems: cfg.maxExtractedItems,
    remainingToday: remainingDailySlots(knowledgeDb, new Date().toISOString(), cfg.maxExtractedItems),
    maxActiveAutoClaims: cfg.maxActiveAutoClaims,
    autoExpireDays: cfg.autoExpireDays,
    preferredBackends: cfg.preferredBackends,
    lastRunAt,
    lastSeq,
    activeAutoClaimsCount,
    lastSummary
  };
}

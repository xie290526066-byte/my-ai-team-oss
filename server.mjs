// Zero-dependency HTTP + SSE server for My AI Team (127.0.0.1:18980 default; optional --lan).
import { createHash, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEAM_ROOT } from './lib/paths.mjs';
import {
  buildGuestSessionCookie,
  buildSessionCookie,
  clearGuestSessionCookie,
  createAllowedHostsResolver,
  createLoginRateLimiter,
  ensureSessionToken,
  extractBearerOrQueryToken,
  extractGuestSessionCookie,
  generateGuestLinkToken,
  generateGuestPasscode,
  generateGuestSessionToken,
  getClientIpForRateLimit,
  hashOpaqueToken,
  hashPasscode,
  hasGuestSessionCookieKey,
  isAllowedHost,
  isAllowedOrigin,
  isHttpsRequest,
  isLoopbackAutoLoginDisabled,
  isLoopbackPublishRequest,
  isRemoteRedactionForced,
  isRemoteRequest,
  safeTokenEquals,
  verifyPasscode
} from './lib/auth.mjs';
import {
  isPrivatePath,
  registerRuntimeSecret,
  sanitizeRemoteSummary,
  sanitizeRemoteSummaryDetailed,
  unregisterRuntimeSecret
} from './lib/private-path.mjs';
import {
  consumeGuestDailyTurnAtomic,
  createGuestSandboxRoomAndLink,
  getActiveGuestSessionByTokenHash,
  getArtifactById,
  getUploadById,
  insertUpload,
  isGuestSessionRowStillActive,
  listGuestLinks,
  openLedgers,
  revokeGuestLinkAtomic,
  revokeGuestSessionByTokenHash,
  verifyGuestLinkPasscodeAtomic
} from './lib/db.mjs';
import { createTeamOrchestrator } from './lib/orchestrator.mjs';
import {
  ensureDefaultObligations,
  ensureHistoricalMaintenanceObligations,
  recordMaintenanceEvent,
  runDueZeroTokenObligations
} from './lib/obligation-runner.mjs';
import { syncObsidianShadow, syncWorkMemoryReadOnly } from './lib/knowledge-sync.mjs';
import { getChatIntakeStatus } from './lib/local-chat-intake.mjs';
import {
  getAutoMemoryStatus,
  purgeAutoMemories,
  runAutoMemoryConsolidation,
  runScheduledAutoMemory
} from './lib/auto-memory.mjs';
import {
  createLocalSttEngine,
  detectAudioFormat,
  MAX_AUDIO_BYTES,
  normalizeSttLanguage
} from './lib/stt.mjs';
import {
  DANGEROUS_DOC_EXT_RE,
  DOC_ID_RE,
  extractDocumentText,
  MAX_DOC_BATCH_BYTES,
  MAX_DOC_BYTES,
  MAX_DOCS_PER_BATCH,
  resolveValidatedDocAttachment,
  saveValidatedDoc
} from './lib/doc-extract.mjs';
import {
  ARTIFACT_ID_RE,
  createDropboxWatcher,
  formatContentDispositionAttachment,
  getDocMimeForExt,
  isWithinDir,
  matchesValidatedFileIdentity,
  MAX_ARTIFACT_BYTES,
  openContainedArtifactFile,
  resolveContainedArtifactFile,
  resolveDropboxDir,
  sanitizeArtifactDisplayName,
  serveFdWithRange
} from './lib/media-artifacts.mjs';
import {
  createDesktopConsoleService,
  handleDesktopPushFile
} from './lib/desktop-console.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_FILES = 6;
const MAX_UPLOAD_BATCH_BYTES = 20 * 1024 * 1024;
const MAX_MULTIPART_BODY_BYTES = MAX_UPLOAD_BATCH_BYTES + 256 * 1024;
const MAX_JSON_UPLOAD_BODY_BYTES = 28 * 1024 * 1024;
const UPLOAD_ID_RE = /^[a-f0-9-]{8,64}\.(png|jpe?g|webp|gif)$/i;
const UPLOAD_IMAGE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
};
const UPLOAD_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};
const DANGEROUS_UPLOAD_EXT_RE = /\.(svg|html?|xhtml|js|mjs|cjs|exe|bat|cmd|ps1|sh)$/i;
const VALID_REPLY_MODES = new Set(['chief_only', 'smart', 'all']);
const CLIENT_MSG_ID_RE = /^[A-Za-z0-9._:-]{6,80}$/;
const MAX_CLIENT_MSG_IDS = 500;
const CLIENT_MSG_ID_TTL_MS = 15 * 60 * 1000;
const REMOTE_MAX_MESSAGE_CHARS = 20000;
const REMOTE_LIGHTWEIGHT_PREVIEW_CHARS = 3500;

const SKIP_SANITIZE_KEYS = new Set([
  'room_id', 'roomId', 'role_id', 'roleId', 'bucket_id', 'bucketId',
  'action_id', 'actionId', 'action_kind', 'actionKind',
  'status', 'created_at', 'createdAt',
  'expires_at', 'expiresAt', 'resolved_at', 'resolvedAt', 'replayed_at', 'replayedAt',
  'started_at', 'startedAt', 'finished_at', 'finishedAt', 'cooldown_until',
  'active_backend', 'activeBackend', 'backend_id', 'backendId',
  'routine_id', 'routineId', 'candidate_id', 'candidateId',
  'episode_id', 'episodeId', 'claim_id', 'claimId',
  'project_key', 'projectKey', 'sender_kind', 'senderKind',
  'accent', 'avatar_text', 'avatarUrl', 'avatar_url',
  'replyMode', 'reply_mode', 'executor', 'model',
  'requested_model', 'actual_model', 'requestedModel', 'actualModel',
  'namespace', 'claimType', 'claim_type', 'channel', 'id',
  'originalVerificationStatus', 'originalStatusLabel', 'originalSha256', 'summarySha256',
  'taskId', 'runId', 'obligationId', 'resultSha256', 'transport',
  'updated_at', 'updatedAt', 'validTo', 'valid_to',
  'queueStatus', 'dbStatus', 'outboxStatus',
  'stage', 'kind', 'ext',
  'artifactId', 'sha256', 'mime', 'mimeType', 'posterStatus',
  'proposedType', 'proposed_type', 'riskTier', 'risk_tier', 'nli_verdict', 'nliVerdict',
  'groundingMode', 'grounding_mode', 'lines'
]);

const SAFE_REL_ARTIFACT_URL_RE = /^\/api\/(?:artifacts\/[a-f0-9-]{8,64}(?:\/poster)?|uploads\/(?:docs\/)?[a-f0-9-]{8,64}\.[a-z0-9]{1,10})$/i;

function safeJsonParse(raw, fallback = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeObjectValues(val, maxChars = 1500, depth = 0, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return sanitizeRemoteSummary(val, maxChars);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= 8) return '[TRUNCATED_DEPTH]';
  if (Array.isArray(val)) {
    if (seen.has(val)) return '[CIRCULAR]';
    seen.add(val);
    try {
      return val.map(item => sanitizeObjectValues(item, maxChars, depth + 1, seen));
    } finally {
      seen.delete(val);
    }
  }
  if (typeof val === 'object') {
    if (seen.has(val)) return '[CIRCULAR]';
    seen.add(val);
    try {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (SKIP_SANITIZE_KEYS.has(k) && typeof v === 'string') {
          out[k] = v;
        } else if ((k === 'url' || k === 'posterUrl') && typeof v === 'string' && SAFE_REL_ARTIFACT_URL_RE.test(v)) {
          out[k] = v;
        } else {
          out[k] = sanitizeObjectValues(v, maxChars, depth + 1, seen);
        }
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }
  return val;
}

function matchesIfNoneMatch(headerValue, currentEtag) {
  if (!headerValue || typeof headerValue !== 'string' || !currentEtag) return false;
  const stripWeak = tag => String(tag || '').trim().replace(/^W\//i, '');
  const normCurrent = stripWeak(currentEtag);
  return headerValue
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || stripWeak(part) === normCurrent);
}

function applyQuietHoursToMessageCopy(m, quietActive = false) {
  if (!quietActive || !m || typeof m !== 'object') return m;
  const meta = m.meta && typeof m.meta === 'object' ? m.meta : safeJsonParse(m.meta_json, {});
  if (meta?.alert === true || ['agent', 'action_card', 'routine', 'system'].includes(m.sender_kind)) {
    const rawMeta = { ...(typeof meta === 'object' ? meta : {}), alert: false, quietSuppressed: true };
    return {
      ...m,
      meta: rawMeta,
      ...('meta_json' in m ? { meta_json: JSON.stringify(rawMeta) } : {})
    };
  }
  return m;
}

const GUEST_ALLOWED_SSE_EVENTS = new Set(['message', 'stream_delta', 'stream_clear', 'typing', 'room_updated']);

function isGuestRouteAllowed(method, pathname) {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' && (
    pathname === '/api/health' ||
    pathname === '/api/guest/session' ||
    pathname === '/api/bootstrap' ||
    pathname === '/api/sync' ||
    pathname === '/api/events' ||
    /^\/api\/messages\/[^/]+\/full$/.test(pathname) ||
    /^\/api\/rooms\/[^/]+\/messages$/.test(pathname)
  )) {
    return true;
  }
  if (m === 'POST' && (
    pathname === '/api/guest/login' ||
    pathname === '/api/guest/auth' ||
    pathname === '/api/guest/logout' ||
    pathname === '/api/uploads' ||
    pathname === '/api/uploads/docs' ||
    /^\/api\/rooms\/[^/]+\/messages$/.test(pathname)
  )) {
    return true;
  }
  if ((m === 'GET' || m === 'HEAD') && (
    (/^\/api\/uploads\/[^/]+$/.test(pathname) && pathname !== '/api/uploads/docs') ||
    /^\/api\/uploads\/docs\/[^/]+$/.test(pathname) ||
    /^\/api\/artifacts\/[^/]+$/.test(pathname) ||
    /^\/api\/artifacts\/[^/]+\/poster$/.test(pathname)
  )) {
    return true;
  }
  return false;
}

function sanitizeRoomRecord(r) {
  if (!r || typeof r !== 'object') return r;
  const { sandbox_cwd: _dropSandboxCwd, ...rest } = r;
  const cleanSlash = Array.isArray(rest.slashCommands)
    ? rest.slashCommands.map(sc => sanitizeObjectValues(sc, 300))
    : [];
  return {
    ...rest,
    title: sanitizeRemoteSummary(rest.title ?? '', 200),
    short_title: sanitizeRemoteSummary(rest.short_title ?? '', 120),
    description: sanitizeRemoteSummary(rest.description ?? '', 500),
    slashCommands: cleanSlash,
    ...('slash_commands_json' in rest ? { slash_commands_json: JSON.stringify(cleanSlash) } : {})
  };
}

function sanitizeBucketRecord(b) {
  if (!b || typeof b !== 'object') return b;
  return {
    ...b,
    label: sanitizeRemoteSummary(b.label ?? '', 120),
    last_error: b.last_error ? sanitizeRemoteSummary(b.last_error, 500) : b.last_error,
    ...(b.reset_5h ? { reset_5h: sanitizeRemoteSummary(b.reset_5h, 120) } : {}),
    ...(b.reset_weekly ? { reset_weekly: sanitizeRemoteSummary(b.reset_weekly, 120) } : {}),
    ...(b.quota_updated_at ? { quota_updated_at: sanitizeRemoteSummary(b.quota_updated_at, 120) } : {})
  };
}

function sanitizeMessageRecord(m, { maxContentChars = REMOTE_MAX_MESSAGE_CHARS, quietActive = false } = {}) {
  if (!m || typeof m !== 'object') return m;
  m = applyQuietHoursToMessageCopy(m, quietActive);
  const rawMeta = m.meta && typeof m.meta === 'object' ? m.meta : safeJsonParse(m.meta_json, {});
  const cleanMeta = sanitizeObjectValues(rawMeta, 1500);
  const contentRes = sanitizeRemoteSummaryDetailed(m.content ?? '', maxContentChars);
  const out = {
    ...m,
    ...(typeof m.event_id === 'string' ? { event_id: sanitizeRemoteSummary(m.event_id, 200) } : {}),
    ...(typeof m.eventId === 'string' ? { eventId: sanitizeRemoteSummary(m.eventId, 200) } : {}),
    content: contentRes.text,
    contentTruncated: contentRes.truncated,
    hasFullContent: contentRes.truncated,
    ...(contentRes.truncated ? { fullRedactedLength: contentRes.redactedLength } : {}),
    sender_name: sanitizeRemoteSummary(m.sender_name ?? '', 120),
    sender_badge: m.sender_badge ? sanitizeRemoteSummary(m.sender_badge, 120) : m.sender_badge,
    meta: cleanMeta
  };
  if ('meta_json' in out) {
    out.meta_json = JSON.stringify(cleanMeta);
  }
  return out;
}

function formatMessageRecord(row, remote = false, opts = {}) {
  if (!row) return row;
  const parsedMeta = row.meta && typeof row.meta === 'object' ? { ...row.meta } : safeJsonParse(row.meta_json, {});
  if (parsedMeta && parsedMeta.channel === 'gmail_in') {
    const validTriState = parsedMeta.originalVerificationStatus === 'verified_original'
      || parsedMeta.originalVerificationStatus === 'hash_mismatch'
      || parsedMeta.originalVerificationStatus === 'pending_original';
    if (!validTriState) {
      parsedMeta.originalVerificationStatus = 'pending_original';
      parsedMeta.originalStatusLabel = '待原件';
      parsedMeta.originalSha256Verified = false;
    }
  }
  const formatted = {
    ...row,
    meta: parsedMeta,
    ...('meta_json' in row ? { meta_json: JSON.stringify(parsedMeta) } : {})
  };
  if (remote) {
    return sanitizeMessageRecord(formatted, opts);
  }
  return applyQuietHoursToMessageCopy(formatted, Boolean(opts?.quietActive));
}

function sanitizePendingActionRecord(a) {
  if (!a || typeof a !== 'object') return a;
  const rawPayload = a.payload && typeof a.payload === 'object' ? a.payload : safeJsonParse(a.payload_json, {});
  const cleanPayload = sanitizeObjectValues(rawPayload, 1500);
  const out = {
    ...a,
    payload: cleanPayload
  };
  if ('payload_json' in out) {
    out.payload_json = JSON.stringify(cleanPayload);
  }
  return out;
}

function sanitizeRoutineRunRecord(r) {
  if (!r || typeof r !== 'object') return r;
  const rawDetail = r.detail && typeof r.detail === 'object' ? r.detail : safeJsonParse(r.detail_json, {});
  const cleanDetail = sanitizeObjectValues(rawDetail, 1500);
  const out = {
    ...r,
    summary: sanitizeRemoteSummary(r.summary ?? '', 1500),
    detail: cleanDetail
  };
  if ('detail_json' in out) {
    out.detail_json = JSON.stringify(cleanDetail);
  }
  return out;
}

function sanitizeBootstrapState(state, { quietActive = false } = {}) {
  const messagesByRoom = {};
  for (const [rid, list] of Object.entries(state.messagesByRoom || {})) {
    messagesByRoom[rid] = Array.isArray(list)
      ? list.map(m => sanitizeMessageRecord(m, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS, quietActive }))
      : [];
  }
  const hasMoreByRoom = {};
  for (const [rid, val] of Object.entries(state.hasMoreByRoom || {})) {
    hasMoreByRoom[rid] = Boolean(val);
  }
  const rawOps = state.opsSummary && typeof state.opsSummary === 'object' ? state.opsSummary : {};
  const opsSummary = {
    pendingInboxCount: Number(rawOps.pendingInboxCount) || 0,
    activeTasksCount: Number(rawOps.activeTasksCount) || 0,
    activeObligationsCount: Number(rawOps.activeObligationsCount) || 0,
    pausedObligationsCount: Number(rawOps.pausedObligationsCount) || 0
  };
  const cleanBackends = {};
  for (const [bid, bk] of Object.entries(state.backends || {})) {
    cleanBackends[bid] = sanitizeObjectValues(bk, 500);
  }
  return {
    ...state,
    rooms: (state.rooms || []).map(sanitizeRoomRecord),
    roles: (state.roles || []).map(r => ({
      ...r,
      display_name: sanitizeRemoteSummary(r.display_name ?? '', 120),
      title: sanitizeRemoteSummary(r.title ?? '', 200),
      activeBackendLabel: sanitizeRemoteSummary(r.activeBackendLabel ?? '', 120)
    })),
    backends: cleanBackends,
    buckets: (state.buckets || []).map(sanitizeBucketRecord),
    pendingActions: (state.pendingActions || []).map(sanitizePendingActionRecord),
    messagesByRoom,
    hasMoreByRoom,
    opsSummary,
    routines: Array.isArray(state.routines) ? state.routines.map(rt => sanitizeObjectValues(rt, 500)) : [],
    recentRoutines: (state.recentRoutines || []).map(sanitizeRoutineRunRecord),
    knowledge: sanitizeObjectValues(state.knowledge || {}, 500),
    ...(state.quietHours ? { quietHours: sanitizeObjectValues(state.quietHours, 120) } : {})
  };
}

const TRAILING_STREAM_SECRET_PREFIX_RE =
  /(?<![A-Za-z0-9_.-])((?:sk-(?:proj-|live-|test-)?|xai-|xox[baprs]-|AIza|ya29\.|GOCSPX-|gh[pousr]_|github_pat_|AKIA|ASIA|eyJ[A-Za-z0-9_-]{3,}|Bearer\s+)[A-Za-z0-9._+/-]*)$/i;
const VALID_STREAM_CLEAR_REASONS = new Set(['completed', 'aborted', 'error']);

function sanitizeRemoteStreamText(rawText, maxChars = REMOTE_LIGHTWEIGHT_PREVIEW_CHARS) {
  // Sanitize cumulative buffer in full so secrets split across chunks are redacted completely.
  const cleaned = sanitizeRemoteSummary(rawText ?? '', maxChars);
  // Defense-in-depth: mask incomplete high-confidence secret prefixes sitting at the trailing edge of a live preview.
  return cleaned.replace(TRAILING_STREAM_SECRET_PREFIX_RE, '[REDACTED_SECRET]');
}

function sanitizeStreamDeltaRecord(d) {
  if (!d || typeof d !== 'object') return sanitizeObjectValues(d, 1500);
  return {
    streamId: typeof d.streamId === 'string' ? d.streamId : '',
    roomId: typeof d.roomId === 'string' ? d.roomId : '',
    roleId: typeof d.roleId === 'string' ? d.roleId : '',
    displayName: sanitizeRemoteSummary(d.displayName ?? '', 120),
    accent: typeof d.accent === 'string' ? d.accent : '',
    avatarUrl: typeof d.avatarUrl === 'string' ? d.avatarUrl : '',
    backendLabel: sanitizeRemoteSummary(d.backendLabel ?? '', 120),
    epoch: Number.isFinite(Number(d.epoch)) ? Number(d.epoch) : null,
    phase: d.phase === 'streaming' ? 'streaming' : 'thinking',
    text: sanitizeRemoteStreamText(d.text ?? '', REMOTE_LIGHTWEIGHT_PREVIEW_CHARS),
    startedAt: typeof d.startedAt === 'string' ? d.startedAt : '',
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : ''
  };
}

function sanitizeStreamClearRecord(d) {
  if (!d || typeof d !== 'object') return sanitizeObjectValues(d, 500);
  return {
    streamId: typeof d.streamId === 'string' ? d.streamId : '',
    roomId: typeof d.roomId === 'string' ? d.roomId : '',
    roleId: typeof d.roleId === 'string' ? d.roleId : '',
    epoch: Number.isFinite(Number(d.epoch)) ? Number(d.epoch) : null,
    reason: VALID_STREAM_CLEAR_REASONS.has(d.reason) ? d.reason : 'completed'
  };
}

function sanitizeRemoteEventData(type, data, { quietActive = false } = {}) {
  if (type === 'message') {
    return sanitizeMessageRecord(data, { maxContentChars: REMOTE_LIGHTWEIGHT_PREVIEW_CHARS, quietActive });
  }
  if (type === 'stream_delta') return sanitizeStreamDeltaRecord(data);
  if (type === 'stream_clear') return sanitizeStreamClearRecord(data);
  if (type === 'action_created') return sanitizePendingActionRecord(data);
  if (type === 'routine_update') return sanitizeRoutineRunRecord(data);
  if (type === 'bucket_update') return sanitizeBucketRecord(data);
  if (type === 'room_updated' && data && typeof data === 'object') {
    return {
      ...sanitizeObjectValues(data, 500),
      ...(data.room ? { room: sanitizeRoomRecord(data.room) } : {})
    };
  }
  return sanitizeObjectValues(data, 1500);
}

function sanitizeHandleMessageResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = { ok: true };
  for (const [k, v] of Object.entries(result)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if ((k === 'userMsg' || k === 'imageNoticeMsg' || k === 'mentionNoticeMsg' || k === 'noticeMessage' || k === 'message') && v && typeof v === 'object') {
      out[k] = sanitizeMessageRecord(v, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
    } else if (k === 'turns' && Array.isArray(v)) {
      out[k] = v.map(turn => {
        if (!turn || typeof turn !== 'object') return sanitizeObjectValues(turn, REMOTE_MAX_MESSAGE_CHARS);
        const cleanTurn = {};
        for (const [tk, tv] of Object.entries(turn)) {
          if (tk === '__proto__' || tk === 'constructor' || tk === 'prototype') continue;
          if (tk === 'message' && tv && typeof tv === 'object') {
            cleanTurn.message = sanitizeMessageRecord(tv, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
          } else if (tk === 'action' && tv && typeof tv === 'object') {
            cleanTurn.action = sanitizePendingActionRecord(tv);
          } else {
            cleanTurn[tk] = sanitizeObjectValues(tv, REMOTE_MAX_MESSAGE_CHARS);
          }
        }
        return cleanTurn;
      });
    } else if (k === 'action' && v && typeof v === 'object') {
      out[k] = sanitizePendingActionRecord(v);
    } else {
      out[k] = sanitizeObjectValues(v, REMOTE_MAX_MESSAGE_CHARS);
    }
  }
  return out;
}

function sanitizeResolveActionResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k === 'action' && v && typeof v === 'object') {
      out.action = sanitizePendingActionRecord(v);
    } else if (k === 'replay' && v && typeof v === 'object') {
      const cleanReplay = {};
      for (const [rk, rv] of Object.entries(v)) {
        if (rk === '__proto__' || rk === 'constructor' || rk === 'prototype') continue;
        if (rk === 'message' && rv && typeof rv === 'object') {
          cleanReplay.message = sanitizeMessageRecord(rv, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
        } else if (rk === 'action' && rv && typeof rv === 'object') {
          cleanReplay.action = sanitizePendingActionRecord(rv);
        } else {
          cleanReplay[rk] = sanitizeObjectValues(rv, REMOTE_MAX_MESSAGE_CHARS);
        }
      }
      out.replay = cleanReplay;
    } else {
      out[k] = sanitizeObjectValues(v, REMOTE_MAX_MESSAGE_CHARS);
    }
  }
  return out;
}

function sanitizeMemoryRememberResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k === 'action' && v && typeof v === 'object') {
      out.action = sanitizePendingActionRecord(v);
    } else if (k === 'message' && v && typeof v === 'object') {
      out.message = sanitizeMessageRecord(v, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
    } else {
      out[k] = sanitizeObjectValues(v, 1500);
    }
  }
  return out;
}

function sanitizeInboundMailResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k === 'message' && v && typeof v === 'object') {
      out.message = sanitizeMessageRecord(v, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
    } else if (k === 'actionCard' && v && typeof v === 'object') {
      out.actionCard = sanitizeMemoryRememberResult(v);
    } else {
      out[k] = sanitizeObjectValues(v, REMOTE_MAX_MESSAGE_CHARS);
    }
  }
  return out;
}

function sanitizeRoutineRunResult(result) {
  if (!result || typeof result !== 'object') return result;
  const out = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k === 'run' && v && typeof v === 'object') {
      out.run = sanitizeRoutineRunRecord(v);
    } else if (k === 'message' && v && typeof v === 'object') {
      out.message = sanitizeMessageRecord(v, { maxContentChars: REMOTE_MAX_MESSAGE_CHARS });
    } else {
      out[k] = sanitizeObjectValues(v, REMOTE_MAX_MESSAGE_CHARS);
    }
  }
  return out;
}

function buildPendingNotificationItem(a) {
  const sanitized = sanitizePendingActionRecord(a);
  const p = sanitized.payload || {};
  let title = '';
  if (sanitized.action_kind === 'failover_role') {
    const fromLbl = p.fromBackend || p.from_backend || '';
    const toLbl = p.targetBackend || p.target_backend || '';
    title = fromLbl || toLbl ? `模型额度切换：${fromLbl} -> ${toLbl}` : '模型额度切换确认';
  } else if (sanitized.action_kind === 'promote_claim') {
    title = '待确认记入共同记忆';
  } else {
    title = p.title || sanitized.action_kind || '待确认操作';
  }
  const rawSummary = p.summary || p.originalPrompt || p.reason || title;
  const cleanTitle = sanitizeRemoteSummary(title, 200);
  const cleanSummary = sanitizeRemoteSummary(rawSummary, 500);

  return {
    actionId: sanitized.action_id,
    action_id: sanitized.action_id,
    actionKind: sanitized.action_kind,
    action_kind: sanitized.action_kind,
    roomId: sanitized.room_id,
    room_id: sanitized.room_id,
    roleId: sanitized.role_id,
    role_id: sanitized.role_id,
    expectedEpoch: sanitized.expected_epoch,
    expected_epoch: sanitized.expected_epoch,
    status: sanitized.status,
    expiresAt: sanitized.expires_at,
    expires_at: sanitized.expires_at,
    createdAt: sanitized.created_at,
    created_at: sanitized.created_at,
    title: cleanTitle,
    summary: cleanSummary,
    payload: p
  };
}

async function readRawBody(req, maxBytes = 256 * 1024) {
  const rawContentLen = req.headers['content-length'];
  if (rawContentLen !== undefined) {
    const declaredLen = Number(rawContentLen);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      const err = new Error('Body too large');
      err.status = 413;
      throw err;
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      const err = new Error('Body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const rawBuf = await readRawBody(req, maxBytes);
  const raw = rawBuf.toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON body must be an object');
    err.status = 400;
    throw err;
  }
  return parsed;
}

export function describeHttpError(err, remote) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  if (status < 400 || status >= 500) return { status, error: 'Internal Server Error' };
  const msg = String(err.message ?? 'Internal Server Error');
  return { status, error: remote ? sanitizeRemoteSummary(msg, 300) : msg };
}

export const asyncFailureLogs = Object.freeze({
  message: () => console.error('[orchestrator error]'),
  dropbox: () => console.warn('[my-ai-team] Dropbox watcher warning'),
  obligation: () => console.warn('[my-ai-team] Obligation scheduler tick warning'),
  autoMemory: () => console.warn('[my-ai-team] Auto-memory scheduler tick warning'),
  deferredArtifacts: () => console.warn('[my-ai-team] Deferred artifact retry warning')
});

function normalizeDeclaredImageMime(rawMime) {
  const base = String(rawMime ?? '').split(';')[0].trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

function detectImageMime(buf) {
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

function sanitizeUploadDisplayName(rawName, ext) {
  const base = String(rawName ?? '')
    .replace(/^.*[\\/]/, '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '')
    .trim()
    .slice(0, 120);
  return base || `image.${ext}`;
}

function parsePartHeaders(headerText) {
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

function splitHeaderParams(raw) {
  const text = String(raw ?? '');
  const tokens = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && inQuotes && i + 1 < text.length) {
      cur += ch + text[i + 1];
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      tokens.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unquoteHeaderParam(rawVal) {
  const s = String(rawVal ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return s;
}

function parseContentDisposition(raw) {
  let name;
  let plainFilename;
  let extFilename;
  for (const token of splitHeaderParams(raw)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (key === 'name' && name === undefined) {
      name = unquoteHeaderParam(rawVal);
    } else if (key === 'filename' && plainFilename === undefined) {
      plainFilename = unquoteHeaderParam(rawVal);
    } else if (key === 'filename*' && extFilename === undefined) {
      const unquoted = unquoteHeaderParam(rawVal);
      const rfc5987 = /^[a-z0-9_-]+'[a-z0-9_-]*'(.*)$/i.exec(unquoted);
      const encoded = rfc5987 ? rfc5987[1] : unquoted;
      try {
        extFilename = decodeURIComponent(encoded);
      } catch {
        extFilename = encoded;
      }
    }
  }
  const filenames = [plainFilename, extFilename].filter(v => v !== undefined);
  return {
    name,
    filename: extFilename ?? plainFilename,
    filenames
  };
}

function parseMultipartFormData(bodyBuf, boundary) {
  const dashBoundary = Buffer.from(`--${boundary}`, 'latin1');
  const crlfBoundary = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const lfBoundary = Buffer.from(`\n--${boundary}`, 'latin1');
  const parts = [];
  let pos = bodyBuf.indexOf(dashBoundary, 0);
  while (pos !== -1 && pos > 0 && bodyBuf[pos - 1] !== 0x0a) {
    pos = bodyBuf.indexOf(dashBoundary, pos + dashBoundary.length);
  }
  while (pos !== -1) {
    let afterBoundary = pos + dashBoundary.length;
    if (bodyBuf[afterBoundary] === 0x2d && bodyBuf[afterBoundary + 1] === 0x2d) {
      break;
    }
    if (bodyBuf[afterBoundary] === 0x0d && bodyBuf[afterBoundary + 1] === 0x0a) {
      afterBoundary += 2;
    } else if (bodyBuf[afterBoundary] === 0x0a) {
      afterBoundary += 1;
    } else {
      const err = new Error('Malformed multipart boundary');
      err.status = 400;
      throw err;
    }
    let headerEnd = bodyBuf.indexOf(Buffer.from('\r\n\r\n', 'latin1'), afterBoundary);
    let sepLen = 4;
    const lfHeaderEnd = bodyBuf.indexOf(Buffer.from('\n\n', 'latin1'), afterBoundary);
    if (headerEnd === -1 || (lfHeaderEnd !== -1 && lfHeaderEnd < headerEnd)) {
      headerEnd = lfHeaderEnd;
      sepLen = 2;
    }
    if (headerEnd === -1) {
      const err = new Error('Malformed multipart headers');
      err.status = 400;
      throw err;
    }
    const headerText = bodyBuf.subarray(afterBoundary, headerEnd).toString('utf8');
    const dataStart = headerEnd + sepLen;
    let nextPos = -1;
    let searchFrom = dataStart;
    while (searchFrom < bodyBuf.length) {
      const idxCrlf = bodyBuf.indexOf(crlfBoundary, searchFrom);
      const idxLf = bodyBuf.indexOf(lfBoundary, searchFrom);
      let cand = -1;
      let candDashOffset = 0;
      if (idxCrlf !== -1 && (idxLf === -1 || idxCrlf <= idxLf)) {
        cand = idxCrlf;
        candDashOffset = 2;
      } else if (idxLf !== -1) {
        cand = idxLf;
        candDashOffset = 1;
      }
      if (cand === -1) break;
      const afterCand = cand + candDashOffset + dashBoundary.length;
      const isValidTerm =
        (bodyBuf[afterCand] === 0x2d && bodyBuf[afterCand + 1] === 0x2d) ||
        (bodyBuf[afterCand] === 0x0d && bodyBuf[afterCand + 1] === 0x0a) ||
        bodyBuf[afterCand] === 0x0a;
      if (isValidTerm) {
        nextPos = cand;
        pos = cand + candDashOffset;
        break;
      }
      searchFrom = cand + 1;
    }
    if (nextPos === -1) {
      const err = new Error('Malformed multipart body');
      err.status = 400;
      throw err;
    }
    parts.push({ headers: parsePartHeaders(headerText), buffer: bodyBuf.subarray(dataStart, nextPos) });
  }
  return parts;
}

function resolveUploadFileInDir(uploadsDir, id) {
  if (typeof id !== 'string' || !UPLOAD_ID_RE.test(id)) return null;
  const baseDir = resolve(uploadsDir);
  if (!existsSync(baseDir)) return null;
  const full = resolve(baseDir, id);
  let uploadsReal;
  let fullReal;
  try {
    uploadsReal = realpathSync.native(baseDir);
    fullReal = realpathSync.native(full);
  } catch {
    return null;
  }
  const basePrefix = process.platform === 'win32'
    ? (baseDir.endsWith(sep) ? baseDir.toLowerCase() : (baseDir + sep).toLowerCase())
    : (baseDir.endsWith(sep) ? baseDir : baseDir + sep);
  const fullNorm = process.platform === 'win32' ? full.toLowerCase() : full;
  if (!fullNorm.startsWith(basePrefix)) return null;

  const uploadsPrefix = process.platform === 'win32'
    ? (uploadsReal.endsWith(sep) ? uploadsReal.toLowerCase() : (uploadsReal + sep).toLowerCase())
    : (uploadsReal.endsWith(sep) ? uploadsReal : uploadsReal + sep);
  const fullRealNorm = process.platform === 'win32' ? fullReal.toLowerCase() : fullReal;
  if (!fullRealNorm.startsWith(uploadsPrefix)) return null;

  let st;
  try {
    st = statSync(fullReal);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_UPLOAD_FILE_BYTES) return null;
  const mime = UPLOAD_EXT_MIME[extname(fullReal).toLowerCase()];
  if (!mime) return null;
  return { fullReal, size: st.size, mime };
}

function resolvePortOption(explicitPort, teamConfig) {
  if (explicitPort !== undefined && explicitPort !== null && explicitPort !== '') {
    return Number(explicitPort);
  }
  const envPort = process.env.MY_AI_TEAM_PORT;
  if (envPort !== undefined && envPort !== '') {
    const n = Number(envPort);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  return Number(teamConfig.defaultPort ?? 18980);
}

export function createTeamServer(options = {}) {
  const {
    dataDir = process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'),
    publicDir = join(TEAM_ROOT, 'public'),
    teamConfig = JSON.parse(
      readFileSync(process.env.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json'), 'utf8')
    ),
    allowLan = process.env.MY_AI_TEAM_ALLOW_LAN === '1' || process.argv.includes('--lan'),
    allowedHosts = process.env.MY_AI_TEAM_ALLOWED_HOSTS,
    allowedHostsFile = process.env.MY_AI_TEAM_ALLOWED_HOSTS_FILE || '',
    trustedProxies = process.env.MY_AI_TEAM_TRUSTED_PROXIES,
    runner,
    probesRunner,
    sleepConsolidator,
    transcriber,
    pdfExtractor,
    streamThrottleMs,
    enableObligationScheduler = false,
    obligationTickMs = Number(process.env.MY_AI_TEAM_OBLIGATION_TICK_MS || 60_000),
    enableAutoMemoryScheduler = false,
    autoMemoryTickMs = Number(process.env.MY_AI_TEAM_AUTO_MEMORY_TICK_MS || 5 * 60_000),
    enableDropboxWatcher: explicitEnableDropboxWatcher,
    dropboxDir = null,
    dropboxRoomId: explicitDropboxRoomId,
    dropboxPollMs: explicitDropboxPollMs,
    dropboxStablePollMs: explicitDropboxStablePollMs,
    gameGuardRetryMs: explicitGameGuardRetryMs,
    mediaRunner = null,
    wowProbeFn = null,
    maxArtifactBytes = MAX_ARTIFACT_BYTES,
    ssePingIntervalMs = 20000,
    consoleStatusCacheMs = 3000,
    desktopConsoleProbes = {}
  } = options;

  const artifactsCfg = teamConfig?.artifacts && typeof teamConfig.artifacts === 'object'
    ? teamConfig.artifacts
    : {};

  const enableDropboxWatcher = explicitEnableDropboxWatcher !== undefined && explicitEnableDropboxWatcher !== null
    ? explicitEnableDropboxWatcher === true
    : (process.env.MY_AI_TEAM_DISABLE_DROPBOX === '1'
        ? false
        : (process.env.MY_AI_TEAM_DROPBOX_WATCH !== undefined && process.env.MY_AI_TEAM_DROPBOX_WATCH !== ''
            ? process.env.MY_AI_TEAM_DROPBOX_WATCH === '1'
            : (artifactsCfg.watchEnabled !== undefined
                ? artifactsCfg.watchEnabled === true
                : (artifactsCfg.watchDropbox !== undefined ? artifactsCfg.watchDropbox === true : false))));

  const dropboxRoomId = explicitDropboxRoomId !== undefined && explicitDropboxRoomId !== null
    ? explicitDropboxRoomId
    : (process.env.MY_AI_TEAM_DROPBOX_ROOM_ID || artifactsCfg.defaultRoomId || null);

  const rawDropboxPollMs = explicitDropboxPollMs !== undefined && explicitDropboxPollMs !== null
    ? Number(explicitDropboxPollMs)
    : (Number(process.env.MY_AI_TEAM_DROPBOX_POLL_MS || artifactsCfg.pollIntervalMs) || 2000);
  const dropboxPollMs = Number.isFinite(rawDropboxPollMs) && rawDropboxPollMs > 0 ? rawDropboxPollMs : 2000;

  const rawDropboxStableMs = explicitDropboxStablePollMs !== undefined && explicitDropboxStablePollMs !== null
    ? Number(explicitDropboxStablePollMs)
    : (Number(process.env.MY_AI_TEAM_DROPBOX_STABLE_MS || artifactsCfg.stableWaitMs) || 300);
  const dropboxStablePollMs = Number.isFinite(rawDropboxStableMs) && rawDropboxStableMs > 0 ? rawDropboxStableMs : 300;

  const rawGameGuardRetryMs = explicitGameGuardRetryMs !== undefined && explicitGameGuardRetryMs !== null
    ? Number(explicitGameGuardRetryMs)
    : (Number(process.env.MY_AI_TEAM_GAME_GUARD_RETRY_MS || artifactsCfg.gameGuardRetryMs || artifactsCfg.deferPollMs) || 15_000);
  const effectiveGameGuardRetryMs = Number.isFinite(rawGameGuardRetryMs) && rawGameGuardRetryMs > 0
    ? Math.max(50, Math.floor(rawGameGuardRetryMs))
    : 15_000;

  const hasExplicitDisableAutoLogin = options.disableLoopbackAutoLogin !== undefined;
  const hasExplicitForceRemote = options.forceRemoteRedaction !== undefined;
  const getDisableLoopbackAutoLogin = () =>
    hasExplicitDisableAutoLogin
      ? Boolean(options.disableLoopbackAutoLogin)
      : isLoopbackAutoLoginDisabled();
  const getForceRemoteRedaction = () =>
    hasExplicitForceRemote
      ? Boolean(options.forceRemoteRedaction)
      : isRemoteRedactionForced();

  const port = resolvePortOption(options.port, teamConfig);
  const host = allowLan ? '0.0.0.0' : (process.env.MY_AI_TEAM_HOST ?? teamConfig.defaultHost ?? '127.0.0.1');
  const { token, tokenPath } = ensureSessionToken(dataDir);
  registerRuntimeSecret(token);
  const resolvedAllowedHostsFile = allowedHostsFile || join(dataDir, 'tmp-runs', 'allowed-hosts.json');
  const resolveAllowedHosts = createAllowedHostsResolver({
    staticHosts: allowedHosts,
    allowedHostsFile: resolvedAllowedHostsFile
  });
  const ledgers = openLedgers(dataDir, teamConfig);
  const uploadsDir = resolve(join(dataDir, 'uploads'));
  const artifactsDir = resolve(join(dataDir, 'artifacts'));
  const effectiveDropboxDir = resolveDropboxDir(dropboxDir, teamConfig);
  const orchestrator = createTeamOrchestrator({
    teamDb: ledgers.teamDb,
    knowledgeDb: ledgers.knowledgeDb,
    teamConfig,
    dataDir,
    uploadsDir,
    artifactsDir,
    dropboxDir: effectiveDropboxDir,
    ...(mediaRunner ? { mediaRunner } : {}),
    ...(wowProbeFn ? { wowProbeFn } : {}),
    maxArtifactBytes,
    ...(runner ? { runner } : {}),
    ...(probesRunner ? { probesRunner } : {}),
    ...(sleepConsolidator ? { sleepConsolidator } : {}),
    ...(streamThrottleMs !== undefined ? { streamThrottleMs } : {})
  });

  const loginLimiter = createLoginRateLimiter();
  const guestLimiter = createLoginRateLimiter({
    maxPerIp: 8,
    maxGlobal: 20,
    windowMs: 60_000,
    lockMs: 60_000
  });
  const inFlightGuestRooms = new Set();
  const MAX_GUEST_SSE_CLIENTS = 24;
  const MAX_GUEST_SSE_PER_LINK = 4;
  const sttEngine = typeof transcriber === 'function'
    ? {
        getStatus: () => ({
          available: true,
          engine: 'custom',
          model: 'custom',
          languages: ['zh', 'en', 'auto'],
          maxBytes: MAX_AUDIO_BYTES,
          workerRunning: false
        }),
        transcribe: transcriber,
        close: () => {}
      }
    : (transcriber && typeof transcriber.transcribe === 'function'
        ? transcriber
        : createLocalSttEngine({ dataDir }));
  const sseClients = new Set();
  const MAX_SSE_CLIENTS = 64;
  const recentClientMsgIds = new Map();
  const inFlightClientMsgIds = new Set();
  const GUEST_MAX_UPLOAD_BYTES_PER_ROOM = 25 * 1024 * 1024;
  const GUEST_MAX_CONCURRENT_UPLOADS_PER_ROOM = 2;
  const guestUploadBytesByRoom = new Map();
  const guestUploadInFlightByRoom = new Map();

  const getInitialPersistedGuestBytes = (roomId) => {
    let total = 0;
    try {
      const row = ledgers.teamDb.prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM uploads WHERE room_id = ?').get(roomId);
      total += Number(row?.total || 0);
    } catch {}
    try {
      if (existsSync(uploadsDir)) {
        const entries = readdirSync(uploadsDir);
        for (const name of entries) {
          if (!name.endsWith('.meta.json')) continue;
          const docName = name.slice(0, -'.meta.json'.length);
          const metaPath = join(uploadsDir, name);
          const metaLst = lstatSync(metaPath);
          if (metaLst.isSymbolicLink() || !metaLst.isFile() || metaLst.nlink !== 1) continue;
          const parsed = safeJsonParse(readFileSync(metaPath, 'utf8'), null);
          if (parsed?.roomId === roomId) {
            const docPath = join(uploadsDir, docName);
            try {
              const dl = lstatSync(docPath);
              if (!dl.isSymbolicLink() && dl.isFile() && dl.nlink === 1) total += dl.size;
            } catch {}
          }
        }
      }
    } catch {}
    return total;
  };

  const getGuestRoomBytesUsed = (roomId) => {
    if (!guestUploadBytesByRoom.has(roomId)) {
      guestUploadBytesByRoom.set(roomId, getInitialPersistedGuestBytes(roomId));
    }
    return guestUploadBytesByRoom.get(roomId) || 0;
  };

  const acquireGuestUploadSlot = (roomId, rawContentLength) => {
    const curInFlight = guestUploadInFlightByRoom.get(roomId) || 0;
    if (curInFlight >= GUEST_MAX_CONCURRENT_UPLOADS_PER_ROOM) {
      return { ok: false, status: 429, error: '当前访客群上传并发已达上限，请稍后再试' };
    }
    const curBytes = getGuestRoomBytesUsed(roomId);
    const declaredLen = Number(rawContentLength);
    if (Number.isFinite(declaredLen) && declaredLen > 0 && curBytes + declaredLen > GUEST_MAX_UPLOAD_BYTES_PER_ROOM + 512 * 1024) {
      return { ok: false, status: 413, error: '当前访客群累计上传容量已达 25 MB 上限' };
    }
    guestUploadInFlightByRoom.set(roomId, curInFlight + 1);
    return { ok: true };
  };

  const reserveGuestUploadBytes = (roomId, bytesToAdd) => {
    const safeBytes = Math.max(0, Number(bytesToAdd) || 0);
    const curBytes = getGuestRoomBytesUsed(roomId);
    if (curBytes + safeBytes > GUEST_MAX_UPLOAD_BYTES_PER_ROOM) {
      return { ok: false, status: 413, error: '当前访客群累计上传容量已达 25 MB 上限' };
    }
    guestUploadBytesByRoom.set(roomId, curBytes + safeBytes);
    return { ok: true, reservedBytes: safeBytes };
  };

  const releaseGuestUploadSlot = (roomId, reservedBytes = 0, { committed = false } = {}) => {
    const curInFlight = guestUploadInFlightByRoom.get(roomId) || 0;
    if (curInFlight <= 1) guestUploadInFlightByRoom.delete(roomId);
    else guestUploadInFlightByRoom.set(roomId, curInFlight - 1);
    if (!committed && reservedBytes > 0) {
      const curBytes = guestUploadBytesByRoom.get(roomId) || 0;
      const nextBytes = Math.max(0, curBytes - Math.max(0, Number(reservedBytes) || 0));
      guestUploadBytesByRoom.set(roomId, nextBytes);
    }
  };

  const pruneRecentClientMsgIds = (now = Date.now()) => {
    for (const [k, entry] of recentClientMsgIds) {
      if (now - entry.createdAt >= CLIENT_MSG_ID_TTL_MS) {
        recentClientMsgIds.delete(k);
      }
    }
  };

  const rememberClientMsgId = (key, status, result) => {
    const now = Date.now();
    pruneRecentClientMsgIds(now);
    if (recentClientMsgIds.has(key)) {
      recentClientMsgIds.delete(key);
    }
    while (recentClientMsgIds.size >= MAX_CLIENT_MSG_IDS) {
      const oldestKey = recentClientMsgIds.keys().next().value;
      if (oldestKey === undefined) break;
      recentClientMsgIds.delete(oldestKey);
    }
    recentClientMsgIds.set(key, { status, result, createdAt: now });
  };

  const isQuietHoursActive = () => orchestrator.isQuietHoursActive();

  const disconnectGuestSseByLinkId = (linkId) => {
    if (!linkId) return 0;
    let closed = 0;
    for (const client of [...sseClients]) {
      if (client.principalKind === 'guest' && client.linkId === linkId) {
        const sock = client.res.socket;
        client.cleanup();
        try { client.res.end(); } catch {}
        try { client.res.destroy?.(); } catch {}
        try { sock?.destroy(); } catch {}
        closed++;
      }
    }
    return closed;
  };

  const disconnectGuestSseBySessionId = (sessionId) => {
    if (!sessionId) return 0;
    let closed = 0;
    for (const client of [...sseClients]) {
      if (client.principalKind === 'guest' && client.sessionId === sessionId) {
        const sock = client.res.socket;
        client.cleanup();
        try { client.res.end(); } catch {}
        try { client.res.destroy?.(); } catch {}
        try { sock?.destroy(); } catch {}
        closed++;
      }
    }
    return closed;
  };

  const broadcast = (evt) => {
    if (sseClients.size === 0) return;
    const quietActive = isQuietHoursActive();
    const evtRoomId = evt.data?.room_id ?? evt.data?.roomId ?? null;
    if (evt.type === 'alert') {
      if (quietActive) return;
      if (evtRoomId) {
        const roomRow = ledgers.teamDb.prepare('SELECT room_kind, is_guest FROM rooms WHERE room_id = ?').get(evtRoomId);
        if (orchestrator.isGuestSandboxRoom(roomRow)) return;
      }
    }
    const idLine = evt.type === 'message' && evt.data?.seq ? `id: ${evt.data.seq}\n` : '';
    let localFrame = null;
    let remoteFrame = null;
    let guestFrame = null;
    const nowMs = Date.now();

    for (const client of [...sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        client.cleanup();
        continue;
      }
      if (client.principalKind === 'guest') {
        if (client.expiresAtMs && nowMs >= client.expiresAtMs) {
          client.cleanup();
          try { client.res.end(); } catch {}
          try { client.res.destroy?.(); } catch {}
          continue;
        }
        if (!GUEST_ALLOWED_SSE_EVENTS.has(evt.type)) continue;
        if (!evtRoomId || evtRoomId !== client.roomId) continue;
        try {
          if (guestFrame === null) {
            const cleanData = sanitizeRemoteEventData(evt.type, evt.data, { quietActive: true });
            if (evt.type === 'message' && cleanData?.meta && cleanData.meta.alert === true) {
              cleanData.meta.alert = false;
            }
            guestFrame = `${idLine}event: ${evt.type}\ndata: ${JSON.stringify(cleanData)}\n\n`;
          }
          client.res.write(guestFrame);
        } catch {
          client.cleanup();
        }
        continue;
      }
      try {
        if (client.isRemote) {
          if (remoteFrame === null) {
            const cleanData = sanitizeRemoteEventData(evt.type, evt.data, { quietActive });
            const outData = (evt.type === 'action_created' && quietActive && cleanData && typeof cleanData === 'object')
              ? { ...cleanData, quietSuppressed: true }
              : cleanData;
            remoteFrame = `${idLine}event: ${evt.type}\ndata: ${JSON.stringify(outData)}\n\n`;
          }
          client.res.write(remoteFrame);
        } else {
          if (localFrame === null) {
            const localData = evt.type === 'message'
              ? applyQuietHoursToMessageCopy(evt.data, quietActive)
              : (evt.type === 'action_created' && quietActive && evt.data && typeof evt.data === 'object'
                  ? { ...evt.data, quietSuppressed: true }
                  : evt.data);
            localFrame = `${idLine}event: ${evt.type}\ndata: ${JSON.stringify(localData)}\n\n`;
          }
          client.res.write(localFrame);
        }
      } catch {
        client.cleanup();
      }
    }
  };
  orchestrator.events.on('event', broadcast);

  const sendJson = (res, status, data, extraHeaders = {}) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    });
    res.end(JSON.stringify(data));
  };

  let boundPort = port;
  const desktopConsole = createDesktopConsoleService({
    cacheMs: consoleStatusCacheMs,
    dataDir,
    teamDb: ledgers.teamDb,
    dropboxDir: effectiveDropboxDir,
    maxArtifactBytes,
    resolveAllowedHosts,
    desktopConsoleProbes,
    wowProbeFn,
    getGatewayMeta: () => {
      let ownerSseClients = 0;
      let guestSseClients = 0;
      for (const client of sseClients) {
        if (client.principalKind === 'guest') {
          guestSseClients++;
        } else {
          ownerSseClients++;
        }
      }
      return {
        port: boundPort,
        sseClients: sseClients.size,
        ownerSseClients,
        guestSseClients
      };
    }
  });
  const pubRoot = resolve(publicDir);

  const server = createHttpServer(async (req, res) => {
    let remote = false;
    try {
      // 1. Strict Host header validation FIRST (before new URL, so malformed Host returns 403 not 500)
      if (!isAllowedHost(req.headers.host, boundPort, allowLan, resolveAllowedHosts())) {
        return sendJson(res, 403, { ok: false, error: 'Host not allowed' });
      }

      // 2. Safe URL parsing against constant loopback origin
      const rawUrl = String(req.url || '/');
      if (rawUrl.startsWith('//')) {
        return sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
      }
      let urlObj;
      try {
        urlObj = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
      }
      const pathname = urlObj.pathname;

      // 3. Cross-origin CSRF / CSWSH guard on mutating requests AND SSE GET /api/events
      if (
        ((req.method !== 'GET' && req.method !== 'HEAD') || pathname === '/api/events') &&
        req.headers.origin !== undefined
      ) {
        const originCheck = isAllowedOrigin(req, trustedProxies);
        if (!originCheck.ok) {
          return sendJson(res, 403, { ok: false, error: 'Cross-origin request rejected' });
        }
      }

      const disableAutoLogin = getDisableLoopbackAutoLogin();
      const forceRemote = getForceRemoteRedaction();
      remote = isRemoteRequest(req, { forceRemote });
      const https = isHttpsRequest(req, trustedProxies);
      const hasTokenQueryParam = (u) => {
        for (const key of u.searchParams.keys()) {
          if (key.toLowerCase() === 'token') return true;
        }
        return false;
      };

      // Public health check
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'my-ai-team', allowLan });
      }

      // Guest 2FA login & logout (independent rate limiter; runs BEFORE owner login/token auth)
      if ((pathname === '/api/guest/login' || pathname === '/api/guest/auth') && req.method === 'POST') {
        const clientKey = getClientIpForRateLimit(req, trustedProxies);
        const rl = guestLimiter.check(clientKey);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { ok: false, error: '访客验证尝试次数过多，请稍后重试', retryAfterSec: rl.retryAfterSec },
            { 'Retry-After': String(rl.retryAfterSec) }
          );
        }
        const body = await readJsonBody(req);
        const rawGuestToken = String(body.token ?? body.linkToken ?? '').trim();
        const rawPasscode = String(body.passcode ?? body.pin ?? '').trim();
        if (!rawGuestToken || !rawPasscode) {
          const fail = guestLimiter.recordFailure(clientKey);
          if (fail.locked || rl.globalLocked) {
            const retrySec = fail.locked ? fail.retryAfterSec : rl.retryAfterSec;
            return sendJson(
              res,
              429,
              { ok: false, error: '访客验证尝试次数过多，请稍后重试', retryAfterSec: retrySec },
              { 'Retry-After': String(retrySec) }
            );
          }
          return sendJson(res, 401, { ok: false, error: '请输入访客链接令牌与 6 位数字口令' });
        }

        const newSessionToken = generateGuestSessionToken();
        const newSessionHash = hashOpaqueToken(newSessionToken);
        const verifyRes = verifyGuestLinkPasscodeAtomic(ledgers.teamDb, {
          tokenHash: hashOpaqueToken(rawGuestToken),
          verifyFn: (salt, hash) => verifyPasscode(rawPasscode, salt, hash),
          sessionTokenHash: newSessionHash
        });
        if (!verifyRes.ok) {
          if (verifyRes.burned && verifyRes.linkId) {
            disconnectGuestSseByLinkId(verifyRes.linkId);
          }
          const fail = guestLimiter.recordFailure(clientKey);
          if (!verifyRes.burned && (fail.locked || rl.globalLocked)) {
            const retrySec = fail.locked ? fail.retryAfterSec : rl.retryAfterSec;
            return sendJson(
              res,
              429,
              { ok: false, error: '访客验证尝试次数过多，请稍后重试', retryAfterSec: retrySec },
              { 'Retry-After': String(retrySec) }
            );
          }
          const errMsg = verifyRes.reason === 'burned'
            ? '连续 5 次口令错误，该访客链接已自动销毁'
            : (verifyRes.reason === 'revoked'
                ? '该访客链接已被吊销'
                : (verifyRes.reason === 'expired'
                    ? '该访客链接已过期'
                    : '访客链接令牌或口令不正确'));
          const clearHdrs = (hasGuestSessionCookieKey(req) || extractGuestSessionCookie(req))
            ? { 'Set-Cookie': clearGuestSessionCookie({ secure: https }) }
            : {};
          return sendJson(
            res,
            verifyRes.statusCode || 401,
            {
              ok: false,
              error: errMsg,
              reason: verifyRes.reason,
              burned: Boolean(verifyRes.burned),
              ...(Number.isInteger(verifyRes.remainingAttempts) ? { remainingAttempts: verifyRes.remainingAttempts } : {})
            },
            clearHdrs
          );
        }

        guestLimiter.reset(clientKey);
        const maxAgeSec = Math.max(60, Math.floor((Date.parse(verifyRes.expiresAt) - Date.now()) / 1000));
        return sendJson(
          res,
          200,
          {
            ok: true,
            principal: {
              kind: 'guest',
              roomId: verifyRes.roomId,
              linkId: verifyRes.linkId,
              expiresAt: verifyRes.expiresAt,
              dailyTurnLimit: verifyRes.dailyTurnLimit
            },
            roomId: verifyRes.roomId,
            expiresAt: verifyRes.expiresAt
          },
          { 'Set-Cookie': buildGuestSessionCookie(newSessionToken, { secure: https, maxAgeSec }) }
        );
      }

      if (pathname === '/api/guest/logout' && req.method === 'POST') {
        const guestTok = extractGuestSessionCookie(req);
        if (guestTok) {
          const rev = revokeGuestSessionByTokenHash(ledgers.teamDb, hashOpaqueToken(guestTok));
          if (rev?.sessionId) disconnectGuestSseBySessionId(rev.sessionId);
        }
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': clearGuestSessionCookie({ secure: https }) }
        );
      }

      // Serve static UI files (reject ?token= remotely or when loopback autologin disabled; suppress loopback owner autologin on guest context)
      if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/')) {
        if ((remote || disableAutoLogin) && hasTokenQueryParam(urlObj)) {
          return sendJson(res, 401, {
            ok: false,
            error: remote ? '远程访问禁止在 URL 中携带口令' : '已禁用 URL 口令登录，请使用登录页输入口令'
          });
        }
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid path' });
        }
        const rel = (decodedPath === '/' || decodedPath === '/guest' || decodedPath === '/guest/')
          ? 'index.html'
          : decodedPath.replace(/^\/+/, '');
        if (rel.includes('..') || rel.includes('\0')) {
          return sendJson(res, 400, { ok: false, error: 'Invalid path' });
        }
        const full = resolve(pubRoot, rel);
        let rootReal;
        let fullReal;
        try {
          rootReal = realpathSync.native(pubRoot);
          fullReal = realpathSync.native(full);
        } catch {
          res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
          return;
        }
        const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
        if (
          (full !== pubRoot && !full.startsWith(pubRoot + sep)) ||
          (fullReal !== rootReal && !fullReal.startsWith(rootPrefix)) ||
          !statSync(fullReal).isFile()
        ) {
          res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' });
          res.end('Not found');
          return;
        }
        const ext = extname(fullReal);
        const headers = {
          'Content-Type': MIME[ext] ?? 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'CDN-Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        };
        if (ext === '.html') {
          headers['Content-Security-Policy'] =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
          headers['X-Frame-Options'] = 'DENY';
          headers['Referrer-Policy'] = 'no-referrer';
        }
        const hasGuestContext = hasGuestSessionCookieKey(req) ||
          Boolean(extractGuestSessionCookie(req)) ||
          urlObj.searchParams.has('guest') ||
          pathname.startsWith('/guest');
        const qTok = urlObj.searchParams.get('token');
        if (!hasGuestContext && !remote && !disableAutoLogin && qTok !== null) {
          if (safeTokenEquals(qTok, token)) {
            headers['Set-Cookie'] = buildSessionCookie(token, { secure: https });
          } else {
            return sendJson(res, 401, { ok: false, error: '访问口令不正确' });
          }
        } else if (!hasGuestContext && !remote && !disableAutoLogin && pathname === '/') {
          headers['Set-Cookie'] = buildSessionCookie(token, { secure: https });
        }
        const bodyBuf = readFileSync(fullReal);
        const etag = `"${createHash('sha256').update(bodyBuf).digest('hex').slice(0, 24)}"`;
        headers['ETag'] = etag;
        if (qTok === null && matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
          const notModifiedHeaders = {
            ETag: etag,
            'Cache-Control': headers['Cache-Control'],
            'X-Content-Type-Options': headers['X-Content-Type-Options'],
            ...(headers['Set-Cookie'] ? { 'Set-Cookie': headers['Set-Cookie'] } : {})
          };
          res.writeHead(304, notModifiedHeaders);
          res.end();
          return;
        }
        headers['Content-Length'] = String(bodyBuf.length);
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : bodyBuf);
        return;
      }

      // Guest Principal Resolution + Default-Deny Route Allowlist BEFORE owner login & owner token verification
      let principal = { kind: 'owner' };
      const guestCookieToken = extractGuestSessionCookie(req);
      const hasGuestCookie = hasGuestSessionCookieKey(req);
      if (guestCookieToken || hasGuestCookie) {
        const sessRes = guestCookieToken
          ? getActiveGuestSessionByTokenHash(ledgers.teamDb, hashOpaqueToken(guestCookieToken))
          : { ok: false, reason: 'missing' };
        if (!sessRes.ok) {
          if (sessRes.linkId && (sessRes.reason === 'burned' || sessRes.reason === 'revoked' || sessRes.reason === 'expired')) {
            disconnectGuestSseByLinkId(sessRes.linkId);
          }
          const status = (sessRes.reason === 'burned' || sessRes.reason === 'revoked') ? 403 : 401;
          return sendJson(
            res,
            status,
            { ok: false, error: '访客会话已失效或已被吊销', reason: sessRes.reason },
            { 'Set-Cookie': clearGuestSessionCookie({ secure: https }) }
          );
        }
        principal = {
          kind: 'guest',
          roomId: sessRes.session.room_id,
          linkId: sessRes.session.link_id,
          sessionId: sessRes.session.session_id,
          expiresAt: sessRes.session.expires_at,
          dailyTurnLimit: sessRes.session.daily_turn_limit
        };
        if (!isGuestRouteAllowed(req.method, pathname)) {
          return sendJson(res, 403, { ok: false, error: '访客沙箱无权访问此接口' });
        }
      } else {
        // Rate-limited owner login endpoint (reject ?token= query param before reading body when remote or autologin disabled)
        if (pathname === '/api/auth/login' && req.method === 'POST') {
          if ((remote || disableAutoLogin) && hasTokenQueryParam(urlObj)) {
            return sendJson(res, 401, {
              ok: false,
              error: remote ? '远程访问禁止使用 URL 口令参数' : '已禁用 URL 口令参数，请使用登录或请求头认证'
            });
          }
          const clientKey = getClientIpForRateLimit(req, trustedProxies);
          const rl = loginLimiter.check(clientKey);
          if (!rl.allowed) {
            return sendJson(
              res,
              429,
              { ok: false, error: '尝试次数过多，请稍后重试', retryAfterSec: rl.retryAfterSec },
              { 'Retry-After': String(rl.retryAfterSec) }
            );
          }
          const body = await readJsonBody(req);
          if (!safeTokenEquals(body.token, token)) {
            const fail = loginLimiter.recordFailure(clientKey);
            if (fail.locked || rl.globalLocked) {
              const retrySec = fail.locked ? fail.retryAfterSec : rl.retryAfterSec;
              return sendJson(
                res,
                429,
                { ok: false, error: '尝试次数过多，请稍后重试', retryAfterSec: retrySec },
                { 'Retry-After': String(retrySec) }
              );
            }
            return sendJson(res, 401, { ok: false, error: '访问口令不正确' });
          }
          loginLimiter.reset(clientKey);
          return sendJson(
            res,
            200,
            { ok: true },
            { 'Set-Cookie': buildSessionCookie(token, { secure: https }) }
          );
        }

        // Authenticate all owner /api/* routes (reject ?token= on remote/proxied requests or when loopback autologin disabled)
        if ((remote || disableAutoLogin) && hasTokenQueryParam(urlObj)) {
          return sendJson(res, 401, {
            ok: false,
            error: remote ? '远程访问禁止使用 URL 口令参数' : '已禁用 URL 口令参数，请使用登录或请求头认证'
          });
        }
        const supplied = extractBearerOrQueryToken(req, urlObj, {
          allowQueryToken: !remote && !disableAutoLogin
        });
        if (!safeTokenEquals(supplied, token)) {
          return sendJson(res, 401, { ok: false, error: '需要输入本机访问口令' });
        }
      }

      const effectiveRemote = remote || principal.kind === 'guest';

      // GET /api/guest/session
      if (pathname === '/api/guest/session' && req.method === 'GET') {
        if (principal.kind === 'guest') {
          return sendJson(res, 200, {
            ok: true,
            authenticated: true,
            principal: {
              kind: 'guest',
              roomId: principal.roomId,
              linkId: principal.linkId,
              expiresAt: principal.expiresAt,
              dailyTurnLimit: principal.dailyTurnLimit
            }
          });
        }
        return sendJson(res, 200, { ok: true, authenticated: false, principal: { kind: 'owner' } });
      }

      // SSE stream with Last-Event-ID replay & >100 truncation signal (tenant-isolated for guests)
      if (pathname === '/api/events' && req.method === 'GET') {
        if (principal.kind === 'guest') {
          let totalGuestSse = 0;
          let linkGuestSse = 0;
          for (const c of sseClients) {
            if (c.principalKind === 'guest') {
              totalGuestSse++;
              if (c.linkId === principal.linkId) linkGuestSse++;
            }
          }
          if (totalGuestSse >= MAX_GUEST_SSE_CLIENTS || linkGuestSse >= MAX_GUEST_SSE_PER_LINK) {
            return sendJson(res, 503, { ok: false, error: '访客实时连接数已达上限，请稍后重试' });
          }
        } else {
          let ownerSseCount = 0;
          for (const c of sseClients) {
            if (c.principalKind !== 'guest') ownerSseCount++;
          }
          if (ownerSseCount >= MAX_SSE_CLIENTS) {
            return sendJson(res, 503, { ok: false, error: '实时连接数已达上限，请稍后重试' });
          }
        }
        req.socket?.setNoDelay?.(true);
        res.setTimeout?.(0);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff'
        });
        res.write(': connected\n\n');

        const lastIdRaw = String(
          req.headers['last-event-id'] ?? urlObj.searchParams.get('lastEventId') ?? ''
        ).trim();
        if (/^\d+$/.test(lastIdRaw)) {
          const lastSeq = Number.parseInt(lastIdRaw, 10);
          if (Number.isSafeInteger(lastSeq) && lastSeq >= 0) {
            const missed = principal.kind === 'guest'
              ? ledgers.teamDb
                  .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT 101')
                  .all(principal.roomId, lastSeq)
              : ledgers.teamDb
                  .prepare('SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT 101')
                  .all(lastSeq);
            if (missed.length > 100) {
              const latestSeq = principal.kind === 'guest'
                ? (ledgers.teamDb
                    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE room_id = ?')
                    .get(principal.roomId)?.maxSeq ?? 0)
                : (ledgers.teamDb
                    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages')
                    .get()?.maxSeq ?? 0);
              res.write(
                `id: ${latestSeq}\nevent: truncated\ndata: ${JSON.stringify({ truncated: true, latestSeq })}\n\n`
              );
            } else {
              for (const row of missed) {
                const payload = formatMessageRecord(row, effectiveRemote, {
                  maxContentChars: REMOTE_LIGHTWEIGHT_PREVIEW_CHARS,
                  quietActive: principal.kind === 'guest' ? true : isQuietHoursActive()
                });
                res.write(`id: ${row.seq}\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`);
              }
            }
          }
        }

        let cleaned = false;
        let keepAlive = null;
        const client = {
          res,
          isRemote: effectiveRemote,
          principalKind: principal.kind,
          roomId: principal.kind === 'guest' ? principal.roomId : null,
          linkId: principal.kind === 'guest' ? principal.linkId : null,
          sessionId: principal.kind === 'guest' ? principal.sessionId : null,
          expiresAtMs: principal.kind === 'guest' && principal.expiresAt ? Date.parse(principal.expiresAt) : null,
          cleanup() {
            if (cleaned) return;
            cleaned = true;
            if (keepAlive) {
              clearInterval(keepAlive);
              keepAlive = null;
            }
            sseClients.delete(client);
          }
        };
        sseClients.add(client);
        keepAlive = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            client.cleanup();
            return;
          }
          try {
            if (client.principalKind === 'guest') {
              const expiredByTime = client.expiresAtMs && Date.now() >= client.expiresAtMs;
              if (expiredByTime || !isGuestSessionRowStillActive(ledgers.teamDb, client.sessionId)) {
                client.cleanup();
                try { res.end(); } catch {}
                try { res.destroy?.(); } catch {}
                return;
              }
              res.write(`: ping\n\nevent: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
              return;
            }
            const latestSeq = ledgers.teamDb
              .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages')
              .get()?.maxSeq ?? 0;
            res.write(`: ping\n\nevent: ping\ndata: ${JSON.stringify({ ts: Date.now(), latestSeq })}\n\n`);
          } catch {
            client.cleanup();
          }
        }, Math.max(20, Number(ssePingIntervalMs) || 20000));
        req.on('close', () => client.cleanup());
        res.on('close', () => client.cleanup());
        return;
      }

      // GET /api/notifications/pending (always sanitized, serves both Android M5 & E2E)
      if (pathname === '/api/notifications/pending' && req.method === 'GET') {
        const nowIso = new Date().toISOString();
        const rows = ledgers.teamDb
          .prepare(
            `SELECT * FROM pending_actions
             WHERE status = 'pending' AND expires_at > ?
             ORDER BY created_at DESC`
          )
          .all(nowIso);
        const items = rows.map(buildPendingNotificationItem);
        const quietActive = isQuietHoursActive();
        return sendJson(res, 200, {
          ok: true,
          quietActive,
          items,
          notifications: items,
          pending: items,
          count: items.length
        });
      }

      if (pathname === '/api/bootstrap' && req.method === 'GET') {
        if (principal.kind === 'guest') {
          const guestState = orchestrator.getGuestBootstrapState(principal.roomId, principal);
          if (!guestState) {
            return sendJson(res, 404, { ok: false, error: '访客沙箱群不存在' });
          }
          return sendJson(res, 200, { ok: true, quietActive: true, ...sanitizeBootstrapState(guestState, { quietActive: true }) });
        }
        const quietActive = isQuietHoursActive();
        const state = orchestrator.getBootstrapState();
        let out;
        if (effectiveRemote) {
          out = sanitizeBootstrapState(state, { quietActive });
        } else if (quietActive) {
          const messagesByRoom = {};
          for (const [rid, list] of Object.entries(state.messagesByRoom || {})) {
            messagesByRoom[rid] = Array.isArray(list)
              ? list.map(m => applyQuietHoursToMessageCopy(m, true))
              : [];
          }
          out = { ...state, messagesByRoom };
        } else {
          out = state;
        }
        const isDirectLoopback = isLoopbackPublishRequest(req, trustedProxies);
        return sendJson(res, 200, { ok: true, quietActive, principal: { kind: 'owner', isLoopback: isDirectLoopback }, ...out });
      }

      // Lightweight cross-room delta sync for SSE stall / proxy-buffer fallback polling
      if (pathname === '/api/sync' && req.method === 'GET') {
        const afterRaw = Number.parseInt(urlObj.searchParams.get('afterSeq') ?? '0', 10);
        const afterSeq = Number.isFinite(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
        const limitRaw = Number.parseInt(urlObj.searchParams.get('limit') ?? '200', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 200;
        if (principal.kind === 'guest') {
          const sync = orchestrator.getGuestDeltaSyncState(principal.roomId, { afterSeq, limit });
          if (!sync) {
            return sendJson(res, 404, { ok: false, error: '访客沙箱群不存在' });
          }
          return sendJson(res, 200, {
            ok: true,
            latestSeq: sync.latestSeq,
            messages: sync.messages.map(m =>
              sanitizeMessageRecord(m, { maxContentChars: REMOTE_LIGHTWEIGHT_PREVIEW_CHARS, quietActive: true })
            ),
            pendingActions: [],
            rooms: sync.rooms.map(sanitizeRoomRecord),
            roles: sync.roles.map(r => ({
              ...r,
              display_name: sanitizeRemoteSummary(r.display_name ?? '', 120),
              title: sanitizeRemoteSummary(r.title ?? '', 200),
              activeBackendLabel: sanitizeRemoteSummary(r.activeBackendLabel ?? '', 120)
            })),
            buckets: []
          });
        }
        const sync = orchestrator.getDeltaSyncState({ afterSeq, limit });
        const quietActive = isQuietHoursActive();
        const payload = effectiveRemote
          ? {
              ok: true,
              quietActive,
              latestSeq: sync.latestSeq,
              hasMore: Boolean(sync.hasMore),
              pageEndSeq: sync.pageEndSeq ?? afterSeq,
              messages: sync.messages.map(m =>
                sanitizeMessageRecord(m, { maxContentChars: REMOTE_LIGHTWEIGHT_PREVIEW_CHARS, quietActive })
              ),
              pendingActions: sync.pendingActions.map(sanitizePendingActionRecord),
              rooms: sync.rooms.map(sanitizeRoomRecord),
              roles: sync.roles.map(r => ({
                ...r,
                display_name: sanitizeRemoteSummary(r.display_name ?? '', 120),
                title: sanitizeRemoteSummary(r.title ?? '', 200),
                activeBackendLabel: sanitizeRemoteSummary(r.activeBackendLabel ?? '', 120)
              })),
              buckets: (sync.buckets || []).map(sanitizeBucketRecord)
            }
          : {
              ok: true,
              quietActive,
              ...sync,
              messages: sync.messages.map(m => applyQuietHoursToMessageCopy(m, quietActive))
            };
        return sendJson(res, 200, payload);
      }

      // GET /api/messages/:seq/full (auth-gated full message retrieval with 20,000-char remote cap + redaction)
      const msgFullMatch = /^\/api\/messages\/([^/]+)\/full$/.exec(pathname);
      if (msgFullMatch && req.method === 'GET') {
        let rawSeq;
        try {
          rawSeq = decodeURIComponent(msgFullMatch[1]).trim();
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid message seq' });
        }
        if (!/^\d+$/.test(rawSeq)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid message seq' });
        }
        const seq = Number.parseInt(rawSeq, 10);
        if (!Number.isSafeInteger(seq) || seq <= 0) {
          return sendJson(res, 400, { ok: false, error: 'Invalid message seq' });
        }
        const row = ledgers.teamDb.prepare('SELECT * FROM messages WHERE seq = ?').get(seq);
        if (!row) {
          return sendJson(res, 404, { ok: false, error: 'Message not found' });
        }
        if (principal.kind === 'guest' && row.room_id !== principal.roomId) {
          return sendJson(res, 403, { ok: false, error: '无权访问其他群聊消息' });
        }
        const wantsMdDownload =
          urlObj.searchParams.get('download') === '1' ||
          urlObj.searchParams.get('format') === 'md';
        if (wantsMdDownload) {
          const rawSender = row.sender_kind === 'human' ? 'me' : (row.sender_name || 'agent');
          const safeSender = sanitizeRemoteSummary(rawSender, 40)
            .replace(/[\\/:*?"<>|\s]+/g, '_')
            .slice(0, 24) || 'msg';
          const mdFilename = sanitizeArtifactDisplayName(`msg-${row.seq}-${safeSender}.md`, '.md');
          const mdText = effectiveRemote
            ? sanitizeRemoteSummaryDetailed(row.content ?? '', REMOTE_MAX_MESSAGE_CHARS).text
            : String(row.content ?? '');
          const mdBuf = Buffer.from(mdText, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': formatContentDispositionAttachment(mdFilename),
            'Content-Length': String(mdBuf.length),
            'Cache-Control': 'private, no-store, no-transform',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Cross-Origin-Resource-Policy': 'same-origin'
          });
          res.end(mdBuf);
          return;
        }
        if (effectiveRemote) {
          const contentRes = sanitizeRemoteSummaryDetailed(row.content ?? '', REMOTE_MAX_MESSAGE_CHARS);
          const cleanMsg = formatMessageRecord(row, true, {
            maxContentChars: REMOTE_MAX_MESSAGE_CHARS,
            quietActive: principal.kind === 'guest' ? true : isQuietHoursActive()
          });
          return sendJson(res, 200, {
            ok: true,
            seq: row.seq,
            roomId: row.room_id,
            content: contentRes.text,
            truncated: contentRes.truncated,
            contentTruncated: contentRes.truncated,
            hasFullContent: contentRes.truncated,
            fullRedactedLength: contentRes.redactedLength,
            maxChars: REMOTE_MAX_MESSAGE_CHARS,
            message: cleanMsg
          });
        }
        const fullContent = String(row.content ?? '');
        return sendJson(res, 200, {
          ok: true,
          seq: row.seq,
          roomId: row.room_id,
          content: fullContent,
          truncated: false,
          contentTruncated: false,
          hasFullContent: false,
          maxChars: null,
          message: formatMessageRecord(row, false, { quietActive: isQuietHoursActive() })
        });
      }

      // GET / PUT / PATCH / POST /api/settings/quiet-hours
      if (pathname === '/api/settings/quiet-hours') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, quietHours: orchestrator.getQuietHours() });
        }
        if (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = orchestrator.updateQuietHours(body);
          if (!result.ok) {
            return sendJson(res, 400, { ok: false, error: result.error });
          }
          return sendJson(res, 200, { ok: true, quietHours: result.quietHours });
        }
      }

      // GET /api/stt/status (check offline local speech-to-text readiness)
      if (pathname === '/api/stt/status' && req.method === 'GET') {
        const status = typeof sttEngine?.getStatus === 'function'
          ? sttEngine.getStatus()
          : { available: false, engine: 'faster-whisper-local', languages: ['zh', 'en', 'auto'], maxBytes: MAX_AUDIO_BYTES };
        const payload = { ok: true, ...status };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 500) : payload);
      }

      // POST /api/stt/transcribe (multipart/form-data audio or raw audio/* -> offline local Whisper STT)
      if (pathname === '/api/stt/transcribe' && req.method === 'POST') {
        const rawCtHeader = String(req.headers['content-type'] || '');
        const baseCt = rawCtHeader.split(';')[0].trim().toLowerCase();
        let audioBuf = null;
        let audioRawName = '';
        let language = normalizeSttLanguage(urlObj.searchParams.get('language') ?? 'zh');

        if (baseCt === 'multipart/form-data') {
          const bMatch = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rawCtHeader);
          const boundary = (bMatch?.[1] ?? bMatch?.[2] ?? '').trim();
          if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
            return sendJson(res, 400, { ok: false, error: '无效的 multipart boundary' });
          }
          const rawBuf = await readRawBody(req, MAX_AUDIO_BYTES + 128 * 1024);
          const parts = parseMultipartFormData(rawBuf, boundary);
          for (const part of parts) {
            const disp = parseContentDisposition(part.headers['content-disposition']);
            const partMimeRaw = String(part.headers['content-type'] || '').trim().toLowerCase();
            const isFilePart = disp.filename !== undefined || partMimeRaw.startsWith('audio/');
            if (!isFilePart) {
              if (disp.name === 'language') {
                language = normalizeSttLanguage(part.buffer.toString('utf8'));
              }
              continue;
            }
            if (!disp.name || !['audio', 'file', 'voice'].includes(disp.name)) {
              return sendJson(res, 400, { ok: false, error: '不支持的语音上传字段名' });
            }
            if (audioBuf !== null) {
              return sendJson(res, 400, { ok: false, error: '单次仅支持识别一段语音' });
            }
            for (const nm of disp.filenames || []) {
              const nmStr = String(nm ?? '').trim();
              if (nmStr && DANGEROUS_UPLOAD_EXT_RE.test(nmStr)) {
                return sendJson(res, 400, { ok: false, error: '禁止上传危险扩展名文件' });
              }
            }
            audioRawName = disp.filename ?? '';
            audioBuf = part.buffer;
          }
        } else if (baseCt.startsWith('audio/') || baseCt === 'application/octet-stream') {
          audioBuf = await readRawBody(req, MAX_AUDIO_BYTES);
          audioRawName = String(req.headers['x-filename'] ?? '');
          try { audioRawName = decodeURIComponent(audioRawName); } catch {}
          if (audioRawName && DANGEROUS_UPLOAD_EXT_RE.test(audioRawName)) {
            return sendJson(res, 400, { ok: false, error: '禁止上传危险扩展名文件' });
          }
        } else {
          return sendJson(res, 400, { ok: false, error: '不支持的语音 Content-Type' });
        }

        if (!Buffer.isBuffer(audioBuf) || audioBuf.length === 0) {
          return sendJson(res, 400, { ok: false, error: '未收到语音音频数据' });
        }
        if (audioBuf.length > MAX_AUDIO_BYTES) {
          return sendJson(res, 413, { ok: false, error: '语音文件超过 10 MB 限制' });
        }

        const detected = detectAudioFormat(audioBuf);
        if (!detected) {
          return sendJson(res, 400, { ok: false, error: '不支持的音频格式或文件头无效' });
        }

        const result = await sttEngine.transcribe({
          buffer: audioBuf,
          ext: detected.ext,
          mime: detected.mime,
          language,
          originalName: audioRawName
        });
        const payload = {
          ok: true,
          text: String(result?.text ?? '').trim(),
          language: String(result?.language || language),
          durationSec: Number(result?.durationSec || 0),
          elapsedMs: Number(result?.elapsedMs || 0),
          model: String(result?.model || 'faster-whisper-small'),
          engine: String(result?.engine || 'faster-whisper-local')
        };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, REMOTE_MAX_MESSAGE_CHARS) : payload);
      }

      // POST /api/uploads/docs (safe 0-VRAM CPU document / PDF / code / log upload)
      if (pathname === '/api/uploads/docs' && req.method === 'POST') {
        let guestDocSlotAcquired = false;
        let guestDocReservedBytes = 0;
        let guestDocCommitted = false;
        if (principal.kind === 'guest') {
          const slotRes = acquireGuestUploadSlot(principal.roomId, req.headers['content-length']);
          if (!slotRes.ok) {
            return sendJson(res, slotRes.status, { ok: false, error: slotRes.error });
          }
          guestDocSlotAcquired = true;
        }
        try {
        const rawCtHeader = String(req.headers['content-type'] || '');
        const baseCt = rawCtHeader.split(';')[0].trim().toLowerCase();
        const items = [];
        let uploadRoomId = principal.kind === 'guest' ? principal.roomId : null;
        const queryRoomId = urlObj.searchParams.get('roomId');
        if (typeof queryRoomId === 'string' && queryRoomId.trim()) {
          if (principal.kind === 'guest' && queryRoomId.trim() !== principal.roomId) {
            return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传文档' });
          }
          if (principal.kind !== 'guest') {
            const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(queryRoomId.trim());
            if (r) uploadRoomId = r.room_id;
          }
        }

        if (baseCt === 'multipart/form-data') {
          const bMatch = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rawCtHeader);
          const boundary = (bMatch?.[1] ?? bMatch?.[2] ?? '').trim();
          if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
            return sendJson(res, 400, { ok: false, error: '无效的 multipart boundary' });
          }
          const rawBuf = await readRawBody(req, MAX_DOC_BATCH_BYTES + 256 * 1024);
          const parts = parseMultipartFormData(rawBuf, boundary);
          for (const part of parts) {
            const disp = parseContentDisposition(part.headers['content-disposition']);
            const isFilePart = disp.filename !== undefined;
            if (!isFilePart) {
              if (disp.name === 'roomId') {
                const candidateRoom = part.buffer.toString('utf8').trim();
                if (principal.kind === 'guest' && candidateRoom && candidateRoom !== principal.roomId) {
                  return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传文档' });
                }
                if (principal.kind !== 'guest' && !uploadRoomId && candidateRoom) {
                  const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(candidateRoom);
                  if (r) uploadRoomId = r.room_id;
                }
              }
              continue;
            }
            if (!disp.name || !['file', 'files', 'doc', 'docs'].includes(disp.name)) {
              return sendJson(res, 400, { ok: false, error: '不支持的文档上传字段名' });
            }
            for (const nm of disp.filenames || []) {
              const nmStr = String(nm ?? '').trim();
              if (nmStr && (DANGEROUS_UPLOAD_EXT_RE.test(nmStr) || DANGEROUS_DOC_EXT_RE.test(nmStr))) {
                return sendJson(res, 400, { ok: false, error: '禁止上传危险扩展名文件' });
              }
            }
            items.push({
              rawName: disp.filename ?? '',
              allRawNames: disp.filenames,
              buffer: part.buffer
            });
          }
        } else if (baseCt === 'application/json') {
          const body = await readJsonBody(req, MAX_JSON_UPLOAD_BODY_BYTES);
          if (typeof body.roomId === 'string' && body.roomId.trim()) {
            if (principal.kind === 'guest' && body.roomId.trim() !== principal.roomId) {
              return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传文档' });
            }
            if (principal.kind !== 'guest' && !uploadRoomId) {
              const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(body.roomId.trim());
              if (r) uploadRoomId = r.room_id;
            }
          }
          const rawList = Array.isArray(body.files)
            ? body.files
            : (Array.isArray(body.docs)
                ? body.docs
                : (body.dataBase64 !== undefined || body.text !== undefined || body.name !== undefined ? [body] : []));
          if (rawList.length > MAX_DOCS_PER_BATCH) {
            return sendJson(res, 400, { ok: false, error: `单次最多上传 ${MAX_DOCS_PER_BATCH} 份文档` });
          }
          for (const entry of rawList) {
            if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name.trim()) {
              return sendJson(res, 400, { ok: false, error: 'JSON 文档项必须包含 name 以及 dataBase64 或 text' });
            }
            let buf;
            if (typeof entry.dataBase64 === 'string') {
              let b64Raw = entry.dataBase64.trim();
              const dataUriMatch = /^data:([^;,]+);base64,(.*)$/is.exec(b64Raw);
              if (dataUriMatch) b64Raw = dataUriMatch[2];
              const cleanB64 = b64Raw.replace(/\s+/g, '');
              if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
                return sendJson(res, 400, { ok: false, error: '无效的 Base64 文档数据' });
              }
              buf = Buffer.from(cleanB64, 'base64');
            } else if (typeof entry.text === 'string') {
              buf = Buffer.from(entry.text, 'utf8');
            } else {
              return sendJson(res, 400, { ok: false, error: 'JSON 文档项必须包含 dataBase64 或 text' });
            }
            items.push({
              rawName: entry.name.trim(),
              allRawNames: [entry.name.trim()],
              buffer: buf
            });
          }
        } else {
          return sendJson(res, 400, { ok: false, error: '不支持的文档上传 Content-Type' });
        }

        if (items.length === 0) {
          return sendJson(res, 400, { ok: false, error: '未收到文档文件' });
        }
        if (items.length > MAX_DOCS_PER_BATCH) {
          return sendJson(res, 400, { ok: false, error: `单次最多上传 ${MAX_DOCS_PER_BATCH} 份文档` });
        }

        let totalBytes = 0;
        for (const item of items) {
          if (!Buffer.isBuffer(item.buffer) || item.buffer.length === 0) {
            return sendJson(res, 400, { ok: false, error: '文档文件不能为空' });
          }
          if (item.buffer.length > MAX_DOC_BYTES) {
            return sendJson(res, 413, { ok: false, error: '单个文档不能超过 5 MB' });
          }
          totalBytes += item.buffer.length;
          if (totalBytes > MAX_DOC_BATCH_BYTES) {
            return sendJson(res, 413, { ok: false, error: '单批文档总大小不能超过 15 MB' });
          }
        }

        if (principal.kind === 'guest') {
          const byteRes = reserveGuestUploadBytes(principal.roomId, totalBytes);
          if (!byteRes.ok) {
            return sendJson(res, byteRes.status, { ok: false, error: byteRes.error });
          }
          guestDocReservedBytes = byteRes.reservedBytes;
        }

        const extractedItems = [];
        const docs = [];
        const writtenIds = [];
        try {
          for (const item of items) {
            const extracted = await extractDocumentText({
              buffer: item.buffer,
              filename: item.rawName,
              maxBytes: MAX_DOC_BYTES,
              ...(typeof pdfExtractor === 'function' ? { pdfExtractor } : {})
            });
            extractedItems.push({ buffer: item.buffer, extracted });
          }
          for (const { buffer, extracted } of extractedItems) {
            const saved = saveValidatedDoc(uploadsDir, {
              buffer,
              ext: extracted.ext,
              name: extracted.name,
              text: extracted.text,
              charCount: extracted.charCount,
              truncated: extracted.truncated,
              preview: extracted.preview,
              roomId: uploadRoomId
            });
            writtenIds.push(saved.id);
            docs.push(saved);
          }
          guestDocCommitted = true;
        } catch (batchErr) {
          for (const docId of writtenIds) {
            for (const suffix of ['', '.txt', '.meta.json']) {
              try { unlinkSync(join(uploadsDir, `${docId}${suffix}`)); } catch {}
            }
          }
          throw batchErr;
        }

        const payload = { ok: true, doc: docs[0], docs };
        return sendJson(res, 200, effectiveRemote ? sanitizeObjectValues(payload, 1500) : payload);
        } finally {
          if (guestDocSlotAcquired) {
            releaseGuestUploadSlot(principal.roomId, guestDocReservedBytes, { committed: guestDocCommitted });
          }
        }
      }

      // POST /api/uploads (multipart/form-data, raw image/*, or JSON base64)
      if (pathname === '/api/uploads' && req.method === 'POST') {
        let guestImgSlotAcquired = false;
        let guestImgReservedBytes = 0;
        let guestImgCommitted = false;
        if (principal.kind === 'guest') {
          const slotRes = acquireGuestUploadSlot(principal.roomId, req.headers['content-length']);
          if (!slotRes.ok) {
            return sendJson(res, slotRes.status, { ok: false, error: slotRes.error });
          }
          guestImgSlotAcquired = true;
        }
        try {
        const rawCtHeader = String(req.headers['content-type'] || '');
        const baseCt = rawCtHeader.split(';')[0].trim().toLowerCase();
        const items = [];
        let uploadRoomId = principal.kind === 'guest' ? principal.roomId : null;
        const queryRoomId = urlObj.searchParams.get('roomId');
        if (typeof queryRoomId === 'string' && queryRoomId.trim()) {
          if (principal.kind === 'guest' && queryRoomId.trim() !== principal.roomId) {
            return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传图片' });
          }
          if (principal.kind !== 'guest') {
            const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(queryRoomId.trim());
            if (r) uploadRoomId = r.room_id;
          }
        }

        if (baseCt === 'multipart/form-data') {
          const bMatch = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rawCtHeader);
          const boundary = (bMatch?.[1] ?? bMatch?.[2] ?? '').trim();
          if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
            return sendJson(res, 400, { ok: false, error: '无效的 multipart boundary' });
          }
          const rawBuf = await readRawBody(req, MAX_MULTIPART_BODY_BYTES);
          const parts = parseMultipartFormData(rawBuf, boundary);
          for (const part of parts) {
            const disp = parseContentDisposition(part.headers['content-disposition']);
            const partMimeRaw = part.headers['content-type'];
            const isFilePart = disp.filename !== undefined || (typeof partMimeRaw === 'string' && partMimeRaw.trim().toLowerCase().startsWith('image/'));
            if (!isFilePart) {
              if (disp.name === 'roomId') {
                const candidateRoom = part.buffer.toString('utf8').trim();
                if (principal.kind === 'guest' && candidateRoom && candidateRoom !== principal.roomId) {
                  return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传图片' });
                }
                if (principal.kind !== 'guest' && !uploadRoomId && candidateRoom) {
                  const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(candidateRoom);
                  if (r) uploadRoomId = r.room_id;
                }
              }
              continue;
            }
            if (!disp.name || !['file', 'files', 'image', 'images'].includes(disp.name)) {
              return sendJson(res, 400, { ok: false, error: '不支持的上传字段名' });
            }
            if (!partMimeRaw) {
              return sendJson(res, 400, { ok: false, error: '缺少文件 Content-Type' });
            }
            items.push({
              rawName: disp.filename ?? '',
              allRawNames: disp.filenames,
              declaredMime: partMimeRaw,
              buffer: part.buffer
            });
          }
        } else if (baseCt.startsWith('image/')) {
          const rawBuf = await readRawBody(req, MAX_UPLOAD_FILE_BYTES);
          let rawName = String(req.headers['x-filename'] ?? '');
          try { rawName = decodeURIComponent(rawName); } catch {}
          items.push({
            rawName,
            declaredMime: baseCt,
            buffer: rawBuf
          });
        } else if (baseCt === 'application/json') {
          const body = await readJsonBody(req, MAX_JSON_UPLOAD_BODY_BYTES);
          if (typeof body.roomId === 'string' && body.roomId.trim()) {
            if (principal.kind === 'guest' && body.roomId.trim() !== principal.roomId) {
              return sendJson(res, 403, { ok: false, error: '访客禁止向其他群聊上传图片' });
            }
            if (principal.kind !== 'guest' && !uploadRoomId) {
              const r = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(body.roomId.trim());
              if (r) uploadRoomId = r.room_id;
            }
          }
          const rawList = Array.isArray(body.files)
            ? body.files
            : (body.dataBase64 !== undefined || body.mime !== undefined ? [body] : []);
          if (rawList.length > MAX_UPLOAD_FILES) {
            return sendJson(res, 400, { ok: false, error: `单次最多上传 ${MAX_UPLOAD_FILES} 张图片` });
          }
          for (const entry of rawList) {
            if (!entry || typeof entry !== 'object' || typeof entry.mime !== 'string' || typeof entry.dataBase64 !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'JSON 图片项必须包含 mime 和 dataBase64' });
            }
            let b64Raw = entry.dataBase64.trim();
            const dataUriMatch = /^data:([^;,]+);base64,(.*)$/is.exec(b64Raw);
            if (dataUriMatch) {
              if (normalizeDeclaredImageMime(dataUriMatch[1]) !== normalizeDeclaredImageMime(entry.mime)) {
                return sendJson(res, 400, { ok: false, error: 'data URI 与声明的 MIME 不一致' });
              }
              b64Raw = dataUriMatch[2];
            }
            const cleanB64 = b64Raw.replace(/\s+/g, '');
            if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
              return sendJson(res, 400, { ok: false, error: '无效的 Base64 图片数据' });
            }
            const buf = Buffer.from(cleanB64, 'base64');
            items.push({
              rawName: typeof entry.name === 'string' ? entry.name : '',
              declaredMime: entry.mime,
              buffer: buf
            });
          }
        } else {
          return sendJson(res, 400, { ok: false, error: '不支持的上传 Content-Type' });
        }

        if (items.length === 0) {
          return sendJson(res, 400, { ok: false, error: '未收到图片文件' });
        }
        if (items.length > MAX_UPLOAD_FILES) {
          return sendJson(res, 400, { ok: false, error: `单次最多上传 ${MAX_UPLOAD_FILES} 张图片` });
        }

        let totalBytes = 0;
        const validatedItems = [];
        for (const item of items) {
          if (!Buffer.isBuffer(item.buffer) || item.buffer.length === 0) {
            return sendJson(res, 400, { ok: false, error: '图片文件不能为空' });
          }
          if (item.buffer.length > MAX_UPLOAD_FILE_BYTES) {
            return sendJson(res, 413, { ok: false, error: '单张图片不能超过 5 MB' });
          }
          totalBytes += item.buffer.length;
          if (totalBytes > MAX_UPLOAD_BATCH_BYTES) {
            return sendJson(res, 413, { ok: false, error: '单批图片总大小不能超过 20 MB' });
          }
          const declared = normalizeDeclaredImageMime(item.declaredMime);
          if (!UPLOAD_IMAGE_EXT[declared]) {
            return sendJson(res, 400, { ok: false, error: '仅支持 PNG、JPEG、WebP 或 GIF 图片格式' });
          }
          const rawNameStr = String(item.rawName ?? '').trim();
          const rawNamesToCheck = Array.isArray(item.allRawNames) && item.allRawNames.length > 0
            ? item.allRawNames
            : (rawNameStr ? [rawNameStr] : []);
          for (const nm of rawNamesToCheck) {
            const nmStr = String(nm ?? '').trim();
            if (nmStr && DANGEROUS_UPLOAD_EXT_RE.test(nmStr)) {
              return sendJson(res, 400, { ok: false, error: '禁止上传非位图或危险扩展名文件' });
            }
          }
          const detected = detectImageMime(item.buffer);
          if (!detected || detected !== declared) {
            return sendJson(res, 400, { ok: false, error: '图片内容魔数与声明 MIME 不匹配' });
          }
          validatedItems.push({
            buffer: item.buffer,
            mime: detected,
            ext: UPLOAD_IMAGE_EXT[detected],
            rawName: rawNameStr
          });
        }

        if (principal.kind === 'guest') {
          const byteRes = reserveGuestUploadBytes(principal.roomId, totalBytes);
          if (!byteRes.ok) {
            return sendJson(res, byteRes.status, { ok: false, error: byteRes.error });
          }
          guestImgReservedBytes = byteRes.reservedBytes;
        }

        const { closeSync, fstatSync, fsyncSync, openSync } = await import('node:fs');
        const uploads = [];
        const ownedFiles = [];
        mkdirSync(uploadsDir, { recursive: true });
        const canonicalUploadsDir = realpathSync.native(uploadsDir);
        ledgers.teamDb.exec('BEGIN');
        try {
          for (const item of validatedItems) {
            const id = `${randomUUID()}.${item.ext}`;
            const safeName = sanitizeUploadDisplayName(item.rawName, item.ext);
            const targetPath = join(canonicalUploadsDir, id);
            const fd = openSync(targetPath, 'wx');
            // Pin the exclusively created file before any write that could be partial.
            ownedFiles.push({ targetPath, fd });
            writeFileSync(fd, item.buffer);
            fsyncSync(fd);
            const sha256 = createHash('sha256').update(item.buffer).digest('hex');
            insertUpload(ledgers.teamDb, {
              uploadId: id,
              roomId: uploadRoomId,
              storedName: id,
              originalName: safeName,
              mimeType: item.mime,
              byteSize: item.buffer.length,
              sha256
            });
            uploads.push({
              id,
              url: `/api/uploads/${id}`,
              mime: item.mime,
              name: safeName,
              size: item.buffer.length
            });
          }
          ledgers.teamDb.exec('COMMIT');
          guestImgCommitted = true;
        } catch (batchErr) {
          ledgers.teamDb.exec('ROLLBACK');
          throw batchErr;
        } finally {
          for (const { targetPath, fd } of ownedFiles) {
            if (!guestImgCommitted) {
              try {
                const owned = fstatSync(fd, { bigint: true });
                const current = lstatSync(targetPath, { bigint: true });
                if (await matchesValidatedFileIdentity(targetPath, current, owned) &&
                    realpathSync.native(targetPath) === targetPath) {
                  // The witness check can yield. Recheck the entry before unlinking it.
                  const last = lstatSync(targetPath, { bigint: true });
                  if (last.isFile() && last.nlink === 1n && last.ino === owned.ino &&
                      (last.dev === current.dev || last.dev === owned.dev) &&
                      last.size === owned.size && last.mtimeNs === owned.mtimeNs) {
                    unlinkSync(targetPath);
                  }
                }
              } catch {}
            }
            try { closeSync(fd); } catch {}
          }
        }
        const payload = { ok: true, upload: uploads[0], uploads };
        return sendJson(res, 200, effectiveRemote ? sanitizeObjectValues(payload, 1500) : payload);
        } finally {
          if (guestImgSlotAcquired) {
            releaseGuestUploadSlot(principal.roomId, guestImgReservedBytes, { committed: guestImgCommitted });
          }
        }
      }

      // POST /api/artifacts/publish (strictly loopback-only even with valid owner token)
      if (pathname === '/api/artifacts/publish' && req.method === 'POST') {
        if (principal.kind !== 'owner' || !isLoopbackPublishRequest(req, trustedProxies)) {
          return sendJson(res, 403, { ok: false, error: '禁止远程调用发布接口，仅限本机回环访问' });
        }
        const body = await readJsonBody(req);
        const result = await orchestrator.publishArtifact({
          filePath: body.filePath,
          roomId: typeof body.roomId === 'string' ? body.roomId : null,
          caption: typeof body.caption === 'string' ? body.caption : '',
          waitStable: Boolean(body.waitStable),
          dedup: Boolean(body.dedup)
        });
        return sendJson(res, 200, result);
      }

      // GET /api/desktop/console-status (strictly loopback owner only; 0-VRAM read-only cached status)
      if (pathname === '/api/desktop/console-status' && req.method === 'GET') {
        if (principal.kind !== 'owner' || !isLoopbackPublishRequest(req, trustedProxies)) {
          return sendJson(res, 403, { ok: false, error: 'desktop_console_loopback_only' });
        }
        const refresh = urlObj.searchParams.get('refresh') === '1';
        const status = await desktopConsole.getStatus({ refresh });
        return sendJson(res, 200, status);
      }

      // POST /api/desktop/push-file (strictly loopback owner only; Mode A JSON dropbox + Mode B streaming upload)
      if (pathname === '/api/desktop/push-file' && req.method === 'POST') {
        if (principal.kind !== 'owner' || !isLoopbackPublishRequest(req, trustedProxies)) {
          return sendJson(res, 403, { ok: false, error: 'desktop_console_loopback_only' });
        }
        const result = await handleDesktopPushFile({
          req,
          urlObj,
          ledgers,
          orchestrator,
          effectiveDropboxDir,
          maxArtifactBytes,
          parsePartHeaders,
          parseContentDisposition,
          readJsonBody
        });
        desktopConsole.resetCache();
        return sendJson(res, 200, result);
      }

      // GET/HEAD /api/artifacts/:id/poster (RFC 7233 Range + private, no-store, no-transform)
      const artifactPosterMatch = /^\/api\/artifacts\/([^/]+)\/poster$/.exec(pathname);
      if (artifactPosterMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try {
          id = decodeURIComponent(artifactPosterMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid artifact id' });
        }
        if (!ARTIFACT_ID_RE.test(id)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid artifact id' });
        }
        const row = getArtifactById(ledgers.teamDb, id);
        if (!row) {
          return sendJson(res, 404, { ok: false, error: 'Poster not found' });
        }
        if (principal.kind === 'guest' && row.room_id !== principal.roomId) {
          return sendJson(res, 403, { ok: false, error: '无权访问其他群聊媒体封面' });
        }
        if (!row.poster_name) {
          return sendJson(res, 404, { ok: false, error: 'Poster not found' });
        }
        const openedPoster = await openContainedArtifactFile(artifactsDir, row.poster_name, { maxBytes: maxArtifactBytes });
        if (!openedPoster) {
          return sendJson(res, 404, { ok: false, error: 'Poster not found' });
        }
        await serveFdWithRange(req, res, {
          fh: openedPoster.fh,
          maxBytes: maxArtifactBytes,
          contentType: 'image/jpeg',
          disposition: 'inline',
          filename: `${id}.poster.jpg`
        });
        return;
      }

      // GET/HEAD /api/artifacts/:id (RFC 7233 Range + private, no-store, no-transform + attachment for non-media)
      const artifactGetMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname);
      if (artifactGetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try {
          id = decodeURIComponent(artifactGetMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid artifact id' });
        }
        if (!ARTIFACT_ID_RE.test(id)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid artifact id' });
        }
        const row = getArtifactById(ledgers.teamDb, id);
        if (!row) {
          return sendJson(res, 404, { ok: false, error: 'Artifact not found' });
        }
        if (principal.kind === 'guest' && row.room_id !== principal.roomId) {
          return sendJson(res, 403, { ok: false, error: '无权访问其他群聊媒体文件' });
        }
        const openedFile = await openContainedArtifactFile(artifactsDir, row.stored_name, { maxBytes: maxArtifactBytes });
        if (!openedFile) {
          return sendJson(res, 404, { ok: false, error: 'Artifact file not found' });
        }
        const isMedia = row.kind === 'video' || row.kind === 'audio' || row.kind === 'image';
        const forceDownload = urlObj.searchParams.get('download') === '1';
        await serveFdWithRange(req, res, {
          fh: openedFile.fh,
          maxBytes: maxArtifactBytes,
          contentType: row.mime_type || 'application/octet-stream',
          disposition: (!isMedia || forceDownload) ? 'attachment' : 'inline',
          filename: row.original_name || row.stored_name,
          etag: row.sha256 ? `"${String(row.sha256).slice(0, 32)}"` : null
        });
        return;
      }

      // GET/HEAD /api/uploads/docs/:id (RFC 7233 Range + private, no-store, no-transform + forced attachment)
      const docGetMatch = /^\/api\/uploads\/docs\/([^/]+)$/.exec(pathname);
      if (docGetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try {
          id = decodeURIComponent(docGetMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid document id' });
        }
        if (!DOC_ID_RE.test(id)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid document id' });
        }
        if (!existsSync(uploadsDir)) {
          return sendJson(res, 404, { ok: false, error: 'Document not found' });
        }
        let uploadsLst;
        let uploadsReal;
        try {
          uploadsLst = lstatSync(uploadsDir);
          if (uploadsLst.isSymbolicLink() || !uploadsLst.isDirectory()) {
            return sendJson(res, 404, { ok: false, error: 'Document not found' });
          }
          uploadsReal = realpathSync.native(uploadsDir);
        } catch {
          return sendJson(res, 404, { ok: false, error: 'Document not found' });
        }
        const openedDoc = await openContainedArtifactFile(uploadsDir, id, { maxBytes: MAX_DOC_BYTES });
        if (!openedDoc) {
          return sendJson(res, 404, { ok: false, error: 'Document not found' });
        }
        let displayName = id;
        let docRoomId = null;
        const openedMeta = await openContainedArtifactFile(uploadsDir, `${id}.meta.json`, { maxBytes: 256 * 1024 });
        if (openedMeta) {
          try {
            const rawMetaStr = await openedMeta.fh.readFile('utf8');
            const parsedMeta = safeJsonParse(rawMetaStr, {});
            if (typeof parsedMeta.name === 'string' && parsedMeta.name.trim()) {
              displayName = sanitizeArtifactDisplayName(parsedMeta.name, extname(id));
            }
            if (typeof parsedMeta.roomId === 'string' && parsedMeta.roomId.trim()) {
              docRoomId = parsedMeta.roomId.trim();
            }
          } catch {} finally {
            await openedMeta.fh.close().catch(() => {});
          }
        }
        if (principal.kind === 'guest' && (!docRoomId || docRoomId !== principal.roomId)) {
          await openedDoc.fh.close().catch(() => {});
          return sendJson(res, 403, { ok: false, error: '无权访问其他群聊文档' });
        }
        await serveFdWithRange(req, res, {
          fh: openedDoc.fh,
          maxBytes: MAX_DOC_BYTES,
          contentType: getDocMimeForExt(extname(id)),
          disposition: 'attachment',
          filename: displayName
        });
        return;
      }

      // GET/HEAD /api/uploads/:id (authenticated + strict containment)
      const uploadGetMatch = /^\/api\/uploads\/([^/]+)$/.exec(pathname);
      if (uploadGetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        let id;
        try {
          id = decodeURIComponent(uploadGetMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid upload id' });
        }
        if (!UPLOAD_ID_RE.test(id)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid upload id' });
        }
        const mime = UPLOAD_EXT_MIME[extname(id).toLowerCase()];
        if (!mime) {
          return sendJson(res, 404, { ok: false, error: 'Upload not found' });
        }
        const openedUpload = await openContainedArtifactFile(uploadsDir, id, { maxBytes: MAX_UPLOAD_FILE_BYTES });
        if (!openedUpload) {
          return sendJson(res, 404, { ok: false, error: 'Upload not found' });
        }
        try {
          if (principal.kind === 'guest') {
            const uploadRow = getUploadById(ledgers.teamDb, id);
            if (!uploadRow || uploadRow.room_id !== principal.roomId) {
              return sendJson(res, 403, { ok: false, error: '无权访问其他群聊附件' });
            }
          }
          const imgBuf = req.method === 'HEAD' ? null : await openedUpload.fh.readFile();
          const contentLen = imgBuf ? imgBuf.length : openedUpload.size;
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': String(contentLen),
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Content-Disposition': 'inline',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Cache-Control': 'private, max-age=3600'
          });
          res.end(imgBuf ?? undefined);
          return;
        } finally {
          await openedUpload.fh.close().catch(() => {});
        }
      }

      // GET /api/rooms/:id/messages & POST /api/rooms/:id/messages
      const msgMatch = /^\/api\/rooms\/([^/]+)\/messages$/.exec(pathname);
      if (msgMatch && req.method === 'GET') {
        let roomId;
        try {
          roomId = decodeURIComponent(msgMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid room id' });
        }
        if (principal.kind === 'guest' && roomId !== principal.roomId) {
          return sendJson(res, 403, { ok: false, error: '无权访问其他群聊' });
        }
        const room = ledgers.teamDb.prepare('SELECT room_id FROM rooms WHERE room_id = ?').get(roomId);
        if (!room) return sendJson(res, 404, { ok: false, error: 'Room not found' });
        const quietActive = principal.kind === 'guest' ? true : isQuietHoursActive();

        // Mode 1: In-room keyword search (?q=<keyword>&limit=L)
        if (urlObj.searchParams.has('q')) {
          const query = String(urlObj.searchParams.get('q') ?? '').trim().slice(0, 200);
          if (!query) {
            return sendJson(res, 200, { ok: true, roomId, query: '', messages: [], totalMatched: 0 });
          }
          const limitParam = urlObj.searchParams.get('limit');
          const limitRaw = limitParam !== null ? Number.parseInt(limitParam, 10) : 50;
          const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 50;
          const escaped = query.replace(/[\\%_]/g, ch => `\\${ch}`);
          const pattern = `%${escaped}%`;
          if (effectiveRemote) {
            // Remote anti-oracle guard: filter against sanitized text so hidden secrets cannot be probed via ?q=
            // Cap SQL scan at 2000 most-recent matching rows so unbounded history is never loaded into memory.
            const rawMatches = ledgers.teamDb
              .prepare(
                `SELECT * FROM messages
                 WHERE room_id = ?
                   AND (content LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')
                 ORDER BY seq DESC
                 LIMIT 2000`
              )
              .all(roomId, pattern, pattern);
            const qLower = query.toLowerCase();
            const qNormLower = query.normalize('NFKC').toLowerCase();
            const filtered = [];
            for (const row of rawMatches) {
              const clean = formatMessageRecord(row, true, { quietActive });
              const hayContent = String(clean?.content ?? '').toLowerCase();
              const haySender = String(clean?.sender_name ?? '').toLowerCase();
              if (
                hayContent.includes(qLower) ||
                haySender.includes(qLower) ||
                (qNormLower !== qLower && (hayContent.includes(qNormLower) || haySender.includes(qNormLower)))
              ) {
                filtered.push(clean);
              }
            }
            return sendJson(res, 200, {
              ok: true,
              roomId,
              query: sanitizeRemoteSummary(query, 200),
              messages: filtered.slice(0, limit),
              totalMatched: filtered.length
            });
          }
          const totalMatched = Number(
            ledgers.teamDb
              .prepare(
                `SELECT COUNT(*) AS n FROM messages
                 WHERE room_id = ?
                   AND (content LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')`
              )
              .get(roomId, pattern, pattern)?.n ?? 0
          );
          const rows = ledgers.teamDb
            .prepare(
              `SELECT * FROM messages
               WHERE room_id = ?
                 AND (content LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')
               ORDER BY seq DESC LIMIT ?`
            )
            .all(roomId, pattern, pattern, limit);
          const messages = rows.map(r => formatMessageRecord(r, false, { quietActive }));
          return sendJson(res, 200, {
            ok: true,
            roomId,
            query,
            messages,
            totalMatched
          });
        }

        // Mode 2: Backward history pagination (?beforeSeq=N&limit=L)
        if (urlObj.searchParams.has('beforeSeq')) {
          const beforeRaw = Number.parseInt(urlObj.searchParams.get('beforeSeq') ?? '', 10);
          if (!Number.isFinite(beforeRaw) || beforeRaw <= 0) {
            return sendJson(res, 200, { ok: true, roomId, messages: [], hasMore: false });
          }
          const limitParam = urlObj.searchParams.get('limit');
          const limitRaw = limitParam !== null ? Number.parseInt(limitParam, 10) : 60;
          const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 60;
          const rows = ledgers.teamDb
            .prepare(
              'SELECT * FROM (SELECT * FROM messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC'
            )
            .all(roomId, beforeRaw, limit);
          const oldestSeq = rows.length > 0 ? rows[0].seq : null;
          const hasMore = oldestSeq !== null
            ? Boolean(
                ledgers.teamDb
                  .prepare('SELECT 1 FROM messages WHERE room_id = ? AND seq < ? LIMIT 1')
                  .get(roomId, oldestSeq)
              )
            : false;
          const messages = rows.map(r => formatMessageRecord(r, effectiveRemote, { quietActive }));
          return sendJson(res, 200, { ok: true, roomId, messages, hasMore });
        }

        // Mode 3 & 4: Forward delta (?afterSeq=N) or default initial load (with hasMore)
        const afterRaw = Number.parseInt(urlObj.searchParams.get('afterSeq') ?? '0', 10);
        const afterSeq = Number.isFinite(afterRaw) && afterRaw > 0 ? afterRaw : 0;
        const limitRaw = Number.parseInt(urlObj.searchParams.get('limit') ?? '120', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 120;

        if (afterSeq > 0) {
          const rows = ledgers.teamDb
            .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
            .all(roomId, afterSeq, limit);
          const messages = rows.map(r => formatMessageRecord(r, effectiveRemote, { quietActive }));
          return sendJson(res, 200, { ok: true, roomId, messages });
        }

        const rows = ledgers.teamDb
          .prepare('SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC')
          .all(roomId, limit);
        const oldestSeq = rows.length > 0 ? rows[0].seq : null;
        const hasMore = oldestSeq !== null
          ? Boolean(
              ledgers.teamDb
                .prepare('SELECT 1 FROM messages WHERE room_id = ? AND seq < ? LIMIT 1')
                .get(roomId, oldestSeq)
            )
          : false;
        const messages = rows.map(r => formatMessageRecord(r, effectiveRemote, { quietActive }));
        return sendJson(res, 200, { ok: true, roomId, messages, hasMore });
      }

      if (msgMatch && req.method === 'POST') {
        let roomId;
        try {
          roomId = decodeURIComponent(msgMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid room id' });
        }
        if (principal.kind === 'guest' && roomId !== principal.roomId) {
          return sendJson(res, 403, { ok: false, error: '无权向其他群聊发送消息' });
        }
        const room = ledgers.teamDb.prepare('SELECT * FROM rooms WHERE room_id = ?').get(roomId);
        if (!room) return sendJson(res, 404, { ok: false, error: 'Room not found' });

        const body = await readJsonBody(req);
        if (body.content !== undefined && body.content !== null && typeof body.content !== 'string') {
          return sendJson(res, 400, { ok: false, error: '消息内容必须为字符串' });
        }
        let clientMsgId = null;
        if (body.clientMsgId !== undefined && body.clientMsgId !== null) {
          if (typeof body.clientMsgId !== 'string' || !CLIENT_MSG_ID_RE.test(body.clientMsgId)) {
            return sendJson(res, 400, { ok: false, error: '无效的 clientMsgId 格式' });
          }
          clientMsgId = body.clientMsgId;
        }
        const text = typeof body.content === 'string' ? body.content.trim() : '';

        if (principal.kind === 'guest' && /^\/(?:remember|swap-master|pause)(?:\s|$)/i.test(text)) {
          return sendJson(res, 403, { ok: false, error: '访客沙箱群禁止使用系统管理指令' });
        }

        const resolvedAttachments = [];
        const seenAttIds = new Set();
        if (body.attachments !== undefined && body.attachments !== null) {
          if (!Array.isArray(body.attachments)) {
            return sendJson(res, 400, { ok: false, error: 'attachments 必须为数组' });
          }
          if (body.attachments.length > MAX_UPLOAD_FILES) {
            return sendJson(res, 400, { ok: false, error: `单条消息最多附带 ${MAX_UPLOAD_FILES} 张图片` });
          }
          let totalAttBytes = 0;
          for (const entry of body.attachments) {
            const attId = typeof entry === 'string' ? entry : entry?.id;
            if (typeof attId !== 'string' || !UPLOAD_ID_RE.test(attId)) {
              return sendJson(res, 400, { ok: false, error: '无效的图片附件 ID' });
            }
            if (seenAttIds.has(attId)) continue;
            const resolvedFile = resolveUploadFileInDir(uploadsDir, attId);
            if (!resolvedFile) {
              return sendJson(res, 400, { ok: false, error: '附件不存在或已失效' });
            }
            totalAttBytes += resolvedFile.size;
            if (totalAttBytes > MAX_UPLOAD_BATCH_BYTES) {
              return sendJson(res, 413, { ok: false, error: '消息附件总大小超出限制' });
            }
            seenAttIds.add(attId);
            const row = getUploadById(ledgers.teamDb, attId);
            if (principal.kind === 'guest' && (!row || row.room_id !== principal.roomId)) {
              return sendJson(res, 403, { ok: false, error: '图片附件不属于当前访客沙箱群' });
            }
            resolvedAttachments.push({
              id: attId,
              url: `/api/uploads/${attId}`,
              mime: row?.mime_type ?? resolvedFile.mime,
              name: row?.original_name ?? attId,
              size: row?.byte_size ?? resolvedFile.size
            });
          }
        }

        const resolvedDocs = [];
        const seenDocIds = new Set();
        if (body.docAttachments !== undefined && body.docAttachments !== null) {
          if (!Array.isArray(body.docAttachments)) {
            return sendJson(res, 400, { ok: false, error: 'docAttachments 必须为数组' });
          }
          if (body.docAttachments.length > MAX_DOCS_PER_BATCH) {
            return sendJson(res, 400, { ok: false, error: `单条消息最多附带 ${MAX_DOCS_PER_BATCH} 份文档` });
          }
          for (const entry of body.docAttachments) {
            const resolvedDoc = resolveValidatedDocAttachment(uploadsDir, entry);
            if (principal.kind === 'guest' && (!resolvedDoc.roomId || resolvedDoc.roomId !== principal.roomId)) {
              return sendJson(res, 403, { ok: false, error: '文档附件不属于当前访客沙箱群' });
            }
            if (seenDocIds.has(resolvedDoc.id)) continue;
            seenDocIds.add(resolvedDoc.id);
            resolvedDocs.push({
              id: resolvedDoc.id,
              kind: 'doc',
              name: resolvedDoc.name,
              ext: resolvedDoc.ext,
              size: resolvedDoc.size,
              charCount: resolvedDoc.charCount,
              preview: resolvedDoc.preview
            });
          }
        }

        if (!text && resolvedAttachments.length === 0 && resolvedDocs.length === 0) {
          return sendJson(res, 400, { ok: false, error: '消息不能为空' });
        }

        const rawReplyMode = body.replyMode ?? body.reply_mode;
        let overrideReplyMode = null;
        if (principal.kind !== 'guest' && rawReplyMode !== undefined && rawReplyMode !== null) {
          if (typeof rawReplyMode !== 'string' || !VALID_REPLY_MODES.has(rawReplyMode)) {
            return sendJson(res, 400, { ok: false, error: 'replyMode 必须为 chief_only、smart 或 all' });
          }
          overrideReplyMode = rawReplyMode;
        }

        const dedupKey = clientMsgId ? `${roomId}:${clientMsgId}` : null;
        if (dedupKey) {
          const now = Date.now();
          pruneRecentClientMsgIds(now);
          if (inFlightClientMsgIds.has(dedupKey)) {
            return sendJson(res, 200, {
              ok: true,
              deduplicated: true,
              inFlight: true,
              clientMsgId
            });
          }
          const cached = recentClientMsgIds.get(dedupKey);
          if (cached && now - cached.createdAt < CLIENT_MSG_ID_TTL_MS) {
            const cachedBody = effectiveRemote
              ? { ...sanitizeHandleMessageResult(cached.result), ok: true, deduplicated: true, clientMsgId }
              : {
                  ok: true,
                  ...(cached.result && typeof cached.result === 'object' ? cached.result : {}),
                  deduplicated: true,
                  clientMsgId
                };
            return sendJson(res, 200, cachedBody);
          }
        }

        const isGuestRoomTurn = principal.kind === 'guest' || orchestrator.isGuestSandboxRoom(room);
        if (isGuestRoomTurn) {
          if (inFlightGuestRooms.has(roomId)) {
            return sendJson(res, 429, { ok: false, error: '当前访客群有消息正在处理中，请等待本轮回复完成' });
          }
          const usageDate = new Date().toISOString().slice(0, 10);
          const dailyLimit = Math.max(1, Number(principal.dailyTurnLimit ?? room.daily_turn_limit) || 20);
          const quotaRes = consumeGuestDailyTurnAtomic(ledgers.teamDb, roomId, usageDate, dailyLimit);
          if (!quotaRes.ok) {
            return sendJson(res, 429, {
              ok: false,
              error: `今日访客对话轮数已达上限（${quotaRes.used}/${quotaRes.limit}）`,
              dailyTurnLimit: quotaRes.limit,
              dailyTurnsUsed: quotaRes.used
            });
          }
        }

        const msgOpts = {
          attachments: resolvedAttachments,
          ...(resolvedDocs.length > 0 ? { docAttachments: resolvedDocs } : {}),
          ...(overrideReplyMode ? { replyMode: overrideReplyMode } : {}),
          ...(isGuestRoomTurn ? { skipGuestQuotaCheck: true } : {})
        };
        if (body.async === true) {
          if (dedupKey) {
            inFlightClientMsgIds.add(dedupKey);
          }
          if (isGuestRoomTurn) {
            inFlightGuestRooms.add(roomId);
          }
          orchestrator
            .handleUserMessage(roomId, text, msgOpts)
            .then(result => {
              if (dedupKey) {
                rememberClientMsgId(dedupKey, 200, result);
              }
            })
            .catch(asyncFailureLogs.message)
            .finally(() => {
              if (dedupKey) {
                inFlightClientMsgIds.delete(dedupKey);
              }
              if (isGuestRoomTurn) {
                inFlightGuestRooms.delete(roomId);
              }
            });
          return sendJson(res, 202, {
            ok: true,
            queued: true,
            ...(clientMsgId ? { clientMsgId } : {})
          });
        }
        if (dedupKey) {
          inFlightClientMsgIds.add(dedupKey);
        }
        if (isGuestRoomTurn) {
          inFlightGuestRooms.add(roomId);
        }
        let result;
        try {
          result = await orchestrator.handleUserMessage(roomId, text, msgOpts);
          if (dedupKey) {
            rememberClientMsgId(dedupKey, 200, result);
          }
        } finally {
          if (dedupKey) {
            inFlightClientMsgIds.delete(dedupKey);
          }
          if (isGuestRoomTurn) {
            inFlightGuestRooms.delete(roomId);
          }
        }
        return sendJson(
          res,
          200,
          effectiveRemote
            ? { ...sanitizeHandleMessageResult(result), ...(clientMsgId ? { clientMsgId } : {}) }
            : { ok: true, ...result, ...(clientMsgId ? { clientMsgId } : {}) }
        );
      }

      // PATCH / POST /api/rooms/:id/reply-mode
      const replyModeMatch = /^\/api\/rooms\/([^/]+)\/reply-mode$/.exec(pathname);
      if (replyModeMatch && (req.method === 'PATCH' || req.method === 'POST')) {
        let roomId;
        try {
          roomId = decodeURIComponent(replyModeMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid room id' });
        }
        const body = await readJsonBody(req);
        const rawMode = body.replyMode ?? body.reply_mode;
        if (typeof rawMode !== 'string' || !VALID_REPLY_MODES.has(rawMode)) {
          return sendJson(res, 400, { ok: false, error: 'replyMode 必须为 chief_only、smart 或 all' });
        }
        const result = orchestrator.setRoomReplyMode(roomId, rawMode);
        const status = result.ok ? 200 : (result.reason === 'unknown_room' ? 404 : 400);
        return sendJson(res, status, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // POST /api/actions/:id/resolve (with optional expectedEpoch CAS pre-check)
      const actMatch = /^\/api\/actions\/([^/]+)\/resolve$/.exec(pathname);
      if (actMatch && req.method === 'POST') {
        let actionId;
        try {
          actionId = decodeURIComponent(actMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid action id' });
        }
        const body = await readJsonBody(req);
        if (body.decision !== 'approve' && body.decision !== 'deny') {
          return sendJson(res, 400, { ok: false, error: 'decision 必须为 approve 或 deny' });
        }
        const decision = body.decision;
        const rawEpoch = body.expectedEpoch ?? body.expected_epoch;
        if (rawEpoch !== undefined && rawEpoch !== null && rawEpoch !== '') {
          const parsedEpoch = Number(rawEpoch);
          const row = ledgers.teamDb
            .prepare('SELECT expected_epoch, status FROM pending_actions WHERE action_id = ?')
            .get(actionId);
          if (!row || row.status !== 'pending' || (row.expected_epoch !== null && row.expected_epoch !== parsedEpoch)) {
            return sendJson(res, 409, {
              ok: false,
              reason: 'stale_epoch_or_resolved',
              error: '操作已过期或已被新状态接管'
            });
          }
        }
        const result = await orchestrator.resolveAction(actionId, decision);
        return sendJson(
          res,
          result.ok ? 200 : 409,
          remote ? sanitizeResolveActionResult(result) : result
        );
      }

      // POST /api/roles/:id/switch
      const roleMatch = /^\/api\/roles\/([^/]+)\/switch$/.exec(pathname);
      if (roleMatch && req.method === 'POST') {
        let roleId;
        try {
          roleId = decodeURIComponent(roleMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid role id' });
        }
        const body = await readJsonBody(req);
        const result = orchestrator.switchRoleBackend(roleId, body.backendId);
        return sendJson(
          res,
          result.ok ? 200 : 400,
          remote ? sanitizeObjectValues(result, 1500) : result
        );
      }

      // POST /api/pause
      if (pathname === '/api/pause' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = orchestrator.pauseAll(body.roomId ?? null);
        const status = result.ok ? 200 : (result.reason === 'unknown_room' ? 404 : 400);
        return sendJson(
          res,
          status,
          remote ? sanitizeObjectValues(result, 1500) : result
        );
      }

      // GET /api/memory/search?q=...
      if (pathname === '/api/memory/search' && req.method === 'GET') {
        const q = urlObj.searchParams.get('q') ?? '';
        const includeOptIn = urlObj.searchParams.get('includeOptIn') === '1';
        const results = orchestrator.searchMemory(q, { includeOptIn, limit: 8 });
        const payload = { ok: true, query: q, ...results };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // POST /api/memory/remember
      if (pathname === '/api/memory/remember' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        }
        if (typeof body.summary !== 'string') {
          return sendJson(res, 400, { ok: false, error: '记忆内容必须为字符串' });
        }
        const summary = body.summary.trim();
        if (!summary) return sendJson(res, 400, { ok: false, error: '记忆内容不能为空' });
        const result = orchestrator.queueMemoryRemember(body.roomId, summary, teamConfig.rooms);
        return sendJson(
          res,
          result.ok ? 200 : (result.status || 400),
          remote ? sanitizeMemoryRememberResult(result) : result
        );
      }

      // GET /api/memory/shadow (shadow-only chat claims + consolidation queue review)
      if (pathname === '/api/memory/shadow' && req.method === 'GET') {
        const limitRaw = Number.parseInt(urlObj.searchParams.get('limit') ?? '50', 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
        const review = orchestrator.getShadowMemoryReview({ limit });
        const payload = { ok: true, ...review };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // POST /api/memory/shadow/:claimId/retire (shadow chat:* claims ONLY; 403 for original work-memory/Obsidian claims)
      const shadowRetireMatch = /^\/api\/memory\/shadow\/([^/]+)\/retire$/.exec(pathname);
      if (shadowRetireMatch && req.method === 'POST') {
        let claimId;
        try {
          claimId = decodeURIComponent(shadowRetireMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid claimId' });
        }
        const result = orchestrator.retireShadowClaim(claimId);
        const status = result.ok ? 200 : (result.status || 400);
        return sendJson(res, status, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // POST /api/memory/consolidation/:candidateId/decide (approve safe items into shadow chat:consolidated; 403 for quarantined)
      const consDecideMatch = /^\/api\/memory\/consolidation\/([^/]+)\/decide$/.exec(pathname);
      if (consDecideMatch && req.method === 'POST') {
        let candidateId;
        try {
          candidateId = decodeURIComponent(consDecideMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid candidateId' });
        }
        const body = await readJsonBody(req);
        if (body.decision !== 'approve' && body.decision !== 'dismiss') {
          return sendJson(res, 400, { ok: false, error: 'decision 必须为 approve 或 dismiss' });
        }
        const result = orchestrator.decideConsolidationCandidate(candidateId, body.decision);
        const status = result.ok ? 200 : (result.status || 400);
        return sendJson(res, status, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // GET /api/memory/auto-status (owner-only full-auto shadow memory scheduler status)
      if (pathname === '/api/memory/auto-status' && req.method === 'GET') {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可查看全自动记忆状态' });
        }
        const statusPayload = {
          ok: true,
          schedulerEnabled: autoMemorySchedulerAllowed,
          inFlight: Boolean(autoMemoryInFlight),
          localChatIntake: getChatIntakeStatus(dataDir),
          ...getAutoMemoryStatus(ledgers.knowledgeDb, teamConfig)
        };
        return sendJson(res, 200, remote ? sanitizeObjectValues(statusPayload, 1500) : statusPayload);
      }

      // POST /api/memory/auto-consolidate (owner-only manual trigger or dry-run of full-auto memory)
      if (pathname === '/api/memory/auto-consolidate' && req.method === 'POST') {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可触发全自动记忆整理' });
        }
        const body = await readJsonBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        }
        const hasChatDistill = Object.hasOwn(body, 'includeChatDistill');
        if (hasChatDistill && typeof body.includeChatDistill !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'includeChatDistill 必须为布尔值' });
        }
        const result = await runAutoMemoryConsolidation({
          teamDb: ledgers.teamDb,
          knowledgeDb: ledgers.knowledgeDb,
          teamConfig,
          dataDir,
          ...(runner ? { runner } : {}),
          dryRun: Boolean(body.dryRun),
          force: body.force !== false,
          ...(hasChatDistill ? { includeChatDistill: body.includeChatDistill } : {})
        });
        const status = result.ok ? 200 : (result.reason === 'already_running' ? 409 : 502);
        return sendJson(res, status, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // POST /api/memory/auto-purge (owner-only 1-click soft-retire of isolated chat:auto pool; never touches canonical KB)
      if (pathname === '/api/memory/auto-purge' && req.method === 'POST') {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可一键清空自动补充记忆池' });
        }
        const body = await readJsonBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        }
        const includeRemember = Object.hasOwn(body, 'includeRemember') ? body.includeRemember : false;
        if (typeof includeRemember !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'includeRemember 必须为布尔值' });
        }
        const result = purgeAutoMemories(ledgers.knowledgeDb, { includeRemember });
        return sendJson(res, 200, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // POST /api/handoff/controller (1-tap Controller Handoff -> team.sqlite tasks + delivery_outbox ONLY)
      if (pathname === '/api/handoff/controller' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        }
        if (body.summary !== undefined && body.summary !== null && typeof body.summary !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'summary 必须为字符串' });
        }
        if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'title 必须为字符串' });
        }
        const result = orchestrator.handoffToController({
          roomId: body.roomId,
          seq: body.seq ?? null,
          summary: typeof body.summary === 'string' ? body.summary : '',
          title: typeof body.title === 'string' ? body.title : ''
        }, teamConfig.rooms);
        const status = result.ok ? 200 : (result.status || 400);
        const outPayload = remote ? sanitizeMemoryRememberResult(result) : result;
        return sendJson(res, status, outPayload);
      }

      // POST /api/routines/:id/run
      const rtMatch = /^\/api\/routines\/([^/]+)\/run$/.exec(pathname);
      if (rtMatch && req.method === 'POST') {
        let routineId;
        try {
          routineId = decodeURIComponent(rtMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid routine id' });
        }
        const result = await orchestrator.runRoutine(routineId);
        return sendJson(
          res,
          result.ok ? 200 : 400,
          remote ? sanitizeRoutineRunResult(result) : result
        );
      }

      // POST /api/inbound/mail (idempotent external mail summary card)
      if (pathname === '/api/inbound/mail' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.roomId !== undefined && body.roomId !== null && typeof body.roomId !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'roomId 必须为字符串' });
        }
        for (const k of [
          'from', 'sender', 'subject', 'body', 'summary',
          'deliveryKey', 'delivery_key', 'candidateSummary',
          'originalSha256', 'original_sha256', 'gmailMessageId', 'gmail_message_id', 'messageId', 'originalText'
        ]) {
          if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') {
            return sendJson(res, 400, { ok: false, error: `${k} 必须为字符串` });
          }
        }
        if (body.originalIsBody !== undefined && body.originalIsBody !== null && typeof body.originalIsBody !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'originalIsBody 必须为布尔值' });
        }
        const hasMailContent = ['from', 'sender', 'subject', 'body', 'summary', 'originalText'].some(
          k => typeof body[k] === 'string' && body[k].trim().length > 0
        );
        if (!hasMailContent) {
          return sendJson(res, 400, { ok: false, error: '邮件内容不能为空' });
        }
        const result = orchestrator.recordInboundMailCard(body);
        return sendJson(
          res,
          200,
          remote ? sanitizeInboundMailResult(result) : result
        );
      }

      // GET /api/obligations (inspect scheduled routines & maintenance obligations)
      if (pathname === '/api/obligations' && req.method === 'GET') {
        const obligations = ledgers.teamDb
          .prepare('SELECT * FROM obligations ORDER BY obligation_id ASC')
          .all()
          .map(row => ({ ...row, commandSpec: safeJsonParse(row.command_spec_json, {}) }));
        const payload = { ok: true, obligations };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // POST /api/obligations/tick (daily entry trigger for due zero-token routines & autonomous maintenance jobs)
      if (pathname === '/api/obligations/tick' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { ok: false, error: '请求体必须为 JSON 对象' });
        }
        if (Object.hasOwn(body, 'dryRun') && typeof body.dryRun !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'dryRun 必须为布尔值' });
        }
        let tickNow = new Date();
        if (body.now !== undefined && body.now !== null && body.now !== '') {
          if (typeof body.now !== 'string') {
            return sendJson(res, 400, { ok: false, error: 'now 必须为 ISO 时间字符串' });
          }
          const parsed = new Date(body.now);
          if (!Number.isFinite(parsed.getTime())) {
            return sendJson(res, 400, { ok: false, error: '无效的 now 时间戳' });
          }
          tickNow = parsed;
        }
        const dryRun = body.dryRun === true;
        if (body.controllerDeliveryMode != null && !['inbox_only', 'auto'].includes(body.controllerDeliveryMode)) {
          return sendJson(res, 400, { ok: false, error: 'maintenance results use the controller inbox' });
        }
        const result = await runDueZeroTokenObligations({
          dataDir,
          teamConfig,
          teamDb: ledgers.teamDb,
          knowledgeDb: ledgers.knowledgeDb,
          orchestrator,
          now: tickNow,
          dryRun,
          seedDefaults: false
        });
        return sendJson(res, result.ok ? 200 : 500, remote ? sanitizeObjectValues(result, 1500) : result);
      }

      // POST /api/maintenance/events (submit an actionable maintenance trigger signal for event-driven obligations)
      if (pathname === '/api/maintenance/events' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.summary !== 'string' || !body.summary.trim()) {
          return sendJson(res, 400, { ok: false, error: 'summary 必须为非空字符串' });
        }
        if (body.kind !== undefined && body.kind !== null && typeof body.kind !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'kind 必须为字符串' });
        }
        if (body.sourceRef !== undefined && body.sourceRef !== null && typeof body.sourceRef !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'sourceRef 必须为字符串' });
        }
        let evNow = new Date();
        if (body.now !== undefined && body.now !== null && body.now !== '') {
          const parsed = new Date(String(body.now));
          if (!Number.isFinite(parsed.getTime())) {
            return sendJson(res, 400, { ok: false, error: '无效的 now 时间戳' });
          }
          evNow = parsed;
        }
        const recorded = recordMaintenanceEvent(ledgers.teamDb, {
          kind: body.kind || 'followup_signal',
          summary: body.summary.trim(),
          sourceRef: body.sourceRef || null,
          payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
          now: evNow
        });
        return sendJson(res, 200, remote ? sanitizeObjectValues(recorded, 1500) : recorded);
      }

      // GET /api/tasks (inspect supervisor tasks, assigned roles & latest runs)
      if (pathname === '/api/tasks' && req.method === 'GET') {
        const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get('limit') || 50)));
        const tasks = ledgers.teamDb
          .prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?')
          .all(limit)
          .map(t => {
            const roles = ledgers.teamDb
              .prepare('SELECT role, current_epoch, assigned_member, updated_at FROM task_role_state WHERE task_id = ?')
              .all(t.task_id);
            const runs = ledgers.teamDb
              .prepare('SELECT run_id, epoch, role, member_id, l1_state, l2_status, artifact_digest, summary, created_at, finished_at FROM runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 5')
              .all(t.task_id);
            return { ...t, goalSpec: safeJsonParse(t.goal_spec_json, {}), roles, runs };
          });
        const payload = { ok: true, tasks };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // GET /api/controller/inbox (inspect maintenance results delivered to Controller for acceptance)
      if (pathname === '/api/controller/inbox' && req.method === 'GET') {
        const statusFilter = urlObj.searchParams.get('status') || '';
        const rows = statusFilter
          ? ledgers.teamDb
              .prepare(`SELECT * FROM delivery_outbox WHERE channel = 'controller_acceptance' AND status = ? ORDER BY created_at DESC LIMIT 100`)
              .all(statusFilter)
          : ledgers.teamDb
              .prepare(`SELECT * FROM delivery_outbox WHERE channel = 'controller_acceptance' ORDER BY created_at DESC LIMIT 100`)
              .all();
        const items = rows.map(r => {
          const parsed = safeJsonParse(r.payload_json, {});
          const taskRow = parsed.taskId
            ? ledgers.teamDb.prepare('SELECT task_id, status, updated_at FROM tasks WHERE task_id = ?').get(parsed.taskId)
            : null;
          return {
            deliveryKey: r.delivery_key,
            channel: r.channel,
            targetRef: r.target_ref,
            status: r.status,
            attempts: r.attempts,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            taskStatus: taskRow?.status ?? null,
            payload: parsed
          };
        });
        const payload = { ok: true, items };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // POST /api/controller/inbox/:deliveryKey/ack (Controller marks acceptance verdict)
      const ackMatch = /^\/api\/controller\/inbox\/([^/]+)\/ack$/.exec(pathname);
      if (ackMatch && req.method === 'POST') {
        let deliveryKey;
        try {
          deliveryKey = decodeURIComponent(ackMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid deliveryKey' });
        }
        const body = await readJsonBody(req);
        if (body.decision !== 'accepted' && body.decision !== 'rejected') {
          return sendJson(res, 400, { ok: false, error: 'decision 必须为 accepted 或 rejected' });
        }
        const row = ledgers.teamDb
          .prepare(`SELECT * FROM delivery_outbox WHERE delivery_key = ? AND channel = 'controller_acceptance'`)
          .get(deliveryKey);
        if (!row) {
          return sendJson(res, 404, { ok: false, error: 'Controller inbox item not found' });
        }
        const nowIso = new Date().toISOString();
        const parsed = safeJsonParse(row.payload_json, {});
        parsed.controllerVerdict = {
          decision: body.decision,
          note: typeof body.note === 'string' ? body.note.slice(0, 500) : '',
          decidedAt: nowIso
        };
        ledgers.teamDb.exec('BEGIN IMMEDIATE');
        try {
          ledgers.teamDb.prepare(`UPDATE delivery_outbox SET status = 'readback_verified', payload_json = ?, updated_at = ? WHERE delivery_key = ?`)
            .run(JSON.stringify(parsed), nowIso, deliveryKey);
          if (parsed.taskId) {
            const nextTaskStatus = body.decision === 'accepted' ? 'completed' : 'rejected';
            ledgers.teamDb.prepare(`UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?`)
              .run(nextTaskStatus, nowIso, parsed.taskId);
            ledgers.teamDb.prepare(`
              INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
              VALUES (?, ?, ?, 1, 'controller', 'controller_acceptance_verdict', ?)
            `).run(nowIso, parsed.taskId, parsed.runId || null, JSON.stringify({ deliveryKey, decision: body.decision }));
          }
          ledgers.teamDb.exec('COMMIT');
        } catch (err) {
          try { ledgers.teamDb.exec('ROLLBACK'); } catch {}
          throw err;
        }
        const payload = { ok: true, deliveryKey, decision: body.decision, taskId: parsed.taskId || null, status: 'readback_verified' };
        return sendJson(res, 200, remote ? sanitizeObjectValues(payload, 1500) : payload);
      }

      // Owner-only 24h Guest Sandbox Link management endpoints
      if (pathname === '/api/guest-links' && req.method === 'GET') {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可查看访客链接列表' });
        }
        const links = listGuestLinks(ledgers.teamDb);
        return sendJson(res, 200, {
          ok: true,
          links: effectiveRemote ? links.map(l => sanitizeObjectValues(l, 500)) : links
        });
      }

      if (pathname === '/api/guest-links' && req.method === 'POST') {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可创建访客沙箱链接' });
        }
        const body = await readJsonBody(req);
        const label = typeof body.label === 'string' && body.label.trim()
          ? body.label.trim().slice(0, 60)
          : '访客协助群';
        let ttlHours = 24;
        if (body.ttlHours !== undefined && body.ttlHours !== null && body.ttlHours !== '') {
          const parsedTtl = Number(body.ttlHours);
          if (!Number.isFinite(parsedTtl) || parsedTtl <= 0 || parsedTtl > 168) {
            return sendJson(res, 400, { ok: false, error: 'ttlHours 必须大于 0 且不超过 168 小时' });
          }
          ttlHours = parsedTtl;
        }
        let dailyTurnLimit = 20;
        if (body.dailyTurnLimit !== undefined && body.dailyTurnLimit !== null && body.dailyTurnLimit !== '') {
          const parsedLimit = Number(body.dailyTurnLimit);
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
            return sendJson(res, 400, { ok: false, error: 'dailyTurnLimit 必须为 1–200 的整数' });
          }
          dailyTurnLimit = parsedLimit;
        }

        const linkId = `gl_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const roomId = `guest_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
        const sandboxCwd = resolve(join(dataDir, 'guest-sandboxes', roomId));
        mkdirSync(sandboxCwd, { recursive: true });

        const rawToken = generateGuestLinkToken();
        const passcode = generateGuestPasscode();
        const tokenHash = hashOpaqueToken(rawToken);
        const { salt: passcodeSalt, hash: passcodeHash } = hashPasscode(passcode);
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + ttlHours * 3600_000).toISOString();

        const created = createGuestSandboxRoomAndLink(ledgers.teamDb, {
          linkId,
          roomId,
          label,
          sandboxCwd,
          slashCommands: Array.isArray(body.slashCommands) ? body.slashCommands : [],
          tokenHash,
          passcodeSalt,
          passcodeHash,
          dailyTurnLimit,
          expiresAt,
          nowIso
        });
        desktopConsole.resetCache();
        const formattedRoom = orchestrator.formatRoomRecord(created.room);
        const safeRoom = sanitizeRoomRecord(formattedRoom);
        return sendJson(res, 201, {
          ok: true,
          linkId,
          roomId,
          token: rawToken,
          passcode,
          expiresAt,
          dailyTurnLimit,
          shareUrl: `/guest#guest=${encodeURIComponent(rawToken)}`,
          link: created.link,
          room: safeRoom
        });
      }

      const guestRevokePostMatch = /^\/api\/guest-links\/([^/]+)\/revoke$/.exec(pathname);
      const guestDeleteMatch = /^\/api\/guest-links\/([^/]+)$/.exec(pathname);
      if (
        (guestRevokePostMatch && req.method === 'POST') ||
        (guestDeleteMatch && req.method === 'DELETE')
      ) {
        if (principal.kind !== 'owner') {
          return sendJson(res, 403, { ok: false, error: '仅主人可吊销访客链接' });
        }
        let linkId;
        try {
          linkId = decodeURIComponent((guestRevokePostMatch || guestDeleteMatch)[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid guest link id' });
        }
        const revoked = revokeGuestLinkAtomic(ledgers.teamDb, linkId);
        if (!revoked.ok) {
          return sendJson(res, 404, { ok: false, error: 'Guest link not found' });
        }
        const closedSse = disconnectGuestSseByLinkId(linkId);
        desktopConsole.resetCache();
        return sendJson(res, 200, {
          ok: true,
          linkId: revoked.linkId,
          roomId: revoked.roomId,
          status: 'revoked',
          closedSse
        });
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const { status, error } = describeHttpError(err, remote);
      sendJson(res, status, { ok: false, error });
    }
  });

  let stopped = false;
  let stopPromise = null;
  let schedulerTimer = null;
  let tickInFlight = null;
  let autoMemoryTimer = null;
  let autoMemoryInFlight = null;
  let gameGuardRetryTimer = null;
  let deferredArtifactsInFlight = null;

  const schedulerAllowed = Boolean(enableObligationScheduler) &&
    process.env.CI !== 'true' &&
    process.env.MY_AI_TEAM_DISABLE_SCHEDULER !== '1';

  const autoMemorySchedulerAllowed = Boolean(enableAutoMemoryScheduler) &&
    process.env.CI !== 'true' &&
    process.env.MY_AI_TEAM_DISABLE_AUTO_MEMORY !== '1';

  const dropboxWatcherAllowed = Boolean(enableDropboxWatcher) &&
    process.env.MY_AI_TEAM_DISABLE_DROPBOX !== '1';

  const dropboxWatcher = dropboxWatcherAllowed
    ? createDropboxWatcher({
        dropboxDir: effectiveDropboxDir,
        pollMs: dropboxPollMs,
        stablePollMs: dropboxStablePollMs,
        onStableFile: async (fullPath) => {
          await orchestrator.publishArtifact({
            filePath: fullPath,
            roomId: typeof dropboxRoomId === 'string' && dropboxRoomId.trim() ? dropboxRoomId.trim() : null,
            waitStable: false,
            dedup: true
          });
        },
        onError: asyncFailureLogs.dropbox
      })
    : null;

  const runScheduledTick = () => {
    if (stopped || tickInFlight) return tickInFlight;
    tickInFlight = runDueZeroTokenObligations({
      dataDir,
      teamConfig,
      teamDb: ledgers.teamDb,
      knowledgeDb: ledgers.knowledgeDb,
      orchestrator,
      seedDefaults: false
    }).catch(asyncFailureLogs.obligation).finally(() => {
      tickInFlight = null;
    });
    return tickInFlight;
  };

  const runAutoMemoryTick = () => {
    if (stopped || autoMemoryInFlight) return autoMemoryInFlight;
    autoMemoryInFlight = runScheduledAutoMemory({
      teamDb: ledgers.teamDb,
      knowledgeDb: ledgers.knowledgeDb,
      teamConfig,
      dataDir,
      ...(runner ? { runner } : {})
    }).then(res => {
      if (res && !res.skipped) {
        console.log(
          `[my-ai-team] Auto-memory consolidation finished: ok=${res.ok} promoted=${res.promoted ?? 0} superseded=${res.superseded ?? 0} quarantined=${res.quarantined ?? 0} backend=${res.backendId ?? 'none'}`
        );
      }
      return res;
    }).catch(asyncFailureLogs.autoMemory).finally(() => {
      autoMemoryInFlight = null;
    });
    return autoMemoryInFlight;
  };

  const runDeferredArtifactsTick = () => {
    if (stopped || deferredArtifactsInFlight) return deferredArtifactsInFlight;
    deferredArtifactsInFlight = orchestrator.processDeferredArtifacts().catch(asyncFailureLogs.deferredArtifacts).finally(() => {
      deferredArtifactsInFlight = null;
    });
    return deferredArtifactsInFlight;
  };

  return {
    server,
    ledgers,
    orchestrator,
    token,
    tokenPath,
    schedulerEnabled: schedulerAllowed,
    autoMemorySchedulerEnabled: autoMemorySchedulerAllowed,
    dropboxWatcher,
    async start() {
      await new Promise((resStart, rejStart) => {
        const onError = (err) => rejStart(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          boundPort = server.address().port;
          resStart();
        });
      });
      if (schedulerAllowed && !stopped && !schedulerTimer) {
        ensureDefaultObligations(ledgers.teamDb, teamConfig);
        ensureHistoricalMaintenanceObligations(ledgers.teamDb);
        const intervalMs = Number.isFinite(Number(obligationTickMs)) && Number(obligationTickMs) > 0
          ? Math.max(25, Number(obligationTickMs))
          : 60_000;
        schedulerTimer = setInterval(() => {
          void runScheduledTick();
        }, intervalMs);
        schedulerTimer.unref?.();
      }
      if (autoMemorySchedulerAllowed && !stopped && !autoMemoryTimer) {
        const autoIntervalMs = Number.isFinite(Number(autoMemoryTickMs)) && Number(autoMemoryTickMs) > 0
          ? Math.max(50, Number(autoMemoryTickMs))
          : 5 * 60_000;
        autoMemoryTimer = setInterval(() => {
          void runAutoMemoryTick();
        }, autoIntervalMs);
        autoMemoryTimer.unref?.();
      }
      if (dropboxWatcher && !stopped) {
        dropboxWatcher.start();
      }
      if (!stopped && !gameGuardRetryTimer) {
        gameGuardRetryTimer = setInterval(() => {
          void runDeferredArtifactsTick();
        }, effectiveGameGuardRetryMs);
        gameGuardRetryTimer.unref?.();
      }
      return { host, port: boundPort, url: `http://127.0.0.1:${boundPort}`, tokenPath };
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = (async () => {
        if (schedulerTimer) {
          clearInterval(schedulerTimer);
          schedulerTimer = null;
        }
        if (tickInFlight) {
          try { await tickInFlight; } catch {}
        }
        if (autoMemoryTimer) {
          clearInterval(autoMemoryTimer);
          autoMemoryTimer = null;
        }
        if (autoMemoryInFlight) {
          try { await autoMemoryInFlight; } catch {}
        }
        if (gameGuardRetryTimer) {
          clearInterval(gameGuardRetryTimer);
          gameGuardRetryTimer = null;
        }
        if (deferredArtifactsInFlight) {
          try { await deferredArtifactsInFlight; } catch {}
        }
        if (dropboxWatcher) {
          try { await dropboxWatcher.stop(); } catch {}
        }
        orchestrator.events.off('event', broadcast);
        try { sttEngine?.close?.(); } catch {}
        for (const client of [...sseClients]) {
          client.cleanup();
          try { client.res.end(); } catch {}
        }
        sseClients.clear();
        recentClientMsgIds.clear();
        inFlightClientMsgIds.clear();
        server.closeAllConnections?.();
        await new Promise(resolveClose => server.close(() => resolveClose()));
        unregisterRuntimeSecret(token);
        ledgers.close();
      })();
      return stopPromise;
    }
  };
}

export { createTeamServer as createServer, applyQuietHoursToMessageCopy, sanitizeRemoteEventData, formatMessageRecord };

// Standalone entry: `node server.mjs` (auto-syncs shadow memory on first start if empty)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const status = await runStandaloneEntry();
  if (status !== 0) process.exit(status);
}

export async function runStandaloneEntry({
  cfgPath = process.env.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json'),
  createApp = createTeamServer
} = {}) {
  let app;
  const shutdown = async () => {
    await app.stop();
    process.exit(0);
  };
  try {
    const teamConfig = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const forceDisableDropbox = process.env.CI === 'true' || process.env.MY_AI_TEAM_DISABLE_DROPBOX === '1';
    app = createApp({
      teamConfig,
      enableObligationScheduler: process.env.CI !== 'true' && process.env.MY_AI_TEAM_DISABLE_SCHEDULER !== '1',
      enableAutoMemoryScheduler: process.env.CI !== 'true' && process.env.MY_AI_TEAM_DISABLE_AUTO_MEMORY !== '1',
      ...(forceDisableDropbox ? { enableDropboxWatcher: false } : {})
    });
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    await startStandaloneService(app, teamConfig);
    return 0;
  } catch {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    console.error('[my-ai-team] Startup failed');
    try { await app?.stop(); } catch {}
    return 1;
  }
}

export async function startStandaloneService(app, teamConfig) {
  const info = await app.start();
  const overview = app.orchestrator.getKnowledgeOverview();
  if (overview.totalDocs === 0 && overview.totalClaims === 0) {
    try {
      const manifestPath = teamConfig.sourcesReadOnly?.migrationManifest
        ? resolve(TEAM_ROOT, teamConfig.sourcesReadOnly.migrationManifest)
        : undefined;
      syncWorkMemoryReadOnly(app.ledgers.knowledgeDb, teamConfig.sourcesReadOnly?.workMemoryDb, { manifestPath });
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
      syncObsidianShadow(
        app.ledgers.knowledgeDb,
        teamConfig.sourcesReadOnly?.obsidianRoot,
        extraFiles,
        obOpts
      );
    } catch {
      console.warn('[my-ai-team] Initial shadow sync incomplete');
    }
  }
  const { port, protocol } = new URL(info.url);
  console.log(`[my-ai-team] Listening on port ${port || (protocol === 'https:' ? 443 : 80)}`);
  try {
    await app.orchestrator.recoverApprovedActionsOnStartup();
  } catch {
    console.warn('[my-ai-team] Startup failover recovery incomplete');
  }
  return info;
}

// Zero-token scheduled obligation & routine runner.
// Uses openLedgers() + atomic BEGIN IMMEDIATE claim in supervisor.tickObligations()
// with strict node_zero_token filtering and zero LLM runner calls.
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEAM_ROOT } from './paths.mjs';
import { openLedgers } from './db.mjs';
import { computeNextCronIso, createSupervisor } from './supervisor.mjs';
import { createTeamOrchestrator } from './orchestrator.mjs';

const CONTROLLER_INBOX_ENDPOINT = 'GET /api/controller/inbox';

export const ZERO_TOKEN_ROUTINE_KINDS = new Set([
  'quota_probe',
  'shadow_sync',
  'sleep_consolidation',
  'sleep-consolidation',
  'external_notice_status'
]);

export const DEFAULT_ZERO_TOKEN_OBLIGATIONS = Object.freeze([
  {
    obligationId: 'ob-shadow-memory-sync',
    title: '定期只读同步知识库与外部 Markdown 笔记',
    cadenceCron: '0 */6 * * *',
    routineId: 'shadow-memory-sync'
  },
  {
    obligationId: 'ob-sleep-consolidation',
    title: '睡眠期记忆归并（0-VRAM + 游戏保护）',
    // Neutral UTC default (override via MY_AI_TEAM_SLEEP_CRON or teamConfig.obligations.sleepConsolidationCron)
    cadenceCron: '15 3 * * *',
    routineId: 'sleep-consolidation'
  },
  {
    obligationId: 'ob-quota-health-check',
    title: '定期零额度健康检查',
    cadenceCron: '0 */4 * * *',
    routineId: 'quota-health-check'
  }
]);

export const HISTORICAL_HANDOFF_OBLIGATIONS = Object.freeze([]);

function parseValidNow(rawNow) {
  if (rawNow === null || (typeof rawNow === 'string' && rawNow.trim() === '')) {
    throw new RangeError(`Invalid now timestamp: ${String(rawNow)}`);
  }
  const nowDate = rawNow instanceof Date ? new Date(rawNow.getTime()) : new Date(rawNow);
  if (!Number.isFinite(nowDate.getTime())) {
    throw new RangeError(`Invalid now timestamp: ${String(rawNow)}`);
  }
  return nowDate;
}

export function ensureDefaultObligations(teamDb, teamConfig = null, { now = new Date() } = {}) {
  const nowDate = parseValidNow(now);
  const routineSet = Array.isArray(teamConfig?.routines)
    ? new Set(teamConfig.routines.map(r => r.routineId))
    : null;

  const targets = DEFAULT_ZERO_TOKEN_OBLIGATIONS.filter(
    def => !routineSet || routineSet.has(def.routineId)
  );

  const upsert = teamDb.prepare(`
    INSERT INTO obligations (
      obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
    ) VALUES (?, ?, ?, 'node_zero_token', ?, 'active', NULL, ?)
    ON CONFLICT(obligation_id) DO UPDATE SET
      title = excluded.title,
      cadence_cron = excluded.cadence_cron,
      exec_kind = excluded.exec_kind,
      command_spec_json = excluded.command_spec_json
  `);

  const sleepCronOverride = (
    process.env.MY_AI_TEAM_SLEEP_CRON?.trim() ||
    (typeof teamConfig?.obligations?.sleepConsolidationCron === 'string'
      ? teamConfig.obligations.sleepConsolidationCron.trim()
      : '')
  );

  const seeded = [];
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    for (const def of targets) {
      const effectiveCron = (def.obligationId === 'ob-sleep-consolidation' && sleepCronOverride)
        ? sleepCronOverride
        : def.cadenceCron;
      const nextRunAt = computeNextCronIso(effectiveCron, nowDate);
      const specJson = JSON.stringify({ kind: 'routine', routineId: def.routineId });
      upsert.run(def.obligationId, def.title, effectiveCron, specJson, nextRunAt);
      seeded.push({ obligationId: def.obligationId, routineId: def.routineId, cadenceCron: effectiveCron });
    }
    teamDb.exec('COMMIT');
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return seeded;
}

export function ensureHistoricalMaintenanceObligations(teamDb, { now = new Date() } = {}) {
  const nowDate = parseValidNow(now);

  const upsert = teamDb.prepare(`
    INSERT INTO obligations (
      obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
    ) VALUES (?, ?, ?, 'model_gated', ?, ?, NULL, ?)
    ON CONFLICT(obligation_id) DO UPDATE SET
      title = excluded.title,
      cadence_cron = excluded.cadence_cron,
      exec_kind = excluded.exec_kind,
      command_spec_json = excluded.command_spec_json
  `);

  const seeded = [];
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    for (const def of HISTORICAL_HANDOFF_OBLIGATIONS) {
      const nextRunAt = def.initialNextRunAt || computeNextCronIso(def.cadenceCron, nowDate);
      const specJson = JSON.stringify(def.commandSpec);
      upsert.run(def.obligationId, def.title, def.cadenceCron, specJson, def.status, nextRunAt);
      seeded.push({
        obligationId: def.obligationId,
        execKind: 'model_gated',
        status: def.status,
        cadenceCron: def.cadenceCron,
        nextRunAt
      });
    }
    teamDb.exec('COMMIT');
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return seeded;
}

function parseCommandSpec(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const VALID_MAIL_VERIFICATION_STATUSES = new Set([
  'verified_original',
  'hash_mismatch',
  'pending_original'
]);

function normalizeMailVerificationMeta(meta) {
  const rawStatus = meta && typeof meta.originalVerificationStatus === 'string'
    ? meta.originalVerificationStatus
    : '';
  const originalVerificationStatus = VALID_MAIL_VERIFICATION_STATUSES.has(rawStatus)
    ? rawStatus
    : 'pending_original';
  const originalStatusLabel = originalVerificationStatus === 'verified_original'
    ? '已核验'
    : originalVerificationStatus === 'hash_mismatch'
      ? '原文哈希不一致'
      : '待原件';
  return { originalVerificationStatus, originalStatusLabel };
}

function loadConsumedMaintenanceSourceKeys(teamDb, obligationId) {
  const consumed = new Set();
  const rows = teamDb.prepare(`
    SELECT payload_json
    FROM events
    WHERE event_type = 'maintenance_source_consumed'
    ORDER BY seq ASC
  `).all();
  for (const row of rows) {
    const p = parseCommandSpec(row.payload_json);
    if (!p || p.obligationId !== obligationId) continue;
    if (Array.isArray(p.sourceKeys)) {
      for (const k of p.sourceKeys) {
        if (typeof k === 'string' && k) consumed.add(k);
      }
    } else if (typeof p.sourceKey === 'string' && p.sourceKey) {
      consumed.add(p.sourceKey);
    }
  }
  return consumed;
}

export function recordMaintenanceEvent(teamDb, {
  kind = 'followup_signal',
  summary = '',
  sourceRef = null,
  payload = {},
  now = new Date()
} = {}) {
  const nowDate = parseValidNow(now);
  const nowIso = nowDate.toISOString();
  const cleanKind = String(kind || 'followup_signal').trim().slice(0, 80) || 'followup_signal';
  const cleanSummary = String(summary || '').trim().slice(0, 500);
  if (!cleanSummary) {
    throw new Error('maintenance event summary is required');
  }
  const cleanSourceRef = sourceRef ? String(sourceRef).trim().slice(0, 200) : '';
  if (cleanSourceRef) {
    const existingRows = teamDb.prepare(`
      SELECT seq, ts, payload_json
      FROM events
      WHERE event_type = 'maintenance_event'
      ORDER BY seq ASC
    `).all();
    for (const row of existingRows) {
      const parsed = parseCommandSpec(row.payload_json);
      if (parsed && parsed.sourceRef === cleanSourceRef) {
        return {
          ok: true,
          seq: Number(row.seq),
          ts: row.ts,
          eventType: 'maintenance_event',
          payload: parsed,
          duplicate: true,
          deduplicated: true
        };
      }
    }
  }
  const eventPayload = {
    kind: cleanKind,
    summary: cleanSummary,
    ...(cleanSourceRef ? { sourceRef: cleanSourceRef } : {}),
    ...(payload && typeof payload === 'object' ? { data: payload } : {})
  };
  const info = teamDb.prepare(`
    INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
    VALUES (?, NULL, NULL, NULL, 'maintenance_signal', 'maintenance_event', ?)
  `).run(nowIso, JSON.stringify(eventPayload));
  return {
    ok: true,
    seq: Number(info.lastInsertRowid),
    ts: nowIso,
    eventType: 'maintenance_event',
    payload: eventPayload,
    duplicate: false,
    deduplicated: false
  };
}

export function detectActionableMaintenanceEvents(teamDb, ob, spec, { nowIso } = {}) {
  const triggerMode = spec?.triggerMode || 'deadline_due';
  if (triggerMode === 'paused') {
    return [];
  }
  if (triggerMode === 'deadline_due') {
    return [{
      type: 'deadline_due',
      ref: ob.obligation_id,
      ts: nowIso,
      summary: ob.title
    }];
  }

  // Event-driven: inspect strictly the active teamDb at/after watermark, excluding already-consumed sourceKeys
  // without artificial LIMIT truncation so same-timestamp multi-item bursts are never swallowed.
  const watermark = typeof ob.last_run_at === 'string' && ob.last_run_at ? ob.last_run_at : '';
  const consumed = loadConsumedMaintenanceSourceKeys(teamDb, ob.obligation_id);
  const seenKeys = new Set();
  const detected = [];
  const pushUnique = (sourceKey, item) => {
    if (consumed.has(sourceKey) || seenKeys.has(sourceKey)) return;
    seenKeys.add(sourceKey);
    detected.push({ ...item, sourceKey });
  };

  const inboundMails = teamDb.prepare(`
    SELECT seq, event_id, room_id, role_id, content, meta_json, created_at
    FROM messages
    WHERE meta_json LIKE '%"channel":"gmail_in"%'
      AND (created_at >= ? OR meta_json LIKE '%"updatedAt":%')
    ORDER BY seq ASC
  `).all(watermark);
  for (const m of inboundMails) {
    const meta = parseCommandSpec(m.meta_json) || {};
    if (meta.channel !== 'gmail_in') continue;
    const effectiveTs = typeof meta.updatedAt === 'string' && meta.updatedAt > m.created_at
      ? meta.updatedAt
      : m.created_at;
    if (watermark && effectiveTs < watermark) continue;
    const { originalVerificationStatus, originalStatusLabel } = normalizeMailVerificationMeta(meta);
    const mailRef = meta.deliveryKey || m.event_id;
    // Version the recorded conflicts, not the rendering, update time or poll time.
    // With no conflict history the key is exactly the one used by legacy receipts.
    const conflicts = Array.isArray(meta.conflictEvidence) ? meta.conflictEvidence : [];
    const conflictVersion = conflicts.length ? createHash('sha256').update(JSON.stringify(conflicts.map(c => [
      c?.kind ?? null, c?.incomingComputedSha256 ?? null, c?.incomingSuppliedSha256 ?? null, c?.conflictingBodySha256 ?? null
    ]))).digest('hex') : null;
    const sourceKey = `inbound_mail:${mailRef}:${originalVerificationStatus}${conflictVersion ? `:conflict:${conflictVersion}` : ''}`;
    pushUnique(sourceKey, {
      type: 'inbound_mail',
      ...(conflictVersion ? { conflictVersion, conflictCount: conflicts.length } : {}),
      ref: mailRef,
      seq: m.seq,
      roomId: m.room_id,
      ts: effectiveTs,
      originalVerificationStatus,
      originalStatusLabel,
      gmailMessageId: meta.gmailMessageId || null,
      originalSha256: meta.originalSha256 || null,
      summary: String(m.content || '').split('\n').slice(0, 4).join(' | ').slice(0, 260)
    });
  }

  const pendingActs = teamDb.prepare(`
    SELECT action_id, action_kind, room_id, role_id, created_at
    FROM pending_actions
    WHERE status = 'pending'
      AND (expires_at IS NULL OR expires_at > ?)
      AND created_at >= ?
    ORDER BY created_at ASC, action_id ASC
  `).all(nowIso, watermark);
  for (const a of pendingActs) {
    pushUnique(`pending_action:${a.action_id}`, {
      type: 'pending_action',
      ref: a.action_id,
      ts: a.created_at,
      summary: `待处理动作 ${a.action_kind} (${a.room_id}/${a.role_id || '-'})`
    });
  }

  const failedRoutines = teamDb.prepare(`
    SELECT run_id, routine_id, status, summary, started_at
    FROM routine_runs
    WHERE status IN ('error', 'warn')
      AND started_at >= ?
    ORDER BY started_at ASC, run_id ASC
  `).all(watermark);
  for (const r of failedRoutines) {
    pushUnique(`routine_anomaly:${r.run_id}`, {
      type: 'routine_anomaly',
      ref: r.run_id,
      ts: r.started_at,
      summary: `例程 ${r.routine_id} 状态 ${r.status}：${String(r.summary || '').slice(0, 180)}`
    });
  }

  const explicitSignals = teamDb.prepare(`
    SELECT seq, ts, payload_json
    FROM events
    WHERE event_type = 'maintenance_event'
      AND ts >= ?
    ORDER BY seq ASC
  `).all(watermark);
  for (const ev of explicitSignals) {
    const p = parseCommandSpec(ev.payload_json) || {};
    const cleanRef = typeof p.sourceRef === 'string' && p.sourceRef.trim()
      ? p.sourceRef.trim()
      : '';
    const sourceKey = cleanRef
      ? `maintenance_event:ref:${cleanRef}`
      : `maintenance_event:seq:${ev.seq}`;
    pushUnique(sourceKey, {
      type: 'maintenance_event',
      ref: cleanRef || `event:${ev.seq}`,
      seq: ev.seq,
      ts: ev.ts,
      kind: p.kind || 'followup_signal',
      ...(p.data && typeof p.data === 'object' ? { data: p.data } : {}),
      summary: String(p.summary || '外部维护信号').slice(0, 260)
    });
  }

  return detected;
}

export function sameObligationDataDirectory(candidate, expected, stat = statSync, platform = process.platform) {
  try {
    const canonical = realpathSync.native(candidate);
    if (realpathSync.native(expected) !== canonical) return false;
    const a = stat(candidate, { bigint: true });
    const b = stat(expected, { bigint: true });
    return realpathSync.native(candidate) === canonical && realpathSync.native(expected) === canonical
      && a.isDirectory() && b.isDirectory() && a.ino > 0n && a.ino === b.ino
      && a.dev === b.dev && (a.dev > 0n || (a.dev === 0n && platform === 'win32'));
  } catch { return false; }
}

export function buildMaintenanceJobReport(ob, spec, detectedEvents, { nowIso, isLiveDefaultDataDir, readEvidence = readFileSync }) {
  const findings = [];
  const evidenceBasis = [];
  const missingEvidence = [];
  let inventoryOnly = spec?.inventoryOnly === true;

  if (spec?.evidencePath) {
    inventoryOnly = true;
    if (isLiveDefaultDataDir) {
      try {
        const bytes = readEvidence(spec.evidencePath);
        const sha = createHash('sha256').update(bytes).digest('hex');
        evidenceBasis.push({ kind: 'manifest_file_present', sizeBytes: bytes.length, sha256: sha });
        findings.push(`仅做证据盘点｜清单/证据文件在位 (${bytes.length}B, sha256=${sha.slice(0, 16)}…)；清单存在不等同于恢复已核或删除授权`);
        missingEvidence.push('仅核对本机清单在位，缺少独立恢复或远端对照实证（缺证待核，未认定恢复已核）');
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          findings.push('缺证待核｜证据文件未见（仅只读盘点，未执行任何删除）');
          missingEvidence.push('证据文件未见（缺证待核）');
        } else {
          findings.push('缺证待核｜证据只读检查异常');
          missingEvidence.push('证据只读检查异常（缺证待核）');
        }
      }
    } else {
      findings.push('缺证待核｜隔离数据目录未读取宿主机证据（仅做证据盘点）');
      missingEvidence.push('隔离环境未读取宿主机证据（缺证待核）');
    }
  }

  for (const ev of detectedEvents) {
    if (ev.type === 'inbound_mail') {
      evidenceBasis.push({
        kind: 'inbound_mail',
        ...(ev.conflictVersion ? { conflictVersion: ev.conflictVersion, conflictCount: ev.conflictCount } : {}),
        ref: ev.ref,
        seq: ev.seq,
        ts: ev.ts,
        originalVerificationStatus: ev.originalVerificationStatus,
        originalSha256: ev.originalSha256 || null,
        gmailMessageId: ev.gmailMessageId || null
      });
      if (ev.originalVerificationStatus === 'verified_original') {
        findings.push(`来信[${ev.originalStatusLabel}] key=${ev.ref} gmailId=${ev.gmailMessageId || '无'}：${ev.summary}`);
      } else if (ev.originalVerificationStatus === 'hash_mismatch') {
        findings.push(`来信[${ev.originalStatusLabel}｜缺证待核] key=${ev.ref} gmailId=${ev.gmailMessageId || '无'}：${ev.summary}`);
        missingEvidence.push(`来信 ${ev.ref} 原文哈希不一致或存在冲突（缺证待核）`);
      } else {
        findings.push(`来信[${ev.originalStatusLabel}｜缺证待核] key=${ev.ref} gmailId=${ev.gmailMessageId || '无'}：${ev.summary}`);
        missingEvidence.push(`来信 ${ev.ref} 仅收到摘要、尚缺完整原文核验（待原件/缺证待核）`);
      }
    } else if (ev.type === 'deadline_due') {
      inventoryOnly = true;
      evidenceBasis.push({
        kind: 'schedule_trigger',
        obligationId: ob.obligation_id,
        triggeredAt: nowIso
      });
      findings.push(`到期定期复核触发（仅做证据盘点，非恢复已核）：${ob.title}`);
      if (!spec?.evidencePath) {
        missingEvidence.push('仅记录到期触发与任务范围，尚未取得外部或恢复实证核验（缺证待核，不得冒充恢复已核）');
      }
    } else {
      if (ev.kind === 'evidence_inventory' || ev.data?.inventoryOnly === true) {
        inventoryOnly = true;
      }
      evidenceBasis.push({
        kind: ev.type,
        ref: ev.ref,
        ts: ev.ts,
        ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
        ...(ev.kind ? { signalKind: ev.kind } : {})
      });
      findings.push(`[${ev.type}] ${ev.ref}：${ev.summary}`);
      if (ev.data?.missingEvidence) {
        const extra = Array.isArray(ev.data.missingEvidence) ? ev.data.missingEvidence : [String(ev.data.missingEvidence)];
        for (const m of extra) {
          if (typeof m === 'string' && m.trim()) missingEvidence.push(m.trim());
        }
      }
    }
  }

  const recoveryVerified = false;
  const verificationStatus = inventoryOnly
    ? 'evidence_inventory_only'
    : (missingEvidence.length > 0 ? 'missing_evidence_pending_review' : 'evidence_recorded_pending_review');
  const verificationLabel = inventoryOnly
    ? '仅做证据盘点（缺证待核，未认定恢复已核）'
    : (missingEvidence.length > 0 ? '缺证待核（存在待补原件或未核实项）' : '已记录事件依据（待主控验收确认）');

  const lines = [
    `【定时维护只读接单汇报｜${ob.obligation_id}】`,
    `事项：${ob.title}`,
    `执行时间：${nowIso}`,
    `核验结论：${verificationLabel}`,
    `仅做证据盘点：${inventoryOnly ? '是' : '否'}`,
    `恢复已核：否`,
    `触发事件数：${detectedEvents.length}`,
    `依据条数：${evidenceBasis.length}`,
    ...(spec?.dueCondition ? [`到期条件：${spec.dueCondition}`] : []),
    ...(missingEvidence.length > 0 ? ['缺证待核：', ...missingEvidence.map((m, idx) => `${idx + 1}. ${m}`)] : []),
    '核查摘要：',
    ...findings.map((f, idx) => `${idx + 1}. ${f}`),
    `说明：本任务由维护侧零额度只读自动接单执行，已落盘 tasks/runs/delivery_outbox，唯一回传通道为 ${CONTROLLER_INBOX_ENDPOINT}，待主控 ack（未在主群打扰用户）。`
  ];
  const reportText = lines.join('\n');
  const resultSha256 = createHash('sha256').update(reportText, 'utf8').digest('hex');
  return {
    reportText,
    findings,
    evidenceBasis,
    missingEvidence,
    inventoryOnly,
    recoveryVerified,
    verificationStatus,
    resultSha256
  };
}

function openPreviewLedger(dataDir) {
  const source = join(dataDir, 'team.sqlite');
  if (!existsSync(source)) return null;

  // Even a read-only SQLite connection can create WAL sidecars. Open a private
  // copy, including committed WAL frames but not the rebuildable shared index.
  const dir = mkdtempSync(join(tmpdir(), 'obligation-preview-'));
  const dest = join(dir, 'team.sqlite');
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const suffixes = ['', '-wal', '-journal'];
    const stamp = suffix => {
      const st = statSync(source + suffix, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : null;
    };
    const before = suffixes.map(stamp);
    for (const [i, suffix] of suffixes.entries()) {
      if (before[i] !== null) copyFileSync(source + suffix, dest + suffix, constants.COPYFILE_FICLONE);
    }
    if (suffixes.some((suffix, i) => stamp(suffix) !== before[i])) {
      throw new Error('Team ledger changed during preview snapshot; retry the preview');
    }
    const teamDb = new DatabaseSync(dest, { readOnly: true });
    return { teamDb, close() { try { teamDb.close(); } finally { cleanup(); } } };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// The preview uses the same SELECTs as the runner, but a ledger that has not
// been initialized or migrated may lack individual event sources.
function previewReader(db) {
  const empty = { all: () => [] };
  return {
    prepare(sql) {
      if (!/^\s*SELECT\b/i.test(sql)) throw new Error('Preview requires a SELECT');
      if (!db) return empty;
      try {
        return db.prepare(sql);
      } catch (err) {
        if (/^no such (table|column):/i.test(err.message)) return empty;
        throw err;
      }
    }
  };
}

export async function runDueZeroTokenObligations(options = {}) {
  const {
    dataDir = null,
    configPath = null,
    teamConfig: providedConfig = null,
    teamDb: providedTeamDb = null,
    knowledgeDb: providedKnowledgeDb = null,
    orchestrator: providedOrchestrator = null,
    probesRunner = null,
    sleepConsolidator = null,
    maintenanceExecutor = null,
    now = new Date(),
    dryRun = false,
    seedOnly = false,
    forceRoutineId = null,
    seedDefaults = true,
    seedHistorical = false
  } = options;

  const nowDate = parseValidNow(now);
  const nowIso = nowDate.toISOString();

  const resolvedConfigPath = configPath
    ? resolve(configPath)
    : resolve(process.env.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json'));
  const resolvedDataDir = dataDir
    ? resolve(dataDir)
    : resolve(process.env.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data'));

  const cfg = providedConfig ?? JSON.parse(readFileSync(resolvedConfigPath, 'utf8'));

  let ownedLedgers = null;
  const activeTeamDb = providedTeamDb;
  const activeKnowledgeDb = providedKnowledgeDb;
  let teamDb = activeTeamDb;
  let knowledgeDb = activeKnowledgeDb;

  if (dryRun) {
    if (!teamDb && !seedOnly) ownedLedgers = openPreviewLedger(resolvedDataDir);
    teamDb = previewReader(teamDb ?? ownedLedgers?.teamDb);
  } else if (!teamDb || !knowledgeDb) {
    ownedLedgers = openLedgers(resolvedDataDir, cfg);
    teamDb = ownedLedgers.teamDb;
    knowledgeDb = ownedLedgers.knowledgeDb;
  }

  try {
    const seeded = (!dryRun && seedDefaults) ? ensureDefaultObligations(teamDb, cfg, { now: nowDate }) : [];
    const seededHistorical = (!dryRun && seedHistorical) ? ensureHistoricalMaintenanceObligations(teamDb, { now: nowDate }) : [];

    if (seedOnly) {
      return {
        ok: true,
        seedOnly: true,
        dryRun,
        now: nowIso,
        seeded,
        ...(seedHistorical ? { seededHistorical } : {}),
        due: [],
        executed: [],
        skipped: []
      };
    }

    const activeOrchestrator = dryRun ? null : providedOrchestrator ?? createTeamOrchestrator({
      teamDb,
      knowledgeDb,
      teamConfig: cfg,
      dataDir: resolvedDataDir,
      runner: async () => {
        throw new Error('ZERO_TOKEN_GUARD: LLM runner must never be invoked by obligation-runner');
      },
      ...(probesRunner ? { probesRunner } : {}),
      ...(sleepConsolidator ? { sleepConsolidator } : {})
    });

    const routinesById = new Map((cfg.routines || []).map(r => [r.routineId, r]));

    if (forceRoutineId) {
      const def = routinesById.get(forceRoutineId);
      if (!def) {
        return { ok: false, reason: 'unknown_routine', routineId: forceRoutineId, now: nowIso, executed: [], skipped: [] };
      }
      if (!ZERO_TOKEN_ROUTINE_KINDS.has(def.kind)) {
        return { ok: false, reason: 'not_zero_token_routine', routineId: forceRoutineId, now: nowIso, executed: [], skipped: [] };
      }

      const matchingObs = teamDb.prepare(`
        SELECT obligation_id, status, command_spec_json, exec_kind, last_run_at, next_run_at
        FROM obligations
        WHERE exec_kind = 'node_zero_token'
        ORDER BY next_run_at ASC, obligation_id ASC
      `).all().filter(row => parseCommandSpec(row.command_spec_json)?.routineId === def.routineId);

      const blocked = matchingObs.find(row => row.status !== 'active');
      if (blocked) {
        return {
          ok: true,
          forced: true,
          skippedPaused: true,
          now: nowIso,
          status: blocked.status,
          obligationId: blocked.obligation_id,
          routineId: def.routineId,
          executed: [],
          skipped: [{ obligationId: blocked.obligation_id, routineId: def.routineId, reason: blocked.status }]
        };
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          forced: true,
          now: nowIso,
          seeded,
          wouldRun: def.routineId,
          due: matchingObs.map(({ obligation_id, status, command_spec_json }) => ({ obligation_id, status, command_spec_json })),
          executed: [],
          skipped: []
        };
      }

      const executed = [];
      const dispatchFn = async ob => {
        const item = { ...(ob ? { obligationId: ob.obligation_id } : {}), routineId: def.routineId, ok: false, status: null };
        if (matchingObs.length > 1) item.obligationIds = matchingObs.map(row => row.obligation_id);
        executed.push(item);
        const res = await activeOrchestrator.runRoutine(def.routineId);
        item.ok = res?.ok === true;
        item.status = res?.run?.status ?? null;
        return { ok: item.ok, error: res?.error ?? res?.reason ?? item.status };
      };
      const result = matchingObs.length
        ? await createSupervisor({ teamDb, teamConfig: cfg, readPidStartMs: arguments[0]?.readPidStartMs }).tickObligations({
          now: nowDate, allowedExecKinds: ['node_zero_token'], forcedObligations: matchingObs, dispatchForcedOnce: true, deferTailOnFailure: true, dispatchFn
        })
        : await dispatchFn();
      return {
        ok: result.ok,
        forced: true,
        now: nowIso,
        seeded,
        executed,
        skipped: [],
        ...(result.dispatchErrors ? { dispatchErrors: result.dispatchErrors } : {}),
        ...(result.unprocessed ? { unprocessed: result.unprocessed } : {})
      };
    }

    if (dryRun) {
      const due = teamDb.prepare(`
        SELECT obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
        FROM obligations
        WHERE status = 'active'
          AND exec_kind = 'node_zero_token'
          AND (next_run_at IS NULL OR next_run_at <= ?)
        ORDER BY next_run_at ASC
      `).all(nowIso);
      const maintenanceRows = teamDb.prepare(`
        SELECT obligation_id, title, cadence_cron, exec_kind, command_spec_json, status, last_run_at, next_run_at
        FROM obligations
        WHERE status = 'active'
          AND exec_kind = 'model_gated'
          AND (next_run_at IS NULL OR next_run_at <= ?)
        ORDER BY next_run_at ASC
      `).all(nowIso);
      const dueMaintenance = [];
      const actionableMaintenance = [];
      for (const row of maintenanceRows) {
        const spec = parseCommandSpec(row.command_spec_json);
        if (!spec || (spec.kind !== 'maintenance_job' && spec.kind !== 'manual_review')) continue;
        const mode = spec.triggerMode
          || (row.obligation_id === 'ob-daily-followup-manual' ? 'event_driven' : 'deadline_due');
        if (mode === 'paused') continue;
        // A due event-driven check need not produce a job.
        dueMaintenance.push(row);
        if (detectActionableMaintenanceEvents(teamDb, row, { ...spec, triggerMode: mode }, { nowIso }).length > 0) {
          actionableMaintenance.push(row);
        }
      }
      return {
        ok: true,
        dryRun: true,
        seedOnly: false,
        now: nowIso,
        seeded,
        due,
        dueMaintenance,
        actionableMaintenance,
        allDue: [...due, ...dueMaintenance],
        executed: [],
        skipped: []
      };
    }

    const supervisor = createSupervisor({ teamDb, teamConfig: cfg });
    const executed = [];
    const skipped = [];
    const claimed = await supervisor.tickObligations({
      now: nowDate,
      allowedExecKinds: ['node_zero_token'],
      deferTailOnFailure: true,
      dispatchFn: async ob => {
        const spec = parseCommandSpec(ob.command_spec_json);
        const unsupported = (reason, extra = {}) => {
          skipped.push({ obligationId: ob.obligation_id, ...extra, reason });
          return { ok: false, unsupported: true, reason };
        };
        if (!spec || spec.kind !== 'routine' || typeof spec.routineId !== 'string') return unsupported('unsupported_command_spec');
        const def = routinesById.get(spec.routineId);
        if (!def || !ZERO_TOKEN_ROUTINE_KINDS.has(def.kind)) return unsupported('not_zero_token_routine', { routineId: spec.routineId });
        const item = { obligationId: ob.obligation_id, routineId: def.routineId, ok: false, status: null };
        executed.push(item);
        const res = await activeOrchestrator.runRoutine(def.routineId, { quietWhenOk: true, source: 'scheduled' });
        item.ok = res?.ok === true;
        item.status = res?.run?.status ?? null;
        if (item.ok) item.nextRunAt = ob.next_run_at;
        return { ok: item.ok, error: res?.error ?? res?.reason ?? item.status };
      }
    });

    // Autonomous zero-LLM maintenance closed loop for due active `model_gated` maintenance obligations:
    // - paused_by_user stays strictly silent (never resumed)
    // - event_driven obligations with 0 new actionable events stay 100% silent (0 tasks, 0 main messages, 0 deliveries)
    // - actionable event_driven or deadline_due obligations create a real maintenance task + run in supervisor tables
    //   and automatically deliver the verified acceptance package to Controller (NOT nagging the user in main).
    const silentChecks = [];
    const maintenanceJobs = [];
    const defaultLiveDataDir = resolve(join(TEAM_ROOT, 'data'));
    const mayReadLiveEvidence = () => {
      const mainFile = teamDb.prepare('PRAGMA database_list').all().find(d => d.name === 'main')?.file;
      return Boolean(mainFile) && sameObligationDataDirectory(dirname(mainFile), resolvedDataDir)
        && sameObligationDataDirectory(resolvedDataDir, defaultLiveDataDir);
    };

    const dueCandidates = teamDb.prepare(`
      SELECT obligation_id, title, cadence_cron, command_spec_json, last_run_at, next_run_at
      FROM obligations
      WHERE status = 'active'
        AND exec_kind = 'model_gated'
        AND (next_run_at IS NULL OR next_run_at <= ?)
      ORDER BY next_run_at ASC
    `).all(nowIso);

    for (const candidate of dueCandidates) {
      const candidateSpec = parseCommandSpec(candidate.command_spec_json);
      if (!candidateSpec || (candidateSpec.kind !== 'maintenance_job' && candidateSpec.kind !== 'manual_review')) continue;
      const candidateTriggerMode = candidateSpec.triggerMode
        || (candidate.obligation_id === 'ob-daily-followup-manual' ? 'event_driven' : 'deadline_due');
      if (candidateTriggerMode === 'paused') continue;

      let txOutcome = null;
      teamDb.exec('BEGIN IMMEDIATE');
      try {
        // Re-check inside BEGIN IMMEDIATE so concurrent ticks serialize cleanly and retries remain safe
        const row = teamDb.prepare(`
          SELECT obligation_id, title, cadence_cron, command_spec_json, last_run_at, next_run_at
          FROM obligations
          WHERE obligation_id = ?
            AND status = 'active'
            AND exec_kind = 'model_gated'
            AND (next_run_at IS NULL OR next_run_at <= ?)
        `).get(candidate.obligation_id, nowIso);
        if (!row) {
          teamDb.exec('ROLLBACK');
          continue;
        }

        const spec = parseCommandSpec(row.command_spec_json);
        if (!spec || (spec.kind !== 'maintenance_job' && spec.kind !== 'manual_review')) {
          teamDb.exec('ROLLBACK');
          continue;
        }
        const triggerMode = spec.triggerMode
          || (row.obligation_id === 'ob-daily-followup-manual' ? 'event_driven' : 'deadline_due');
        if (triggerMode === 'paused') {
          teamDb.exec('ROLLBACK');
          continue;
        }

        const detectedEvents = detectActionableMaintenanceEvents(teamDb, row, { ...spec, triggerMode }, { nowIso, dataDir: resolvedDataDir });
        const nextRunAt = computeNextCronIso(row.cadence_cron, nowDate);

        if (triggerMode === 'event_driven' && detectedEvents.length === 0) {
          teamDb.prepare(`
            UPDATE obligations
            SET last_run_at = ?, next_run_at = ?
            WHERE obligation_id = ?
              AND status = 'active'
              AND (next_run_at IS NULL OR next_run_at <= ?)
          `).run(nowIso, nextRunAt, row.obligation_id, nowIso);
          teamDb.exec('COMMIT');
          silentChecks.push({
            obligationId: row.obligation_id,
            triggerMode,
            reason: 'no_new_events',
            nextRunAt
          });
          continue;
        }

        // Accept maintenance job via supervisor inside the same transaction
        const task = supervisor.createTask({
          projectKey: 'workflow-maintenance',
          roomId: 'main',
          title: `[定时维护接单] ${row.title}`,
          assignedMaster: 'controller',
          goalSpec: {
            obligationId: row.obligation_id,
            triggerMode,
            detectedEvents,
            owner: spec.owner || 'maintenance',
            dueCondition: spec.dueCondition || '',
            reportBack: spec.reportBack || CONTROLLER_INBOX_ENDPOINT
          }
        });
        supervisor.assignRole({
          taskId: task.task_id,
          role: 'maintenance',
          memberId: 'maintenance-worker',
          epoch: 1
        });
        const run = supervisor.startRun({
          taskId: task.task_id,
          role: 'maintenance',
          memberId: 'maintenance-worker',
          quotaBucket: 'zero_token',
          modelRequested: 'node_zero_token',
          mode: 'read'
        });

        teamDb.prepare(`
          INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
          VALUES (?, ?, ?, 1, 'maintenance-worker', 'maintenance_accepted', ?)
        `).run(nowIso, task.task_id, run.run_id, JSON.stringify({
          obligationId: row.obligation_id,
          triggerMode,
          eventCount: detectedEvents.length
        }));

        const baselineReport = buildMaintenanceJobReport(row, spec, detectedEvents, {
          nowIso,
          isLiveDefaultDataDir: Boolean(spec.evidencePath) && mayReadLiveEvidence()
        });

        let reportText = baselineReport.reportText;
        let findings = baselineReport.findings;
        let evidenceBasis = baselineReport.evidenceBasis;
        let missingEvidence = baselineReport.missingEvidence;
        let inventoryOnly = baselineReport.inventoryOnly;
        let recoveryVerified = baselineReport.recoveryVerified;
        let verificationStatus = baselineReport.verificationStatus;
        let resultSha256 = baselineReport.resultSha256;

        if (typeof maintenanceExecutor === 'function') {
          const custom = await maintenanceExecutor({
            obligation: row,
            spec,
            detectedEvents,
            task,
            run,
            nowIso
          });
          if (custom?.ok === false) throw new Error('maintenance_executor_failed');
          reportText = String(custom?.reportText || custom?.summary || '').trim() || baselineReport.reportText;
          findings = Array.isArray(custom?.findings) ? custom.findings : baselineReport.findings;
          evidenceBasis = Array.isArray(custom?.evidenceBasis) ? custom.evidenceBasis : baselineReport.evidenceBasis;
          missingEvidence = Array.isArray(custom?.missingEvidence) ? custom.missingEvidence : baselineReport.missingEvidence;
          inventoryOnly = typeof custom?.inventoryOnly === 'boolean' ? custom.inventoryOnly : baselineReport.inventoryOnly;
          recoveryVerified = custom?.recoveryVerified === true && !inventoryOnly && missingEvidence.length === 0;
          verificationStatus = typeof custom?.verificationStatus === 'string' && custom.verificationStatus
            ? custom.verificationStatus
            : (inventoryOnly
                ? 'evidence_inventory_only'
                : (missingEvidence.length > 0 ? 'missing_evidence_pending_review' : 'evidence_recorded_pending_review'));
          resultSha256 = typeof custom?.resultSha256 === 'string' && /^[a-f0-9]{64}$/i.test(custom.resultSha256)
            ? custom.resultSha256.toLowerCase()
            : createHash('sha256').update(reportText, 'utf8').digest('hex');
        }

        const verdict = supervisor.submitRunVerdict({
          runId: run.run_id,
          taskId: task.task_id,
          role: 'maintenance',
          epoch: 1,
          l1State: 'completed',
          l2Status: 'ready_for_controller_acceptance',
          summary: reportText,
          artifactDigest: resultSha256
        });
        if (!verdict.ok) throw new Error(verdict.reason);
        teamDb.prepare(`UPDATE tasks SET status = 'awaiting_controller_acceptance', updated_at = ? WHERE task_id = ?`)
          .run(nowIso, task.task_id);
        teamDb.prepare(`
          INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
          VALUES (?, ?, ?, 1, 'maintenance-worker', 'maintenance_completed', ?)
        `).run(nowIso, task.task_id, run.run_id, JSON.stringify({
          obligationId: row.obligation_id,
          resultSha256,
          eventCount: detectedEvents.length,
          inventoryOnly,
          recoveryVerified,
          verificationStatus,
          missingEvidenceCount: missingEvidence.length
        }));

        // Unique report-back channel: existing gateway GET /api/controller/inbox (awaiting Controller ack)
        const deliveryKey = `mnt:${row.obligation_id}:${task.task_id}`.replace(/[^A-Za-z0-9:._-]/g, '_').slice(0, 160);
        const deliveryStatus = 'sent';
        const deliveryTransport = 'controller_inbox';
        const outboxPayload = {
          taskId: task.task_id,
          runId: run.run_id,
          obligationId: row.obligation_id,
          title: row.title,
          triggerMode,
          resultSha256,
          summary: reportText,
          findings,
          evidenceBasis,
          missingEvidence,
          inventoryOnly,
          recoveryVerified,
          verificationStatus,
          detectedEvents,
          nextRunAt,
          deliveredAt: nowIso,
          transport: deliveryTransport,
          inboxEndpoint: CONTROLLER_INBOX_ENDPOINT,
          awaitingControllerAck: true
        };
        teamDb.prepare(`
          INSERT OR IGNORE INTO delivery_outbox (delivery_key, channel, target_ref, payload_json, status, attempts, created_at, updated_at)
          VALUES (?, 'controller_acceptance', 'controller', ?, ?, 1, ?, ?)
        `).run(deliveryKey, JSON.stringify(outboxPayload), deliveryStatus, nowIso, nowIso);

        teamDb.prepare(`
          INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
          VALUES (?, ?, ?, 1, 'maintenance-worker', 'controller_report_delivered', ?)
        `).run(nowIso, task.task_id, run.run_id, JSON.stringify({
          deliveryKey,
          target: 'controller',
          status: deliveryStatus,
          transport: deliveryTransport,
          inboxEndpoint: CONTROLLER_INBOX_ENDPOINT,
          awaitingControllerAck: true,
          resultSha256
        }));

        if (triggerMode === 'event_driven') {
          const sourceKeys = detectedEvents
            .map(ev => ev.sourceKey)
            .filter(k => typeof k === 'string' && k.length > 0);
          if (sourceKeys.length > 0) {
            teamDb.prepare(`
              INSERT INTO events (ts, task_id, run_id, epoch, actor, event_type, payload_json)
              VALUES (?, ?, ?, 1, 'maintenance-worker', 'maintenance_source_consumed', ?)
            `).run(nowIso, task.task_id, run.run_id, JSON.stringify({
              obligationId: row.obligation_id,
              sourceKeys
            }));
          }
        }

        // Advance obligation schedule ONLY after task, run, verdict, outbox, and consumed source markers are written
        const upd = teamDb.prepare(`
          UPDATE obligations
          SET last_run_at = ?, next_run_at = ?
          WHERE obligation_id = ?
            AND status = 'active'
            AND (next_run_at IS NULL OR next_run_at <= ?)
        `).run(nowIso, nextRunAt, row.obligation_id, nowIso);
        if (upd.changes === 0) {
          teamDb.exec('ROLLBACK');
          continue;
        }

        teamDb.exec('COMMIT');
        txOutcome = {
          obligationId: row.obligation_id,
          title: row.title,
          triggerMode,
          taskId: task.task_id,
          runId: run.run_id,
          deliveryKey,
          deliveryStatus,
          transport: deliveryTransport,
          inboxEndpoint: CONTROLLER_INBOX_ENDPOINT,
          awaitingControllerAck: true,
          inventoryOnly,
          recoveryVerified,
          verificationStatus,
          evidenceBasisCount: evidenceBasis.length,
          missingEvidenceCount: missingEvidence.length,
          resultSha256,
          eventCount: detectedEvents.length,
          nextRunAt
        };
      } catch (err) {
        try { teamDb.exec('ROLLBACK'); } catch {}
        throw err;
      }

      if (txOutcome) {
        maintenanceJobs.push(txOutcome);
      }
    }

    return {
      ok: claimed.ok && executed.every(item => item.ok !== false),
      dryRun: false,
      seedOnly: false,
      now: nowIso,
      seeded,
      claimedCount: claimed.dispatched.length + (claimed.dispatchErrors?.length ?? 0),
      ...(claimed.dispatchErrors ? { dispatchErrors: claimed.dispatchErrors } : {}),
      ...(claimed.unprocessed ? { unprocessed: claimed.unprocessed } : {}),
      executed,
      silentChecks,
      maintenanceJobs,
      skipped
    };
  } finally {
    if (ownedLedgers) {
      ownedLedgers.close();
    }
  }
}

export async function runObligationRunnerCli(argv = process.argv.slice(2), env = process.env) {
  let dryRun = false;
  let seedOnly = false;
  let seedHistorical = false;
  let forceRoutineId = null;
  let dataDirArg = null;
  let configArg = null;
  let nowArg;

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--seed-only') {
      seedOnly = true;
    } else if (arg === '--seed-historical') {
      seedHistorical = true;
    } else if (arg === '--inbox-only') {
      continue; // This is already the default.
    } else if (arg === '--force' && i + 1 < argv.length) {
      forceRoutineId = String(argv[++i]);
    } else if (arg.startsWith('--force=')) {
      forceRoutineId = arg.slice('--force='.length);
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      dataDirArg = String(argv[++i]);
    } else if (arg.startsWith('--data-dir=')) {
      dataDirArg = arg.slice('--data-dir='.length);
    } else if (arg === '--config' && i + 1 < argv.length) {
      configArg = String(argv[++i]);
    } else if (arg.startsWith('--config=')) {
      configArg = arg.slice('--config='.length);
    } else if (arg === '--now') {
      nowArg = i + 1 < argv.length ? String(argv[++i]) : '';
    } else if (arg.startsWith('--now=')) {
      nowArg = arg.slice('--now='.length);
    }
  }

  const now = nowArg === undefined ? new Date() : new Date(nowArg);
  let res;
  if (!Number.isFinite(now.getTime()) || nowArg?.trim() === '') {
    res = { ok: false, reason: 'invalid_now' };
  } else {
    try {
      res = await runDueZeroTokenObligations({
        dataDir: resolve(dataDirArg || env?.MY_AI_TEAM_DATA_DIR || join(TEAM_ROOT, 'data')),
        configPath: resolve(configArg || env?.MY_AI_TEAM_CONFIG || join(TEAM_ROOT, 'config', 'team.json')),
        now,
        dryRun,
        seedOnly,
        seedHistorical,
        forceRoutineId
      });
      if (!res.ok) {
        const reason = ['unknown_routine', 'not_zero_token_routine'].includes(res.reason)
          ? res.reason : 'obligation_runner_failed';
        res = { ok: false, reason };
      }
    } catch {
      res = { ok: false, reason: 'obligation_runner_failed' };
    }
  }
  console.log(JSON.stringify(res, null, 2));
  return res;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await runObligationRunnerCli();
  if (!res.ok) process.exit(1);
}

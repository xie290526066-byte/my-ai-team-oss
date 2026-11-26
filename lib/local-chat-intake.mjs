import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { classifyEpisodeRisk } from './knowledge-sync.mjs';
import { normalizeSecurityText } from './private-path.mjs';
import { syncChatArchives } from './local-chat-archives.mjs';

export const PROVIDERS = ['codex', 'antigravity', 'grok', 'gemini'];
// All four writers emit lowercase SHA-256. Codex alone writes both channels.
const validReference = `id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER} AND typeof(event)='text'
  AND length(event)=64 AND length(CAST(event AS BLOB))=64 AND event NOT GLOB '*[^0-9a-f]*'
  AND ((channel='cli' AND provider IN ('codex','grok','gemini'))
    OR (channel='desktop' AND provider IN ('codex','antigravity')))`;
const createCandidates = `CREATE TABLE candidates(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, channel TEXT NOT NULL, event TEXT UNIQUE NOT NULL,
        content TEXT, created TEXT NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0);`;
const stateFile = dataDir => join(dataDir, 'local-chat-intake', 'intake.sqlite');
export const chatIntakeEnabled = dataDir => Boolean(dataDir && existsSync(stateFile(dataDir)));
export const digest = value => createHash('sha256').update(value).digest('hex');

export function initializeChatIntake(dataDir, baseline, home = homedir(), authorizedSince = baseline?.since) {
  for (const iso of [baseline?.since, authorizedSince]) {
    const ms = Date.parse(iso);
    if (typeof iso !== 'string' || !Number.isFinite(ms) || ms <= 0 || ms > Date.now() ||
        new Date(ms).toISOString() !== iso) throw new Error('Invalid authorization date');
  }
  const since = baseline.since > authorizedSince ? baseline.since : authorizedSince;
  if (!baseline.files || Array.isArray(baseline.files) ||
      typeof baseline.files !== 'object') throw new Error('Invalid authorization baseline');
  const files = Object.entries(baseline.files);
  for (const [key, meta] of files) {
    if (!/^(codex|antigravity|grok|gemini):[0-9a-f]{64}$/.test(key) ||
        !Number.isSafeInteger(meta?.size) || meta.size < 0 ||
        ![meta.birth, meta.mtime].every(n => Number.isFinite(n) && n > 0)) {
      throw new Error('Invalid file checkpoint');
    }
  }
  const dir = join(dataDir, 'local-chat-intake');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = stateFile(dataDir);
  const temp = join(dir, randomUUID() + '.sqlite');
  const db = new DatabaseSync(temp);
  try {
    db.exec(`
      CREATE TABLE enrollment(id TEXT PRIMARY KEY, since TEXT NOT NULL, home TEXT NOT NULL, data_dir TEXT NOT NULL);
      CREATE TABLE files(key TEXT PRIMARY KEY, offset INTEGER NOT NULL, birth REAL NOT NULL,
        mtime REAL NOT NULL, anchor TEXT, enrollment INTEGER NOT NULL, skipping INTEGER NOT NULL DEFAULT 0);
      ${createCandidates}
      CREATE TABLE grok_submits(session TEXT NOT NULL, event TEXT PRIMARY KEY, signature TEXT NOT NULL,
        ts INTEGER NOT NULL, matched INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE desktop_seen(event TEXT PRIMARY KEY);
      CREATE TABLE stats(provider TEXT PRIMARY KEY, rejected INTEGER NOT NULL DEFAULT 0,
        last_sync TEXT, errors INTEGER NOT NULL DEFAULT 0, last_verified_submit TEXT);
      BEGIN;
    `);
    db.prepare('INSERT INTO enrollment VALUES(?,?,?,?)').run(randomUUID(), since, resolve(home), resolve(dataDir));
    const insert = db.prepare('INSERT INTO files(key,offset,birth,mtime,enrollment) VALUES(?,?,?,?,1)');
    for (const [key, meta] of files) insert.run(key, meta.size, meta.birth, meta.mtime);
    for (const p of PROVIDERS) db.prepare('INSERT INTO stats(provider) VALUES(?)').run(p);
    db.exec('COMMIT');
    db.close();
    // Publish only a complete enrollment. A concurrent or repeated init cannot replace cursors.
    linkSync(temp, path);
  } finally {
    if (db.isOpen) db.close();
    unlinkSync(temp);
  }
}

function upgradeCandidates(db) {
  const upgraded = db.prepare("SELECT 1 FROM pragma_table_info('candidates') WHERE name='withdrawn'");
  if (upgraded.get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!upgraded.get()) db.exec(`ALTER TABLE candidates RENAME TO legacy_candidates;
      ${createCandidates}
      INSERT INTO candidates(id,provider,channel,event,content,created)
        SELECT id,provider,channel,event,content,created FROM legacy_candidates;
      DROP TABLE legacy_candidates;`);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

export function openChatIntake(dataDir, readOnly = false) {
  if (!chatIntakeEnabled(dataDir)) return null;
  const db = new DatabaseSync(stateFile(dataDir), { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!readOnly) {
      const enrolled = db.prepare('SELECT data_dir,home FROM enrollment').get();
      if (enrolled?.data_dir !== resolve(dataDir)) throw new Error('Enrollment belongs to another data directory');
      if ((process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test') || process.env.CI === 'true') &&
          resolve(enrolled.home).toLowerCase() === resolve(homedir()).toLowerCase()) throw new Error('Test isolation required');
      upgradeCandidates(db);
    }
    return db;
  } catch (err) { db.close(); throw err; }
}

export function getChatIntakeStatus(dataDir) {
  const db = openChatIntake(dataDir, true);
  if (!db) return { enabled: false };
  try {
    const { since } = db.prepare('SELECT since FROM enrollment').get();
    return { enabled: true, since, providers: db.prepare(`
      SELECT s.provider, s.last_sync, s.errors, s.rejected, s.last_verified_submit, count(c.id) AS accepted,
        count(c.content) AS pending, sum(CASE WHEN c.channel='desktop' THEN 1 ELSE 0 END) AS desktop,
        sum(CASE WHEN c.channel='cli' THEN 1 ELSE 0 END) AS cli FROM stats s LEFT JOIN candidates c ON c.provider=s.provider
      GROUP BY s.provider ORDER BY s.provider`).all() };
  } finally { db.close(); }
}

const personalDetails = [
  /儿子|爸妈|父母|家人|医院|吃药|看病|住院|房东|学校|幼儿园|\brent\b/i,
  /(?:我(?:们)?(?:家|本人)?(?:住(?:在|址)|的?地址)|家庭住址|收货地址|门牌号|联系人|联系我|手机号|电话号码|电子邮箱|身份证|护照号|社保号|出生日期|取件码|提货码|验证码|动态口令|银行卡|信用卡|借记卡|欠款|贷款|存款|汇款|转账|工资|薪水|收入|医保|病史|病情|确诊|诊断|血压|血糖|症状|过敏|服药|抑郁|隐疾|配偶|老婆|老公|父亲|母亲|孩子|伴侣)/i,
  /\b(?:my|our|i(?:'m| am| was)?)\s+(?:home|address|phone|cell|email|salary|income|bank|debt|credit|rent|mortgage|medical|health|blood|diagnos\w*|allerg\w*|taking|prescribed|suffer\w*|live|wife|husband|child|daughter|son|partner|parents?(?!\s+(?:class|node|process|thread|directory|element|component|object|type)\b))\b/i,
  /\b(?:diagnosis|diagnosed|prescription|blood pressure|diabet\w*|credit card|bank account|social security|passport|home address|shipping address|verification code|pickup code|one[- ]time (?:code|password)|otp|pin code|call me at|contact me at)\b/i,
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s().-]*){7,}\d/i,
  /(?:密码|口令|密钥|客户|顾客|转发|代述|派发任务)|\b(?:password|passcode|secret|credential|customer|client (?:said|wrote|asks)|forwarded message)\b/i
];

export function hasPrivateChatContent(text) {
  const plain = normalizeSecurityText(text);
  return personalDetails.some(pattern => pattern.test(plain)) ||
    /(?:隐私|私密|保密|仅限本机|只限本地|不留存|(?:不(?:要|准|得|许)?|别|勿).{0,4}(?:记|保存|存储|上传|上云|外传|传到|转发)|off.the.record|\bprivate\b|confidential|(?:do not|don['’]t|never) (?:save|store|share|send|upload|remember|record))/i.test(plain);
}

// Drop the entire turn. Redacting fragments would change the meaning of the owner's words.
export function eligibleText(text, teamMentions = null, maxChars = 280) {
  if (typeof text !== 'string' || !text.trim() || text.length > maxChars) return false;
  const plain = normalizeSecurityText(text);
  const mention = /^\s*@([^\s，。！？：:,;；、()（）]+)/u.exec(plain);
  if (mention && !teamMentions?.includes(mention[1].toLowerCase())) return false;
  // Remove only whole technical terms for the slash/path check. A drive,
  // directory prefix or trailing path component still contains a separator.
  const syntax = plain.slice(mention?.[0].length ?? 0)
    .replace(/(?<![\w./\\-])(?:UI\/UX|CI\/CD|A\/B)(?![\w./\\-])/gi, 'term');
  if (/^\s*[!/$>]|(?:^|\n)\s*(?:git|npm|npx|node|python3?|pwsh|powershell|cmd|bash|curl|wget|cd|ls|dir|pwd|whoami|echo|rm|cat|Get-\w+|Set-\w+|Remove-\w+)(?:\s|$)|`|&&|\|\|/im.test(syntax)) return false;
  if (hasPrivateChatContent(plain)) return false;
  if (/[\\/<>\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:AGENTS\.md|environment_context|subagent|task_notification|system.reminder|派单|上下文压缩|客户原话|客户消息)/i.test(syntax)) return false;
  if (!teamMentions && /attachment|附件/i.test(syntax)) return false;
  return classifyEpisodeRisk(text, '', null) !== 'quarantined';
}

export function captureChatEvent(db, provider, identity, timestamp, content, nowMs, sinceMs, channel = provider === 'antigravity' ? 'desktop' : 'cli') {
  if (typeof timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) return;
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time) || time < sinceMs || time > nowMs) return;
  if (!eligibleText(content)) {
    db.prepare('UPDATE stats SET rejected=rejected+1 WHERE provider=?').run(provider);
    return;
  }
  const event = digest(JSON.stringify([provider, ...identity]));
  db.prepare(`INSERT OR IGNORE INTO candidates(provider,channel,event,content,created) VALUES(?,?,?,?,?)
    ON CONFLICT(event) DO UPDATE SET content=excluded.content, withdrawn=0
    WHERE withdrawn=1 AND provider='gemini' AND provider=excluded.provider AND channel=excluded.channel AND ${validReference}`)
    .run(provider, channel, event, content, new Date(time).toISOString());
  if (provider === 'antigravity') {
    db.prepare('INSERT OR IGNORE INTO ag_roots(event,session) SELECT event,? FROM candidates WHERE event=? AND (content=? OR content=?)')
      .run(identity[0],event,content,content.trim());
  }
}

// Ordinarily the contiguous watermark is the entire cursor. A quota race can leave
// a few selected IDs inside an otherwise completed batch. Read both in one snapshot.
export function readChatCursor(knowledgeDb, key) {
  const batchKey = key + '_deferred_batch';
  const meta = new Map(knowledgeDb.prepare('SELECT key,value FROM sync_meta WHERE key IN (?,?)')
    .all(key, batchKey).map(row => [row.key, row.value]));
  const completed = /^\d+$/.test(meta.get(key)) ? Number(meta.get(key)) : 0;
  const batch = meta.has(batchKey) ? JSON.parse(meta.get(batchKey)) : { through: completed, deferred: [] };
  return { key, completed, ...batch };
}

function prepareCandidates(db, through) {
  if (!Number.isSafeInteger(through) || through < 0) throw new Error('Invalid candidate cursor');
  db.exec('BEGIN IMMEDIATE');
  try {
    // Legacy deletes can leave even the largest surviving ID below the scanned batch.
    if (through > 0) {
      db.prepare(`INSERT INTO sqlite_sequence(name,seq) SELECT 'candidates',?
        WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='candidates')`).run(through);
      db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='candidates' AND seq<?").run(through, through);
    }
    // Validate before archive migration can clear a malformed legacy row without counting it.
    const invalid = db.prepare(`UPDATE candidates SET content=NULL WHERE content IS NOT NULL
      AND provider IN (SELECT value FROM json_each(?)) AND NOT (${validReference}) RETURNING provider`)
      .all(JSON.stringify(PROVIDERS));
    const increment = db.prepare('UPDATE stats SET rejected=rejected+? WHERE provider=?');
    for (const [provider, rows] of Map.groupBy(invalid, row => row.provider)) increment.run(rows.length, provider);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

export async function collectLocalChat(db, knowledgeDb, limit, now) {
  const { id, since, home } = db.prepare('SELECT * FROM enrollment').get();
  const key = 'local_chat_intake_' + id;
  const before = readChatCursor(knowledgeDb, key);
  prepareCandidates(db, before.through);
  clearHandledChat(db, before.through, before.deferred);
  const blocked = await syncChatArchives(db, { home, since: Date.parse(since), now: now.getTime(), capture: captureChatEvent, eligible: eligibleText });
  const cursor = readChatCursor(knowledgeDb, key);
  const rows = db.prepare(`SELECT id,provider,channel,event,content FROM candidates WHERE content IS NOT NULL
    AND id>? AND (id>? OR id IN (SELECT value FROM json_each(?))) AND ${validReference} ORDER BY id LIMIT ?`)
    .all(cursor.completed, cursor.through, JSON.stringify(cursor.deferred), limit);
  const firstBlocked = rows.findIndex(row => blocked.has(row.event));
  const safe = (firstBlocked < 0 ? rows : rows.slice(0,firstBlocked)).filter(row => {
    if (eligibleText(row.content)) return true;
    db.prepare('UPDATE candidates SET content=NULL WHERE id=?').run(row.id);
    db.prepare('UPDATE stats SET rejected=rejected+1 WHERE provider=?').run(row.provider);
    return false;
  });
  return { key, deferred: cursor.deferred, rows: safe.map(row => ({ seq: -row.id, sender_kind: 'human', content: row.content,
    provider: row.provider === 'codex' ? 'codex-' + row.channel : row.provider, event: row.event })) };
}

export function clearCommittedChat(db, knowledgeDb, key) {
  const { through, deferred } = readChatCursor(knowledgeDb, key);
  clearHandledChat(db, through, deferred);
}

export function clearHandledChat(db, through, deferred = []) {
  db.prepare(`UPDATE candidates SET content=NULL, withdrawn=0 WHERE (content IS NOT NULL OR withdrawn=1) AND id<=?
    AND id NOT IN (SELECT value FROM json_each(?)) AND ${validReference}`)
    .run(through, JSON.stringify(deferred));
}

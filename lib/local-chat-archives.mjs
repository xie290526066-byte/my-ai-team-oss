import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToGateway } from 'node:timers/promises';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const ROLLOUT = /^rollout-[\dT-]+-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i;
const CHUNK = 65536;
const MAX_LINE = 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const keyFor = (provider, path) => provider + ':' + hash(resolve(path).replaceAll('\\', '/').toLowerCase());
const isMissing = err => err.code === 'ENOENT' || err.code === 'ENOTDIR';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function ordinaryPath(path) {
  try {
    return realpathSync.native(path).toLowerCase() === resolve(path).toLowerCase();
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

function* matchingFiles(dir, parts) {
  if (!ordinaryPath(dir)) return;
  const [part, ...rest] = parts;
  if (typeof part === 'string') {
    const path = join(dir, part);
    if (!rest.length) {
      if (ordinaryPath(path) && lstatSync(path).isFile()) yield path;
    } else yield* matchingFiles(path, rest);
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!part.test(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (!rest.length && entry.isFile()) yield path;
    if (rest.length && entry.isDirectory()) yield* matchingFiles(path, rest);
  }
}

function range(fd, start, length) {
  const bytes = Buffer.alloc(length);
  if (length && readSync(fd, bytes, 0, length, start) !== length) throw new Error('File changed during read');
  return bytes;
}

function anchor(fd, end) {
  const start = Math.max(0, end - 128);
  return hash(range(fd, start, end - start));
}

function parseLine(bytes) {
  try { return JSON.parse(utf8.decode(bytes)); } catch { return null; }
}

function checkpoint(db, key, offset, stat, fingerprint, skipping = false) {
  db.prepare('INSERT OR REPLACE INTO files(key,offset,birth,mtime,anchor,enrollment,skipping) VALUES(?,?,?,?,?,0,?)')
    .run(key, offset, stat.birthtimeMs, stat.mtimeMs, fingerprint, Number(skipping));
}

// Only complete lines advance the offset. Oversized tool/attachment records are skipped without buffering them.
function scanLines(fd, start, end, skipping, consume, strict = false) {
  let parts = [], length = 0, complete = start;
  for (let pos = start; pos < end;) {
    const bytes = range(fd, pos, Math.min(CHUNK, end - pos));
    let i = 0;
    while (i < bytes.length) {
      const lf = bytes.indexOf(10, i);
      const stop = lf < 0 ? bytes.length : lf;
      length += stop - i;
      if (length > MAX_LINE) {
        if (strict) throw new Error('Oversized session record');
        skipping = true; parts = [];
      }
      if (!skipping) parts.push(bytes.subarray(i, stop));
      if (lf < 0) break;
      if (!skipping) {
        const line = parseLine(Buffer.concat(parts, length));
        if (line) consume(line, complete);
        else if (strict) throw new Error('Invalid session record');
      }
      skipping = false;
      parts = [];
      length = 0;
      complete = pos + lf + 1;
      i = lf + 1;
    }
    pos += bytes.length;
  }
  return { offset: skipping ? end : complete, skipping };
}

// Baseline was captured shortly after consent. Walk backwards ONLY for a baseline
// file modified during that gap. Start forward parsing at the first authorized complete row.
function enrollmentStart(fd, end, since, timeField) {
  let earliest = end, carry = Buffer.alloc(0);
  for (let right = end; right > 0;) {
    const left = Math.max(0, right - CHUNK);
    const bytes = Buffer.concat([range(fd, left, right - left), carry]);
    let boundary = bytes.length;
    for (let i = bytes.length - 1; i >= 0; i--) {
      if (bytes[i] !== 10) continue;
      const line = parseLine(bytes.subarray(i + 1, boundary));
      boundary = i;
      if (line) {
        const t = Date.parse(line[timeField]);
        if (t < since) return earliest;
        if (t >= since) earliest = left + i + 1;
      } else if (left + i + 1 < end && earliest === end) {
        earliest = left + i + 1; // possible partial last row
      }
    }
    carry = bytes.subarray(0, Math.min(boundary, MAX_LINE));
    right = left;
    if (!left && Date.parse(parseLine(carry)?.[timeField]) >= since) earliest = 0;
  }
  return earliest;
}

function isOwnerCodexOrigin(meta) {
  return meta.source === 'cli' && meta.originator === 'codex-tui' && !meta.forked_from &&
    !meta.agent_path && !meta.parent_session_id;
}

function codexSession(fd, size, session) {
  let parts = [], length = 0;
  while (length < Math.min(MAX_LINE, size)) {
    const buf = range(fd, length, Math.min(CHUNK, size - length));
    const lf = buf.indexOf(10);
    parts.push(lf < 0 ? buf : buf.subarray(0, lf));
    length += buf.length;
    if (lf < 0) continue;
    const header = parseLine(Buffer.concat(parts));
    const meta = header?.payload;
    if (header?.type !== 'session_meta' || meta?.id !== session || meta.forked_from_id ||
        meta.parent_thread_id || meta.agent_nickname || meta.agent_role) return false;
    return isOwnerCodexOrigin(meta);
  }
  return false;
}

function codexMessage(row, session, send) {
  const p = row.payload;
  if (Object.keys(row).some(k => !['timestamp','ordinal','type','payload'].includes(k)) ||
      ('ordinal' in row && (!Number.isSafeInteger(row.ordinal) || row.ordinal < 0))) return;
  if (row.type !== 'event_msg' || !p) return;
  if (p.type === 'item_completed') {
    const item = p.item, part = item?.content?.[0];
    if (p.thread_id !== session || !UUID.test(p.turn_id) || item?.type !== 'UserMessage' ||
        !UUID.test(item.id) || !UUID.test(item.client_id) || !Array.isArray(item.content) || item.content.length !== 1 ||
        part?.type !== 'text' || typeof part.text !== 'string' || !Array.isArray(part.text_elements) || part.text_elements.length ||
        Object.keys(item).some(k => !['type','id','client_id','content'].includes(k)) ||
        Object.keys(part).some(k => !['type','text','text_elements'].includes(k)) ||
        Object.keys(p).some(k => !['type','thread_id','turn_id','item','started_at_ms','completed_at_ms'].includes(k)) ||
        !Number.isSafeInteger(p.started_at_ms) || !Number.isSafeInteger(p.completed_at_ms) ||
        p.started_at_ms < 0 || p.started_at_ms > p.completed_at_ms || p.completed_at_ms > 8640000000000000) return;
    // Older CLI builds can mirror the same text without a client ID. Use one
    // per-session exact-text identity for both forms, including across file copies.
    send([session, part.text], new Date(p.started_at_ms).toISOString(), part.text);
    return;
  }
  if (p.type !== 'user_message' || typeof p.message !== 'string') return;
  if (Object.keys(p).some(k => !['type', 'message', 'images', 'local_images', 'text_elements'].includes(k))) return;
  if (![p.images, p.local_images, p.text_elements].every(list => list === undefined || (Array.isArray(list) && !list.length))) return;
  send([session, p.message], row.timestamp, p.message);
}

function agMessage(row, session, send) {
  if (row.type !== 'USER_INPUT' || row.source !== 'USER_EXPLICIT' || !Number.isSafeInteger(row.step_index) ||
      row.step_index < 0 || typeof row.status !== 'string' || typeof row.content !== 'string') return;
  if (Object.keys(row).some(k => !['step_index', 'type', 'source', 'status', 'created_at', 'content'].includes(k))) return;
  const match = /^\s*<USER_REQUEST>([^<>]+)<\/USER_REQUEST>\s*(?:<ADDITIONAL_METADATA>[\s\S]*<\/ADDITIONAL_METADATA>)?\s*$/.exec(row.content);
  if (!match || (row.content.match(/<USER_REQUEST>/g) || []).length !== 1) return;
  if (/<(?:ATTACHMENT|USER_ATTACHMENT|FILE_CONTENT|IMAGE|USER_FILE)\b/i.test(row.content)) return;
  send([session, row.step_index], row.created_at, match[1].replace(/^\r?\n|\r?\n$/g,''));
}

function scanTranscript(db, path, provider, options) {
  const { since, now, home } = options;
  const key = keyFor(provider, path);
  const prev = db.prepare('SELECT * FROM files WHERE key=?').get(key);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) return;
  const recentEnrollment = prev?.enrollment && prev.mtime >= since;
  const legacy = provider === 'antigravity' && options.legacyAg.size;
  if (stat.mtimeMs < since || (!legacy && prev?.offset === stat.size && prev.mtime === stat.mtimeMs && !recentEnrollment)) return;
  if (!prev && stat.birthtimeMs < since) return;
  const fd = openSync(path, 'r');
  try {
    const length = stat.size;
    let start = prev?.offset ?? 0, skipping = !!prev?.skipping;
    const session = provider === 'codex' ? ROLLOUT.exec(basename(path))[1] : path.split(/[\\/]/).at(-4);
    if (start > length || (prev && Math.abs(stat.birthtimeMs - prev.birth) > 1) ||
        (prev?.anchor && anchor(fd, start) !== prev.anchor) ||
        (prev && !prev.enrollment && prev.offset === length && prev.mtime !== stat.mtimeMs)) {
      // Replacement/truncation: accept only subsequent appends to this generation.
      checkpoint(db, key, length, stat, anchor(fd, length), length > 0 && range(fd, length - 1, 1)[0] !== 10);
      return;
    }
    if (provider === 'codex' && !codexSession(fd, length, session)) return;
    if (provider === 'antigravity' && !agOwner(home, session)) return;
    if (legacy && prev && !prev.enrollment) {
      const from = enrollmentStart(fd,prev.offset,since,'created_at');
      scanLines(fd,from,prev.offset,false,row => agMessage(row,session,(identity,ts,text) => {
        const event = hash(JSON.stringify([provider,...identity]));
        const pending = options.legacyAg.get(event);
        if (pending && pending.content === text.trim() && Date.parse(pending.created) === Date.parse(ts)) {
          options.capture(db,provider,identity,ts,text,now,since);
        }
      }));
    }
    if (recentEnrollment) start = enrollmentStart(fd, start, since, provider === 'codex' ? 'timestamp' : 'created_at');
    if (prev?.enrollment && start && range(fd, start - 1, 1)[0] !== 10) skipping = true;
    const parse = provider === 'codex' ? codexMessage : agMessage;
    const send = (id, ts, body) => options.capture(db, provider, id, ts, body, now, since);
    const end = Math.min(length, start + 32 * 1024 * 1024);
    const cursor = scanLines(fd, start, end, skipping, row => {
      if (provider === 'codex') {
        const time = Date.parse(row.timestamp);
        if (!Number.isFinite(time) || time < since || time > now || row.payload?.completed_at_ms > now) return;
      }
      parse(row, session, send);
    });
    if (fstatSync(fd).size < length) throw new Error('Truncated during scan');
    checkpoint(db, key, cursor.offset, stat, anchor(fd, cursor.offset), cursor.skipping);
  } finally { closeSync(fd); }
}

// Gemini UI writes JSON.stringify(entries, null, 2). Walk whole flat objects backwards;
// textual braces/newlines in the message itself are JSON-escaped. Reject an unfinished rewrite.
function scanGemini(db, path, options, sessions, migrate) {
  const { since, now } = options;
  const key = keyFor('gemini', path), stat = lstatSync(path);
  const prev = db.prepare('SELECT * FROM files WHERE key=?').get(key);
  if (stat.nlink !== 1 || stat.mtimeMs < since || (!prev && stat.birthtimeMs < since)) return;
  if (!migrate && !prev?.enrollment && prev?.mtime === stat.mtimeMs && prev.offset === stat.size) return;
  const fd = openSync(path, 'r');
  try {
    if (!stat.size || range(fd, stat.size - 1, 1)[0] !== 93) throw new Error('Incomplete input history');
    let right = stat.size - 1, carry = Buffer.alloc(0);
    const marker = Buffer.from('\n  {');
    let newest = null, finished = false;
    while (right > 0 && !finished) {
      const left = Math.max(0, right - CHUNK);
      const buf = Buffer.concat([range(fd, left, right - left), carry]);
      let boundary = buf.length;
      while (boundary >= marker.length) {
        const i = buf.lastIndexOf(marker, boundary - marker.length);
        if (i < 0) break;
        // logs.json rewrites its closing newline and bracket on append.
        if (prev?.enrollment && prev.mtime < since && left + i < prev.offset - 2) {
          finished = true;
          break;
        }
        const row = JSON.parse(utf8.decode(buf.subarray(i + 1, boundary)).trim().replace(/,$/, ''));
        if (typeof row.timestamp !== 'string') throw new Error('Unknown history format');
        const identity = [row.sessionId, row.messageId, row.timestamp];
        const fingerprint = hash(JSON.stringify(identity));
        newest ??= fingerprint;
        if (!migrate && fingerprint === prev?.anchor) { finished = true; break; }
        const time = Date.parse(row.timestamp);
        if (time < since) { finished = true; break; }
        if (UUID.test(row.sessionId) && Number.isSafeInteger(row.messageId) && row.messageId >= 0 &&
            row.type === 'user' && typeof row.message === 'string' && !/^\s*[!/@]/.test(row.message) &&
            Object.keys(row).every(k => ['sessionId', 'messageId', 'type', 'message', 'timestamp'].includes(k))) {
          const project = keyFor('gemini', dirname(path));
          if (Number.isFinite(time) && time <= now && options.eligible(row.message)) {
            const event = hash(JSON.stringify(['gemini', ...identity]));
            const needsChat = sessions.has(project + ':' + row.sessionId.slice(0,8));
            db.prepare(`INSERT INTO gemini_receipts VALUES(?,?,?,?,?,?,?) ON CONFLICT(event)
              DO UPDATE SET required=1, project=excluded.project
              WHERE gemini_receipts.required=0 AND excluded.required=1 AND gemini_receipts.signature=excluded.signature`)
              .run(event, project, row.sessionId, row.messageId, row.timestamp, hash(row.message), Number(needsChat));
            if (!needsChat && !db.prepare('SELECT required FROM gemini_receipts WHERE event=?').get(event).required) {
              options.capture(db,'gemini',identity,row.timestamp,row.message,now,since);
            }
          } else options.capture(db,'gemini',identity,row.timestamp,row.message,now,since);
        }
        boundary = i;
      }
      if (boundary > 16 * MAX_LINE) throw new Error('Unsupported input history size');
      carry = buf.subarray(0, boundary);
      right = left;
    }
    if (!finished && carry.toString().trim() !== '[') throw new Error('Unsupported input history format');
    if (fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error('Input history changed');
    checkpoint(db, key, stat.size, stat, newest);
  } finally { closeSync(fd); }
}

const geminiFile = /^session-\d{4}-\d\d-\d\dT\d\d-\d\d-(?:\d+-)?([a-f0-9]{8})\.jsonl$/i;

function geminiUserText(message) {
  if (message.type !== 'user' || !UUID.test(message.id) ||
      Object.keys(message).some(k => !['id','type','timestamp','content','displayContent'].includes(k))) return null;
  const parts = message.displayContent ?? message.content;
  if (!Array.isArray(parts) || parts.length !== 1 || typeof parts[0]?.text !== 'string' ||
      Object.keys(parts[0]).length !== 1) return null;
  return parts[0].text;
}

// Gemini's headless and synthetic turns use the same user record as the TUI.
// Keep only matches to a timestamped UI submission. Patches/replacements can
// withdraw a match but cannot establish human authorship of generated text.
function geminiSession(db, path, options, receipts) {
  const stat = lstatSync(path);
  const key = keyFor('gemini',path);
  const prev = db.prepare('SELECT * FROM files WHERE key=?').get(key);
  if (stat.nlink !== 1 || (!prev && stat.birthtimeMs < options.since)) return new Map();
  const fd = openSync(path,'r');
  try {
    const headerBytes = range(fd, 0, Math.min(stat.size, CHUNK));
    const lf = headerBytes.indexOf(10);
    if (lf < 0) throw new Error('Incomplete session metadata');
    const header = parseLine(headerBytes.subarray(0, lf));
    if (!header || !UUID.test(header.sessionId)) throw new Error('Invalid session metadata');
    if (header.sessionId !== receipts[0].session) return null;
    if (header.kind !== 'main' ||
        !/^[a-f0-9]{64}$/.test(header.projectHash) || !Number.isFinite(Date.parse(header.startTime)) ||
        Object.keys(header).some(k => !['sessionId','kind','projectHash','startTime','lastUpdated','summary'].includes(k))) return new Map();
    const byDigest = Map.groupBy(receipts, r => r.signature);
    const usedReceipts = new Set();
    const messages = new Map();
    const last = db.prepare('SELECT * FROM gemini_sessions WHERE key=?').get(key);
    const headerEnd = lf + 1;
    let start = last?.floor ?? headerEnd;
    if (!last && prev?.enrollment && prev.offset <= stat.size) {
      const floor = prev.mtime < options.since ? prev.offset : enrollmentStart(fd, prev.offset, options.since, 'timestamp');
      start = Math.max(headerEnd, floor);
    }
    const prior = last ?? prev;
    if (start > stat.size || (!last && prev?.offset > stat.size) || (prior && Math.abs(prior.birth - stat.birthtimeMs) > 1) ||
        (last && (last.extent > stat.size || anchor(fd, last.extent) !== last.anchor ||
          (last.extent === stat.size && last.mtime !== stat.mtimeMs)))) {
      start = stat.size;
    }
    let valid = true;
    const splitLine = start > headerEnd && range(fd, start - 1, 1)[0] !== 10;
    const cursor = scanLines(fd, start, stat.size, splitLine, row => {
      if (typeof row.$rewindTo === 'string') {
        let remove = !messages.has(row.$rewindTo);
        for (const id of messages.keys()) {
          if (id === row.$rewindTo) remove = true;
          if (remove) messages.delete(id);
        }
      } else if (row.$patch) {
        const patch = row.$patch;
        for (const p of [patch, ...(patch.updates ?? [])]) {
          if (Object.hasOwn(p, 'content') && messages.has(p.id)) messages.set(p.id, null);
        }
        for (const id of patch.removeIds ?? []) messages.delete(id);
        for (const id of patch.orderIds ?? []) {
          if (!messages.has(id)) continue;
          const value = messages.get(id);
          messages.delete(id);
          messages.set(id, value);
        }
      } else if (row.$set) {
        if (row.$set.messages) messages.clear();
        if (Object.keys(row.$set).some(k => !['lastUpdated','sessionId','kind','summary','memoryScratchpad','messages'].includes(k)) ||
            ('kind' in row.$set && row.$set.kind !== 'main') ||
            ('sessionId' in row.$set && row.$set.sessionId !== header.sessionId)) valid = false;
      } else if (typeof row.id === 'string') {
        const text = geminiUserText(row);
        const ts = Date.parse(row.timestamp);
        const previous = messages.get(row.id);
        if (previous && previous.text === text && previous.ts === ts) return;
        const proof = text && ts >= options.since && ts <= options.now &&
          byDigest.get(hash(text))?.find(r => ts >= Date.parse(r.ts) && !usedReceipts.has(r.event));
        if (proof) usedReceipts.add(proof.event);
        messages.set(row.id, proof ? { event: proof.event, text, ts } : null);
      } else valid = false;
    }, true);
    if (cursor.offset !== stat.size || stat.mtimeMs !== fstatSync(fd).mtimeMs) throw new Error('Unstable session file');
    db.prepare('INSERT OR REPLACE INTO gemini_sessions(key,floor,extent,birth,mtime,anchor) VALUES(?,?,?,?,?,?)')
      .run(key, start, stat.size, stat.birthtimeMs, stat.mtimeMs, anchor(fd, stat.size));
    const matches = new Map();
    if (valid) {
      for (const m of messages.values()) if (m) matches.set(m.event, m.text);
    }
    return matches;
  } finally { closeSync(fd); }
}

async function syncGemini(db, options) {
  let errors = 0;
  const blocked = new Set();
  db.exec('CREATE TABLE IF NOT EXISTS gemini_receipts(event TEXT PRIMARY KEY,project TEXT,session TEXT,message_id INTEGER,ts TEXT,signature TEXT,required INTEGER)');
  db.exec('CREATE TABLE IF NOT EXISTS gemini_sessions(key TEXT PRIMARY KEY,floor INTEGER,extent INTEGER,birth REAL,mtime REAL,anchor TEXT)');
  const missingProof = "SELECT event FROM candidates WHERE provider='gemini' AND content IS NOT NULL AND event NOT IN (SELECT event FROM gemini_receipts)";
  const migrate = !!db.prepare(missingProof + ' LIMIT 1').get();
  const projects = layouts.gemini.slice(0, -1);
  const sessions = Map.groupBy(matchingFiles(options.home, [...projects, 'chats', geminiFile]), path =>
    keyFor('gemini', dirname(dirname(path))) + ':' + geminiFile.exec(basename(path))[1]);
  for (const path of matchingFiles(options.home, layouts.gemini)) {
    await yieldToGateway();
    db.exec('BEGIN IMMEDIATE');
    try { scanGemini(db,path,options,sessions,migrate); db.exec('COMMIT'); }
    catch { db.exec('ROLLBACK'); errors++; }
  }
  const pending = db.prepare(`SELECT r.* FROM gemini_receipts r LEFT JOIN candidates c ON c.event=r.event
    WHERE c.id IS NULL OR c.content IS NOT NULL OR c.withdrawn=1 ORDER BY r.ts,r.message_id`).all();
  for (const receipts of Map.groupBy(pending, r => r.project + ':' + r.session).values()) {
    const first = receipts[0];
    const paths = sessions.get(first.project + ':' + first.session.slice(0, 8)) ?? [];
    if (!paths.length && !receipts.some(r => r.required)) continue;
    await yieldToGateway();
    db.exec('BEGIN IMMEDIATE');
    try {
      let matches;
      for (const path of paths) {
        const current = geminiSession(db, path, options, receipts);
        if (current === null) continue;
        if (matches) throw new Error('Ambiguous session history');
        matches = current;
      }
      db.prepare('UPDATE gemini_receipts SET required=1 WHERE project=? AND session=?').run(first.project, first.session);
      for (const r of receipts) {
        if (matches?.has(r.event)) {
          options.capture(db, 'gemini', [r.session, r.message_id, r.ts], r.ts, matches.get(r.event), options.now, options.since);
        } else db.prepare("UPDATE candidates SET content=NULL, withdrawn=1 WHERE event=? AND provider='gemini' AND content IS NOT NULL").run(r.event);
      }
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      errors++;
      for (const r of receipts) blocked.add(r.event);
    }
  }
  for (const {event} of db.prepare(missingProof).all()) {
    if (errors) blocked.add(event);
    else db.prepare('UPDATE candidates SET content=NULL WHERE event=?').run(event);
  }
  return {errors,blocked};
}

// An interactive PID at submit time and a matching shell-free recall entry are both
// required. A headless/client session can produce the same files but has no TUI receipt.
function scanGrok(db, path, options) {
  const pending = db.prepare('SELECT session,signature,ts,event FROM grok_submits WHERE matched=0 ORDER BY ts').all();
  if (!pending.length) return;
  const stat = lstatSync(path);
  const earliest = Math.max(options.since, pending[0].ts - 120000);
  if (stat.nlink !== 1 || stat.mtimeMs < earliest) return;
  const fd = openSync(path, 'r');
  try {
    const start = enrollmentStart(fd, stat.size, earliest, 'timestamp');
    scanLines(fd, start, stat.size, false, row => {
      if (row.is_bash !== false || typeof row.prompt !== 'string' || !UUID.test(row.session_id) ||
          Object.keys(row).some(k => !['is_bash','prompt','session_id','timestamp'].includes(k))) return;
      const ts = Date.parse(row.timestamp);
      if (!Number.isFinite(ts) || ts < options.since || ts > options.now) return;
      const signature = hash(row.prompt);
      const index = pending.findIndex(p => p.session === row.session_id && p.signature === signature &&
        Math.abs(ts - p.ts) <= 120000);
      if (index < 0) return;
      const [proof] = pending.splice(index, 1);
      options.capture(db, 'grok', [row.session_id, row.timestamp, signature], row.timestamp, row.prompt, options.now, options.since);
      db.prepare('UPDATE grok_submits SET matched=1 WHERE event=?').run(proof.event);
    });
  } finally { closeSync(fd); }
}

function sqliteSource(path) {
  if (!ordinaryPath(path) || !lstatSync(path).isFile() || lstatSync(path).nlink !== 1) return null;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      if (lstatSync(path + suffix).isSymbolicLink() || !ordinaryPath(path + suffix)) return null;
    } catch (err) { if (!isMissing(err)) throw err; }
  }
  return new DatabaseSync(path, { readOnly: true });
}

// Installed CortexTrajectoryMetadata protobuf. Walk field tags and lengths only.
// Mainline metadata names its own root (6). Parent (5), subagent spec (8),
// script (4), nesting depth (17) and unrecognized fields fail closed.
function agRootMetadata(bytes, session) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_LINE) return false;
  let offset = 0, root = false;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 35 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    return NaN;
  }
  while (offset < bytes.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag % 8;
    if (field === 25 && wire === 0) {
      if (varint() !== 1) return false; // INTERACTION_MODE_INTERACTIVE
      continue;
    }
    if (field === 15 && wire === 0) {
      if (!Number.isFinite(varint())) return false;
      continue;
    }
    if (wire !== 2 || ![1,2,3,6,7,15,18,19].includes(field)) return false;
    const length = varint(), end = offset + length;
    if (!Number.isFinite(end) || end > bytes.length) return false;
    if (field === 6) {
      if (root || !Buffer.from(bytes.subarray(offset,end)).equals(Buffer.from(session))) return false;
      root = true;
    }
    offset = end;
  }
  return root;
}

function agOwner(home, session) {
  const path = join(home, '.gemini', 'antigravity', 'conversations', session + '.db');
  const db = sqliteSource(path);
  if (!db) throw new Error('Antigravity ownership metadata unavailable');
  try {
    const row = db.prepare(`SELECT count(*) AS total,
      count(CASE WHEN trajectory_type=4 AND source=1 AND (trajectory_id=? OR cascade_id=?) THEN 1 END) AS owned,
      NOT EXISTS(SELECT 1 FROM parent_references) AS root FROM trajectory_meta`).get(session, session);
    if (row.total !== 1 || row.owned !== 1 || row.root !== 1) return false;
    const meta = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 2').all();
    return meta.length === 1 && agRootMetadata(meta[0].data, session);
  } finally { db.close(); }
}

function checkPendingAg(db, home, errors, blocked) {
  const pending = db.prepare("SELECT c.event,r.session FROM candidates c LEFT JOIN ag_roots r ON r.event=c.event WHERE c.provider='antigravity' AND c.content IS NOT NULL").all();
  for (const [session, rows] of Map.groupBy(pending, row => row.session)) {
    try {
      if (session && agOwner(home, session)) continue;
      for (const row of rows) {
        if (!session && errors) blocked.add(row.event);
        else db.prepare('UPDATE candidates SET content=NULL WHERE event=?').run(row.event);
      }
    } catch {
      errors++;
      for (const row of rows) blocked.add(row.event);
    }
  }
  return errors;
}

// The desktop can keep writing its SQLite projection after its rollout has stopped.
// Page the post-consent user-only index. A seen-item ledger also handles late inserts
// with an older/equal timestamp; only unseen, positively owned rows are read for text.
function scanCodexDesktop(db, options) {
  const base = join(options.home, '.codex');
  const history = sqliteSource(join(base, 'thread_history_1.sqlite'));
  if (!history) return;
  let state;
  try {
    state = sqliteSource(join(base, 'state_5.sqlite'));
    if (!state) throw new Error('Desktop metadata unavailable');
    history.exec('BEGIN');
    state.exec('BEGIN');
    const page = history.prepare("SELECT created_at_ms,thread_id,turn_id,item_id,rollout_ordinal FROM thread_items " +
      "WHERE item_type='userMessage' AND created_at_ms>=? AND created_at_ms<=? " +
      "AND (created_at_ms,thread_id,turn_id,item_id)>(?,?,?,?) ORDER BY created_at_ms,thread_id,turn_id,item_id LIMIT 256");
    const owner = state.prepare('SELECT source,originator,thread_source,agent_path,agent_nickname,agent_role FROM threads WHERE id=?');
    const prior = history.prepare("SELECT 1 FROM thread_items WHERE thread_id=? AND item_type='userMessage' AND turn_id<>? " +
      "AND (created_at_ms<? OR (created_at_ms=? AND rollout_ordinal<?)) LIMIT 1");
    const body = history.prepare("SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_id=? AND item_type='userMessage' AND created_at_ms=?");
    const seen = db.prepare('SELECT 1 FROM desktop_seen WHERE event=?');
    const mark = db.prepare('INSERT INTO desktop_seen(event) VALUES(?)');
    let after = [options.since - 1, '', '', ''];
    while (true) {
      const rows = page.all(options.since, options.now, ...after);
      for (const r of rows) {
        after = [r.created_at_ms, r.thread_id, r.turn_id, r.item_id];
        const event = hash(JSON.stringify([r.thread_id, r.turn_id, r.item_id]));
        if (seen.get(event)) continue;
        const t = owner.get(r.thread_id);
        if (!t || t.source !== 'vscode' || t.originator !== 'Codex Desktop' ||
            [t.agent_path, t.agent_nickname, t.agent_role].some(v => v !== null)) continue;
        if (t.thread_source === 'agent_created_thread') {
          if (!prior.get(r.thread_id, r.turn_id, r.created_at_ms, r.created_at_ms, r.rollout_ordinal)) continue;
        } else if (t.thread_source !== null && t.thread_source !== 'user') continue;
        const item = JSON.parse(body.get(r.thread_id, r.turn_id, r.item_id, r.created_at_ms).item_json);
        const part = item?.content?.[0];
        if (item.type === 'userMessage' && item.id === r.item_id && typeof item.clientId === 'string' && item.clientId &&
            Array.isArray(item.content) && item.content.length === 1 && part?.type === 'text' &&
            Array.isArray(part.text_elements) && !part.text_elements.length &&
            Object.keys(part).every(k => ['type','text','text_elements'].includes(k)) &&
            Object.keys(item).every(k => ['type','id','clientId','content'].includes(k))) {
          options.capture(db, 'codex', ['desktop', r.thread_id, item.clientId], new Date(r.created_at_ms).toISOString(),
            part.text, options.now, options.since, 'desktop');
        }
        mark.run(event);
      }
      if (rows.length < 256) break;
    }
  } finally { state?.close(); history.close(); }
}

const layouts = {
  grok: ['.grok', 'sessions', /^[^./\\][^/\\]*$/, 'prompt_history.jsonl'],
  codex: ['.codex', 'sessions', /^\d{4}$/, /^\d{2}$/, /^\d{2}$/, ROLLOUT],
  antigravity: ['.gemini', 'antigravity', 'brain', UUID, '.system_generated', 'logs', 'transcript_full.jsonl'],
  gemini: ['.gemini', 'tmp', /^[^./\\][^/\\]*$/, 'logs.json']
};

export async function syncChatArchives(db, options) {
  const blocked = new Set();
  db.exec('CREATE TABLE IF NOT EXISTS ag_roots(event TEXT PRIMARY KEY,session TEXT NOT NULL)');
  const legacyAg = new Map(db.prepare("SELECT event,content,created FROM candidates WHERE provider='antigravity' AND content IS NOT NULL AND event NOT IN (SELECT event FROM ag_roots)").all().map(r => [r.event,r]));
  for (const [provider, layout] of Object.entries(layouts)) {
    let errors = 0;
    if (provider === 'codex') {
      db.exec('BEGIN IMMEDIATE');
      try { scanCodexDesktop(db, options); db.exec('COMMIT'); }
      catch { db.exec('ROLLBACK'); errors++; }
    }
    try {
      if (provider === 'gemini') {
        const result = await syncGemini(db, options);
        errors = result.errors;
        for (const event of result.blocked) blocked.add(event);
      } else if (provider !== 'grok' || db.prepare('SELECT 1 FROM grok_submits WHERE matched=0 LIMIT 1').get()) {
        for (const path of matchingFiles(options.home, layout)) {
          await yieldToGateway();
          db.exec('BEGIN IMMEDIATE');
          try {
            if (provider === 'grok') scanGrok(db, path, options);
            else scanTranscript(db, path, provider, { ...options, legacyAg });
            db.exec('COMMIT');
          } catch {
            db.exec('ROLLBACK');
            errors++;
          }
        }
      }
    } catch {
      errors++;
      if (provider === 'gemini') {
        for (const r of db.prepare("SELECT event FROM candidates WHERE provider='gemini' AND content IS NOT NULL").all()) blocked.add(r.event);
      }
    }
    if (provider === 'antigravity') errors = checkPendingAg(db,options.home,errors,blocked);
    db.prepare('UPDATE stats SET last_sync=?, errors=? WHERE provider=?')
      .run(new Date(options.now).toISOString(), errors, provider);
  }
  return blocked;
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the local mail functions without initializing the orchestrator or its backends.
const source = readFileSync(new URL('../lib/orchestrator.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const mailCode = ['isGuestSandboxRoom', 'getRoomRow', 'recordInboundMailCard'].map(name => {
  const start = source.indexOf(`  function ${name}(`);
  const end = source.indexOf('\n  }\n', start);
  assert.ok(start >= 0 && end > start, `missing local function ${name}`);
  return source.slice(start, end + '\n  }'.length);
}).join('\n') + '\nrecordInboundMailCard';

function fixture(t, defaultRoomId = '') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE rooms (room_id TEXT PRIMARY KEY, room_kind TEXT, is_guest INTEGER);
    CREATE TABLE messages (seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE, room_id TEXT,
      sender_badge TEXT, content TEXT, meta_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE delivery_outbox (delivery_key TEXT PRIMARY KEY, channel TEXT, target_ref TEXT,
      payload_json TEXT, status TEXT, attempts INTEGER, created_at TEXT, updated_at TEXT);
  `);
  const events = [];
  const record = runInNewContext(mailCode, {
    teamDb: db, teamConfig: { inboundMail: { defaultRoomId } }, createHash, Buffer,
    sanitizeRemoteSummary: (text, limit) => text.slice(0, limit),
    formatStructuredMailBody: text => text,
    formatSavedMessage: row => ({ ...row, meta: JSON.parse(row.meta_json) }),
    appendMessage: (db, m) => db.prepare(`
      INSERT INTO messages (event_id, room_id, sender_badge, content, meta_json)
      VALUES (?, ?, ?, ?, ?) RETURNING *
    `).get(m.eventId, m.roomId, m.senderBadge, m.content, JSON.stringify(m.meta)),
    emit: event => events.push(event)
  });
  const room = (id, kind = 'owner', guest = 0) => db.prepare('INSERT INTO rooms VALUES (?, ?, ?)').run(id, kind, guest);
  const state = () => ({
    messages: db.prepare('SELECT * FROM messages ORDER BY seq').all(),
    outbox: db.prepare('SELECT * FROM delivery_outbox ORDER BY delivery_key').all(),
    events: [...events]
  });
  return { db, room, record, state };
}

test('both digest aliases are checked before insert, deduplication or upgrade', t => {
  const { room, record, state } = fixture(t);
  room('main');
  const payload = { deliveryKey: 'declaration', body: 'fixture summary' };
  const marker = 'fixture-not-a-digest';
  const original = 'fixture original';
  const digest = createHash('sha256').update(original).digest('hex');
  const reject = extra => {
    const before = state();
    assert.throws(() => record({ ...payload, ...extra }), {
      status: 400, message: 'originalSha256 / original_sha256 必须为 64 位十六进制 SHA-256'
    });
    assert.deepEqual(state(), before);
  };
  reject({ originalSha256: marker, original_sha256: digest });
  reject({ originalSha256: digest.slice(1) });
  reject({ original_sha256: 'g'.repeat(64) });
  reject({ original_sha256: `${digest} ` });

  const first = record({ ...payload, original_sha256: digest.toUpperCase() });
  assert.equal(first.message.meta.originalVerificationStatus, 'pending_original');
  assert.equal(first.message.meta.declaredOriginalSha256, digest);
  reject({ originalSha256: digest, original_sha256: marker });
  reject({ originalText: original, original_sha256: marker });
  const repeat = record({ ...payload, originalSha256: digest });
  assert.equal(repeat.deduplicated, true);
  assert.equal(repeat.message.seq, first.message.seq);
});

test('legacy duplicate projection filters digest fields without rewriting the evidence', t => {
  const { db, room, record, state } = fixture(t);
  room('main');
  const marker = 'fixture-not-a-digest';
  const subject = 'fixture-subject';
  const payload = { deliveryKey: 'legacy-digest', subject, body: 'fixture original' };
  const first = record({ ...payload, originalIsBody: true, originalSha256: '0'.repeat(64) });
  const digest = createHash('sha256').update(payload.body).digest('hex');
  const legacy = {
    ...first.message.meta, originalSha256: marker, declaredOriginalSha256: marker,
    originalConflict: true,
    priorEvidence: { originalSha256: marker, computedOriginalSha256: digest },
    conflictEvidence: [{ kind: 'summary_declaration_mismatch', incomingComputedSha256: digest, incomingSuppliedSha256: marker }]
  };
  db.prepare('UPDATE messages SET meta_json = ? WHERE seq = ?').run(JSON.stringify(legacy), first.message.seq);
  const before = state();
  const repeat = record(payload);
  assert.equal(repeat.deduplicated, true);
  const meta = repeat.message.meta;
  assert.equal(meta.originalSha256, undefined);
  assert.equal(meta.declaredOriginalSha256, undefined);
  assert.equal(meta.computedOriginalSha256, digest);
  assert.equal(meta.priorEvidence.originalSha256, undefined);
  assert.equal(meta.priorEvidence.computedOriginalSha256, digest);
  assert.equal(meta.conflictEvidence[0].incomingSuppliedSha256, undefined);
  assert.equal(meta.conflictEvidence[0].incomingComputedSha256, digest);
  assert.equal(meta.originalVerificationStatus, 'hash_mismatch');
  assert.equal(meta.suppliedSha256Mismatch, true);
  assert.equal(meta.mailSubject, subject);
  assert.equal(repeat.message.meta_json, JSON.stringify(meta));
  assert.ok(!repeat.message.meta_json.includes(marker));
  assert.deepEqual(state(), before);
});

test('new deliveries prefer explicit, configured, main, then first ordinary room', t => {
  const { db, room, record } = fixture(t, 'configured');
  room('sandbox', 'guest_sandbox');
  room('custom');
  room('main');
  room('configured');
  const check = (deliveryKey, roomId, expected) => {
    const result = record({ deliveryKey, body: 'summary', roomId });
    assert.equal(result.ok, true);
    assert.equal(result.roomId, expected);
    assert.equal(result.message.room_id, expected);
    assert.equal(db.prepare('SELECT target_ref FROM delivery_outbox WHERE delivery_key = ?').get(deliveryKey).target_ref, expected);
  };
  check('explicit', 'custom', 'custom');
  check('default', 'unknown', 'configured');
  db.exec("UPDATE rooms SET is_guest = 1 WHERE room_id = 'configured'");
  check('main', undefined, 'main');
  db.exec("UPDATE rooms SET room_kind = 'guest_sandbox' WHERE room_id = 'main'");
  check('fallback', undefined, 'custom');
});

test('empty or guest-only room sets and explicitly requested guests leave no delivery', t => {
  const { room, record, state } = fixture(t, 'sandbox');
  const send = roomId => record({ roomId, deliveryKey: 'blocked', body: 'summary' });
  const before = state();
  assert.throws(() => send(), { status: 409 });
  room('sandbox', 'guest_sandbox');
  room('legacy', 'owner', 1);
  assert.throws(() => send(), { status: 409 });
  room('main');
  for (const id of ['sandbox', 'legacy']) assert.throws(() => send(id), { status: 403 });
  assert.deepEqual(state(), before);
});

test('repeats keep the original room and cannot return or upgrade an ineligible stored card', t => {
  const { db, room, record, state } = fixture(t);
  room('old');
  room('other');
  room('sandbox', 'guest_sandbox');
  const payload = { deliveryKey: 'repeat', body: 'summary' };
  const first = record({ ...payload, roomId: 'old' });
  const before = state();
  const repeat = extra => record({ ...payload, roomId: 'other', ...extra });
  const duplicate = repeat();
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.updated, false);
  assert.equal(duplicate.roomId, 'old');
  assert.equal(duplicate.message.seq, first.message.seq);
  assert.throws(() => repeat({ roomId: 'sandbox' }), { status: 403 });
  assert.deepEqual(state(), before);

  db.exec("UPDATE rooms SET is_guest = 1 WHERE room_id = 'old'");
  assert.throws(() => repeat(), { status: 403 });
  assert.throws(() => repeat({ originalText: 'original' }), { status: 403 });
  assert.deepEqual(state(), before);

  db.exec("DELETE FROM rooms WHERE room_id = 'old'");
  assert.throws(() => repeat({ originalText: 'original' }), { status: 409 });
  assert.deepEqual(state(), before);
});

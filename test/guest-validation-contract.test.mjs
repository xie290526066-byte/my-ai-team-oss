import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { verifyGuestLinkPasscodeAtomic } from '../lib/db.mjs';

test('guest passcode validation accepts only synchronous boolean true', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE guest_links (
      link_id TEXT PRIMARY KEY, room_id TEXT, token_hash TEXT, status TEXT, expires_at TEXT,
      passcode_salt TEXT, passcode_hash TEXT, failed_attempts INTEGER, max_failed_attempts INTEGER,
      burned_at TEXT, last_used_at TEXT, daily_turn_limit INTEGER
    );
    CREATE TABLE guest_sessions (
      session_id TEXT PRIMARY KEY, link_id TEXT, room_id TEXT, session_token_hash TEXT,
      status TEXT, expires_at TEXT, created_at TEXT, last_seen_at TEXT
    );
    INSERT INTO guest_links (link_id, room_id, token_hash, status, expires_at, failed_attempts, max_failed_attempts)
    VALUES ('link', 'room', 'fixture-link-hash', 'active', '2030-01-02T00:00:00.000Z', 0, 5);
  `);
  const verify = verifyFn => verifyGuestLinkPasscodeAtomic(db, {
    tokenHash: 'fixture-link-hash', sessionTokenHash: 'fixture-session-hash',
    nowIso: '2030-01-01T00:00:00.000Z', verifyFn
  });
  const sessions = db.prepare('SELECT COUNT(*) AS n FROM guest_sessions');

  for (const [i, verifyFn] of [() => false, () => 1, async () => true].entries()) {
    const result = verify(verifyFn);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_passcode');
    assert.equal(result.statusCode, 401);
    assert.equal(result.remainingAttempts, 4 - i);
    assert.equal(sessions.get().n, 0);
  }

  assert.equal(verify(() => true).ok, true);
  assert.equal(sessions.get().n, 1);
  assert.equal(db.prepare('SELECT failed_attempts FROM guest_links').get().failed_attempts, 0);
});

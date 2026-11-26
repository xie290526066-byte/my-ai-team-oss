import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPendingAction, resolvePendingActionAtomic } from '../lib/db.mjs';
import { runAutoMemoryConsolidation } from '../lib/auto-memory.mjs';

import { decideConsolidationCandidate } from '../lib/knowledge-sync.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function ledgers(t, shared = false) {
  const dir = shared ? mkdtempSync(join(tmpdir(), 'memory-disposition-')) : null;
  const knowledgePath = dir ? join(dir, 'knowledge.sqlite') : ':memory:';
  const teamDb = new DatabaseSync(':memory:');
  const knowledgeDb = new DatabaseSync(knowledgePath);
  t.after(() => {
    knowledgeDb.close();
    teamDb.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  teamDb.exec(`
    CREATE TABLE pending_actions (action_id TEXT PRIMARY KEY, action_kind TEXT, room_id TEXT,
      role_id TEXT, candidate_id TEXT, expected_epoch INTEGER, payload_json TEXT, status TEXT,
      expires_at TEXT, resolved_at TEXT, resolved_by TEXT, created_at TEXT);
    CREATE TABLE rooms (room_id TEXT PRIMARY KEY, title TEXT, short_title TEXT, project_key TEXT,
      is_guest INTEGER, room_kind TEXT);
  `);
  knowledgeDb.exec(`
    CREATE TABLE episodes (episode_id TEXT PRIMARY KEY, room_id TEXT, project_key TEXT, author TEXT,
      summary TEXT, raw_text TEXT, status TEXT, created_at TEXT);
    CREATE TABLE consolidation_queue (episode_id TEXT, status TEXT);
    CREATE TABLE claims (claim_id TEXT PRIMARY KEY, namespace TEXT, claim_key TEXT, claim_type TEXT,
      text TEXT, tokenized TEXT, status TEXT, grounding_mode TEXT, source_path TEXT,
      valid_from TEXT, valid_to TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  return { teamDb, knowledgeDb, knowledgePath };
}

const target = { actionKind: 'promote_claim', roomId: 'room', candidateId: 'ep' };

function restoreEpisode(db) {
  db.exec(`INSERT INTO episodes VALUES ('ep', 'room', 'project', 'owner', 'A decision', 'A decision', 'pending_confirm', '2025-01-01');
    INSERT INTO consolidation_queue VALUES ('ep', 'pending');`);
}

for (const decision of ['approve', 'deny']) {
  for (const missing of ['ledger', 'episode']) {
    test(`${decision} can be retried on the same card after restoring the ${missing}`, t => {
      const { teamDb, knowledgeDb } = ledgers(t);
      const card = createPendingAction(teamDb, target);
      const input = { actionId: card.action_id, decision };
      if (missing === 'ledger') restoreEpisode(knowledgeDb);
      const failure = resolvePendingActionAtomic(teamDb, missing === 'ledger' ? null : knowledgeDb, input);
      assert.equal(failure.ok, false);
      assert.equal(failure.retryable, true);
      assert.deepEqual(teamDb.prepare('SELECT * FROM pending_actions').get(), card);
      assert.equal(knowledgeDb.prepare('SELECT count(*) AS n FROM claims').get().n, 0);

      if (missing === 'episode') restoreEpisode(knowledgeDb);
      const result = resolvePendingActionAtomic(teamDb, knowledgeDb, input);
      const approve = decision === 'approve';
      const status = approve ? 'promoted' : 'rejected';
      assert.equal(result.ok, true);
      assert.equal(result.branch, 'B');
      assert.equal(result.action.status, approve ? 'approved' : 'denied');
      assert.equal(knowledgeDb.prepare('SELECT status FROM episodes').get().status, status);
      assert.equal(knowledgeDb.prepare('SELECT status FROM consolidation_queue').get().status, status);
      assert.equal(knowledgeDb.prepare('SELECT count(*) AS n FROM claims').get().n, approve ? 1 : 0);
      if (approve) assert.equal(result.promotedClaim.text, 'A decision');
      else assert.equal(result.promotedClaim, null);

      const second = createPendingAction(teamDb, target);
      const terminal = resolvePendingActionAtomic(teamDb, knowledgeDb, {
        actionId: second.action_id, decision: approve ? 'deny' : 'approve'
      });
      assert.deepEqual(terminal, { ok: false, reason: 'episode_already_terminal', episodeStatus: status });
      assert.deepEqual(teamDb.prepare('SELECT * FROM pending_actions WHERE action_id=?').get(second.action_id), second);
    });
  }
}

test('dismiss loses to a card approval committed just before the dismiss write lock', t => {
  const { teamDb, knowledgeDb, knowledgePath } = ledgers(t, true);
  restoreEpisode(knowledgeDb);
  knowledgeDb.exec("ALTER TABLE consolidation_queue ADD COLUMN candidate_id TEXT; UPDATE consolidation_queue SET candidate_id = 'cq'");
  const card = createPendingAction(teamDb, target);
  const reader = new DatabaseSync(knowledgePath);
  try {
    let approved;
    const contender = {
      prepare: sql => reader.prepare(sql),
      exec(sql) {
        if (sql === 'BEGIN IMMEDIATE' && !approved) {
          approved = resolvePendingActionAtomic(teamDb, knowledgeDb, { actionId: card.action_id, decision: 'approve' });
          assert.equal(approved.ok, true);
        }
        return reader.exec(sql);
      }
    };
    const result = decideConsolidationCandidate(contender, 'cq', 'dismiss');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'already_promoted');
    assert.equal(teamDb.prepare('SELECT status FROM pending_actions').get().status, 'approved');
    assert.equal(reader.prepare('SELECT status FROM consolidation_queue').get().status, 'promoted');
    assert.equal(reader.prepare('SELECT status FROM episodes').get().status, 'promoted');
    assert.equal(reader.prepare('SELECT count(*) AS n FROM claims').get().n, 1);
  } finally {
    reader.close();
  }
});

test('a dismissal cannot settle the same candidate twice', t => {
  const { knowledgeDb } = ledgers(t);
  restoreEpisode(knowledgeDb);
  knowledgeDb.exec("ALTER TABLE consolidation_queue ADD COLUMN candidate_id TEXT; UPDATE consolidation_queue SET candidate_id = 'cq'");
  assert.equal(decideConsolidationCandidate(knowledgeDb, 'cq', 'dismiss').ok, true);
  assert.equal(decideConsolidationCandidate(knowledgeDb, 'cq', 'dismiss').reason, 'already_decided');
});

test('expiry takes precedence over a missing target', t => {
  const { teamDb } = ledgers(t);
  const card = createPendingAction(teamDb, { ...target, ttlMs: -60000 });
  const result = resolvePendingActionAtomic(teamDb, null, { actionId: card.action_id, decision: 'approve' });
  assert.equal(result.reason, 'already_resolved_or_expired');
  assert.deepEqual(teamDb.prepare('SELECT * FROM pending_actions').get(), card);
});

async function probeConsent(t, configured, override) {
  const { teamDb, knowledgeDb } = ledgers(t);
  let scans = 0;
  let calls = 0;
  // Stop at the first transcript query: opt-in is observable without provisioning a backend.
  const stop = new Error('transcript read');
  const guardedTeamDb = {
    prepare(sql) {
      if (/\bFROM messages\b/i.test(sql)) {
        scans++;
        throw stop;
      }
      return teamDb.prepare(sql);
    }
  };
  const result = await runAutoMemoryConsolidation({
    teamDb: guardedTeamDb, knowledgeDb,
    teamConfig: { autoMemory: { autoChatDistill: configured } },
    runner: async () => { calls++; return { ok: false }; },
    ...override
  }).catch(err => { if (err !== stop) throw err; });
  return { result, scans, calls };
}

for (const [name, configured, override, scan] of [
  ['omitted with consent off', false, {}, false],
  ['omitted with consent on', true, {}, true],
  ['explicit opt-in', false, { includeChatDistill: true }, true],
  ['explicit opt-out', true, { includeChatDistill: false }, false]
]) {
  test(name, async t => {
    const { result, scans, calls } = await probeConsent(t, configured, override);
    assert.equal(scans, scan ? 1 : 0);
    if (!scan) {
      assert.equal(result.ok, true);
      assert.equal(result.mode, 'remember_only');
      assert.equal(calls, 0);
    }
  });
}

test('malformed overrides neither read the transcript nor call the runner', async t => {
  for (const includeChatDistill of ['false', 1, 0, {}, [], null, undefined]) {
    const { result, scans, calls } = await probeConsent(t, true, { includeChatDistill });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_include_chat_distill');
    assert.equal(scans, 0);
    assert.equal(calls, 0);
  }
});

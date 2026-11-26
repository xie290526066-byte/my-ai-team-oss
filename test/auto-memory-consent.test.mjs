import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedgers } from '../lib/db.mjs';
import { getAutoMemoryStatus, purgeAutoMemories, runAutoMemoryConsolidation, runScheduledAutoMemory } from '../lib/auto-memory.mjs';
import { eligibleText } from '../lib/local-chat-intake.mjs';

function consolidationFixture(t) {
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const teamConfig = {
    ...base, sourcesReadOnly: {},
    backends: { 'fixture-fast': { executor: 'grok', model: 'https://example.org/models/fixture' } },
    autoMemory: { autoChatDistill: true, preferredBackends: ['fixture-fast'] }
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-memory-entry-'));
  let ledgers;
  t.after(() => {
    ledgers?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  ledgers = openLedgers(dataDir, teamConfig);
  const { teamDb, knowledgeDb } = ledgers;
  const now = new Date(2025, 4, 14, 12);
  teamDb.prepare(`INSERT INTO messages
    (event_id, room_id, sender_kind, sender_name, content, meta_json, created_at)
    VALUES ('eligible', 'main', 'human', '我', ?, '{}', ?)`).run('I prefer captions below each garden diagram.', now.toISOString());
  return { teamDb, knowledgeDb, teamConfig, dataDir, now };
}

test('invalid run modes cannot access intake or consume a due nightly attempt', async t => {
  const options = consolidationFixture(t);
  const key = 'auto_memory_last_nightly_attempt_at';
  const previous = '2025-05-11T12:00:00.000Z';
  options.knowledgeDb.prepare('INSERT OR REPLACE INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)').run(key, previous, previous);
  const attempt = () => options.knowledgeDb.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key)?.value;
  let runnerCalls = 0;
  const runner = async () => {
    runnerCalls++;
    return { ok: true, requestedModel: null, actualModel: null, text: '{"items":[]}' };
  };
  for (const run of [runAutoMemoryConsolidation, runScheduledAutoMemory]) {
    for (const [field, reason] of [
      ['includeChatDistill', 'invalid_include_chat_distill'], ['scheduled', 'invalid_scheduled'],
      ['dryRun', 'invalid_dry_run'], ['force', 'invalid_force']
    ]) {
      for (const value of [undefined, null, 0, 1, 'false', 'true', [], {}]) {
        const result = await run({
          ...options, [field]: value, runner,
          get dataDir() { assert.fail('invalid input reached the intake directory lookup'); }
        });
        assert.equal(result.ok, false);
        assert.equal(result.skipped, true);
        assert.equal(result.reason, reason);
        assert.equal(attempt(), previous);
      }
    }
  }
  assert.equal(runnerCalls, 0);
  const valid = await runScheduledAutoMemory({ ...options, includeChatDistill: true, runner });
  assert.equal(valid.ok, true, valid.reason);
  assert.equal(valid.mode, 'chat_verbatim_and_remember');
  assert.equal(runnerCalls, 1);
  assert.equal(attempt(), options.now.toISOString());
});

test('auto-memory summaries preserve filtered model metadata on failure and success', async t => {
  const options = consolidationFixture(t);
  const rawModel = options.teamConfig.backends['fixture-fast'].model;
  for (const [response, expectedOk] of [
    [{ ok: false, error: 'fixture failure', text: '' }, false],
    [{ ok: true, text: 'not JSON' }, false],
    [{ ok: true, text: '{"items":[]}' }, true]
  ]) {
    const actualModel = response.ok ? 'fixture-fast' : null;
    const result = await runAutoMemoryConsolidation({
      ...options, runner: async () => ({ ...response, requestedModel: null, actualModel })
    });
    assert.equal(result.skipped, false);
    assert.equal(result.ok, expectedOk, result.reason);
    const row = options.knowledgeDb.prepare("SELECT value FROM sync_meta WHERE key = 'auto_memory_last_summary_json'").get();
    const status = getAutoMemoryStatus(options.knowledgeDb, options.teamConfig);
    for (const summary of [result, JSON.parse(row.value), status.lastSummary]) {
      assert.equal(summary.runId, result.runId);
      assert.equal(summary.requestedModel, null);
      assert.equal(summary.actualModel, actualModel);
      assert.equal(JSON.stringify(summary).includes(rawModel), false, 'raw configuration escaped the runner projection');
    }
  }

  await t.test('status projects legacy model fields without rewriting the stored row', () => {
    const seed = options.knowledgeDb.prepare("UPDATE sync_meta SET value = ? WHERE key = 'auto_memory_last_summary_json'");
    const read = options.knowledgeDb.prepare("SELECT * FROM sync_meta WHERE key = 'auto_memory_last_summary_json'");
    for (const [legacy, expected] of [
      [{ requestedModel: rawModel, actualModel: 42 }, { requestedModel: null, actualModel: null }],
      [{ requestedModel: 'fixture-fast' }, { requestedModel: 'fixture-fast' }],
      [{ actualModel: null }, { actualModel: null }]
    ]) {
      const value = JSON.stringify({ runId: 'legacy', ...legacy }, null, 2);
      seed.run(value);
      const before = read.get();
      assert.equal(before.value, value);
      const status = getAutoMemoryStatus(options.knowledgeDb, options.teamConfig);
      assert.deepEqual(status.lastSummary, { runId: 'legacy', ...expected });
      assert.deepEqual(read.get(), before);
    }
  });
});

test('isolated startup reports only the port and owner cleanup requires boolean consent', async t => {
  const { createServer, startStandaloneService } = await import('../server.mjs');
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const teamConfig = { ...base, sourcesReadOnly: {} };
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-memory-purge-'));
  let app;
  try {
    app = createServer({
      teamConfig, dataDir, host: '127.0.0.1', port: 0,
      enableObligationScheduler: false, enableAutoMemoryScheduler: false, enableDropboxWatcher: false
    });
    const db = app.ledgers.knowledgeDb;
    const insert = db.prepare(`INSERT INTO claims
      (claim_id, namespace, claim_key, claim_type, text, tokenized, status, grounding_mode,
       source_path, valid_from, created_at, updated_at)
      VALUES (?, ?, ?, 'preference', 'fixture', 'fixture', 'active', ?, ?, ?, ?, ?)`);
    const now = new Date().toISOString();
    const seed = (id, mode, namespace, path) => insert.run(id, namespace, id, mode, path, now, now, now);
    seed('clm_observed', 'session_observed', 'chat:auto', 'chat:auto/main#seq=1');
    seed('clm_remember', 'user_decision', 'chat:auto', 'chat:auto/remember/ep_fixture');
    seed('clm_doc', 'user_decision', 'docs:public', 'fixture/program.md');
    const state = db.prepare('SELECT status FROM claims WHERE claim_id = ?');

    // Call the exported helper directly, bypassing HTTP consent validation.
    for (const includeRemember of [undefined, null, 0, 1, 'false', 'true', [], {}]) {
      assert.equal(purgeAutoMemories(db, { includeRemember }).ok, false);
      assert.equal(state.get('clm_observed').status, 'active');
      assert.equal(state.get('clm_remember').status, 'active');
    }
    for (const [options, rememberStatus] of [
      [undefined, 'active'],
      [{ includeRemember: false }, 'active'],
      [{ includeRemember: true }, 'historical']
    ]) {
      assert.equal(purgeAutoMemories(db, options).ok, true);
      assert.equal(state.get('clm_observed').status, 'historical');
      assert.equal(state.get('clm_remember').status, rememberStatus);
      assert.equal(state.get('clm_doc').status, 'active');
      // Restore the fixtures for the next mode and the existing endpoint checks.
      db.prepare(`UPDATE claims SET status = 'active', valid_to = NULL, updated_at = ?
        WHERE claim_id IN ('clm_observed', 'clm_remember')`).run(now);
    }

    const log = t.mock.method(console, 'log', () => {});
    const warn = t.mock.method(console, 'warn', () => {});
    const info = await startStandaloneService(app, teamConfig);
    const port = new URL(info.url).port;
    assert.match(port, /^[1-9]\d*$/);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [[`[my-ai-team] Listening on port ${port}`]]);
    assert.equal(warn.mock.callCount(), 0);
    log.mock.restore();
    warn.mock.restore();

    const purge = body => fetch(`${info.url}/api/memory/auto-purge`, {
      method: 'POST', headers: { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    for (const includeRemember of [null, 'false', 'true', 0, 1, [], {}]) {
      const res = await purge({ includeRemember });
      assert.equal(res.status, 400, JSON.stringify(includeRemember));
      assert.equal(state.get('clm_observed').status, 'active');
      assert.equal(state.get('clm_remember').status, 'active');
    }
    for (const [body, included, retired] of [
      [{}, false, 1], [{ includeRemember: false }, false, 0], [{ includeRemember: true }, true, 1]
    ]) {
      const res = await purge(body);
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.equal(result.includeRemember, included);
      assert.equal(result.retired, retired);
      assert.equal(state.get('clm_observed').status, 'historical');
      assert.equal(state.get('clm_remember').status, included ? 'historical' : 'active');
      assert.equal(state.get('clm_doc').status, 'active');
    }
  } finally {
    await app?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('chat distillation requires opt-in and keeps episode evidence out of the runner request', async () => {
  const base = JSON.parse(readFileSync(new URL('../config/team.json', import.meta.url), 'utf8'));
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-memory-consent-'));
  let ledgers;
  try {
    ledgers = openLedgers(dataDir, base);
    const { teamDb, knowledgeDb } = ledgers;
    const created = '2025-05-12T12:00:00.000Z';
    const prompts = [];
    const run = (autoMemory = {}) => runAutoMemoryConsolidation({
      teamDb, knowledgeDb, dataDir, now: new Date('2025-05-14T12:00:00.000Z'),
      teamConfig: {
        ...base,
        backends: { 'fixture-fast': { executor: 'grok', model: 'fixture-fast' } },
        autoMemory: { preferredBackends: ['fixture-fast'], ...autoMemory }
      },
      runner: async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, text: '{"items":[]}' };
      }
    });
    const message = teamDb.prepare(`INSERT INTO messages
      (event_id, room_id, sender_kind, sender_name, content, meta_json, created_at)
      VALUES (?, 'main', ?, '我', ?, ?, ?)`);
    const episode = knowledgeDb.prepare(`INSERT INTO episodes
      (episode_id, room_id, project_key, author, summary, raw_text, status, created_at)
      VALUES (?, 'main', 'main', 'owner', ?, ?, 'pending_confirm', ?)`);
    const mentions = ['全员商量', '全员', '大家', '团队商量', 'all',
      ...(base.roles ?? []).flatMap(role => role.aliases ?? []).map(a => a.toLowerCase())];
    // For provenance and status checks, the text itself must not be the reason for exclusion.
    const preference = marker => {
      const text = `I prefer captions below each ${marker} diagram.`;
      assert.ok(eligibleText(text, mentions, Infinity), `ineligible fixture: ${marker}`);
      return text;
    };
    const ordinary = preference('garden');
    message.run('eligible', 'human', ordinary, '{}', created);
    const remembered = preference('LinenCover');
    episode.run('ep_first', remembered, remembered, created);

    const off = await run();
    assert.deepEqual(prompts, []);
    assert.equal(off.mode, 'remember_only');
    assert.equal(off.messagesScanned, 0);
    assert.equal(off.episodesScanned, 1);
    assert.equal(off.promoted, 1);

    // The first episode now has an active chat:auto/remember claim. Add a fresh
    // pending episode with distinct markers for its summary and raw evidence.
    const secondSummary = 'I prefer AmberIndex paper for handwritten invitations.';
    assert.ok(eligibleText(secondSummary, mentions, Infinity), 'ineligible fixture: AmberIndex');
    episode.run('ep_second', secondSummary, preference('CopperCatalog'), created);
    const fakeKey = `sk-${'OfflineDemo'.repeat(5)}`;
    message.run('private', 'human', `NightjarMessage api_key=${fakeKey}`, '{}', created);
    message.run('nonowner', 'human', preference('QuartzEnvelope'), '{"origin":"import"}', created);
    message.run('system', 'system', preference('WillowNotice'), '{}', created);

    // Date the fixture claims before the test run so they do not consume today's slots.
    const insert = knowledgeDb.prepare(`INSERT INTO claims
      (claim_id, namespace, claim_key, claim_type, text, tokenized, status, grounding_mode,
       source_path, valid_from, created_at, updated_at)
      VALUES (?, ?, ?, 'preference', ?, ?, ?, 'user_decision', ?, ?, ?, ?)`);
    const claim = (key, text, path, status = 'active', namespace = 'chat:auto') =>
      insert.run(`clm_${key}`, namespace, `auto-main-${key}`, text, text, status, path, created, created, created);
    const active = preference('museum');
    claim('captions', active, 'fixture/program.md', 'active', 'docs:public');
    claim('chat_uri', preference('CedarIndex'), 'chat:auto/main#seq=20');
    claim('private', `FinchClaim api_key=${fakeKey}`, 'chat:auto/main#seq=21');
    claim('pending', preference('BirchProof'), 'chat:auto/main#seq=22', 'pending_confirm');
    claim('legacy', preference('ReedBinding'), 'chat:main/ep_legacy');
    claim('linked', preference('MapleTabs'), 'chat:consolidated/fixture_candidate');
    knowledgeDb.prepare(`INSERT INTO consolidation_queue (candidate_id, episode_id, created_at)
      VALUES ('fixture_candidate', 'ep_second', ?)`).run(created);

    const on = await run({ autoChatDistill: true });
    assert.equal(prompts.length, 1);
    const [prompt] = prompts;
    assert.equal(typeof prompt, 'string');
    const lines = prompt.split('\n');
    assert.ok(lines.some(line => line.startsWith('[#team:') && line.endsWith(`|用户] ${ordinary}`)),
      'eligible owner message must be sent verbatim');
    assert.ok(lines.includes(`- [clm_captions|readonly_canonical] ${active}`), 'safe active public document claim must be visible as read-only');
    for (const localOnly of ['clm_chat_uri', 'CedarIndex', 'AmberIndex', 'CopperCatalog',
      'LinenCover', 'ReedBinding', 'MapleTabs',
      'BirchProof', 'NightjarMessage', 'FinchClaim', fakeKey, 'QuartzEnvelope', 'WillowNotice']) {
      assert.equal(prompt.includes(localOnly), false, `unexpected prompt content: ${localOnly}`);
    }
    assert.equal(on.ok, true, on.reason);
    assert.equal(on.episodesScanned, 1);
    assert.equal(on.promoted, 1, 'the pending episode still settles locally with an empty model selection');
    assert.equal(knowledgeDb.prepare("SELECT status FROM episodes WHERE episode_id = 'ep_second'").get()?.status, 'promoted');
    assert.equal(knowledgeDb.prepare(`SELECT status FROM consolidation_queue
      WHERE candidate_id = 'fixture_candidate' AND episode_id = 'ep_second'`).get()?.status, 'promoted');
    assert.equal(knowledgeDb.prepare(`SELECT text FROM claims
      WHERE namespace = 'chat:auto' AND claim_key = 'auto-remember-ep_second' AND status = 'active'`).get()?.text, secondSummary);
  } finally {
    ledgers?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

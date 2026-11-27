import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { collectLocalChat, digest, initializeChatIntake, openChatIntake } from '../lib/local-chat-intake.mjs';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chat-identity-')));
  const home = join(root, 'home'), data = join(root, 'data');
  const project = join(home, '.gemini', 'tmp', 'project');
  mkdirSync(join(project, 'chats'), { recursive: true });
  const now = new Date(), stamp = now.toISOString();
  initializeChatIntake(data, { since: new Date(now.getTime() - 60000).toISOString(), files: {} }, home);
  const knowledge = new DatabaseSync(join(root, 'knowledge.sqlite'));
  t.after(() => { knowledge.close(); rmSync(root, { recursive: true, force: true }); });
  knowledge.exec('CREATE TABLE sync_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return { data, project, stamp, knowledge, collect: db => collectLocalChat(db, knowledge, 10, now),
    history: (...rows) => writeFileSync(join(project, 'logs.json'), JSON.stringify(rows, null, 2)) };
}

const submission = (timestamp, message) => ({ sessionId: randomUUID(), messageId: 0, type: 'user', message, timestamp });
const eventFor = r => digest(JSON.stringify(['gemini', r.sessionId, r.messageId, r.timestamp]));

test('Gemini withdrawal clears text without lending the event ID to the next discovery', async t => {
  const { data, project, stamp, knowledge, collect, history } = fixture(t);
  const a = submission(stamp, 'I prefer shorter meetings.'), b = submission(stamp, 'I like weekly summaries.');
  const chat = join(project, 'chats', `session-${stamp.slice(0, 16).replace(':', '-')}-${a.sessionId.slice(0, 8)}.jsonl`);
  const db = openChatIntake(data);
  try {
    history(a);
    const { key, rows } = await collect(db);
    assert.equal(rows.length, 1);
    const [first] = rows;
    assert.equal(first.event, eventFor(a));
    assert.equal(first.content, a.message);
    assert.ok(Number.isSafeInteger(first.seq) && first.seq < 0);

    writeFileSync(chat, JSON.stringify({ sessionId: a.sessionId, kind: 'main', projectHash: 'a'.repeat(64), startTime: stamp }) + '\n');
    assert.deepEqual((await collect(db)).rows, []);
    const stored = db.prepare('SELECT id,content FROM candidates WHERE event=?');
    assert.equal(stored.get(first.event).id, -first.seq);
    assert.equal(stored.get(first.event).content, null);

    history(a, b);
    const discovered = (await collect(db)).rows;
    assert.equal(discovered.length, 1);
    const [second] = discovered;
    assert.equal(second.event, eventFor(b));
    assert.ok(second.seq < first.seq);

    appendFileSync(chat, JSON.stringify({ id: randomUUID(), type: 'user', timestamp: stamp, content: [{ text: a.message }] }) + '\n');
    assert.deepEqual((await collect(db)).rows, [first, second]);

    // Commit the first snapshot while its proof is withdrawn again. Returning proof
    // must neither resurrect the handled entry nor redact the later discovery.
    renameSync(chat, chat + '.aside');
    assert.deepEqual((await collect(db)).rows, [second]);
    knowledge.prepare('INSERT INTO sync_meta VALUES(?,?)').run(key, String(-first.seq));
    renameSync(chat + '.aside', chat);
    assert.deepEqual((await collect(db)).rows, [second]);
    assert.equal(stored.get(first.event).content, null);
  } finally { db.close(); }
});

test('writable legacy upgrade preserves surviving IDs and reserves missing IDs through the deferred batch', async t => {
  const { data, stamp, knowledge, collect, history } = fixture(t);
  const pending = digest('legacy pending'), handled = digest('legacy handled');
  const legacy = new DatabaseSync(join(data, 'local-chat-intake', 'intake.sqlite'));
  try {
    legacy.exec(`DROP TABLE candidates;
      CREATE TABLE candidates(id INTEGER PRIMARY KEY, provider TEXT NOT NULL, channel TEXT NOT NULL, event TEXT UNIQUE NOT NULL,
        content TEXT, created TEXT NOT NULL);`);
    const insert = legacy.prepare("INSERT INTO candidates VALUES(?,'grok','cli',?,?,?)");
    insert.run(1, handled, null, stamp);
    insert.run(2, pending, 'I prefer small groups.', stamp);
    const key = 'local_chat_intake_' + legacy.prepare('SELECT id FROM enrollment').get().id;
    const meta = knowledge.prepare('INSERT INTO sync_meta VALUES(?,?)');
    meta.run(key, '1');
    meta.run(key + '_deferred_batch', JSON.stringify({ through: 7, deferred: [2, 3] }));
  } finally { legacy.close(); }

  const ro = openChatIntake(data, true);
  try {
    assert.doesNotMatch(ro.prepare("SELECT sql FROM sqlite_schema WHERE name='candidates'").get().sql, /AUTOINCREMENT/i);
  } finally { ro.close(); }
  const db = openChatIntake(data);
  try {
    const fresh = submission(stamp, 'I like concise updates.');
    history(fresh);
    const { rows } = await collect(db);
    assert.deepEqual(rows.map(r => r.event), [pending, eventFor(fresh)]);
    assert.equal(rows[0].seq, -2);
    assert.equal(rows[0].content, 'I prefer small groups.');
    assert.ok(Number.isSafeInteger(rows[1].seq) && rows[1].seq < -7);
    const original = db.prepare('SELECT id,content FROM candidates WHERE event=?').get(handled);
    assert.equal(original.id, 1);
    assert.equal(original.content, null);
    assert.throws(() => db.prepare("INSERT INTO candidates(provider,channel,event,created) VALUES('grok','cli',?,?)").run(pending, stamp), /UNIQUE/);
  } finally { db.close(); }
});

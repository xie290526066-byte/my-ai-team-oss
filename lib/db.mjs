// Dual SQLite WAL ledgers: team.sqlite (chat/roles/failover/routines/supervisor) + knowledge.sqlite (shadow KB + claims).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tokenizeForFts } from './tokenizer.mjs';

function ensureColumn(db, table, colName, colDefSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === colName)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDefSql};`);
  }
}

export function ensureSupervisorSchema(db, { includeV3PendingActions = false } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      project_key TEXT PRIMARY KEY,
      repo_root TEXT,
      default_master_chain TEXT NOT NULL DEFAULT '[]',
      default_writer_chain TEXT NOT NULL DEFAULT '[]',
      failover_policy TEXT NOT NULL DEFAULT 'auto_notify_1tap',
      memory_namespace TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      project_key TEXT NOT NULL REFERENCES projects(project_key),
      parent_task_id TEXT REFERENCES tasks(task_id),
      room_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      goal_spec_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active',
      current_epoch INTEGER NOT NULL DEFAULT 1,
      assigned_master TEXT,
      quarantine_patch_path TEXT,
      pending_action_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_role_state (
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      current_epoch INTEGER NOT NULL DEFAULT 1,
      assigned_member TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, role)
    );

    CREATE TABLE IF NOT EXISTS epochs (
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL,
      role TEXT NOT NULL,
      member_id TEXT,
      reason TEXT NOT NULL,
      checkpoint_ref TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (task_id, epoch, role)
    );

    CREATE TABLE IF NOT EXISTS member_health (
      member_id TEXT PRIMARY KEY,
      executor TEXT NOT NULL,
      quota_bucket TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy','cooldown','disabled')),
      cooldown_until TEXT,
      last_error_kind TEXT,
      last_error_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL,
      role TEXT NOT NULL,
      member_id TEXT NOT NULL,
      quota_bucket TEXT NOT NULL,
      model_requested TEXT NOT NULL,
      model_actual TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('read','write')),
      pid INTEGER,
      pid_started_at INTEGER,
      l1_state TEXT NOT NULL DEFAULT 'starting',
      l2_status TEXT NOT NULL DEFAULT 'pending',
      artifact_digest TEXT,
      summary TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS leases (
      lease_id TEXT PRIMARY KEY,
      run_id TEXT REFERENCES runs(run_id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL,
      scope_path TEXT NOT NULL,
      worktree_path TEXT,
      pid INTEGER,
      pid_started_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','expired_dead_pid','quarantined')),
      acquired_at TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      task_id TEXT,
      run_id TEXT,
      epoch INTEGER,
      actor TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS delivery_outbox (
      delivery_key TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','sent','sent_readback_pending','readback_verified','delivery_unknown','failed_known_nosend','dead_letter')),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS obligations (
      obligation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cadence_cron TEXT NOT NULL,
      exec_kind TEXT NOT NULL CHECK (exec_kind IN ('node_zero_token','model_gated')),
      command_spec_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused_by_user','retired')),
      last_run_at TEXT,
      next_run_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_leases_active_scope ON leases(scope_path) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_key, status);
    CREATE INDEX IF NOT EXISTS idx_runs_task_role_epoch ON runs(task_id, role, epoch);
    CREATE INDEX IF NOT EXISTS idx_runs_l1_state ON runs(l1_state);
    CREATE INDEX IF NOT EXISTS idx_leases_status_expires ON leases(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_leases_task_id ON leases(task_id);
    CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);
    CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON delivery_outbox(status, created_at);
  `);

  ensureColumn(db, 'tasks', 'room_id', 'TEXT');

  if (includeV3PendingActions) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_actions (
        action_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        target_member TEXT,
        expected_epoch INTEGER NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','superseded','expired')),
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        replayed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_actions_task_status ON pending_actions(task_id, status);
    `);
    ensureColumn(db, 'pending_actions', 'replayed_at', 'TEXT');
  }
}

function migrateKnowledgeSchema(knowledgeDb) {
  ensureColumn(knowledgeDb, 'documents', 'offsite_ref', 'TEXT');
  ensureColumn(knowledgeDb, 'note_links', 'target_heading', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(knowledgeDb, 'note_links', 'ambiguity_count', 'INTEGER NOT NULL DEFAULT 0');

  const noteLinkCols = knowledgeDb.prepare('PRAGMA table_info(note_links)').all();
  const noteLinkPkCount = noteLinkCols.filter(c => c.pk > 0).length;
  if (noteLinkCols.length > 0 && noteLinkPkCount < 4) {
    knowledgeDb.exec('PRAGMA foreign_keys = OFF;');
    try {
      knowledgeDb.exec('BEGIN IMMEDIATE;');
      try {
        knowledgeDb.exec(`
          CREATE TABLE note_links_migrated (
            source_doc_id TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
            target_stem TEXT NOT NULL,
            target_path TEXT NOT NULL DEFAULT '',
            target_heading TEXT NOT NULL DEFAULT '',
            resolved_doc_id TEXT REFERENCES documents(doc_id) ON DELETE SET NULL,
            ambiguity_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (source_doc_id, target_stem, target_path, target_heading)
          );
          INSERT OR IGNORE INTO note_links_migrated (
            source_doc_id, target_stem, target_path, target_heading, resolved_doc_id, ambiguity_count
          )
          SELECT
            source_doc_id,
            target_stem,
            COALESCE(target_path, ''),
            COALESCE(target_heading, ''),
            resolved_doc_id,
            COALESCE(ambiguity_count, 0)
          FROM note_links;
          DROP TABLE note_links;
          ALTER TABLE note_links_migrated RENAME TO note_links;
          CREATE INDEX IF NOT EXISTS idx_note_links_target ON note_links(target_stem);
          CREATE INDEX IF NOT EXISTS idx_note_links_resolved ON note_links(resolved_doc_id);
        `);
        knowledgeDb.exec('COMMIT;');
      } catch (err) {
        try { knowledgeDb.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    } finally {
      knowledgeDb.exec('PRAGMA foreign_keys = ON;');
    }
  }

  const claimCols = knowledgeDb.prepare('PRAGMA table_info(claims)').all();
  const hasClaimSeqPk = claimCols.some(c => c.name === 'claim_seq' && c.pk === 1);

  if (!hasClaimSeqPk) {
    knowledgeDb.exec('PRAGMA foreign_keys = OFF;');
    try {
      knowledgeDb.exec('BEGIN IMMEDIATE;');
      try {
        knowledgeDb.exec(`
          DROP TRIGGER IF EXISTS trg_claims_ai;
          DROP TRIGGER IF EXISTS trg_claims_ad;
          DROP TRIGGER IF EXISTS trg_claims_au;
          DROP TABLE IF EXISTS claims_fts;
          DROP INDEX IF EXISTS idx_claims_active_key;
          DROP INDEX IF EXISTS idx_claims_ns_status;

          CREATE TABLE claims_migrated (
            claim_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            claim_id TEXT UNIQUE NOT NULL,
            namespace TEXT NOT NULL,
            claim_key TEXT NOT NULL,
            claim_type TEXT NOT NULL,
            text TEXT NOT NULL,
            tokenized TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('active','superseded','historical','pending_confirm','rejected')),
            grounding_mode TEXT NOT NULL DEFAULT 'session_observed',
            source_path TEXT,
            source_sha256 TEXT,
            supersedes_id TEXT,
            valid_from TEXT NOT NULL,
            valid_to TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          INSERT INTO claims_migrated (
            claim_seq, claim_id, namespace, claim_key, claim_type, text, tokenized, status,
            grounding_mode, source_path, source_sha256, supersedes_id, valid_from, valid_to, created_at, updated_at
          )
          SELECT
            rowid, claim_id, namespace, claim_key, claim_type, text, tokenized, status,
            grounding_mode, source_path, source_sha256, supersedes_id, valid_from, valid_to, created_at, updated_at
          FROM claims
          ORDER BY rowid ASC;

          DROP TABLE claims;
          ALTER TABLE claims_migrated RENAME TO claims;

          CREATE UNIQUE INDEX idx_claims_active_key
            ON claims(namespace, claim_key) WHERE status = 'active' AND valid_to IS NULL;
          CREATE INDEX idx_claims_ns_status ON claims(namespace, status);

          CREATE VIRTUAL TABLE claims_fts USING fts5(
            namespace,
            claim_key,
            tokenized,
            content='claims',
            content_rowid='claim_seq',
            tokenize="unicode61 remove_diacritics 2 tokenchars '_.-'"
          );

          CREATE TRIGGER trg_claims_ai AFTER INSERT ON claims BEGIN
            INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
            VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
          END;

          CREATE TRIGGER trg_claims_ad AFTER DELETE ON claims BEGIN
            INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
            VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
          END;

          CREATE TRIGGER trg_claims_au AFTER UPDATE ON claims BEGIN
            INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
            VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
            INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
            VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
          END;

          INSERT INTO claims_fts(claims_fts) VALUES('rebuild');
          INSERT INTO claims_fts(claims_fts) VALUES('integrity-check');
        `);
        knowledgeDb.exec('COMMIT;');
      } catch (err) {
        try { knowledgeDb.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    } finally {
      knowledgeDb.exec('PRAGMA foreign_keys = ON;');
    }
  } else {
    const claimsFtsRow = knowledgeDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'claims_fts'").get();
    const claimsFtsOk = Boolean(
      claimsFtsRow?.sql &&
      /content_rowid\s*=\s*['"]?claim_seq['"]?/i.test(claimsFtsRow.sql) &&
      /tokenchars\s+['"]_\.-['"]/.test(claimsFtsRow.sql)
    );
    if (claimsFtsRow && !claimsFtsOk) {
      knowledgeDb.exec('BEGIN IMMEDIATE;');
      try {
        knowledgeDb.exec(`
          DROP TRIGGER IF EXISTS trg_claims_ai;
          DROP TRIGGER IF EXISTS trg_claims_ad;
          DROP TRIGGER IF EXISTS trg_claims_au;
          DROP TABLE IF EXISTS claims_fts;

          CREATE VIRTUAL TABLE claims_fts USING fts5(
            namespace,
            claim_key,
            tokenized,
            content='claims',
            content_rowid='claim_seq',
            tokenize="unicode61 remove_diacritics 2 tokenchars '_.-'"
          );

          CREATE TRIGGER trg_claims_ai AFTER INSERT ON claims BEGIN
            INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
            VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
          END;

          CREATE TRIGGER trg_claims_ad AFTER DELETE ON claims BEGIN
            INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
            VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
          END;

          CREATE TRIGGER trg_claims_au AFTER UPDATE ON claims BEGIN
            INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
            VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
            INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
            VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
          END;

          INSERT INTO claims_fts(claims_fts) VALUES('rebuild');
          INSERT INTO claims_fts(claims_fts) VALUES('integrity-check');
        `);
        knowledgeDb.exec('COMMIT;');
      } catch (err) {
        try { knowledgeDb.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    }
  }

  const chunksFtsRow = knowledgeDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks_fts'").get();
  const chunksFtsOk = Boolean(
    chunksFtsRow?.sql &&
    /unicode61/i.test(chunksFtsRow.sql) &&
    /tokenchars\s+['"]_\.-['"]/.test(chunksFtsRow.sql)
  );
  if (chunksFtsRow && !chunksFtsOk) {
    knowledgeDb.exec('BEGIN IMMEDIATE;');
    try {
      knowledgeDb.exec(`
        DROP TRIGGER IF EXISTS trg_chunks_ai;
        DROP TRIGGER IF EXISTS trg_chunks_ad;
        DROP TABLE IF EXISTS chunks_fts;

        CREATE VIRTUAL TABLE chunks_fts USING fts5(
          title,
          heading,
          tokenized,
          content='chunks',
          content_rowid='chunk_id',
          tokenize="unicode61 remove_diacritics 2 tokenchars '_.-'"
        );

        CREATE TRIGGER trg_chunks_ai AFTER INSERT ON chunks BEGIN
          INSERT INTO chunks_fts(rowid, title, heading, tokenized)
          VALUES (new.chunk_id, new.title, new.heading, new.tokenized);
        END;

        CREATE TRIGGER trg_chunks_ad AFTER DELETE ON chunks BEGIN
          INSERT INTO chunks_fts(chunks_fts, rowid, title, heading, tokenized)
          VALUES ('delete', old.chunk_id, old.title, old.heading, old.tokenized);
        END;

        INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');
        INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check');
      `);
      knowledgeDb.exec('COMMIT;');
    } catch (err) {
      try { knowledgeDb.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }
}

export function openLedgers(dataDir, teamConfig) {
  mkdirSync(dataDir, { recursive: true });
  const teamDbPath = join(dataDir, 'team.sqlite');
  const knowledgeDbPath = join(dataDir, 'knowledge.sqlite');

  const teamDb = new DatabaseSync(teamDbPath);
  teamDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      short_title TEXT NOT NULL,
      project_key TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      default_role TEXT NOT NULL,
      member_roles_json TEXT NOT NULL,
      reply_mode TEXT NOT NULL DEFAULT 'smart' CHECK (reply_mode IN ('chief_only','smart','all')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS role_state (
      role_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      title TEXT NOT NULL,
      avatar_text TEXT NOT NULL,
      avatar_url TEXT NOT NULL DEFAULT '',
      accent TEXT NOT NULL,
      primary_backend TEXT,
      active_backend TEXT,
      fallback_backends_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','thinking','paused','offline','external')),
      epoch INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quota_buckets (
      bucket_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      family TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'healthy' CHECK (state IN ('healthy','cooldown','exhausted')),
      cooldown_until TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT UNIQUE NOT NULL,
      room_id TEXT NOT NULL REFERENCES rooms(room_id),
      role_id TEXT,
      sender_kind TEXT NOT NULL CHECK (sender_kind IN ('human','agent','system','action_card','routine')),
      sender_name TEXT NOT NULL,
      sender_badge TEXT,
      backend_id TEXT,
      requested_model TEXT,
      actual_model TEXT,
      epoch INTEGER,
      content TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pending_actions (
      action_id TEXT PRIMARY KEY,
      action_kind TEXT NOT NULL CHECK (action_kind IN ('failover_role','promote_claim','resume_paused')),
      room_id TEXT NOT NULL REFERENCES rooms(room_id),
      role_id TEXT,
      candidate_id TEXT,
      expected_epoch INTEGER,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','superseded','expired')),
      expires_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT,
      replayed_at TEXT,
      created_at TEXT NOT NULL,
      CHECK (
        (action_kind = 'promote_claim' AND candidate_id IS NOT NULL)
        OR (action_kind IN ('failover_role','resume_paused') AND role_id IS NOT NULL AND expected_epoch IS NOT NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS routine_runs (
      run_id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL,
      room_id TEXT NOT NULL REFERENCES rooms(room_id),
      status TEXT NOT NULL CHECK (status IN ('running','ok','warn','error')),
      summary TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS uploads (
      upload_id TEXT PRIMARY KEY,
      room_id TEXT REFERENCES rooms(room_id) ON DELETE SET NULL,
      stored_name TEXT UNIQUE NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp','image/gif')),
      byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
      sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      artifact_id TEXT PRIMARY KEY,
      room_id TEXT REFERENCES rooms(room_id) ON DELETE SET NULL,
      message_seq INTEGER REFERENCES messages(seq) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('video','audio','image','doc','archive','file')),
      stored_name TEXT UNIQUE NOT NULL,
      poster_name TEXT,
      original_name TEXT NOT NULL,
      ext TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL CHECK (byte_size > 0),
      sha256 TEXT NOT NULL,
      duration_sec REAL,
      width INTEGER,
      height INTEGER,
      poster_status TEXT NOT NULL DEFAULT 'none' CHECK (poster_status IN ('none','ready','deferred','deferred_game_active','failed')),
      source_sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
    CREATE INDEX IF NOT EXISTS idx_pending_actions_status ON pending_actions(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_uploads_created_at ON uploads(created_at);
    CREATE INDEX IF NOT EXISTS idx_artifacts_room_created ON artifacts(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_artifacts_source_sha ON artifacts(source_sha256);

    CREATE TABLE IF NOT EXISTS guest_links (
      link_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      passcode_salt TEXT NOT NULL,
      passcode_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','burned','expired')),
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      max_failed_attempts INTEGER NOT NULL DEFAULT 5,
      daily_turn_limit INTEGER NOT NULL DEFAULT 20,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      burned_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS guest_sessions (
      session_id TEXT PRIMARY KEY,
      link_id TEXT NOT NULL REFERENCES guest_links(link_id) ON DELETE CASCADE,
      room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
      session_token_hash TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT
    );

    CREATE TABLE IF NOT EXISTS guest_turn_usage (
      room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
      usage_date TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, usage_date)
    );

    CREATE INDEX IF NOT EXISTS idx_guest_links_room ON guest_links(room_id, status);
    CREATE INDEX IF NOT EXISTS idx_guest_sessions_link ON guest_sessions(link_id, status);
  `);
  ensureColumn(teamDb, 'pending_actions', 'replayed_at', 'TEXT');
  ensureColumn(teamDb, 'role_state', 'avatar_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(teamDb, 'rooms', 'slash_commands_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(teamDb, 'rooms', 'room_kind', "TEXT NOT NULL DEFAULT 'owner'");
  ensureColumn(teamDb, 'rooms', 'is_guest', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(teamDb, 'rooms', 'kb_access', "TEXT NOT NULL DEFAULT 'full'");
  ensureColumn(teamDb, 'rooms', 'sandbox_cwd', 'TEXT');
  ensureColumn(teamDb, 'rooms', 'default_reply_mode', 'TEXT');
  ensureColumn(teamDb, 'rooms', 'max_debate_rounds', 'INTEGER');
  ensureColumn(teamDb, 'rooms', 'max_concurrency', 'INTEGER');
  ensureColumn(teamDb, 'rooms', 'daily_turn_limit', 'INTEGER');
  ensureColumn(teamDb, 'rooms', 'toolless_only', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(teamDb, 'quota_buckets', 'pct_5h', 'REAL');
  ensureColumn(teamDb, 'quota_buckets', 'pct_weekly', 'REAL');
  ensureColumn(teamDb, 'quota_buckets', 'reset_5h', 'TEXT');
  ensureColumn(teamDb, 'quota_buckets', 'reset_weekly', 'TEXT');
  ensureColumn(teamDb, 'quota_buckets', 'quota_updated_at', 'TEXT');
  const roomCols = teamDb.prepare('PRAGMA table_info(rooms)').all();
  if (!roomCols.some(c => c.name === 'reply_mode')) {
    teamDb.exec("ALTER TABLE rooms ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'chief_only';");
    teamDb.exec("UPDATE rooms SET reply_mode = 'smart' WHERE room_id = 'main';");
  }
  ensureSupervisorSchema(teamDb, { includeV3PendingActions: false });

  const knowledgeDb = new DatabaseSync(knowledgeDbPath);
  knowledgeDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS documents (
      doc_id TEXT PRIMARY KEY,
      source_path TEXT UNIQUE NOT NULL,
      rel_path TEXT NOT NULL,
      collection TEXT NOT NULL,
      tier INTEGER NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'default' CHECK (visibility IN ('default','opt_in')),
      title TEXT NOT NULL,
      file_stem TEXT NOT NULL,
      source_sha256 TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      offsite_ref TEXT,
      indexed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS offsite_ref (
      ref_id TEXT PRIMARY KEY,
      old_path TEXT NOT NULL,
      cloud_target TEXT,
      status TEXT DEFAULT 'offloaded',
      moved_at TEXT,
      sha256 TEXT,
      meta_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      heading TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      tokenized TEXT NOT NULL,
      start_line INTEGER NOT NULL DEFAULT 1,
      end_line INTEGER NOT NULL DEFAULT 1
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      title,
      heading,
      tokenized,
      content='chunks',
      content_rowid='chunk_id',
      tokenize="unicode61 remove_diacritics 2 tokenchars '_.-'"
    );

    CREATE TRIGGER IF NOT EXISTS trg_chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, title, heading, tokenized)
      VALUES (new.chunk_id, new.title, new.heading, new.tokenized);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, title, heading, tokenized)
      VALUES ('delete', old.chunk_id, old.title, old.heading, old.tokenized);
    END;

    CREATE TABLE IF NOT EXISTS note_links (
      source_doc_id TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      target_stem TEXT NOT NULL,
      target_path TEXT NOT NULL DEFAULT '',
      target_heading TEXT NOT NULL DEFAULT '',
      resolved_doc_id TEXT REFERENCES documents(doc_id) ON DELETE SET NULL,
      ambiguity_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (source_doc_id, target_stem, target_path, target_heading)
    );

    CREATE TABLE IF NOT EXISTS claims (
      claim_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      claim_id TEXT UNIQUE NOT NULL,
      namespace TEXT NOT NULL,
      claim_key TEXT NOT NULL,
      claim_type TEXT NOT NULL,
      text TEXT NOT NULL,
      tokenized TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','superseded','historical','pending_confirm','rejected')),
      grounding_mode TEXT NOT NULL DEFAULT 'session_observed',
      source_path TEXT,
      source_sha256 TEXT,
      supersedes_id TEXT,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_active_key
      ON claims(namespace, claim_key) WHERE status = 'active' AND valid_to IS NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS claims_fts USING fts5(
      namespace,
      claim_key,
      tokenized,
      content='claims',
      content_rowid='claim_seq',
      tokenize="unicode61 remove_diacritics 2 tokenchars '_.-'"
    );

    CREATE TRIGGER IF NOT EXISTS trg_claims_ai AFTER INSERT ON claims BEGIN
      INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
      VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_claims_ad AFTER DELETE ON claims BEGIN
      INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
      VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_claims_au AFTER UPDATE ON claims BEGIN
      INSERT INTO claims_fts(claims_fts, rowid, namespace, claim_key, tokenized)
      VALUES ('delete', old.claim_seq, old.namespace, old.claim_key, old.tokenized);
      INSERT INTO claims_fts(rowid, namespace, claim_key, tokenized)
      VALUES (new.claim_seq, new.namespace, new.claim_key, new.tokenized);
    END;

    CREATE TABLE IF NOT EXISTS episodes (
      episode_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      author TEXT NOT NULL,
      summary TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_confirm' CHECK (status IN ('raw','pending_confirm','promoted','rejected')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consolidation_queue (
      candidate_id TEXT PRIMARY KEY,
      episode_id TEXT REFERENCES episodes(episode_id) ON DELETE SET NULL,
      proposed_namespace TEXT NOT NULL DEFAULT 'global',
      proposed_claim_key TEXT NOT NULL DEFAULT '',
      proposed_type TEXT NOT NULL DEFAULT 'decision',
      proposed_text TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      grounding_mode TEXT NOT NULL DEFAULT 'session_observed'
        CHECK (grounding_mode IN ('file_backed','user_decision','session_observed')),
      source_path TEXT,
      source_sha256 TEXT,
      verbatim_quote TEXT,
      nli_verdict TEXT NOT NULL DEFAULT 'NOT_ENOUGH_INFO'
        CHECK (nli_verdict IN ('ENTAILED','CONTRADICTED','NOT_ENOUGH_INFO','SKIPPED_CPU_EXACT')),
      risk_tier TEXT NOT NULL DEFAULT 'human_confirm'
        CHECK (risk_tier IN ('low_risk_auto','human_confirm','quarantined')),
      target_supersedes_id TEXT REFERENCES claims(claim_id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','promoted','rejected')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_documents_tier_vis ON documents(tier, visibility);
    CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_claims_ns_status ON claims(namespace, status);
    CREATE INDEX IF NOT EXISTS idx_note_links_resolved ON note_links(resolved_doc_id);
    CREATE INDEX IF NOT EXISTS idx_queue_status_risk ON consolidation_queue(status, risk_tier);
  `);

  migrateKnowledgeSchema(knowledgeDb);
  seedInitialTeam(teamDb, teamConfig);

  return {
    teamDb,
    knowledgeDb,
    teamDbPath,
    knowledgeDbPath,
    close() {
      try { teamDb.close(); } catch {}
      try { knowledgeDb.close(); } catch {}
    }
  };
}

function seedInitialTeam(teamDb, teamConfig) {
  const now = new Date().toISOString();
  const upsertRoom = teamDb.prepare(`
    INSERT INTO rooms (room_id, title, short_title, project_key, description, default_role, member_roles_json, slash_commands_json, reply_mode, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    ON CONFLICT(room_id) DO UPDATE SET
      title = excluded.title,
      short_title = excluded.short_title,
      project_key = excluded.project_key,
      description = excluded.description,
      default_role = excluded.default_role,
      member_roles_json = excluded.member_roles_json,
      slash_commands_json = excluded.slash_commands_json,
      updated_at = excluded.updated_at
  `);
  for (const r of teamConfig.rooms) {
    const defaultReplyMode = r.defaultReplyMode ?? (r.roomId === 'main' ? 'smart' : 'chief_only');
    upsertRoom.run(
      r.roomId,
      r.title,
      r.shortTitle,
      r.projectKey,
      r.description ?? '',
      r.defaultRole,
      JSON.stringify(r.memberRoles ?? []),
      JSON.stringify(Array.isArray(r.slashCommands) ? r.slashCommands : []),
      defaultReplyMode,
      now
    );
  }

  const upsertRole = teamDb.prepare(`
    INSERT INTO role_state (role_id, display_name, title, avatar_text, avatar_url, accent, primary_backend, active_backend, fallback_backends_json, status, epoch, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(role_id) DO UPDATE SET
      display_name = excluded.display_name,
      title = excluded.title,
      avatar_text = excluded.avatar_text,
      avatar_url = excluded.avatar_url,
      accent = excluded.accent,
      primary_backend = excluded.primary_backend,
      fallback_backends_json = excluded.fallback_backends_json,
      updated_at = excluded.updated_at
  `);
  for (const role of teamConfig.roles) {
    const status = role.externalChannel ? 'external' : 'idle';
    const avatarUrl = role.avatarUrl ?? `/avatars/${role.roleId}.png`;
    upsertRole.run(
      role.roleId,
      role.displayName,
      role.title,
      role.avatarText,
      avatarUrl,
      role.accent,
      role.primaryBackend ?? null,
      role.primaryBackend ?? null,
      JSON.stringify(role.fallbackBackends ?? []),
      status,
      now
    );
  }

  const upsertBucket = teamDb.prepare(`
    INSERT INTO quota_buckets (bucket_id, label, family, state, updated_at)
    VALUES (?, ?, ?, 'healthy', ?)
    ON CONFLICT(bucket_id) DO UPDATE SET
      label = excluded.label,
      family = excluded.family
  `);
  for (const [id, b] of Object.entries(teamConfig.quotaBuckets ?? {})) {
    upsertBucket.run(id, b.label, b.family, now);
  }

  // Seed a clean welcome message in 'main' (or first configured room when custom-only) if it has zero messages
  const welcomeRoom =
    (teamConfig.rooms ?? []).find(r => r.roomId === 'main') ??
    (teamConfig.rooms ?? [])[0] ??
    null;
  if (welcomeRoom) {
    const count = teamDb.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?').get(welcomeRoom.roomId)?.n ?? 0;
    if (count === 0) {
      const roles = Array.isArray(teamConfig.roles) ? teamConfig.roles : [];
      const welcomeRole =
        roles.find(r => r.roleId === welcomeRoom.defaultRole) ??
        roles.find(r => r.roleId === 'chief') ??
        roles[0] ??
        null;
      const builderName = roles.find(r => r.roleId === 'builder')?.displayName ?? '构建员';
      const reviewerName = roles.find(r => r.roleId === 'reviewer')?.displayName ?? '复核员';
      const strategistName = roles.find(r => r.roleId === 'strategist')?.displayName ?? '规划员';
      appendMessage(teamDb, {
        roomId: welcomeRoom.roomId,
        roleId: welcomeRole?.roleId ?? null,
        senderKind: 'agent',
        senderName: welcomeRole?.displayName ?? '系统助手',
        senderBadge: welcomeRole?.title ?? '默认成员',
        backendId: welcomeRole?.primaryBackend ?? null,
        content: `「${welcomeRoom.shortTitle || welcomeRoom.title || welcomeRoom.roomId}」已就绪！你可以直接说话，或点下面 @全员商量 / @${builderName} / @${reviewerName} / @${strategistName}（也支持切换回复模式，或说“有人没”唤醒在线队友）。遇到主力额度不足时，我会保留现场并弹出按钮让你一键切换备选后端顶班，不用重讲背景。`
      });
    }
  }
}

export function insertUpload(teamDb, { uploadId, roomId = null, storedName, originalName, mimeType, byteSize, sha256 }) {
  const now = new Date().toISOString();
  teamDb.prepare(`
    INSERT INTO uploads (upload_id, room_id, stored_name, original_name, mime_type, byte_size, sha256, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(uploadId, roomId ?? null, storedName, originalName, mimeType, byteSize, sha256, now);
  return getUploadById(teamDb, uploadId);
}

export function getUploadById(teamDb, uploadId) {
  if (typeof uploadId !== 'string' || !uploadId) return undefined;
  return teamDb.prepare('SELECT * FROM uploads WHERE upload_id = ? OR stored_name = ?').get(uploadId, uploadId);
}

export function getUploadsByIds(teamDb, uploadIds = []) {
  const ids = Array.isArray(uploadIds) ? uploadIds.filter(id => typeof id === 'string' && id.length > 0) : [];
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return teamDb.prepare(`SELECT * FROM uploads WHERE upload_id IN (${placeholders}) OR stored_name IN (${placeholders})`).all(...ids, ...ids);
}

export function insertArtifact(teamDb, {
  artifactId,
  roomId = null,
  messageSeq = null,
  kind,
  storedName,
  posterName = null,
  originalName,
  ext,
  mimeType,
  byteSize,
  sha256,
  durationSec = null,
  width = null,
  height = null,
  posterStatus = 'none',
  sourceSha256 = null
}) {
  const now = new Date().toISOString();
  teamDb.prepare(`
    INSERT INTO artifacts (
      artifact_id, room_id, message_seq, kind, stored_name, poster_name,
      original_name, ext, mime_type, byte_size, sha256,
      duration_sec, width, height, poster_status, source_sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artifactId,
    roomId ?? null,
    messageSeq ?? null,
    kind,
    storedName,
    posterName ?? null,
    originalName,
    ext,
    mimeType,
    byteSize,
    sha256,
    durationSec ?? null,
    width ?? null,
    height ?? null,
    posterStatus ?? 'none',
    sourceSha256 ?? null,
    now
  );
  return getArtifactById(teamDb, artifactId);
}

export function getArtifactById(teamDb, artifactId) {
  if (typeof artifactId !== 'string' || !artifactId) return undefined;
  return teamDb.prepare('SELECT * FROM artifacts WHERE artifact_id = ? OR stored_name = ?').get(artifactId, artifactId);
}

export function linkArtifactMessageSeq(teamDb, artifactId, messageSeq) {
  if (typeof artifactId !== 'string' || !artifactId) return undefined;
  const seq = Number.isInteger(messageSeq) && messageSeq > 0 ? messageSeq : null;
  if (seq === null) return undefined;
  teamDb.prepare('UPDATE artifacts SET message_seq = ? WHERE artifact_id = ?').run(seq, artifactId);
  return getArtifactById(teamDb, artifactId);
}

export function listDeferredMediaArtifacts(teamDb, { limit = 20 } = {}) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
  return teamDb
    .prepare(
      `SELECT * FROM artifacts
       WHERE poster_status = 'deferred_game_active' AND kind IN ('video', 'audio')
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .all(safeLimit);
}

export function updateArtifactMediaMeta(
  teamDb,
  artifactId,
  { posterName = undefined, durationSec = undefined, width = undefined, height = undefined, posterStatus = undefined } = {}
) {
  if (typeof artifactId !== 'string' || !artifactId) return undefined;
  const existing = getArtifactById(teamDb, artifactId);
  if (!existing) return undefined;
  const nextPosterName = posterName !== undefined ? posterName : existing.poster_name;
  const nextDurationSec = durationSec !== undefined ? durationSec : existing.duration_sec;
  const nextWidth = width !== undefined ? width : existing.width;
  const nextHeight = height !== undefined ? height : existing.height;
  const nextPosterStatus = posterStatus !== undefined ? posterStatus : existing.poster_status;
  teamDb.prepare(`
    UPDATE artifacts
    SET poster_name = ?,
        duration_sec = ?,
        width = ?,
        height = ?,
        poster_status = ?
    WHERE artifact_id = ?
  `).run(
    nextPosterName ?? null,
    nextDurationSec ?? null,
    nextWidth ?? null,
    nextHeight ?? null,
    nextPosterStatus ?? 'none',
    existing.artifact_id
  );
  return getArtifactById(teamDb, existing.artifact_id);
}

export function getArtifactBySourceSha256(teamDb, sourceSha256, roomId = null) {
  if (typeof sourceSha256 !== 'string' || !sourceSha256) return undefined;
  if (typeof roomId === 'string' && roomId) {
    return teamDb
      .prepare('SELECT * FROM artifacts WHERE source_sha256 = ? AND room_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(sourceSha256, roomId);
  }
  return teamDb
    .prepare('SELECT * FROM artifacts WHERE source_sha256 = ? ORDER BY created_at DESC LIMIT 1')
    .get(sourceSha256);
}

export function appendMessage(teamDb, msg) {
  const now = new Date().toISOString();
  const eventId = msg.eventId ?? randomUUID();
  const stmt = teamDb.prepare(`
    INSERT INTO messages (
      event_id, room_id, role_id, sender_kind, sender_name, sender_badge,
      backend_id, requested_model, actual_model, epoch, content, meta_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(
    eventId,
    msg.roomId,
    msg.roleId ?? null,
    msg.senderKind,
    msg.senderName,
    msg.senderBadge ?? null,
    msg.backendId ?? null,
    msg.requestedModel ?? null,
    msg.actualModel ?? null,
    msg.epoch ?? null,
    msg.content,
    JSON.stringify(msg.meta ?? {}),
    now
  );
  return teamDb.prepare('SELECT * FROM messages WHERE seq = ?').get(Number(info.lastInsertRowid));
}

export function createPendingAction(teamDb, action) {
  const now = new Date();
  const expiresAt = action.expiresAt ?? new Date(now.getTime() + (action.ttlMs ?? 120 * 60 * 1000)).toISOString();
  const actionId = action.actionId ?? `act_${randomUUID().slice(0, 12)}`;
  teamDb.prepare(`
    INSERT INTO pending_actions (
      action_id, action_kind, room_id, role_id, candidate_id, expected_epoch, payload_json, status, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(
    actionId,
    action.actionKind,
    action.roomId,
    action.roleId ?? null,
    action.candidateId ?? null,
    action.expectedEpoch ?? null,
    JSON.stringify(action.payload ?? {}),
    expiresAt,
    now.toISOString()
  );
  return teamDb.prepare('SELECT * FROM pending_actions WHERE action_id = ?').get(actionId);
}

// Strict Branch A (failover/resume with expected_epoch CAS + EPOCH_BUMP)
// & Branch B (promote_claim decoupled from role epochs).
export function resolvePendingActionAtomic(teamDb, knowledgeDb, { actionId, decision, resolvedBy = 'owner' }) {
  if (decision !== 'approve' && decision !== 'deny') {
    return { ok: false, reason: 'invalid_decision' };
  }
  const nowIso = new Date().toISOString();
  const targetStatus = decision === 'approve' ? 'approved' : 'denied';
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    const existing = teamDb.prepare('SELECT * FROM pending_actions WHERE action_id = ?').get(actionId);
    if (!existing) {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    const payload = JSON.parse(existing.payload_json || '{}');

    if (existing.action_kind === 'promote_claim') {
      // Branch B: decoupled from role epochs & room status; dual-DB commit keeps teamDb uncommitted until knowledgeDb succeeds
      const res = teamDb.prepare(`
        UPDATE pending_actions
        SET status = ?, resolved_at = ?, resolved_by = ?
        WHERE action_id = ?
          AND action_kind = 'promote_claim'
          AND status = 'pending'
          AND expires_at > ?
      `).run(targetStatus, nowIso, resolvedBy, actionId, nowIso);
      if (res.changes !== 1) {
        teamDb.exec('ROLLBACK');
        return { ok: false, reason: 'already_resolved_or_expired', status: existing.status };
      }

      let promotedClaim = null;
      let dispositionFailure = null;
      if (knowledgeDb) {
        knowledgeDb.exec('BEGIN IMMEDIATE');
        try {
          const ep = knowledgeDb.prepare('SELECT * FROM episodes WHERE episode_id = ?').get(existing.candidate_id);
          if (!ep) {
            dispositionFailure = { ok: false, reason: 'episode_not_found', retryable: true };
          } else if (ep.status === 'promoted' || ep.status === 'rejected') {
            dispositionFailure = { ok: false, reason: 'episode_already_terminal', episodeStatus: ep.status };
          } else if (decision === 'approve') {
            const claimId = `clm_${randomUUID().slice(0, 12)}`;
            const claimKey = payload.claimKey ?? `user-chat-${claimId}`;
            const ns = payload.namespace ?? ep.project_key ?? 'global';
            knowledgeDb.prepare(`
              UPDATE claims SET status = 'superseded', valid_to = ?, updated_at = ?
              WHERE namespace = ? AND claim_key = ? AND status = 'active' AND valid_to IS NULL
            `).run(nowIso, nowIso, ns, claimKey);
            knowledgeDb.prepare(`
              INSERT INTO claims (
                claim_id, namespace, claim_key, claim_type, text, tokenized, status,
                grounding_mode, source_path, valid_from, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'user_decision', ?, ?, ?, ?)
            `).run(
              claimId,
              ns,
              claimKey,
              payload.claimType ?? 'decision',
              ep.summary,
              tokenizeForFts(ep.summary),
              `chat:${ep.room_id}/${ep.episode_id}`,
              nowIso,
              nowIso,
              nowIso
            );
            knowledgeDb.prepare(`UPDATE episodes SET status = 'promoted' WHERE episode_id = ?`).run(ep.episode_id);
            knowledgeDb.prepare(`UPDATE consolidation_queue SET status = 'promoted' WHERE episode_id = ?`).run(ep.episode_id);
            promotedClaim = knowledgeDb.prepare('SELECT * FROM claims WHERE claim_id = ?').get(claimId);
          } else {
            knowledgeDb.prepare(`UPDATE episodes SET status = 'rejected' WHERE episode_id = ? AND status NOT IN ('promoted', 'rejected')`).run(ep.episode_id);
            knowledgeDb.prepare(`UPDATE consolidation_queue SET status = 'rejected' WHERE episode_id = ? AND status NOT IN ('promoted', 'rejected')`).run(ep.episode_id);
          }
          knowledgeDb.exec(dispositionFailure ? 'ROLLBACK' : 'COMMIT');
        } catch (err) {
          try { knowledgeDb.exec('ROLLBACK'); } catch {}
          throw err;
        }
      } else {
        dispositionFailure = { ok: false, reason: 'knowledge_db_unavailable', retryable: true };
      }

      if (dispositionFailure) {
        teamDb.exec('ROLLBACK');
        return dispositionFailure;
      }

      teamDb.exec('COMMIT');
      return { ok: true, branch: 'B', action: teamDb.prepare('SELECT * FROM pending_actions WHERE action_id = ?').get(actionId), promotedClaim };
    }

    // Branch A: workflow/role action with strict expected_epoch CAS + EPOCH_BUMP
    const res = teamDb.prepare(`
      UPDATE pending_actions
      SET status = ?, resolved_at = ?, resolved_by = ?
      WHERE action_id = ?
        AND action_kind IN ('failover_role', 'resume_paused')
        AND status = 'pending'
        AND expires_at > ?
        AND expected_epoch = (SELECT epoch FROM role_state WHERE role_id = pending_actions.role_id)
    `).run(targetStatus, nowIso, resolvedBy, actionId, nowIso);

    if (res.changes !== 1) {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'stale_epoch_or_already_resolved', status: existing.status };
    }

    let nextEpoch = existing.expected_epoch;
    let supersededIds = [];
    if (decision === 'approve' && existing.action_kind === 'failover_role' && payload.targetBackend) {
      nextEpoch = existing.expected_epoch + 1;
      teamDb.prepare(`
        UPDATE role_state
        SET active_backend = ?, epoch = ?, status = 'idle', updated_at = ?
        WHERE role_id = ? AND epoch = ?
      `).run(payload.targetBackend, nextEpoch, nowIso, existing.role_id, existing.expected_epoch);
      // Supersede any other stale pending actions for this same role (never touch Branch B promote_claim)
      const supersededRows = teamDb.prepare(`
        SELECT action_id FROM pending_actions
        WHERE role_id = ? AND action_id != ? AND action_kind != 'promote_claim' AND status = 'pending'
      `).all(existing.role_id, actionId);
      supersededIds = supersededRows.map(r => r.action_id);
      if (supersededIds.length > 0) {
        teamDb.prepare(`
          UPDATE pending_actions
          SET status = 'superseded', resolved_at = ?, resolved_by = 'epoch_bump'
          WHERE role_id = ? AND action_id != ? AND action_kind != 'promote_claim' AND status = 'pending'
        `).run(nowIso, existing.role_id, actionId);
      }
    } else if (decision === 'approve' && existing.action_kind === 'resume_paused') {
      nextEpoch = existing.expected_epoch + 1;
      teamDb.prepare(`UPDATE role_state SET epoch = ?, status = 'idle', updated_at = ? WHERE role_id = ?`)
        .run(nextEpoch, nowIso, existing.role_id);
      teamDb.prepare(`UPDATE rooms SET status = 'active', updated_at = ? WHERE room_id = ?`)
        .run(nowIso, existing.room_id);
    }

    teamDb.exec('COMMIT');
    return {
      ok: true,
      branch: 'A',
      nextEpoch,
      supersededIds,
      payload,
      action: teamDb.prepare('SELECT * FROM pending_actions WHERE action_id = ?').get(actionId)
    };
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function supersedePendingActionsOnPause(teamDb, roomId = null, resolvedBy = 'human_pause', { excludeRoleIds = [] } = {}) {
  const nowIso = new Date().toISOString();
  const excludeSet = new Set(excludeRoleIds ?? []);
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    let changes = 0;
    if (roomId) {
      const room = teamDb.prepare('SELECT room_id, member_roles_json FROM rooms WHERE room_id = ?').get(roomId);
      if (!room) {
        teamDb.exec('ROLLBACK');
        return 0;
      }
      changes = teamDb.prepare(`
        UPDATE pending_actions
        SET status = 'superseded', resolved_at = ?, resolved_by = ?
        WHERE room_id = ? AND action_kind != 'promote_claim' AND status = 'pending'
      `).run(nowIso, resolvedBy, roomId).changes;
      teamDb.prepare(`UPDATE rooms SET status = 'paused', updated_at = ? WHERE room_id = ?`).run(nowIso, roomId);
      const memberRoles = (() => {
        try {
          const parsed = JSON.parse(room.member_roles_json || '[]');
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })();
      const rolesToPause = memberRoles.filter(r => typeof r === 'string' && !excludeSet.has(r));
      if (rolesToPause.length > 0) {
        const placeholders = rolesToPause.map(() => '?').join(',');
        teamDb.prepare(
          `UPDATE role_state SET status = 'paused', updated_at = ? WHERE status != 'external' AND role_id IN (${placeholders})`
        ).run(nowIso, ...rolesToPause);
      }
    } else {
      changes = teamDb.prepare(`
        UPDATE pending_actions
        SET status = 'superseded', resolved_at = ?, resolved_by = ?
        WHERE action_kind != 'promote_claim' AND status = 'pending'
      `).run(nowIso, resolvedBy).changes;
      teamDb.prepare(`UPDATE rooms SET status = 'paused', updated_at = ?`).run(nowIso);
      teamDb.prepare(`UPDATE role_state SET status = 'paused', updated_at = ? WHERE status != 'external'`).run(nowIso);
    }
    teamDb.exec('COMMIT');
    return changes;
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function markBucketCooldown(teamDb, bucketId, cooldownMin = 30, errorText = '', { skipTx = false } = {}) {
  const now = new Date();
  const until = new Date(now.getTime() + cooldownMin * 60 * 1000).toISOString();
  const nowIso = now.toISOString();
  const clippedErr = String(errorText ?? '').slice(0, 400);
  if (skipTx) {
    teamDb.prepare(`
      UPDATE quota_buckets
      SET state = 'cooldown', cooldown_until = ?, last_error = ?, updated_at = ?
      WHERE bucket_id = ?
    `).run(until, clippedErr, nowIso, bucketId);
    return teamDb.prepare('SELECT * FROM quota_buckets WHERE bucket_id = ?').get(bucketId);
  }
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    teamDb.prepare(`
      UPDATE quota_buckets
      SET state = 'cooldown', cooldown_until = ?, last_error = ?, updated_at = ?
      WHERE bucket_id = ?
    `).run(until, clippedErr, nowIso, bucketId);
    const row = teamDb.prepare('SELECT * FROM quota_buckets WHERE bucket_id = ?').get(bucketId);
    teamDb.exec('COMMIT');
    return row;
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function refreshExpiredCooldowns(teamDb) {
  const nowIso = new Date().toISOString();
  teamDb.prepare(`
    UPDATE quota_buckets
    SET state = 'healthy', cooldown_until = NULL, updated_at = ?
    WHERE state = 'cooldown' AND cooldown_until IS NOT NULL AND cooldown_until <= ?
  `).run(nowIso, nowIso);
}

export const DEFAULT_QUIET_HOURS = Object.freeze({
  enabled: false,
  start: '23:00',
  end: '08:00',
  timezoneOffsetMin: null
});

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseHhmmToMinutes(hhmm) {
  const m = HHMM_RE.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  return Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10);
}

function normalizeQuietHoursFallback(raw, fallback = DEFAULT_QUIET_HOURS) {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled;
  const start = HHMM_RE.test(String(raw.start ?? '').trim()) ? String(raw.start).trim() : fallback.start;
  const end = HHMM_RE.test(String(raw.end ?? '').trim()) ? String(raw.end).trim() : fallback.end;
  let timezoneOffsetMin = fallback.timezoneOffsetMin;
  if (raw.timezoneOffsetMin === null) {
    timezoneOffsetMin = null;
  } else if (
    raw.timezoneOffsetMin !== undefined &&
    Number.isInteger(Number(raw.timezoneOffsetMin)) &&
    Number(raw.timezoneOffsetMin) >= -720 &&
    Number(raw.timezoneOffsetMin) <= 840
  ) {
    timezoneOffsetMin = Number(raw.timezoneOffsetMin);
  }
  return { enabled, start, end, timezoneOffsetMin };
}

export function validateQuietHoursUpdate(input, current = DEFAULT_QUIET_HOURS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '请求体必须为 JSON 对象' };
  }
  const base = normalizeQuietHoursFallback(current, DEFAULT_QUIET_HOURS);
  let enabled = base.enabled;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      return { ok: false, error: 'enabled 必须为布尔值' };
    }
    enabled = input.enabled;
  }
  let start = base.start;
  if (input.start !== undefined) {
    const s = typeof input.start === 'string' ? input.start.trim() : '';
    if (!HHMM_RE.test(s)) {
      return { ok: false, error: 'start 必须为 HH:MM（00:00–23:59）' };
    }
    start = s;
  }
  let end = base.end;
  if (input.end !== undefined) {
    const e = typeof input.end === 'string' ? input.end.trim() : '';
    if (!HHMM_RE.test(e)) {
      return { ok: false, error: 'end 必须为 HH:MM（00:00–23:59）' };
    }
    end = e;
  }
  let timezoneOffsetMin = base.timezoneOffsetMin;
  if (input.timezoneOffsetMin !== undefined) {
    if (input.timezoneOffsetMin === null) {
      timezoneOffsetMin = null;
    } else if (
      typeof input.timezoneOffsetMin !== 'number' ||
      !Number.isInteger(input.timezoneOffsetMin) ||
      input.timezoneOffsetMin < -720 ||
      input.timezoneOffsetMin > 840
    ) {
      return { ok: false, error: 'timezoneOffsetMin 必须为 null 或 -720 到 840 的整数' };
    } else {
      timezoneOffsetMin = input.timezoneOffsetMin;
    }
  }
  return { ok: true, config: { enabled, start, end, timezoneOffsetMin } };
}

export function getQuietHoursConfig(teamDb, teamConfig = null) {
  try {
    const row = teamDb.prepare(`SELECT value_json FROM settings WHERE key = 'quiet_hours'`).get();
    if (row?.value_json) {
      return normalizeQuietHoursFallback(JSON.parse(row.value_json), DEFAULT_QUIET_HOURS);
    }
  } catch {}
  if (teamConfig?.quietHours && typeof teamConfig.quietHours === 'object') {
    return normalizeQuietHoursFallback(teamConfig.quietHours, DEFAULT_QUIET_HOURS);
  }
  if (process.env.MY_AI_TEAM_QUIET_HOURS) {
    try {
      return normalizeQuietHoursFallback(JSON.parse(process.env.MY_AI_TEAM_QUIET_HOURS), DEFAULT_QUIET_HOURS);
    } catch {}
  }
  return { ...DEFAULT_QUIET_HOURS };
}

export function setQuietHoursConfig(teamDb, cfg) {
  const normalized = normalizeQuietHoursFallback(cfg, DEFAULT_QUIET_HOURS);
  const nowIso = new Date().toISOString();
  teamDb.prepare(`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES ('quiet_hours', ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `).run(JSON.stringify(normalized), nowIso);
  return normalized;
}

export function isWithinQuietHours(cfg, now = new Date()) {
  if (!cfg || cfg.enabled !== true) return false;
  const startMin = parseHhmmToMinutes(cfg.start);
  const endMin = parseHhmmToMinutes(cfg.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) return false;
  let curMin;
  if (Number.isInteger(cfg.timezoneOffsetMin)) {
    const shifted = new Date(d.getTime() - cfg.timezoneOffsetMin * 60_000);
    curMin = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  } else {
    curMin = d.getHours() * 60 + d.getMinutes();
  }
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

export function updateBucketQuotaSnapshots(teamDb, snapshots = []) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return [];
  const nowIso = new Date().toISOString();
  const updated = [];
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    const stmt = teamDb.prepare(`
      UPDATE quota_buckets
      SET pct_5h = ?, pct_weekly = ?, reset_5h = ?, reset_weekly = ?, quota_updated_at = ?, updated_at = ?
      WHERE bucket_id = ?
    `);
    const selectStmt = teamDb.prepare('SELECT * FROM quota_buckets WHERE bucket_id = ?');
    for (const snap of snapshots) {
      if (!snap || typeof snap.bucketId !== 'string' || !snap.bucketId) continue;
      const pct5h = snap.pct5h !== null && snap.pct5h !== undefined && Number.isFinite(Number(snap.pct5h))
        ? Math.max(0, Math.min(100, Math.round(Number(snap.pct5h))))
        : null;
      const pctWeekly = snap.pctWeekly !== null && snap.pctWeekly !== undefined && Number.isFinite(Number(snap.pctWeekly))
        ? Math.max(0, Math.min(100, Math.round(Number(snap.pctWeekly))))
        : null;
      const reset5h = typeof snap.reset5h === 'string' && snap.reset5h.trim() ? snap.reset5h.trim() : null;
      const resetWeekly = typeof snap.resetWeekly === 'string' && snap.resetWeekly.trim() ? snap.resetWeekly.trim() : null;
      const quotaUpdatedAt = typeof snap.quotaUpdatedAt === 'string' && snap.quotaUpdatedAt.trim()
        ? snap.quotaUpdatedAt.trim()
        : nowIso;
      const res = stmt.run(pct5h, pctWeekly, reset5h, resetWeekly, quotaUpdatedAt, nowIso, snap.bucketId);
      if (res.changes > 0) {
        const row = selectStmt.get(snap.bucketId);
        if (row) updated.push(row);
      }
    }
    teamDb.exec('COMMIT');
    return updated;
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

const DEFAULT_GUEST_SLASH_COMMANDS = Object.freeze([
  {
    cmd: '/diag',
    label: '只读环境诊断模板',
    description: '插入只读环境版本排查与脱敏报错模板',
    template: '请帮我核查本地环境并生成只读配置排查清单：\n',
    kind: 'recipe'
  }
]);

const FORBIDDEN_GUEST_SLASH_CMDS = new Set(['/remember', '/pause', '/swap-master']);

function sanitizeGuestSlashCommands(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const out = [];
  const seen = new Set();
  for (const item of [...list, ...DEFAULT_GUEST_SLASH_COMMANDS]) {
    if (!item || typeof item !== 'object') continue;
    const cmd = String(item.cmd ?? '').trim();
    if (!cmd.startsWith('/')) continue;
    const lower = cmd.toLowerCase();
    if (FORBIDDEN_GUEST_SLASH_CMDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push({
      cmd,
      label: String(item.label ?? cmd).slice(0, 60),
      description: String(item.description ?? '').slice(0, 160),
      template: String(item.template ?? `${cmd} `).slice(0, 400),
      kind: 'recipe'
    });
  }
  return out;
}

export function createGuestSandboxRoomAndLink(teamDb, {
  linkId,
  roomId,
  label,
  title,
  shortTitle,
  description = '强隔离访客沙箱群（无知识库、无本地文件工具、只读协助）',
  defaultRole = 'builder',
  memberRoles = ['builder', 'reviewer'],
  slashCommands = [],
  sandboxCwd,
  tokenHash,
  passcodeSalt,
  passcodeHash,
  dailyTurnLimit = 20,
  maxFailedAttempts = 5,
  expiresAt,
  nowIso = new Date().toISOString()
}) {
  const safeRoomId = String(roomId || '').trim();
  const safeLinkId = String(linkId || '').trim();
  const safeLabel = String(label || '访客沙箱').trim().slice(0, 60) || '访客沙箱';
  const safeTitle = String(title || `访客沙箱 · ${safeLabel}`).trim().slice(0, 80);
  const safeShortTitle = String(shortTitle || safeLabel).trim().slice(0, 32);
  const safeDefaultRole = String(defaultRole || 'builder').trim() || 'builder';
  const safeMembers = Array.isArray(memberRoles) && memberRoles.length > 0
    ? memberRoles.filter(r => typeof r === 'string' && r !== 'observer' && r !== 'strategist')
    : ['builder', 'reviewer'];
  if (!safeMembers.includes(safeDefaultRole) && safeDefaultRole !== 'observer' && safeDefaultRole !== 'strategist') {
    safeMembers.unshift(safeDefaultRole);
  }
  const safeSlash = sanitizeGuestSlashCommands(slashCommands);
  const safeDailyLimit = Math.max(1, Math.min(200, Math.floor(Number(dailyTurnLimit) || 20)));
  const safeMaxFails = Math.max(1, Math.min(10, Math.floor(Number(maxFailedAttempts) || 5)));

  teamDb.exec('BEGIN IMMEDIATE');
  try {
    teamDb.prepare(`
      INSERT INTO rooms (
        room_id, title, short_title, project_key, description,
        default_role, member_roles_json, slash_commands_json,
        reply_mode, status, room_kind, is_guest, kb_access,
        sandbox_cwd, default_reply_mode, max_debate_rounds,
        max_concurrency, daily_turn_limit, toolless_only, updated_at
      ) VALUES (?, ?, ?, 'guest_sandbox', ?, ?, ?, ?, 'chief_only', 'active', 'guest_sandbox', 1, 'none', ?, 'chief_only', 0, 1, ?, 1, ?)
    `).run(
      safeRoomId,
      safeTitle,
      safeShortTitle,
      String(description || ''),
      safeDefaultRole,
      JSON.stringify(safeMembers),
      JSON.stringify(safeSlash),
      String(sandboxCwd || ''),
      safeDailyLimit,
      nowIso
    );

    teamDb.prepare(`
      INSERT INTO guest_links (
        link_id, room_id, label, token_hash, passcode_salt, passcode_hash,
        status, failed_attempts, max_failed_attempts, daily_turn_limit,
        expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?)
    `).run(
      safeLinkId,
      safeRoomId,
      safeLabel,
      tokenHash,
      passcodeSalt,
      passcodeHash,
      safeMaxFails,
      safeDailyLimit,
      expiresAt,
      nowIso
    );

    const room = teamDb.prepare('SELECT * FROM rooms WHERE room_id = ?').get(safeRoomId);
    const link = teamDb.prepare(`
      SELECT link_id, room_id, label, status, failed_attempts, max_failed_attempts,
             daily_turn_limit, expires_at, revoked_at, burned_at, last_used_at, created_at
      FROM guest_links WHERE link_id = ?
    `).get(safeLinkId);
    teamDb.exec('COMMIT');
    return { room, link };
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function listGuestLinks(teamDb, nowIso = new Date().toISOString()) {
  const rows = teamDb.prepare(`
    SELECT l.link_id, l.room_id, l.label, l.status, l.failed_attempts, l.max_failed_attempts,
           l.daily_turn_limit, l.expires_at, l.revoked_at, l.burned_at, l.last_used_at, l.created_at,
           r.title AS room_title, r.short_title AS room_short_title, r.is_guest, r.kb_access,
           r.max_concurrency, r.max_debate_rounds
    FROM guest_links l
    LEFT JOIN rooms r ON r.room_id = l.room_id
    ORDER BY l.created_at DESC
  `).all();
  return rows.map(row => ({
    ...row,
    status: (row.status === 'active' && row.expires_at <= nowIso) ? 'expired' : row.status
  }));
}

export function verifyGuestLinkPasscodeAtomic(teamDb, {
  tokenHash,
  verifyFn,
  sessionTokenHash = null,
  createSessionTokenHashFn = null,
  maxFailedAttemptsFallback = 5,
  nowIso = new Date().toISOString()
}) {
  if (typeof tokenHash !== 'string' || !tokenHash) {
    return { ok: false, reason: 'invalid_token', statusCode: 401 };
  }
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    const link = teamDb.prepare('SELECT * FROM guest_links WHERE token_hash = ?').get(tokenHash);
    if (!link) {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'not_found', statusCode: 401 };
    }
    if (link.status === 'burned') {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'burned', burned: true, linkId: link.link_id, roomId: link.room_id, statusCode: 403 };
    }
    if (link.status === 'revoked') {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'revoked', linkId: link.link_id, roomId: link.room_id, statusCode: 403 };
    }
    if (link.status !== 'active' || link.expires_at <= nowIso) {
      if (link.status === 'active') {
        teamDb.prepare(`UPDATE guest_links SET status = 'expired' WHERE link_id = ?`).run(link.link_id);
        teamDb.prepare(`UPDATE guest_sessions SET status = 'expired' WHERE link_id = ? AND status = 'active'`).run(link.link_id);
      }
      teamDb.exec('COMMIT');
      return { ok: false, reason: 'expired', linkId: link.link_id, roomId: link.room_id, statusCode: 403 };
    }

    const matched = typeof verifyFn === 'function'
      ? verifyFn(link.passcode_salt, link.passcode_hash) === true
      : false;
    if (!matched) {
      const nextFails = (Number(link.failed_attempts) || 0) + 1;
      const maxFails = Math.max(1, Number(link.max_failed_attempts) || maxFailedAttemptsFallback);
      if (nextFails >= maxFails) {
        teamDb.prepare(`
          UPDATE guest_links
          SET failed_attempts = ?, status = 'burned', burned_at = ?
          WHERE link_id = ?
        `).run(nextFails, nowIso, link.link_id);
        teamDb.prepare(`
          UPDATE guest_sessions
          SET status = 'revoked'
          WHERE link_id = ? AND status = 'active'
        `).run(link.link_id);
        teamDb.exec('COMMIT');
        return {
          ok: false,
          reason: 'burned',
          burned: true,
          linkId: link.link_id,
          roomId: link.room_id,
          failedAttempts: nextFails,
          maxFailedAttempts: maxFails,
          statusCode: 403
        };
      }
      teamDb.prepare(`
        UPDATE guest_links SET failed_attempts = ? WHERE link_id = ?
      `).run(nextFails, link.link_id);
      teamDb.exec('COMMIT');
      return {
        ok: false,
        reason: 'invalid_passcode',
        burned: false,
        linkId: link.link_id,
        roomId: link.room_id,
        failedAttempts: nextFails,
        remainingAttempts: maxFails - nextFails,
        statusCode: 401
      };
    }

    const finalSessionHash = typeof createSessionTokenHashFn === 'function'
      ? createSessionTokenHashFn()
      : sessionTokenHash;
    if (typeof finalSessionHash !== 'string' || !finalSessionHash) {
      throw new Error('sessionTokenHash is required');
    }
    const sessionId = `gs_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    teamDb.prepare(`
      UPDATE guest_links
      SET failed_attempts = 0, last_used_at = ?
      WHERE link_id = ?
    `).run(nowIso, link.link_id);
    teamDb.prepare(`
      INSERT INTO guest_sessions (
        session_id, link_id, room_id, session_token_hash, status, expires_at, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(sessionId, link.link_id, link.room_id, finalSessionHash, link.expires_at, nowIso, nowIso);
    teamDb.exec('COMMIT');
    return {
      ok: true,
      linkId: link.link_id,
      roomId: link.room_id,
      sessionId,
      expiresAt: link.expires_at,
      dailyTurnLimit: link.daily_turn_limit
    };
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function getActiveGuestSessionByTokenHash(teamDb, sessionTokenHash, nowIso = new Date().toISOString()) {
  if (typeof sessionTokenHash !== 'string' || !sessionTokenHash) {
    return { ok: false, reason: 'missing' };
  }
  const row = teamDb.prepare(`
    SELECT s.session_id, s.link_id, s.room_id, s.status AS session_status, s.expires_at AS session_expires_at,
           l.label AS link_label, l.status AS link_status, l.expires_at AS link_expires_at, l.daily_turn_limit,
           r.status AS room_status, r.room_kind, r.is_guest, r.kb_access
    FROM guest_sessions s
    JOIN guest_links l ON l.link_id = s.link_id
    JOIN rooms r ON r.room_id = s.room_id
    WHERE s.session_token_hash = ?
  `).get(sessionTokenHash);
  if (!row) {
    return { ok: false, reason: 'not_found' };
  }
  if (row.link_status === 'burned') {
    return { ok: false, reason: 'burned', linkId: row.link_id, roomId: row.room_id };
  }
  if (row.link_status === 'revoked' || row.session_status === 'revoked') {
    return { ok: false, reason: 'revoked', linkId: row.link_id, roomId: row.room_id };
  }
  if (
    row.link_status !== 'active' ||
    row.session_status !== 'active' ||
    row.link_expires_at <= nowIso ||
    row.session_expires_at <= nowIso
  ) {
    return { ok: false, reason: 'expired', linkId: row.link_id, roomId: row.room_id };
  }
  if (row.room_status === 'archived' || (row.room_kind !== 'guest_sandbox' && Number(row.is_guest) !== 1)) {
    return { ok: false, reason: 'room_inactive', linkId: row.link_id, roomId: row.room_id };
  }
  try {
    teamDb.prepare(`UPDATE guest_sessions SET last_seen_at = ? WHERE session_id = ?`).run(nowIso, row.session_id);
  } catch {}
  return {
    ok: true,
    session: {
      session_id: row.session_id,
      link_id: row.link_id,
      room_id: row.room_id,
      label: row.link_label,
      expires_at: row.link_expires_at < row.session_expires_at ? row.link_expires_at : row.session_expires_at,
      daily_turn_limit: row.daily_turn_limit
    }
  };
}

export function isGuestSessionRowStillActive(teamDb, sessionId, nowIso = new Date().toISOString()) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const row = teamDb.prepare(`
    SELECT s.status AS session_status, s.expires_at AS session_expires_at,
           l.status AS link_status, l.expires_at AS link_expires_at,
           r.status AS room_status
    FROM guest_sessions s
    JOIN guest_links l ON l.link_id = s.link_id
    JOIN rooms r ON r.room_id = s.room_id
    WHERE s.session_id = ?
  `).get(sessionId);
  if (!row) return false;
  return (
    row.session_status === 'active' &&
    row.link_status === 'active' &&
    row.room_status !== 'archived' &&
    row.session_expires_at > nowIso &&
    row.link_expires_at > nowIso
  );
}

export function revokeGuestLinkAtomic(teamDb, linkId, nowIso = new Date().toISOString()) {
  if (typeof linkId !== 'string' || !linkId) {
    return { ok: false, reason: 'not_found' };
  }
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    const existing = teamDb.prepare('SELECT link_id, room_id, status FROM guest_links WHERE link_id = ?').get(linkId);
    if (!existing) {
      teamDb.exec('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (existing.status === 'active') {
      teamDb.prepare(`
        UPDATE guest_links SET status = 'revoked', revoked_at = ? WHERE link_id = ?
      `).run(nowIso, linkId);
    }
    teamDb.prepare(`
      UPDATE guest_sessions SET status = 'revoked' WHERE link_id = ? AND status = 'active'
    `).run(linkId);
    teamDb.exec('COMMIT');
    return { ok: true, linkId: existing.link_id, roomId: existing.room_id, previousStatus: existing.status };
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function revokeGuestSessionByTokenHash(teamDb, sessionTokenHash) {
  if (typeof sessionTokenHash !== 'string' || !sessionTokenHash) return { ok: false, sessionId: null };
  const existing = teamDb.prepare('SELECT session_id, link_id, room_id FROM guest_sessions WHERE session_token_hash = ?').get(sessionTokenHash);
  if (!existing) return { ok: false, sessionId: null };
  teamDb.prepare(`UPDATE guest_sessions SET status = 'revoked' WHERE session_token_hash = ? AND status = 'active'`).run(sessionTokenHash);
  return { ok: true, sessionId: existing.session_id, linkId: existing.link_id, roomId: existing.room_id };
}

export function getGuestDailyTurnUsage(teamDb, roomId, usageDate = new Date().toISOString().slice(0, 10)) {
  const row = teamDb.prepare('SELECT turn_count FROM guest_turn_usage WHERE room_id = ? AND usage_date = ?').get(roomId, usageDate);
  return Number(row?.turn_count ?? 0);
}

export function consumeGuestDailyTurnAtomic(teamDb, roomId, usageDate = new Date().toISOString().slice(0, 10), limit = 20, nowIso = new Date().toISOString()) {
  const safeLimit = Math.max(1, Math.floor(Number(limit) || 20));
  teamDb.exec('BEGIN IMMEDIATE');
  try {
    const row = teamDb.prepare('SELECT turn_count FROM guest_turn_usage WHERE room_id = ? AND usage_date = ?').get(roomId, usageDate);
    const current = Number(row?.turn_count ?? 0);
    if (current >= safeLimit) {
      teamDb.exec('ROLLBACK');
      return { ok: false, used: current, limit: safeLimit };
    }
    teamDb.prepare(`
      INSERT INTO guest_turn_usage (room_id, usage_date, turn_count, updated_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(room_id, usage_date) DO UPDATE SET
        turn_count = turn_count + 1,
        updated_at = excluded.updated_at
    `).run(roomId, usageDate, nowIso);
    teamDb.exec('COMMIT');
    return { ok: true, used: current + 1, limit: safeLimit };
  } catch (err) {
    try { teamDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

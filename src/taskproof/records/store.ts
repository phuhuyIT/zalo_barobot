/**
 * store.ts
 *
 * Bảng task-proof trên cùng file SQLite (/data/app.db).
 * Chỉ official bot gọi initTaskproofTables (CREATE TABLE IF NOT EXISTS).
 * Worker chỉ assertTaskproofTablesExist — không CREATE, không PRAGMA user_version.
 *
 * Hai namespace ID (không dùng lẫn):
 * - official_chat_id: webhook Official Bot Platform (nhóm sau khi admin chọn
 *   lúc /task 1-1; /lienket và /gui vẫn gõ trong nhóm)
 * - zca_group_id: threadId zca-js (đối chiếu ảnh, mention) — NULL đến khi /lienket
 * task_group_picks và task_sample_pending chỉ official bot dùng (chọn nhóm 1-1
 * và ảnh mẫu cho caption). Worker không cần hai bảng đó.
 */

import Database from 'better-sqlite3';
import { openSqliteFile } from '../../store';
import { seedTaskproofSettings } from './settings';

export const TASKPROOF_TABLES = [
  'tasks',
  'submissions',
  'group_members_cache',
  'group_id_map',
  'processed_messages',
  'taskproof_settings',
  'gemini_usage',
  'task_member_progress',
] as const;

export type TaskStatus = 'collecting' | 'overdue' | 'completed' | 'cancelled';

const initializedDbs = new WeakSet<Database.Database>();

let workerDb: Database.Database | null = null;

export function initTaskproofTables(database: Database.Database): void {
  if (initializedDbs.has(database)) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS gemini_usage (
      model TEXT PRIMARY KEY,
      calls INTEGER NOT NULL,
      tokens INTEGER NOT NULL,
      missing INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      short_code TEXT NOT NULL UNIQUE,
      official_chat_id TEXT NOT NULL,
      zca_group_id TEXT,
      link TEXT NOT NULL,
      reference_text TEXT NOT NULL,
      required_count INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      reminded_at INTEGER,
      remind_count INTEGER NOT NULL DEFAULT 0,
      reported_at INTEGER,
      sample_stored_path TEXT,
      canonical_link TEXT,
      post_type TEXT NOT NULL DEFAULT 'image',
      post_type_locked INTEGER NOT NULL DEFAULT 0,
      required_actions TEXT NOT NULL DEFAULT '["like"]',
      sample_meta TEXT,
      engine TEXT NOT NULL DEFAULT 'hybrid'
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_open_zca ON tasks(zca_group_id, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);

    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      uid_from TEXT NOT NULL,
      display_name TEXT NOT NULL,
      image_url TEXT NOT NULL,
      stored_path TEXT,
      match_score REAL NOT NULL,
      created_at INTEGER NOT NULL,
      proof_origin TEXT NOT NULL DEFAULT 'group',
      phash TEXT,
      detected_like INTEGER NOT NULL DEFAULT 0,
      detected_cmt INTEGER NOT NULL DEFAULT 0,
      detected_share INTEGER NOT NULL DEFAULT 0,
      verdict TEXT
    );

    CREATE TABLE IF NOT EXISTS group_members_cache (
      zca_group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (zca_group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS group_id_map (
      official_chat_id TEXT PRIMARY KEY,
      zca_group_id     TEXT NOT NULL UNIQUE,
      display_name     TEXT,
      linked_at        INTEGER NOT NULL,
      linked_by_uid    TEXT
    );

    CREATE TABLE IF NOT EXISTS processed_messages (
      zca_group_id TEXT NOT NULL,
      msg_id       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (zca_group_id, msg_id)
    );

    CREATE TABLE IF NOT EXISTS taskproof_settings (
      key        TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_group_picks (
      token TEXT PRIMARY KEY,
      admin_chat_id TEXT NOT NULL,
      link TEXT NOT NULL,
      reference_text TEXT NOT NULL,
      required_count INTEGER,
      deadline INTEGER NOT NULL,
      groups_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      chosen_official_chat_id TEXT,
      required_actions TEXT,
      post_type TEXT,
      post_type_locked INTEGER NOT NULL DEFAULT 0,
      engine TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_task_group_picks_admin
      ON task_group_picks(admin_chat_id, created_at);

    CREATE TABLE IF NOT EXISTS task_sample_pending (
      admin_chat_id TEXT PRIMARY KEY,
      link TEXT NOT NULL,
      required_count INTEGER,
      deadline INTEGER NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL DEFAULT '',
      photo_url TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      required_actions TEXT,
      post_type TEXT,
      post_type_locked INTEGER NOT NULL DEFAULT 0,
      engine TEXT
    );

    CREATE TABLE IF NOT EXISTS task_member_progress (
      task_id TEXT NOT NULL,
      uid_from TEXT NOT NULL,
      display_name TEXT,
      has_liked INTEGER NOT NULL DEFAULT 0,
      has_commented INTEGER NOT NULL DEFAULT 0,
      has_shared INTEGER NOT NULL DEFAULT 0,
      is_completed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      PRIMARY KEY (task_id, uid_from),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_submissions_task ON submissions(task_id);
    CREATE INDEX IF NOT EXISTS idx_processed_messages_created ON processed_messages(created_at);
  `);

  ensureTaskV2Columns(database);
  ensureSubmissionProofOrigin(database);
  rebuildSubmissionsIfInlineMemberUnique(database);
  ensureSubmissionV2Columns(database);
  ensurePickV2Columns(database);
  ensureTaskSamplePath(database);
  dropLegacyReportGroupColumns(database);
  database.exec(`
    DROP INDEX IF EXISTS idx_tasks_short_code;
    CREATE INDEX IF NOT EXISTS idx_submissions_task_uid ON submissions(task_id, uid_from);
    CREATE INDEX IF NOT EXISTS idx_submissions_task_phash ON submissions(task_id, phash);
    CREATE INDEX IF NOT EXISTS idx_progress_task_completed ON task_member_progress(task_id, is_completed);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_post_per_group
      ON tasks(official_chat_id, canonical_link)
      WHERE status != 'cancelled' AND canonical_link IS NOT NULL;
  `);
  if (columnNames(database, 'tasks').has('reported_at')) {
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_unreported
        ON tasks(created_at)
        WHERE status = 'completed' AND reported_at IS NULL;
    `);
  }
  initializedDbs.add(database);
  seedTaskproofSettings(database);
}

/** Ảnh mẫu để đối chiếu, kể cả khi không tính vào quota của admin. */
export function ensureTaskSamplePath(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
  if (cols.some((col) => col.name === 'sample_stored_path')) return;
  database.exec(`ALTER TABLE tasks ADD COLUMN sample_stored_path TEXT`);
}

/** Ảnh mẫu giữ nguyên khi cùng người gửi ảnh sau trong nhóm. Worker chỉ đọc cột này. */
export function ensureSubmissionProofOrigin(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(submissions)`).all() as Array<{ name: string }>;
  if (cols.some((col) => col.name === 'proof_origin')) return;
  database.exec(
    `ALTER TABLE submissions ADD COLUMN proof_origin TEXT NOT NULL DEFAULT 'group'`
  );
}

function columnNames(database: Database.Database, table: string): Set<string> {
  const cols = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(cols.map((col) => col.name));
}

function addMissingColumns(
  database: Database.Database,
  table: string,
  specs: Array<[column: string, ddl: string]>
): void {
  const existing = columnNames(database, table);
  for (const [column, ddl] of specs) {
    if (existing.has(column)) continue;
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    existing.add(column);
  }
}

/** Cột v2 trên tasks. Bảng cũ không có các cột này trong CREATE. */
export function ensureTaskV2Columns(database: Database.Database): void {
  addMissingColumns(database, 'tasks', [
    ['remind_count', 'remind_count INTEGER NOT NULL DEFAULT 0'],
    ['reminded_at', 'reminded_at INTEGER'],
    ['reported_at', 'reported_at INTEGER'],
    ['canonical_link', 'canonical_link TEXT'],
    ['post_type', `post_type TEXT NOT NULL DEFAULT 'image'`],
    ['post_type_locked', 'post_type_locked INTEGER NOT NULL DEFAULT 0'],
    ['required_actions', `required_actions TEXT NOT NULL DEFAULT '["like"]'`],
    ['sample_meta', 'sample_meta TEXT'],
    ['engine', `engine TEXT NOT NULL DEFAULT 'hybrid'`],
    ['close_reason', 'close_reason TEXT'],
  ]);
}

export function ensureSubmissionV2Columns(database: Database.Database): void {
  addMissingColumns(database, 'submissions', [
    ['phash', 'phash TEXT'],
    ['detected_like', 'detected_like INTEGER NOT NULL DEFAULT 0'],
    ['detected_cmt', 'detected_cmt INTEGER NOT NULL DEFAULT 0'],
    ['detected_share', 'detected_share INTEGER NOT NULL DEFAULT 0'],
    ['verdict', 'verdict TEXT'],
  ]);
}

function ensurePickActionColumns(database: Database.Database, table: string): void {
  addMissingColumns(database, table, [
    ['required_actions', 'required_actions TEXT'],
    ['post_type', 'post_type TEXT'],
    ['post_type_locked', 'post_type_locked INTEGER NOT NULL DEFAULT 0'],
    ['engine', 'engine TEXT'],
  ]);
}

export function ensurePickV2Columns(database: Database.Database): void {
  ensurePickActionColumns(database, 'task_group_picks');
  ensurePickActionColumns(database, 'task_sample_pending');
}

export function dropLegacyReportGroupColumns(database: Database.Database): void {
  for (const table of ['tasks', 'task_group_picks', 'task_sample_pending'] as const) {
    if (columnNames(database, table).has('report_group_id')) {
      database.exec(`ALTER TABLE ${table} DROP COLUMN report_group_id`);
    }
  }
  database.prepare(`DELETE FROM taskproof_settings WHERE key = 'default_report_group_id'`).run();
}

function submissionsCreateSql(database: Database.Database): string {
  const row = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'`)
    .get() as { sql: string } | undefined;
  return row?.sql || '';
}

/** UNIQUE(task_id, uid_from) nằm trong CREATE TABLE. SQLite không ALTER được. */
export function submissionsHaveInlineMemberUnique(database: Database.Database): boolean {
  return /UNIQUE\s*\(\s*task_id\s*,\s*uid_from\s*\)/i.test(submissionsCreateSql(database));
}

const SUBMISSIONS_V2_DDL = `
  CREATE TABLE submissions_new (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    uid_from TEXT NOT NULL,
    display_name TEXT NOT NULL,
    image_url TEXT NOT NULL,
    stored_path TEXT,
    match_score REAL NOT NULL,
    created_at INTEGER NOT NULL,
    proof_origin TEXT NOT NULL DEFAULT 'group',
    phash TEXT,
    detected_like INTEGER NOT NULL DEFAULT 0,
    detected_cmt INTEGER NOT NULL DEFAULT 0,
    detected_share INTEGER NOT NULL DEFAULT 0,
    verdict TEXT
  );
`;

/**
 * submissions_new → copy → drop → rename. Giữ mọi row.
 * verdict trên row cũ là NULL. Không có UNIQUE(task_id, uid_from).
 */
export function rebuildSubmissionsIfInlineMemberUnique(database: Database.Database): void {
  if (!submissionsHaveInlineMemberUnique(database)) return;
  ensureSubmissionProofOrigin(database);
  const rebuild = database.transaction(() => {
    database.exec(SUBMISSIONS_V2_DDL);
    database.exec(`
      INSERT INTO submissions_new (
        id, task_id, uid_from, display_name, image_url, stored_path,
        match_score, created_at, proof_origin
      )
      SELECT
        id, task_id, uid_from, display_name, image_url, stored_path,
        match_score, created_at, COALESCE(proof_origin, 'group')
      FROM submissions
    `);
    database.exec(`DROP TABLE submissions`);
    database.exec(`ALTER TABLE submissions_new RENAME TO submissions`);
    database.exec(`CREATE INDEX IF NOT EXISTS idx_submissions_task ON submissions(task_id)`);
  });
  rebuild();
}

const PROCESSED_MESSAGE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const GROUP_PICK_RETENTION_MS = 24 * 60 * 60 * 1000;

export function pruneTaskproofEphemeral(
  database: Database.Database,
  now: number = Date.now()
): { processed: number; picks: number } {
  return database.transaction(() => {
    const processed = database
      .prepare(`DELETE FROM processed_messages WHERE created_at < ?`)
      .run(now - PROCESSED_MESSAGE_TTL_MS);
    const picks = database
      .prepare(`DELETE FROM task_group_picks WHERE expires_at < ?`)
      .run(now - GROUP_PICK_RETENTION_MS);
    database.prepare(`DELETE FROM task_sample_pending WHERE expires_at < ?`).run(now);
    return { processed: Number(processed.changes || 0), picks: Number(picks.changes || 0) };
  })();
}

export function listMissingTaskproofTables(database: Database.Database): string[] {
  const existing = new Set(
    (
      database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
  );
  return TASKPROOF_TABLES.filter((name) => !existing.has(name));
}

export function assertTaskproofTablesExist(database: Database.Database): void {
  const missing = listMissingTaskproofTables(database);
  if (missing.length === 0) return;
  throw new Error(
    `Task-proof tables missing: ${missing.join(', ')}. Official bot must create them first.`
  );
}

/**
 * Kết nối worker: WAL + busy_timeout, không CREATE TABLE.
 * Thiếu file hoặc thiếu bảng → throw (worker từ chối start).
 */
export function getWorkerDatabase(customPath?: string): Database.Database {
  if (workerDb) return workerDb;
  workerDb = openSqliteFile(customPath);
  try {
    assertTaskproofTablesExist(workerDb);
  } catch (err) {
    workerDb.close();
    workerDb = null;
    throw err;
  }
  return workerDb;
}

export function peekWorkerDatabase(): Database.Database | null {
  return workerDb;
}

export function closeWorkerDatabase(): void {
  if (workerDb) {
    workerDb.close();
    workerDb = null;
  }
}

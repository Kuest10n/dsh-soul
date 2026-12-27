// dsh-soul 数据库：node:sqlite 驱动、全量建表、PRAGMA user_version 迁移。
// SQL 只允许出现在本文件与后续 lib/store/* 内；其他模块通过返回对象操作。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizeForSearch } from './normalize.js';

export const SCHEMA_VERSION = 6;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('profile','lore','fact','episode')),
  scope TEXT NOT NULL DEFAULT 'global',
  content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 4000),
  data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  index_body TEXT NOT NULL DEFAULT '',
  keys TEXT NOT NULL DEFAULT '',
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user','llm','tool','import')),
  review TEXT NOT NULL DEFAULT 'auto' CHECK (review IN ('auto','pending','approved','rejected')),
  stale INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  valid_from TEXT,
  valid_to TEXT,
  source_session TEXT NOT NULL DEFAULT '',
  job_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_unique
  ON memories(kind, scope, keys) WHERE kind = 'profile' AND archived = 0;
CREATE INDEX IF NOT EXISTS idx_memories_kind_scope
  ON memories(kind, scope, archived, review);

CREATE VIEW visible_memories AS
  SELECT * FROM memories WHERE archived = 0 AND review IN ('auto','approved');

CREATE VIRTUAL TABLE memories_fts USING fts5(
  index_body, kind UNINDEXED, scope UNINDEXED, archived UNINDEXED, review UNINDEXED,
  content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, index_body, kind, scope, archived, review)
  VALUES (new.id, new.index_body, new.kind, new.scope, new.archived, new.review);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, index_body, kind, scope, archived, review)
  VALUES ('delete', old.id, old.index_body, old.kind, old.scope, old.archived, old.review);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, index_body, kind, scope, archived, review)
  VALUES ('delete', old.id, old.index_body, old.kind, old.scope, old.archived, old.review);
  INSERT INTO memories_fts(rowid, index_body, kind, scope, archived, review)
  VALUES (new.id, new.index_body, new.kind, new.scope, new.archived, new.review);
END;

CREATE TABLE IF NOT EXISTS raw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  msg_index INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL,
  index_body TEXT NOT NULL DEFAULT '',
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_raw_session_msg ON raw_messages(session_id, msg_index);
CREATE INDEX IF NOT EXISTS idx_raw_session_id ON raw_messages(session_id, msg_index);

CREATE VIRTUAL TABLE raw_fts USING fts5(
  index_body, session_id UNINDEXED, deleted UNINDEXED,
  content='raw_messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER raw_ai AFTER INSERT ON raw_messages BEGIN
  INSERT INTO raw_fts(rowid, index_body, session_id, deleted) VALUES (new.id, new.index_body, new.session_id, new.deleted);
END;
CREATE TRIGGER raw_ad AFTER DELETE ON raw_messages BEGIN
  INSERT INTO raw_fts(raw_fts, rowid, index_body, session_id, deleted) VALUES ('delete', old.id, old.index_body, old.session_id, old.deleted);
END;
CREATE TRIGGER raw_au AFTER UPDATE ON raw_messages BEGIN
  INSERT INTO raw_fts(raw_fts, rowid, index_body, session_id, deleted) VALUES ('delete', old.id, old.index_body, old.session_id, old.deleted);
  INSERT INTO raw_fts(rowid, index_body, session_id, deleted) VALUES (new.id, new.index_body, new.session_id, new.deleted);
END;

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  from_msg_index INTEGER NOT NULL,
  to_msg_index INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed','dropped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_by TEXT,
  episode_memory_id INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_range ON jobs(session_id, from_msg_index);

CREATE TABLE IF NOT EXISTS memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('add','update','archive','restore','restore_version','retype','approve','reject')),
  snapshot TEXT NOT NULL,
  changed_by TEXT NOT NULL CHECK (changed_by IN ('llm','tool','user','import','system')),
  changed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_memory ON memory_history(memory_id, id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// 版本化迁移数组：每个元素 { version, sql }，按 version 升序执行。
// v2：原话档案按工作区/项目 scope 隔离（旧行由 SQLite 以 DEFAULT 'global' 回填）。
const MIGRATION_V2_RAW_SCOPE = `
ALTER TABLE raw_messages ADD COLUMN scope TEXT NOT NULL DEFAULT 'global';
CREATE INDEX IF NOT EXISTS idx_raw_scope ON raw_messages(scope, deleted);
`;

// v3（R1 §3）：记忆与原话增加 work|role 模式；记忆增加归一化原文字段 norm_content（短查询兜底）；
// 项目/会话模式设置表；profile 唯一约束改为同 mode 内唯一；重建 visible_memories 以暴露新列。
const MIGRATION_V3_MODE = `
ALTER TABLE memories ADD COLUMN mode TEXT NOT NULL DEFAULT 'work' CHECK (mode IN ('work','role'));
ALTER TABLE memories ADD COLUMN norm_content TEXT;
DROP INDEX IF EXISTS idx_profile_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_unique
  ON memories(kind, mode, scope, keys) WHERE kind = 'profile' AND archived = 0;
CREATE INDEX IF NOT EXISTS idx_memories_mode
  ON memories(mode, kind, scope, archived, review);
ALTER TABLE raw_messages ADD COLUMN mode TEXT NOT NULL DEFAULT 'work' CHECK (mode IN ('work','role'));
CREATE INDEX IF NOT EXISTS idx_raw_mode ON raw_messages(mode, session_id, deleted);
ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'work' CHECK (mode IN ('work','role'));
CREATE INDEX IF NOT EXISTS idx_jobs_mode ON jobs(mode, status, next_run_at);
CREATE TABLE IF NOT EXISTS mode_settings (
  kind TEXT NOT NULL CHECK (kind IN ('project','session')),
  target TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('work','role')),
  updated_at TEXT NOT NULL,
  changed_by TEXT NOT NULL DEFAULT 'ui',
  PRIMARY KEY (kind, target)
);
DROP VIEW IF EXISTS visible_memories;
CREATE VIEW visible_memories AS
  SELECT id, kind, scope, mode, norm_content, content, data, index_body, keys, importance, origin, review, stale, archived, pinned,
         valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count, version
  FROM memories WHERE archived = 0 AND review IN ('auto','approved');
`;

// v3 数据回填：norm_content = 归一化原文（SQL 里没有 JS 归一化，放在迁移的 run 回调里逐行写）。
function backfillNormContent(raw) {
  const rows = raw.prepare('SELECT id, content FROM memories WHERE norm_content IS NULL').all();
  const update = raw.prepare('UPDATE memories SET norm_content = ? WHERE id = ?');
  for (const row of rows) update.run(normalizeForSearch(row.content), row.id);
}

// v4（计划书 §3.1.1 类型体系）：memories.kind 的 CHECK 从四个旧键扩到八个。
// SQLite 不能就地改 CHECK，按官方「换表」流程重建：新表 → 搬数据 → 删旧表（连带触发器）→ 改名 →
// 重建索引/视图/触发器 → 让 FTS 索引对着换过名的表 rebuild。迁移在 db.open 的事务里跑，失败整体回滚。
// v5（E2 迁移批准）：memory_history.op 的 CHECK 增加 'approve'，用于记录负责人批准迁移行。
// 同样按 SQLite 换表流程重建（新表 → 搬数据 → 删旧表 → 改名 → 重建索引），迁移失败整体回滚。
const MIGRATION_V5_HISTORY_OP = `
CREATE TABLE memory_history_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('add','update','archive','restore','restore_version','retype','approve','reject')),
  snapshot TEXT NOT NULL,
  changed_by TEXT NOT NULL CHECK (changed_by IN ('llm','tool','user','import','system')),
  changed_at TEXT NOT NULL
);
INSERT INTO memory_history_v5 (id, memory_id, op, snapshot, changed_by, changed_at)
  SELECT id, memory_id, op, snapshot, changed_by, changed_at FROM memory_history;
DROP TABLE memory_history;
ALTER TABLE memory_history_v5 RENAME TO memory_history;
CREATE INDEX IF NOT EXISTS idx_history_memory ON memory_history(memory_id, id);
`;

const MIGRATION_V4_KINDS = `
DROP VIEW IF EXISTS visible_memories;
CREATE TABLE memories_v4 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('profile','lore','fact','episode','rule','preference','lesson','summary')),
  scope TEXT NOT NULL DEFAULT 'global',
  content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 4000),
  data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  index_body TEXT NOT NULL DEFAULT '',
  keys TEXT NOT NULL DEFAULT '',
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user','llm','tool','import')),
  review TEXT NOT NULL DEFAULT 'auto' CHECK (review IN ('auto','pending','approved','rejected')),
  stale INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  valid_from TEXT,
  valid_to TEXT,
  source_session TEXT NOT NULL DEFAULT '',
  job_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'work' CHECK (mode IN ('work','role')),
  norm_content TEXT
);
INSERT INTO memories_v4 (id, kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived,
  pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count,
  version, mode, norm_content)
  SELECT id, kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived,
  pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count,
  version, mode, norm_content FROM memories;
DROP TABLE memories;
ALTER TABLE memories_v4 RENAME TO memories;
CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_unique
  ON memories(kind, mode, scope, keys) WHERE kind = 'profile' AND archived = 0;
CREATE INDEX IF NOT EXISTS idx_memories_kind_scope
  ON memories(kind, scope, archived, review);
CREATE INDEX IF NOT EXISTS idx_memories_mode
  ON memories(mode, kind, scope, archived, review);
CREATE VIEW visible_memories AS
  SELECT * FROM memories WHERE archived = 0 AND review IN ('auto','approved');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, index_body, kind, scope, archived, review)
  VALUES (new.id, new.index_body, new.kind, new.scope, new.archived, new.review);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, index_body, kind, scope, archived, review)
  VALUES ('delete', old.id, old.index_body, old.kind, old.scope, old.archived, old.review);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, index_body, kind, scope, archived, review)
  VALUES ('delete', old.id, old.index_body, old.kind, old.scope, old.archived, old.review);
  INSERT INTO memories_fts(rowid, index_body, kind, scope, archived, review)
  VALUES (new.id, new.index_body, new.kind, new.scope, new.archived, new.review);
END;
INSERT INTO memories_fts(memories_fts) VALUES('rebuild');
`;

// I2/I3：任务记录拆分深度与用量字符数（截断拆分的任务要能看出是第几层）。
/** v6：jobs 记录拆分层数与字符用量（I2/I3）。列可能已存在（重跑）或 jobs 表尚未建（极简旧库夹具），逐列判断后再加。 */
export function migrateV6JobUsage(db) {
  const hasJobs = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get();
  if (!hasJobs) return;
  const cols = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  if (!cols.has('split_depth')) db.exec('ALTER TABLE jobs ADD COLUMN split_depth INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('input_chars')) db.exec('ALTER TABLE jobs ADD COLUMN input_chars INTEGER');
  if (!cols.has('output_chars')) db.exec('ALTER TABLE jobs ADD COLUMN output_chars INTEGER');
}

export const migrations = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: MIGRATION_V2_RAW_SCOPE },
  { version: 3, sql: MIGRATION_V3_MODE, run: backfillNormContent },
  { version: 4, sql: MIGRATION_V4_KINDS },
  { version: 5, sql: MIGRATION_V5_HISTORY_OP },
  { version: 6, sql: '', run: migrateV6JobUsage },
];

/** UTC 毫秒 ISO 字符串（形如 2026-12-25T00:00:00.000Z）。clock 可注入，返回 Date 或可解析时间值。 */
export function nowIso(clock = () => new Date()) {
  const value = typeof clock === 'function' ? clock() : clock;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError('nowIso: clock 返回了无效时间');
  return date.toISOString();
}

/**
 * 迁移前快照：用只读连接对源库执行 VACUUM INTO（包含 WAL 中已提交的内容）。
 * 目标必须不存在，避免覆盖旧备份；返回目标路径。
 */
export function backupDatabaseFile(sourcePath, targetPath) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') throw new TypeError('backupDatabaseFile: sourcePath 必须是非空字符串');
  if (typeof targetPath !== 'string' || targetPath.trim() === '') throw new TypeError('backupDatabaseFile: targetPath 必须是非空字符串');
  if (existsSync(targetPath)) throw new Error(`backupDatabaseFile: 目标已存在，拒绝覆盖：${targetPath}`);
  mkdirSync(dirname(targetPath), { recursive: true });
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 5000');
    source.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  } finally {
    source.close();
  }
  return targetPath;
}

/**
 * 打开数据库并迁移到 SCHEMA_VERSION。返回同步门面：
 * { raw, path, now(), close(), exec(sql), prepare(sql), transaction(fn) }
 * - path 默认 ':memory:'；文件库自动建父目录，设 WAL / synchronous=FULL / busy_timeout=5000。
 * - transaction(fn) 用 BEGIN IMMEDIATE / COMMIT / ROLLBACK，fn 必须同步；出错回滚后原样抛出。
 */
export function openDatabase({ path = ':memory:', clock = () => new Date() } = {}) {
  if (typeof path !== 'string' || path.trim() === '') throw new TypeError('openDatabase: path 必须是非空字符串');
  const isMemory = path === ':memory:';
  if (!isMemory) mkdirSync(dirname(path), { recursive: true });

  const raw = new DatabaseSync(path);
  let closed = false;

  function exec(sql) {
    return raw.exec(sql);
  }

  function prepare(sql) {
    return raw.prepare(sql);
  }

  function transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('transaction: fn 必须是函数');
    raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result && typeof result.then === 'function') throw new Error('transaction: 不支持异步函数');
      raw.exec('COMMIT');
      return result;
    } catch (error) {
      try { raw.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
      throw error;
    }
  }

  function now() {
    return nowIso(clock);
  }

  function close() {
    if (closed) return;
    raw.close();
    closed = true;
  }

  try {
    if (!isMemory) {
      raw.exec('PRAGMA journal_mode = WAL');
      raw.exec('PRAGMA synchronous = FULL');
    }
    raw.exec('PRAGMA busy_timeout = 5000');
    let current = Number(raw.prepare('PRAGMA user_version').get().user_version ?? 0);
    if (current > SCHEMA_VERSION) {
      throw new Error(`数据库版本 ${current} 高于当前代码支持的 ${SCHEMA_VERSION}，请升级 dsh-soul`);
    }
    for (const migration of migrations) {
      if (migration.version <= current) continue;
      transaction(() => {
        raw.exec(migration.sql);
        if (typeof migration.run === 'function') migration.run(raw);
        raw.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      });
      current = migration.version;
    }
  } catch (error) {
    try { raw.close(); } catch { /* 保留原始错误 */ }
    throw error;
  }

  return { raw, path, now, close, exec, prepare, transaction };
}

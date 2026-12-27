// 数据库迁移测试：SCHEMA_VERSION=2，raw_messages 增加 scope 列（v1 旧库升级与新建库两条路径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SCHEMA_VERSION, migrations, openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { tokenize } from '../lib/normalize.js';
import { createSoulStore } from '../lib/store/index.js';

const NOW = '2026-06-01T00:00:00.000Z';

function columnsOf(db) {
  return db.prepare('PRAGMA table_info(raw_messages)').all().map((c) => c.name);
}

test('SCHEMA_VERSION=5 且迁移数组含 v1…v5', () => {
  assert.equal(SCHEMA_VERSION, 6);
  assert.deepEqual(migrations.map((m) => m.version), [1, 2, 3, 4, 5, 6]);
  for (const m of migrations) assert.equal(typeof m.sql, 'string');
});

test('新库：顺序执行 v1→v6，user_version=6，raw_messages 含 scope 列（DEFAULT global）与 mode 列（DEFAULT work）', () => {
  const db = openDatabase();
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 6);
    const cols = db.prepare('PRAGMA table_info(raw_messages)').all();
    const scopeCol = cols.find((c) => c.name === 'scope');
    assert.ok(scopeCol, 'raw_messages 必须有 scope 列');
    assert.equal(scopeCol.type, 'TEXT');
    assert.equal(scopeCol.notnull, 1);
    assert.equal(scopeCol.dflt_value, "'global'");
    // v2 之前就存在的列仍完整保留
    const modeCol = cols.find((c) => c.name === 'mode');
    assert.ok(modeCol, 'raw_messages 必须有 mode 列');
    assert.equal(modeCol.dflt_value, "'work'");
    assert.deepEqual(cols.map((c) => c.name), ['id', 'session_id', 'msg_index', 'role', 'text', 'index_body', 'deleted', 'created_at', 'updated_at', 'scope', 'mode']);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_raw_scope'").get();
    assert.ok(idx, 'scope 过滤索引应存在');
    // 直接 INSERT（不写 scope）由 DEFAULT 填 global
    db.prepare('INSERT INTO raw_messages (session_id, msg_index, role, text, index_body, deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
      .run('s-def', 0, 'user', '缺省列', tokenize('缺省列').indexBody, NOW, NOW);
    assert.equal(db.prepare("SELECT scope FROM raw_messages WHERE session_id = 's-def'").get().scope, 'global');
    assert.equal(db.prepare("SELECT mode FROM raw_messages WHERE session_id = 's-def'").get().mode, 'work');
  } finally {
    db.close();
  }
});

test('旧 v1 库升级到 v5：旧行 scope 回填为 global、mode 回填为 work，可被默认 scope 检索/读取，项目 scope 不可见', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-db-'));
  const path = join(dir, 'old-v1.db');
  try {
    // 手工构建 v1 旧库：只跑 v1 schema，写入一条旧原话，user_version=1
    const legacy = new DatabaseSync(path);
    try {
      const v1 = migrations.find((m) => m.version === 1);
      assert.ok(v1);
      legacy.exec(v1.sql);
      legacy.prepare('PRAGMA user_version = 1').run();
      const text = '旧版本学日语的原话记录';
      legacy.prepare('INSERT INTO raw_messages (session_id, msg_index, role, text, index_body, deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
        .run('s-old', 0, 'user', text, tokenize(text).indexBody, NOW, NOW);
      assert.equal(Number(legacy.prepare('PRAGMA user_version').get().user_version), 1);
      assert.deepEqual(legacy.prepare('PRAGMA table_info(raw_messages)').all().map((c) => c.name).includes('scope'), false, 'v1 旧库不应有 scope 列');
    } finally {
      legacy.close();
    }

    // 用当前代码打开 → 自动迁移 v1→v2
    const db = openDatabase({ path, clock: () => new Date(NOW) });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 6);
      assert.ok(columnsOf(db).includes('scope'));
      assert.ok(columnsOf(db).includes('mode'));
      const rows = db.prepare('SELECT id, text, scope, mode FROM raw_messages').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].text, '旧版本学日语的原话记录');
      assert.equal(rows[0].scope, 'global', '旧行由 DEFAULT 回填为 global');
      assert.equal(rows[0].mode, 'work', '旧行由 DEFAULT 回填为 work');
      const scopeCol = db.prepare('PRAGMA table_info(raw_messages)').all().find((c) => c.name === 'scope');
      assert.equal(scopeCol.notnull, 1);
      assert.equal(scopeCol.dflt_value, "'global'");

      const store = createSoulStore({ db, config: Config, clock: () => new Date(NOW), log: () => {} });
      // 默认（global）可搜到/读到旧行；项目 scope 搜不到也读不到
      const globalHits = store.searchRaw('日语', { limit: 5 });
      assert.equal(globalHits.length, 1);
      assert.equal(globalHits[0].messageId, Number(rows[0].id));
      assert.deepEqual(store.searchRaw('日语', { limit: 5, scope: 'E:/proj/alpha' }), []);
      assert.equal(store.readRaw(rows[0].id).ok, true);
      assert.deepEqual(store.readRaw(rows[0].id, { scope: 'E:/proj/alpha' }), { ok: false, error: 'not_found' });
      assert.equal(store.getRawMessage(rows[0].id).scope, 'global');
      assert.equal(store.getRawMessage(rows[0].id, 'E:/proj/alpha'), null);
      // 升级后新写入的项目原话带 scope，且 FTS 正常
      const added = store.addRawMessage({ sessionId: 's-new', msgIndex: 0, role: 'user', text: '升级后新写入的木星原话', scope: 'E:/proj/alpha' });
      assert.equal(added.ok, true, JSON.stringify(added));
      const aHits = store.searchRaw('木星', { limit: 5, scope: 'E:/proj/alpha' });
      assert.deepEqual(aHits.map((h) => h.messageId), [added.id]);
      assert.deepEqual(store.searchRaw('木星', { limit: 5 }), []);
    } finally {
      db.close();
    }

    // 再次打开：版本已是 4，迁移幂等（不重复 ALTER）
    const reopened = openDatabase({ path, clock: () => new Date(NOW) });
    try {
      assert.equal(Number(reopened.prepare('PRAGMA user_version').get().user_version), 6);
      assert.equal(reopened.prepare('SELECT count(*) AS n FROM raw_messages').get().n, 2);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('高于当前版本的数据库拒绝打开（不降级、不破坏）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-db-'));
  const path = join(dir, 'future.db');
  try {
    const future = new DatabaseSync(path);
    try {
      future.prepare('PRAGMA user_version = 99').run();
    } finally {
      future.close();
    }
    assert.throws(() => openDatabase({ path }), /高于当前代码支持/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v5：v3 旧库升级后数据与 FTS 保留，kind 的 CHECK 接受四个新键、仍拒绝未知键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-db4-'));
  const path = join(dir, 'old-v3.db');
  try {
    const legacy = new DatabaseSync(path);
    try {
      for (const v of [1, 2, 3]) legacy.exec(migrations.find((m) => m.version === v).sql);
      legacy.prepare('PRAGMA user_version = 3').run();
      const body = '周末骑行到郊区看油菜花';
      legacy.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, created_at, updated_at)
        VALUES ('fact', 'global', ?, '{}', ?, '', 3, 'user', 'auto', ?, ?)`)
        .run(body, tokenize(body).indexBody, NOW, NOW);
    } finally {
      legacy.close();
    }

    const db = openDatabase({ path, clock: () => new Date(NOW) });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 6);
      assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 1, '换表后旧行不丢');
      assert.equal(db.prepare("SELECT kind FROM memories WHERE content LIKE '%油菜花%'").get().kind, 'fact');
      // FTS 在换表后仍能命中迁移过来的行
      assert.equal(db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH '油菜花'").get().n >= 1, true);
      // CHECK 扩到新键：四个新键都能落库，未知键仍被数据库拒绝
      for (const kind of ['rule', 'preference', 'lesson', 'summary']) {
        db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, created_at, updated_at)
          VALUES (?, 'global', ?, '{}', '', '', 3, 'user', 'auto', ?, ?)`).run(kind, `新键 ${kind}`, NOW, NOW);
      }
      let threw = null;
      try {
        db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, created_at, updated_at)
          VALUES ('bogus', 'global', 'x', '{}', '', '', 3, 'user', 'auto', ?, ?)`).run(NOW, NOW);
      } catch (error) { threw = error; }
      assert.ok(threw, '未知 kind 必须被 CHECK 拒绝');
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v5 迁移：v4 旧库的 memory_history 换成带 approve 的 CHECK，历史行保留且新增 op=approve 可写、未知 op 仍拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-v5-'));
  const file = join(dir, 'soul.db');
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE memory_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL,
      op TEXT NOT NULL CHECK (op IN ('add','update','archive','restore','restore_version','retype')),
      snapshot TEXT NOT NULL,
      changed_by TEXT NOT NULL CHECK (changed_by IN ('llm','tool','user','import','system')),
      changed_at TEXT NOT NULL
    );`);
    old.exec("INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (7, 'add', '{}', 'llm', '2026-12-01T00:00:00.000Z'), (7, 'archive', '{}', 'user', '2026-12-02T00:00:00.000Z')");
    old.exec('PRAGMA user_version = 4');
    old.close();

    const db = openDatabase({ path: file });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
      const kept = db.prepare('SELECT op FROM memory_history WHERE memory_id = 7 ORDER BY id').all().map((r) => r.op);
      assert.deepEqual(kept, ['add', 'archive']);
      assert.equal(Number(db.prepare('SELECT id FROM memory_history ORDER BY id DESC LIMIT 1').get().id), 2, 'AUTOINCREMENT 序号延续');
      db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (7, ?, ?, ?, ?)')
        .run('approve', JSON.stringify({ note: 'R1 迁移，负责人批准 2026-12-27' }), 'user', NOW);
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM memory_history WHERE op = 'approve'").get().n), 1);
      assert.throws(() => db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (7, ?, ?, ?, ?)')
        .run('bogus', '{}', 'user', NOW), /CHECK constraint failed/);
      assert.ok(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = 'idx_history_memory'").get(), '重建索引');
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

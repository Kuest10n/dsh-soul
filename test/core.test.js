// M1-A 核心模块测试：config / db / normalize / scope。运行：node --test test/core.test.js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { Config, loadConfig, resolveDbPath } from '../lib/config.js';
import { openDatabase, nowIso, SCHEMA_VERSION } from '../lib/db.js';
import {
  tokenize, queryTokens, querySplit, idf, dice, estimateTokens, truncateToTokens,
  STOP_CHARS, STOP_CHARS_SET,
} from '../lib/normalize.js';
import { normalizeScope, isGlobal, scopeMatches } from '../lib/scope.js';

const T0 = '2026-12-25T00:00:00.000Z';
const clock = () => new Date(T0);

describe('config', () => {
  test('默认值按计划书 §4.7 全量给出并冻结', () => {
    assert.equal(Object.isFrozen(Config), true);
    assert.equal(Object.isFrozen(Config.llm.openai), true);
    assert.equal(Config.dbPath, '');
    assert.equal(Config.capture.turnsPerJob, 10);
    assert.equal(Config.capture.idleMinutes, 10);
    assert.equal(Config.capture.strictReview, false);
    assert.equal(Config.inject.budgetTokens, 1500);
    assert.equal(Config.inject.compactBudgetTokens, 500);
    assert.equal(Config.inject.safetyFactor, 0.85);
    assert.deepEqual(Config.caps.compact, { profile: 160, episode: 150, lore: 120, fact: 80 });
    assert.deepEqual(Config.limits.standard, { profile: 2, episode: 2, lore: 4, fact: 8 });
    assert.equal(Config.raw.maxChars, 4000);
    assert.equal(Config.dedup.reviewThreshold, 0.4);
    assert.equal(Config.decay.staleMinRelevance, 0.7);
    assert.equal(Config.search.maxCandidates, 2000);
    assert.equal(Config.llm.provider, 'auto');
    assert.equal(Config.llm.remote.sendHistory, false);
    assert.equal(Config.embedding.openai.model, 'bge-m3');
    assert.deepEqual(Config.coexist, { mode: 'auto', longContextPluginIds: [], longContextToolNames: [] });
  });

  test('loadConfig 深合并、返回副本、数组整体替换', () => {
    const cfg = loadConfig({});
    assert.deepEqual(cfg, Config);
    assert.notEqual(cfg, Config);
    assert.notEqual(cfg.inject, Config.inject);
    const merged = loadConfig({ inject: { budgetTokens: 2000 }, llm: { openai: { baseUrl: 'http://x' } }, coexist: { longContextPluginIds: ['bili'] } });
    assert.equal(merged.inject.budgetTokens, 2000);
    assert.equal(merged.inject.compactBudgetTokens, 500);
    assert.equal(merged.inject.safetyFactor, 0.85);
    assert.equal(merged.llm.provider, 'auto');
    assert.equal(merged.llm.openai.baseUrl, 'http://x');
    assert.deepEqual(merged.coexist.longContextPluginIds, ['bili']);
    merged.inject.budgetTokens = 9999;
    merged.coexist.longContextPluginIds.push('x');
    assert.equal(Config.inject.budgetTokens, 1500);
    assert.deepEqual(Config.coexist.longContextPluginIds, []);
    assert.deepEqual(loadConfig({}), Config);
    assert.deepEqual(loadConfig(null), Config);
  });

  test('数值边界与阈值', () => {
    assert.equal(loadConfig({ inject: { budgetTokens: 200 } }).inject.budgetTokens, 200);
    assert.throws(() => loadConfig({ inject: { budgetTokens: 199 } }), /inject\.budgetTokens/);
    assert.equal(loadConfig({ capture: { turnsPerJob: 1 } }).capture.turnsPerJob, 1);
    assert.throws(() => loadConfig({ capture: { turnsPerJob: 0 } }), /capture\.turnsPerJob/);
    assert.equal(loadConfig({ capture: { idleMinutes: 1 } }).capture.idleMinutes, 1);
    assert.throws(() => loadConfig({ capture: { idleMinutes: 0.5 } }), /capture\.idleMinutes/);
    for (const key of ['safetyFactor', 'reviewThreshold', 'duplicateThreshold', 'staleMinRelevance', 'bigramFallbackMinRel']) {
      const where = { safetyFactor: 'inject', reviewThreshold: 'dedup', duplicateThreshold: 'dedup', staleMinRelevance: 'decay', bigramFallbackMinRel: 'search' }[key];
      assert.equal(loadConfig({ [where]: { [key]: 0 } })[where][key], 0);
      assert.equal(loadConfig({ [where]: { [key]: 1 } })[where][key], 1);
      assert.throws(() => loadConfig({ [where]: { [key]: 1.01 } }), new RegExp(`${where}\\.${key}`));
      assert.throws(() => loadConfig({ [where]: { [key]: -0.01 } }), new RegExp(`${where}\\.${key}`));
    }
    assert.throws(() => loadConfig({ decay: { minImportance: 0 } }), /decay\.minImportance/);
    assert.throws(() => loadConfig({ decay: { minImportance: 6 } }), /decay\.minImportance/);
    assert.throws(() => loadConfig({ capture: { turnsPerJob: 2.5 } }), /capture\.turnsPerJob/);
    assert.throws(() => loadConfig({ inject: { budgetTokens: '2000' } }), /inject\.budgetTokens/);
    assert.throws(() => loadConfig({ inject: { enabled: 1 } }), /inject\.enabled/);
    assert.throws(() => loadConfig({ inject: { budgetTokens: Infinity } }), /inject\.budgetTokens/);
  });

  test('枚举、必填 baseUrl、未知键与坏结构', () => {
    assert.throws(() => loadConfig({ llm: { provider: 'dsh' } }), /llm\.provider/);
    assert.throws(() => loadConfig({ embedding: { provider: 'auto' } }), /embedding\.provider/);
    assert.throws(() => loadConfig({ coexist: { mode: 'yes' } }), /coexist\.mode/);
    assert.equal(loadConfig({ coexist: { mode: 'on' } }).coexist.mode, 'on');
    assert.equal(loadConfig({ coexist: { mode: 'off' } }).coexist.mode, 'off');
    assert.throws(() => loadConfig({ coexist: { longContextPluginIds: 'bili' } }), /coexist\.longContextPluginIds/);
    assert.throws(() => loadConfig({ llm: { provider: 'openai' } }), /llm\.openai\.baseUrl/);
    assert.throws(() => loadConfig({ llm: { provider: 'openai', openai: { baseUrl: '   ' } } }), /llm\.openai\.baseUrl/);
    assert.doesNotThrow(() => loadConfig({ llm: { provider: 'openai', openai: { baseUrl: 'http://localhost:8000/v1' } } }));
    assert.throws(() => loadConfig({ embedding: { provider: 'openai' } }), /embedding\.openai\.baseUrl/);
    assert.doesNotThrow(() => loadConfig({ embedding: { provider: 'openai', openai: { baseUrl: 'http://e' } } }));
    assert.throws(() => loadConfig({ capture: { bogus: 1 } }), /capture\.bogus/);
    assert.throws(() => loadConfig({ bogus: 1 }), /bogus/);
    assert.throws(() => loadConfig({ capture: { turnsPerJob: undefined } }), /capture\.turnsPerJob/);
    assert.throws(() => loadConfig({ inject: 5 }), /inject/);
    assert.throws(() => loadConfig([]), /顶层配置/);
    assert.throws(() => loadConfig({ llm: { openai: null } }), /llm\.openai/);
  });

  test('resolveDbPath', () => {
    const fallback = join(homedir(), '.dsh', 'state', 'dsh-soul', 'soul.db');
    assert.equal(resolveDbPath(loadConfig({}), {}), fallback);
    assert.equal(resolveDbPath({ dbPath: '   ' }, {}), fallback);
    assert.equal(resolveDbPath({ dbPath: ' D:\\data\\soul.db ' }, { DSH_HOME: 'E:\\dsh-home' }), 'D:\\data\\soul.db');
    assert.equal(resolveDbPath({}, { DSH_HOME: ' E:\\dsh-home ' }), join('E:\\dsh-home', 'state', 'dsh-soul', 'soul.db'));
    assert.equal(resolveDbPath({ dbPath: '   ' }, { DSH_HOME: 'E:\\dsh-home' }), join('E:\\dsh-home', 'state', 'dsh-soul', 'soul.db'));
    assert.equal(resolveDbPath({ dataDir: ' E:\\memory ' }, { DSH_HOME: 'E:\\dsh-home' }), join('E:\\memory', 'soul.db'));
    assert.equal(resolveDbPath({ dataDir: '   ', dbPath: '' }, { DSH_HOME: '' }), fallback);
    assert.throws(() => resolveDbPath({ dbPath: 5 }), TypeError);
    assert.throws(() => resolveDbPath({ dataDir: 5 }), TypeError);
    assert.doesNotThrow(() => loadConfig({ dbPath: 'E:\\memory\\soul.db' }));
    assert.doesNotThrow(() => loadConfig({ dataDir: 'E:\\memory' }));
  });
});

function makeDb() {
  return openDatabase({ clock });
}

function insertMemory(db, o = {}) {
  const m = {
    kind: 'fact', scope: 'global', content: '默认内容', index_body: '默认 内容', keys: '',
    review: 'auto', archived: 0, pinned: 0, created_at: T0, updated_at: T0, ...o,
  };
  return Number(db.prepare(`INSERT INTO memories(kind, scope, content, index_body, keys, review, archived, pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.kind, m.scope, m.content, m.index_body, m.keys, m.review, m.archived, m.pinned, m.created_at, m.updated_at).lastInsertRowid);
}

function ftsIds(db, table, match) {
  return db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ? ORDER BY rowid`).all(match).map((r) => Number(r.rowid));
}

describe('db', () => {
  test('nowIso 与注入时钟', () => {
    assert.equal(nowIso(() => new Date('2026-12-25T08:09:10.123+08:00')), '2026-12-25T00:09:10.123Z');
    assert.equal(nowIso(clock), T0);
    assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.throws(() => nowIso(() => new Date('nope')), RangeError);
    const db = makeDb();
    assert.equal(db.now(), T0);
    assert.equal(db.path, ':memory:');
    for (const key of ['raw', 'path', 'now', 'close', 'exec', 'prepare', 'transaction']) assert.ok(key in db, key);
    db.close();
    assert.doesNotThrow(() => db.close());
  });

  test('内存库建全量表、索引、视图、触发器并到 user_version=3', () => {
    const db = makeDb();
    assert.equal(SCHEMA_VERSION, 3);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 3);
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((r) => r.name));
    for (const n of ['memories', 'raw_messages', 'jobs', 'memory_history', 'meta', 'memories_fts', 'raw_fts', 'visible_memories',
      'idx_profile_unique', 'idx_memories_kind_scope', 'idx_raw_session_msg', 'idx_raw_session_id', 'idx_jobs_range', 'idx_history_memory',
      'idx_memories_mode', 'idx_raw_mode', 'idx_jobs_mode', 'mode_settings',
      'memories_ai', 'memories_ad', 'memories_au', 'raw_ai', 'raw_ad', 'raw_au']) assert.ok(names.has(n), n);
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
    assert.equal(cols.length, 24);
    assert.ok(cols.includes('version') && cols.includes('last_accessed_at'));
    assert.ok(cols.includes('mode') && cols.includes('norm_content'));
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')");
    db.exec("INSERT INTO raw_fts(raw_fts) VALUES('integrity-check')");
    db.close();
  });

  test('事务 BEGIN IMMEDIATE/COMMIT/ROLLBACK 与同步守卫', () => {
    const db = makeDb();
    const put = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
    const value = db.transaction(() => { put.run('a', '1'); put.run('b', '2'); return 'ok'; });
    assert.equal(value, 'ok');
    assert.equal(db.prepare('SELECT count(*) AS n FROM meta').get().n, 2);
    const boom = new Error('boom');
    assert.throws(() => db.transaction(() => { put.run('c', '3'); throw boom; }), (e) => e === boom);
    assert.deepEqual(db.prepare('SELECT key FROM meta ORDER BY key').all().map((r) => r.key), ['a', 'b']);
    assert.throws(() => db.transaction(async () => { put.run('d', '4'); }), /不支持异步/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM meta').get().n, 2);
    assert.throws(() => db.prepare('SELECT * FROM no_such_table').get(), /no such table/);
    assert.throws(() => db.transaction('not a function'), TypeError);
    db.close();
  });

  test('memories_fts：插入、更新（新旧内容）、删除同步，并过 integrity-check', () => {
    const db = makeDb();
    const id = insertMemory(db, { content: '用户喜欢咖啡', index_body: '用户 喜欢 咖啡 欢咖' });
    assert.deepEqual(ftsIds(db, 'memories_fts', '"咖啡"'), [id]);
    assert.deepEqual(ftsIds(db, 'memories_fts', '"喝"'), []); // unicode61 不切中文单字，「茶」不是词元
    db.prepare('UPDATE memories SET content = ?, index_body = ?, version = version + 1 WHERE id = ?').run('用户改喝茶', '用户 改喝 喝茶 茶饮', id);
    assert.deepEqual(ftsIds(db, 'memories_fts', '"咖啡"'), []);
    assert.deepEqual(ftsIds(db, 'memories_fts', '"喝茶"'), [id]);
    const row = db.prepare('SELECT kind, scope, review FROM memories_fts WHERE rowid = ?').get(id);
    assert.equal(row.kind, 'fact');
    assert.equal(row.review, 'auto');
    // UNINDEXED 列不能做 MATCH 列过滤（review:auto 恒不命中），须 JOIN 内容表过滤。
    assert.deepEqual(ftsIds(db, 'memories_fts', '"喝茶" AND review:auto'), []);
    const joined = db.prepare(`SELECT m.id FROM memories_fts f JOIN memories m ON m.id = f.rowid
      WHERE memories_fts MATCH ? AND m.archived = 0 AND m.review IN ('auto','approved')`).all('"喝茶"').map((r) => Number(r.id));
    assert.deepEqual(joined, [id]);
    db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    assert.deepEqual(ftsIds(db, 'memories_fts', '"喝茶"'), []);
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')");
    db.close();
  });

  test('raw_fts：插入、更新（含 deleted）、删除同步', () => {
    const db = makeDb();
    const ins = db.prepare('INSERT INTO raw_messages(session_id, msg_index, role, text, index_body, deleted, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)');
    const id = Number(ins.run('s1', 0, 'user', '周末去爬山', '周末 爬山', 0, T0, T0).lastInsertRowid);
    assert.deepEqual(ftsIds(db, 'raw_fts', '"爬山"'), [id]);
    db.prepare('UPDATE raw_messages SET text = ?, index_body = ?, deleted = 1, updated_at = ? WHERE id = ?').run('改去游泳', '游泳', T0, id);
    assert.deepEqual(ftsIds(db, 'raw_fts', '"爬山"'), []);
    assert.deepEqual(ftsIds(db, 'raw_fts', '"游泳"'), [id]);
    assert.equal(db.prepare('SELECT deleted FROM raw_fts WHERE rowid = ?').get(id).deleted, 1);
    assert.throws(() => ins.run('s1', 0, 'user', '重复序号', '', 0, T0, T0), /UNIQUE constraint failed/);
    db.prepare('DELETE FROM raw_messages WHERE id = ?').run(id);
    assert.deepEqual(ftsIds(db, 'raw_fts', '"游泳"'), []);
    db.exec("INSERT INTO raw_fts(raw_fts) VALUES('integrity-check')");
    db.close();
  });

  test('visible_memories 隐藏 pending/rejected/archived', () => {
    const db = makeDb();
    const ids = {
      auto: insertMemory(db, { content: '自动', index_body: '自动', review: 'auto' }),
      approved: insertMemory(db, { content: '已批准', index_body: '批准', review: 'approved' }),
      pending: insertMemory(db, { content: '待确认', index_body: '确认', review: 'pending' }),
      rejected: insertMemory(db, { content: '已拒绝', index_body: '拒绝', review: 'rejected' }),
      archivedAuto: insertMemory(db, { content: '归档自动', index_body: '归档', review: 'auto', archived: 1 }),
      archivedApproved: insertMemory(db, { content: '归档批准', index_body: '归档', review: 'approved', archived: 1 }),
    };
    const visible = db.prepare('SELECT id FROM visible_memories ORDER BY id').all().map((r) => Number(r.id));
    assert.deepEqual(visible, [ids.auto, ids.approved]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 6);
    db.prepare("UPDATE memories SET review = 'approved' WHERE id = ?").run(ids.pending);
    db.prepare('UPDATE memories SET archived = 0 WHERE id = ?').run(ids.archivedApproved);
    assert.deepEqual(db.prepare('SELECT id FROM visible_memories ORDER BY id').all().map((r) => Number(r.id)), [ids.auto, ids.approved, ids.pending, ids.archivedApproved]);
    db.close();
  });

  test('profile 唯一索引含 scope，归档后释放唯一性', () => {
    const db = makeDb();
    const first = insertMemory(db, { kind: 'profile', scope: 'global', keys: 'user', index_body: '画像 用户' });
    assert.ok(first > 0);
    assert.throws(() => insertMemory(db, { kind: 'profile', scope: 'global', keys: 'user' }), /UNIQUE constraint failed/);
    const proj = insertMemory(db, { kind: 'profile', scope: 'project:e:/work/a', keys: 'user' });
    assert.ok(proj > 0);
    const projLower = insertMemory(db, { kind: 'profile', scope: 'project:e:/work/a', keys: 'persona' });
    assert.ok(projLower > 0);
    insertMemory(db, { kind: 'fact', scope: 'global', keys: 'user' });
    insertMemory(db, { kind: 'fact', scope: 'global', keys: 'user' });
    insertMemory(db, { kind: 'lore', scope: 'global', keys: 'user' });
    db.prepare('UPDATE memories SET archived = 1 WHERE id = ?').run(first);
    const replacement = insertMemory(db, { kind: 'profile', scope: 'global', keys: 'user' });
    assert.ok(replacement > 0);
    assert.throws(() => insertMemory(db, { kind: 'profile', scope: 'global', keys: 'user' }), /UNIQUE constraint failed/);
    // CHECK 约束抽查
    assert.throws(() => insertMemory(db, { kind: 'bogus' }), /CHECK constraint failed/);
    assert.throws(() => insertMemory(db, { content: '' }), /CHECK constraint failed/);
    assert.throws(() => insertMemory(db, { content: 'x'.repeat(4001) }), /CHECK constraint failed/);
    assert.throws(() => insertMemory(db, { review: 'bogus' }), /CHECK constraint failed/);
    db.close();
  });

  test('文件库：WAL、synchronous=FULL、busy_timeout、自动建目录、重开不重复迁移', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-core-'));
    const path = join(dir, 'nested', 'soul.db');
    let db = openDatabase({ path, clock });
    try {
      assert.equal(db.path, path);
      assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
      assert.equal(Number(db.prepare('PRAGMA synchronous').get().synchronous), 2);
      assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), 5000);
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 3);
      insertMemory(db, { content: '持久化', index_body: '持久化' });
      db.close();
      db = openDatabase({ path, clock });
      assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 1);
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 3);
      assert.deepEqual(ftsIds(db, 'memories_fts', '"持久化"'), [1]);
      db.exec('PRAGMA user_version = 99');
      db.close();
      assert.throws(() => openDatabase({ path }), /高于当前代码支持/);
    } finally {
      try { db.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('normalize', () => {
  test('tokenize：整词小写去重、单字丢弃、相邻双字去停用字、indexBody 为并集去重', () => {
    const r = tokenize('我喜欢喝咖啡，也喜欢喝茶。');
    assert.deepEqual(r.words, ['喜欢', '咖啡', '喝茶']);
    assert.deepEqual(r.bigrams, ['喜欢', '欢喝', '喝咖', '咖啡', '喝茶']);
    assert.deepEqual(r.tokens, ['喜欢', '咖啡', '喝茶', '欢喝', '喝咖']);
    assert.equal(r.indexBody, '喜欢 咖啡 喝茶 欢喝 喝咖');
    // 英文整词转小写；「插件」被分词器切成单字，靠相邻双字兜住。
    const en = tokenize('Hello WORLD GPT4 插件支持中文检索');
    assert.deepEqual(en.words, ['hello', 'world', 'gpt4', '支持', '中文', '检索']);
    assert.ok(en.bigrams.includes('插件'));
    // 相邻双字不跨标点、不跨非汉字段；含停用字的双字被丢弃
    const b = tokenize('插件，咖啡。的茶我和他');
    for (const bg of b.bigrams) {
      assert.ok(![...bg].some((ch) => STOP_CHARS_SET.has(ch)), bg);
    }
    assert.ok(b.bigrams.includes('插件') && b.bigrams.includes('咖啡'));
    assert.ok(!b.bigrams.includes('件的') && !b.bigrams.includes('茶我'));
    assert.deepEqual(tokenize('').tokens, []);
    assert.deepEqual(tokenize('a b c 的 了').words, []);
    assert.equal(tokenize('咖啡 咖啡 咖啡').tokens.filter((t) => t === '咖啡').length, 1);
    for (const ch of '的了是我你他她它在和与就也都而及或把被这那有个吗呢吧啊么着过地得') assert.ok(STOP_CHARS.includes(ch), ch);
  });

  test('停用词过滤：整词停用词、全停用字词、双字停用词都不进查询', () => {
    assert.deepEqual(queryTokens('我们 的 插件 可以 然后 一个 这个 什么 怎么 如何 还是 就是 可能 觉得 一下 没有 知道 请问 帮忙 帮我 接着 聊到'), ['插件']);
    assert.deepEqual(queryTokens('的 了 是 我 你 他 她 它 在 和 与'), []);
    assert.deepEqual(queryTokens('   '), []);
    assert.deepEqual(queryTokens('我是'), []);
    const split = querySplit('咖啡');
    assert.deepEqual(split, { words: ['咖啡'], bigrams: ['咖啡'] });
    const longSplit = querySplit('记忆插件检索');
    assert.deepEqual(longSplit.words, ['记忆', '检索']); // 「插件」被分词器切成单字，只出现在双字里
    assert.ok(longSplit.bigrams.includes('插件') && !longSplit.words.includes('插件'));
    assert.deepEqual(querySplit('可以 然后 如何'), { words: [], bigrams: [] }); // 双字停用词也被滤掉
    assert.deepEqual(queryTokens('可以 然后 如何'), []);
    assert.ok(!queryTokens('我是谁').includes('我是'));
    assert.ok(queryTokens('Hello WORLD 的').includes('hello'));
    assert.equal(new Set(queryTokens('记忆插件检索记忆')).size, queryTokens('记忆插件检索记忆').length);
  });

  test('idf 与 dice', () => {
    assert.equal(idf(0, 0), 0);
    assert.equal(idf(100, 0), Math.log(1 + 100 / 1));
    assert.equal(idf(100, 100), Math.log(1 + 100 / 101));
    assert.ok(idf(1000, 2) > idf(1000, 50));
    assert.throws(() => idf(-1, 0), RangeError);
    assert.equal(dice(['a', 'b'], ['b', 'c']), 0.5); // |A∩B|=1，|A|+|B|=4
    assert.equal(dice(['a', 'b'], ['a', 'b']), 1);
    assert.equal(dice(['a'], ['b']), 0);
    assert.equal(dice([], []), 0);
    assert.equal(dice(new Set(['a', 'b']), new Set(['b', 'c'])), 0.5);
    assert.equal(dice(tokenize('咖啡').tokens, tokenize('咖啡').tokens), 1);
  });

  test('estimateTokens：汉字/全角标点 1，其他每 4 字向上取整，>20 连续 ASCII 每 2 字符 1', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('你好'), 2);
    assert.equal(estimateTokens('，。！？；：'), 6);
    assert.equal(estimateTokens('hello'), 2); // 5/4 向上取整
    assert.equal(estimateTokens('hello world'), 3); // 11 个其他字符
    assert.equal(estimateTokens('a'.repeat(20)), 5); // 未超过 20，按其他字符
    assert.equal(estimateTokens('a'.repeat(21)), 11); // 超过 20，每 2 字符 1
    assert.equal(estimateTokens('a'.repeat(25)), 13);
    assert.equal(estimateTokens('a'.repeat(21) + '中'), 12);
    assert.equal(estimateTokens('中' + 'a'.repeat(4)), 2);
    assert.equal(estimateTokens('https://example.com/' + 'a'.repeat(20)), 20); // 40 字符长 ASCII 串
    assert.equal(estimateTokens('你好，世界！'), 6);
    assert.equal(estimateTokens('😀'), 1);
    assert.equal(estimateTokens('😀😀😀😀😀'), 2);
    assert.equal(estimateTokens('…'), 1);
  });

  test('truncateToTokens：放得下原样返回，句末优先，末尾 … 计入 cap，永不超 cap', () => {
    assert.equal(truncateToTokens('短文本', 10), '短文本');
    assert.equal(truncateToTokens('短文本', 3), '短文本');
    assert.equal(truncateToTokens('abcdefghij', 3), 'abcdefghij'); // 整 3 token
    const sentence = '今天天气很好。我们一起去公园散步吧，然后吃午饭。';
    assert.equal(estimateTokens(sentence), 24);
    assert.equal(truncateToTokens(sentence, 24), sentence);
    assert.equal(truncateToTokens(sentence, 8), '今天天气很好。…');
    assert.equal(truncateToTokens(sentence, 15), '今天天气很好。…');
    assert.equal(truncateToTokens(sentence, 23), '今天天气很好。…');
    // 无句末标点：按最长可放下的前缀切
    const long = 'abcdefghijklmnopqrstuvwxyz0123456789';
    assert.equal(estimateTokens(long), 18);
    const cut = truncateToTokens(long, 5);
    assert.equal(cut, 'abcdefghijklmnop…'); // 16 字符前缀未超 20，按 4 字符 1 token；… 占 1
    assert.equal(estimateTokens(cut), 5);
    // 换行当句末，且换行本身不保留
    assert.equal(truncateToTokens('第一行\n第二行内容很长', 4), '第一行…');
    assert.equal(truncateToTokens('第一行\n第二行内容很长', 2), '第…');
    // cap 过小
    assert.equal(truncateToTokens('任意长文本内容', 1), '…');
    assert.equal(truncateToTokens('任意长文本内容', 0), '');
    assert.equal(truncateToTokens('任意长文本内容', -5), '');
    assert.equal(truncateToTokens('', 5), '');
    assert.equal(truncateToTokens('', 0), '');
    // 全量不变量
    const mixed = '春节快到了，我们计划去云南旅行。需要提前订机票和酒店！预算大概八千元；还要准备防晒用品。Check https://example.com/booking/1234567890 now. 记住：带护照！';
    for (let cap = 0; cap <= estimateTokens(mixed) + 2; cap++) {
      const out = truncateToTokens(mixed, cap);
      if (cap < 1) { assert.equal(out, ''); continue; }
      assert.ok(estimateTokens(out) <= cap, `cap=${cap} out=${out}`);
      if (estimateTokens(mixed) <= cap) { assert.equal(out, mixed); continue; }
      assert.ok(out.endsWith('…'), `cap=${cap}`);
      assert.ok(out.length > 0);
      assert.ok(mixed.startsWith(out.slice(0, -1)));
    }
  });
});

describe('scope', () => {
  test('空值归 global，非字符串抛错，Windows 路径规范化并小写', () => {
    assert.equal(normalizeScope(undefined), 'global');
    assert.equal(normalizeScope(null), 'global');
    assert.equal(normalizeScope(''), 'global');
    assert.equal(normalizeScope('   '), 'global');
    assert.equal(normalizeScope('global'), 'global');
    assert.equal(normalizeScope('  global  '), 'global');
    assert.throws(() => normalizeScope(123), TypeError);
    assert.equal(normalizeScope('E:\\Work\\Project\\', 'win32'), 'project:e:/work/project');
    assert.equal(normalizeScope('E:/Work/Project/', 'win32'), 'project:e:/work/project');
    assert.equal(normalizeScope('e:\\work\\Project\\Sub\\', 'win32'), 'project:e:/work/project/sub');
    assert.equal(normalizeScope('E:\\Work\\a\\..\\Project\\', 'win32'), 'project:e:/work/project');
    assert.equal(normalizeScope('E:\\', 'win32'), 'project:e:/');
    assert.equal(normalizeScope('E:\\Work\\Project\\', 'linux'), 'project:E:/Work/Project');
    assert.equal(normalizeScope('/home/User/Proj/', 'linux').startsWith('project:'), true);
    const rel = normalizeScope('some/relative/dir', 'win32');
    assert.ok(rel.startsWith('project:') && rel.endsWith('/some/relative/dir'), rel);
    assert.ok(!rel.slice('project:'.length).includes('\\'));
  });

  test('isGlobal 与 scopeMatches', () => {
    assert.equal(isGlobal('global'), true);
    assert.equal(isGlobal('project:e:/work'), false);
    assert.equal(scopeMatches('global', 'project:e:/work'), true);
    assert.equal(scopeMatches('project:e:/work', 'global'), true);
    assert.equal(scopeMatches('project:e:/work', 'project:e:/work'), true);
    assert.equal(scopeMatches('global', 'global'), true);
    assert.equal(scopeMatches('project:e:/work', 'project:e:/other'), false);
    const a = normalizeScope('E:\\Work\\Proj\\', 'win32');
    const b = normalizeScope('e:/work/proj', 'win32');
    assert.equal(scopeMatches(a, b), true);
  });
});

// M1-C 迁移骨架（transfer.js）测试：exportAll 范围与敏感打码、importAll 校验/去重/pending 导入/往返/不覆盖不删。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { attachTransfer, TRANSFER_SCHEMA_VERSION } from '../lib/store/transfer.js';
import { attachRaw } from '../lib/store/raw.js';
import { attachSearch } from '../lib/store/search.js';
import { seedVisibleMemories } from '../lib/store/seed.js';

const T0 = '2026-06-01T00:00:00.000Z';
const T1 = '2026-06-02T00:00:00.000Z';

function makeStore(now = T0) {
  const db = openDatabase({ clock: () => new Date(now) });
  const store = { db, config: Config, clock: () => new Date(now), log: () => {} };
  attachTransfer(store);
  attachRaw(store);
  attachSearch(store);
  return store;
}
const memRows = (store) => store.db.prepare('SELECT * FROM memories ORDER BY id ASC').all().map((r) => ({ ...r }));

test('attachTransfer：幂等、缺 store.db 抛错；空库导出形态', () => {
  const store = makeStore();
  assert.equal(store.exportAll, store.exportAll);
  const fn = store.exportAll;
  attachTransfer(store);
  assert.equal(store.exportAll, fn, '重复 attach 不重新定义方法');
  assert.throws(() => attachTransfer({}), /store\.db/);
  assert.throws(() => attachTransfer(null), /store/);
  const empty = store.exportAll();
  assert.deepEqual(empty, { schemaVersion: 1, exportedAt: T0, memories: [], raw: [], redacted: 0, sensitiveHits: 0, rawRedacted: 0 });
  assert.equal(TRANSFER_SCHEMA_VERSION, 1);
});

test('exportAll：memories 含可见+已归档+pending、不含 rejected；raw 不含 deleted；按 id / (session,msg_index) 升序；installationId 仅 includeSensitive', () => {
  const store = makeStore();
  seedVisibleMemories(store, [
    { kind: 'fact', content: '自动通过的可见事实', importance: 4 },
    { kind: 'fact', content: '已归档的已批准事实', review: 'approved' },
    { kind: 'fact', content: '待确认事实', review: 'pending' },
    { kind: 'fact', content: '被拒绝事实', review: 'rejected' },
    { kind: 'profile', keys: 'user', content: '画像：用户喜欢喝咖啡', review: 'approved' },
  ], { now: T0 });
  store.db.prepare('UPDATE memories SET archived = 1 WHERE content = ?').run('已归档的已批准事实');
  store.addRawMessage({ sessionId: 's2', msgIndex: 1, role: 'assistant', text: 's2 第二条', createdAt: T0 });
  store.addRawMessage({ sessionId: 's1', msgIndex: 2, role: 'assistant', text: 's1 已删除', createdAt: T0 });
  store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: 's1 第一条', createdAt: T0 });
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE text = ?').run('s1 已删除');
  store.db.prepare("INSERT INTO meta (key, value) VALUES ('installation_id', 'inst-abc')").run();

  const out = store.exportAll();
  assert.equal(out.schemaVersion, 1);
  assert.equal('installationId' in out, false, '默认导出不带宿主 installationId');
  assert.equal(out.installationId, undefined);
  assert.equal(store.exportAll({ includeSensitive: true }).installationId, 'inst-abc', 'includeSensitive=true 保留旧行为');
  assert.equal(out.exportedAt, T0);
  assert.equal(out.redacted, 0);
  assert.equal(out.sensitiveHits, 0);
  assert.equal(out.rawRedacted, 0);
  // 5 条里排除 rejected → 4 条；顺序按 id
  assert.deepEqual(out.memories.map((m) => m.content), ['自动通过的可见事实', '已归档的已批准事实', '待确认事实', '画像：用户喜欢喝咖啡']);
  assert.equal(out.memories[1].archived, 1, '已归档的也要导出（含状态）');
  assert.equal(out.memories[2].review, 'pending');
  assert.equal(out.memories[0].data, '{}');
  assert.equal(out.memories[0].index_body.length > 0, true);
  // raw：排除 deleted，按 session_id, msg_index 升序
  assert.deepEqual(out.raw.map((r) => [r.session_id, r.msg_index, r.role, r.text]), [
    ['s1', 0, 'user', 's1 第一条'],
    ['s2', 1, 'assistant', 's2 第二条'],
  ]);
  // 无 installation_id 时字段省略
  store.db.prepare("DELETE FROM meta WHERE key = 'installation_id'").run();
  assert.equal('installationId' in store.exportAll(), false);
  assert.equal('installationId' in store.exportAll({ includeSensitive: true }), false);
});

test('exportAll：敏感命中默认打码（content 首 2 码点+*、data 置 {}、raw 文本打码）；includeSensitive=true 原样导出只计数', () => {
  const store = makeStore();
  seedVisibleMemories(store, [
    { kind: 'fact', content: '用户的密码是 hunter2', importance: 3 },
    { kind: 'fact', content: '普通内容', data: { note: '电话 13800138000' } },
    { kind: 'fact', content: '完全正常的事实', data: { ok: true } },
  ], { now: T0 });
  // 新写入会被 addRawMessage 敏感闸门拦截；这里模拟旧库中已存在的敏感原话，验证导出仍会打码。
  const rejectedRaw = store.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text: '联系我 13800138000', createdAt: T0 });
  assert.equal(rejectedRaw.error, 'sensitive');
  store.db.prepare('INSERT INTO raw_messages (session_id, msg_index, role, text, index_body, deleted, created_at, updated_at, scope) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
    .run('s', 0, 'user', '联系我 13800138000', '', T0, T0, 'global');
  store.addRawMessage({ sessionId: 's', msgIndex: 1, role: 'user', text: '普通原话', createdAt: T0 });

  const redacted = store.exportAll();
  assert.equal(redacted.sensitiveHits, 3, '两条记忆 + 一条原话命中');
  assert.equal(redacted.redacted, 3);
  assert.equal(redacted.rawRedacted, 1);
  const m = redacted.memories;
  assert.equal(m[0].content, '用户*');
  assert.equal(m[0].sensitiveRedacted, true);
  assert.equal(m[0].index_body, '', 'content 命中时派生的 index_body 一并清空，避免词元泄漏原文');
  assert.equal(m[1].content, '普通内容');
  assert.equal(m[1].data, '{}');
  assert.equal(m[1].sensitiveRedacted, true);
  assert.equal(m[2].content, '完全正常的事实');
  assert.equal(m[2].data, '{"ok":true}');
  assert.equal('sensitiveRedacted' in m[2], false);
  assert.equal(m[2].index_body.includes('正常'), true, 'index_body 保留原索引文本（不是脱敏后的）');
  const raw = redacted.raw;
  assert.equal(raw[0].text, '联系*');
  assert.equal(raw[0].sensitiveRedacted, true);
  assert.equal(raw[1].text, '普通原话');
  assert.equal('sensitiveRedacted' in raw[1], false);
  // 整包序列化后不应出现敏感原文
  const dumped = JSON.stringify(redacted);
  for (const secret of ['hunter2', '13800138000', '密码是']) assert.equal(dumped.includes(secret), false, `导出包泄漏了 ${secret}`);

  const full = store.exportAll({ includeSensitive: true });
  assert.equal(full.sensitiveHits, 3);
  assert.equal(full.redacted, 0);
  assert.equal(full.rawRedacted, 0);
  assert.equal(full.memories[0].content, '用户的密码是 hunter2');
  assert.equal(full.memories[0].sensitiveRedacted, false);
  assert.equal(full.memories[1].data, JSON.stringify({ note: '电话 13800138000' }));
  assert.equal(full.raw[0].text, '联系我 13800138000');
  assert.equal(full.raw[0].sensitiveRedacted, false);
  assert.equal(JSON.stringify(full).includes('hunter2'), true, 'includeSensitive=true 才原样导出');
});

test('importAll：导入为 origin=import、review=pending、新 id、历史 add/import；重复导入全部跳过；不改不删已有', () => {
  const src = makeStore();
  seedVisibleMemories(src, [
    { kind: 'profile', keys: 'user', content: '用户喜欢喝咖啡', importance: 4, review: 'approved', data: { trait: 'open' } },
    { kind: 'lore', keys: '咖啡, 茶', content: '世界书：咖啡馆在城市东边', importance: 3 },
    { kind: 'fact', content: '用户住在上海', importance: 4, updated_at: '2026-05-01T00:00:00.000Z' },
    { kind: 'fact', content: '待确认的事', review: 'pending' },
    { kind: 'fact', content: '被拒绝的事', review: 'rejected' },
    { kind: 'episode', content: '昨天的摘要正文', data: { summary: '摘要正文', decisions: ['d1'], open_loops: [] } },
  ], { now: T0 });
  src.db.prepare('UPDATE memories SET archived = 1 WHERE content = ?').run('待确认的事');
  src.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text: '源库原话', createdAt: T0 });
  const payload = src.exportAll();
  assert.equal(payload.memories.length, 5);

  const dest = makeStore(T1);
  // dest 预先有一条内容相同的已有记录：不得被覆盖/删除/改状态
  const pre = seedVisibleMemories(dest, [{ kind: 'fact', content: '用户住在上海', importance: 2, review: 'auto', origin: 'user', updated_at: T0 }], { now: T0 });
  const before = memRows(dest)[0];
  const r = dest.importAll(payload, { by: 'import' });
  assert.deepEqual(r, { ok: true, added: 4, skipped: 1, pending: 4, invalid: 0, rejected: 0 });
  const rows = memRows(dest);
  assert.equal(rows.length, 5);
  const old = rows.find((row) => row.id === before.id && row.content === '用户住在上海');
  assert.deepEqual(old, before, '已有同内容记录原样保留');
  const imported = rows.filter((row) => row.id !== before.id);
  assert.equal(imported.length, 4);
  for (const row of imported) {
    assert.equal(row.origin, 'import');
    assert.equal(row.review, 'pending');
    assert.equal(row.archived, 0);
    assert.equal(row.pinned, 0);
    assert.equal(row.stale, 0);
    assert.equal(row.version, 1);
    assert.equal(row.created_at, T1);
    assert.equal(row.updated_at, T1);
    assert.equal(row.last_accessed_at, null);
    assert.equal(row.access_count, 0);
    assert.equal(row.valid_to, null);
    assert.equal(row.job_id, null);
    assert.equal(row.source_session, '');
  }
  const profile = imported.find((row) => row.kind === 'profile');
  assert.equal(profile.keys, 'user');
  assert.equal(profile.importance, 4);
  assert.equal(profile.data, '{"trait":"open"}');
  const lore = imported.find((row) => row.kind === 'lore');
  assert.equal(lore.keys, '咖啡,茶');
  const ep = imported.find((row) => row.kind === 'episode');
  assert.equal(JSON.parse(ep.data).summary, '摘要正文');
  assert.equal(ep.index_body.includes('摘要'), true);
  // 导入的记忆是 pending：不进入可见读路径（search / getLatestEpisode / getProfiles）
  assert.deepEqual(dest.searchMemories('咖啡馆'), []);
  assert.equal(dest.getLatestEpisode(), null);
  assert.deepEqual(dest.getProfiles(), []);
  // 历史：每条新增一条 op=add / changed_by=import
  const hist = dest.db.prepare('SELECT * FROM memory_history ORDER BY id ASC').all().map((h) => ({ ...h }));
  assert.equal(hist.length, 4);
  for (const h of hist) {
    assert.equal(h.op, 'add');
    assert.equal(h.changed_by, 'import');
    assert.equal(h.changed_at, T1);
    assert.equal(JSON.parse(h.snapshot).origin, 'import');
  }
  // raw 不导入（TODO M5）
  assert.equal(dest.db.prepare('SELECT count(*) AS n FROM raw_messages').get().n, 0);
  // 重复导入：全部按内容去重跳过，不新增、不改历史
  const again = dest.importAll(payload, { by: 'import' });
  assert.deepEqual(again, { ok: true, added: 0, skipped: 5, pending: 0, invalid: 0, rejected: 0 });
  assert.equal(memRows(dest).length, 5);
  assert.equal(dest.db.prepare('SELECT count(*) AS n FROM memory_history').get().n, 4);
});

test('importAll：容错校验——逐条拒绝非法项并继续；合法项入库；非法项不占去重位；错误索引与原因', () => {
  const dest = makeStore(T1);
  const payload = {
    schemaVersion: 1,
    exportedAt: T0,
    memories: [
      { kind: 'fact', content: '第一条合法记录' },
      { kind: 'weird', content: '未知 kind' },
      { kind: 'fact', content: '   ' },
      { kind: 'fact', content: 'x'.repeat(4001) },
      { kind: 'fact', content: '数据非法', data: '{bad' },
      { kind: 'fact', content: 'scope 非法', scope: 42 },
      { kind: 'profile', content: '画像', keys: 'other' },
      { kind: 'lore', content: '世界书', keys: '' },
      { kind: 'fact', content: '重要度非法', importance: 9 },
      { kind: 'fact', content: '重要度非法', importance: 3 },
      'not-an-object',
      { kind: 'fact', content: '  第一条合法记录  ' },
      { kind: 'lore', content: '合法的世界书', keys: '咖啡，茶', data: '{"k":1}' },
      { kind: 'fact', content: '缺省字段的记录', data: null, importance: 5, scope: 'project:C:/Work/Proj' },
    ],
  };
  const r = dest.importAll(payload, { by: 'import' });
  assert.equal(r.ok, true);
  assert.equal(r.added, 4);
  assert.equal(r.skipped, 1);
  assert.equal(r.pending, 4);
  assert.equal(r.invalid, 9);
  assert.equal(r.errors.length, 9);
  assert.deepEqual(r.errors.map((e) => e.index), [1, 2, 3, 4, 5, 6, 7, 8, 10]);
  assert.match(r.errors[0].reason, /kind/);
  assert.match(r.errors[3].reason, /data/);
  assert.match(r.errors[4].reason, /scope/);
  assert.match(r.errors[6].reason, /触发词/);
  for (const e of r.errors) assert.equal(typeof e.reason, 'string');
  const rows = memRows(dest);
  assert.deepEqual(rows.map((row) => row.content), ['第一条合法记录', '重要度非法', '合法的世界书', '缺省字段的记录']);
  // 非法 importance 的记录没有占去重位：紧随其后的同内容合法记录被正常导入
  assert.equal(rows[1].importance, 3);
  assert.equal(rows[1].review, 'pending');
  const lore = rows[2];
  assert.equal(lore.keys, '咖啡,茶');
  assert.equal(lore.data, '{"k":1}');
  assert.equal(lore.review, 'pending');
  const last = rows[3];
  assert.equal(last.scope, 'project:c:/work/proj');
  assert.equal(last.importance, 5);
  assert.equal(last.data, '{}');
  assert.equal(last.origin, 'import');
  // 整批在一个事务里完成；重复导入同一 payload 只剩 4 条被跳过
  const again = dest.importAll(payload);
  assert.equal(again.added, 0);
  // 6 条合法记录都已存在于库中（其中 payload 内本身还有一对归一化后同内容的重复记录）
  assert.equal(again.skipped, 6);
  // 第二次导入时 index 8（内容已在库、importance 非法）在 importance 校验前就被「内容已存在」去重跳过，
  // 所以 invalid 由 9 变 8、skipped 里多算这一条（文档已注明此判定顺序）。
  assert.equal(again.invalid, 8);
  assert.equal(memRows(dest).length, 4);
});

test('importAll：参数与 schema 校验（payload、schemaVersion、memories、by）', () => {
  const dest = makeStore();
  for (const bad of [null, undefined, 'x', 42, []]) {
    const r = dest.importAll(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid');
  }
  for (const bad of [{}, { schemaVersion: 2, memories: [] }, { schemaVersion: '1', memories: [] }]) {
    const r = dest.importAll(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'unsupported_schema');
  }
  for (const bad of [{ schemaVersion: 1 }, { schemaVersion: 1, memories: 'x' }, { schemaVersion: 1, memories: {} }]) {
    const r = dest.importAll(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid');
  }
  const forbidden = dest.importAll({ schemaVersion: 1, memories: [] }, { by: 'tool' });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error, 'forbidden');
  // 空 memories 合法：no-op
  assert.deepEqual(dest.importAll({ schemaVersion: 1, memories: [] }, { by: 'import' }), { ok: true, added: 0, skipped: 0, pending: 0, invalid: 0, rejected: 0 });
  assert.equal(memRows(dest).length, 0);
});

test('往返：源库导出（脱敏后的敏感内容）导入空库后同样处于 pending；导出再导入不再新增（幂等）', () => {
  const src = makeStore();
  seedVisibleMemories(src, [
    { kind: 'fact', content: '用户喜欢喝乌龙茶', importance: 4 },
    { kind: 'fact', content: '用户的密码是 hunter2', importance: 3 },
  ], { now: T0 });
  const payload = src.exportAll();
  const dest = makeStore(T1);
  const r1 = dest.importAll(payload, { by: 'import' });
  assert.equal(r1.ok, true);
  assert.equal(r1.added, 2);
  assert.equal(r1.pending, 2);
  const rows = memRows(dest);
  assert.equal(rows[0].content, '用户喜欢喝乌龙茶');
  assert.equal(rows[1].content, '用户*', '默认导出只带打码预览');
  const p2 = dest.exportAll();
  assert.equal(p2.memories.length, 2);
  const r2 = dest.importAll(p2, { by: 'import' });
  assert.equal(r2.added, 0);
  assert.equal(r2.skipped, 2);
  assert.equal(memRows(dest).length, 2);
  // 手工把导入行改为 approved 才能被检索（导入本身绝不自动通过）
  dest.db.prepare("UPDATE memories SET review = 'approved' WHERE id = ?").run(rows[0].id);
  assert.equal(dest.searchMemories('乌龙茶').length, 1);
});

test('importAll：敏感 content / data / 跨字段命中整条拒绝（不落 memories、memory_history），只写打码 blocked_audit 并计入 rejected', () => {
  const dest = makeStore(T1);
  const payload = {
    schemaVersion: 1,
    exportedAt: T0,
    memories: [
      { kind: 'fact', content: '用户喜欢喝乌龙茶' },
      { kind: 'fact', content: '我的密码是 hunter2' },
      { kind: 'fact', content: '普通内容', data: { note: '电话 13800138000' } },
      { kind: 'fact', content: '我的密码是', data: { v: 'hunter2' } },
      { kind: 'weird', content: '未知 kind' },
      { kind: 'lore', keys: '咖啡,茶', content: '世界书：咖啡馆在城市东边' },
    ],
  };
  const r = dest.importAll(payload, { by: 'import' });
  assert.equal(r.ok, true);
  assert.equal(r.added, 2);
  assert.equal(r.pending, 2, 'pending 只等于 added，不含被拒项');
  assert.equal(r.rejected, 3);
  assert.equal(r.invalid, 1);
  assert.equal(r.skipped, 0);
  // errors 按 index 升序混合 invalid 与 rejected；reason 不含敏感原文
  assert.deepEqual(r.errors.map((e) => e.index), [1, 2, 3, 4]);
  for (const e of r.errors.slice(0, 3)) {
    assert.equal(e.reason, '敏感信息被拦截');
    assert.equal(Array.isArray(e.rules), true);
    assert.equal(e.rules.length > 0, true);
  }
  assert.equal(r.errors[0].rules.includes('keyword_secret'), true);
  assert.equal(r.errors[1].rules.includes('phone'), true);
  assert.equal(r.errors[2].rules.includes('split:boundary'), true);
  assert.match(r.errors[3].reason, /kind/);
  // 只插入两条合法记录，被拒记录完全不落库（memories / memory_history / FTS）
  assert.deepEqual(memRows(dest).map((row) => row.content), ['用户喜欢喝乌龙茶', '世界书：咖啡馆在城市东边']);
  assert.equal(dest.db.prepare('SELECT count(*) AS n FROM memory_history').get().n, 2);
  assert.equal(dest.db.prepare('SELECT count(*) AS n FROM memories_fts').get().n, 2);
  // 审计：JSON 数组，字段与 memories.js 的 blocked_audit 一致，preview 仅前 2 码点+*，不含敏感原文
  const raw = dest.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get().value;
  const audit = JSON.parse(raw);
  assert.equal(audit.length, 3);
  for (const item of audit) {
    assert.equal(item.at, T1);
    assert.equal(item.kind, 'fact');
    assert.equal(item.by, 'import');
    assert.equal(Array.isArray(item.rules), true);
    assert.equal(item.rules.length > 0, true);
    assert.equal(typeof item.preview, 'string');
    assert.equal(item.preview.endsWith('*'), true);
  }
  assert.equal(audit[0].preview, '我的*');
  const dumped = JSON.stringify({ r, raw });
  for (const secret of ['hunter2', '13800138000', '密码是']) assert.equal(dumped.includes(secret), false, `导入报告/审计泄漏了 ${secret}`);
  // 再次导入同一 payload：被拒项不占去重位（再次被拒，而不是被当成已存在跳过）
  const again = dest.importAll(payload, { by: 'import' });
  assert.equal(again.added, 0);
  assert.equal(again.rejected, 3);
  assert.equal(again.skipped, 2);
  assert.equal(JSON.parse(dest.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get().value).length, 6);
  assert.equal(memRows(dest).length, 2);
});

test('importAll：blocked_audit 上限 50 条（超出淘汰最旧），审计不含原文', () => {
  const dest = makeStore(T1);
  const memories = Array.from({ length: 55 }, (_, i) => ({ kind: 'fact', content: `我的密码是 hunter2 #${i}` }));
  const r = dest.importAll({ schemaVersion: 1, memories }, { by: 'import' });
  assert.equal(r.rejected, 55);
  assert.equal(r.added, 0);
  assert.equal(r.pending, 0);
  assert.equal(r.errors.length, 55);
  const raw = dest.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get().value;
  const audit = JSON.parse(raw);
  assert.equal(audit.length, 50);
  assert.equal(audit.every((item) => item.by === 'import' && item.kind === 'fact' && item.preview === '我的*'), true);
  assert.equal(raw.includes('hunter2'), false);
  assert.equal(memRows(dest).length, 0);
  assert.equal(dest.db.prepare('SELECT count(*) AS n FROM memory_history').get().n, 0);
});

test('exportAll：keys 命中敏感规则时打码并清空 index_body，按行合并计数；正常 lore keys 不误伤；raw 透传 scope', () => {
  const store = makeStore();
  seedVisibleMemories(store, [
    { kind: 'lore', keys: '秘密, 我的密码是 hunter2', content: '一条世界书' },
    { kind: 'lore', keys: '咖啡,茶', content: '正常的咖啡馆世界书' },
    { kind: 'fact', content: '普通事实', data: { note: '电话 13800138000' } },
    { kind: 'fact', content: '我的密码是 hunter2', data: { note: '电话 13800138000' } },
  ], { now: T0 });
  store.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text: '项目里的原话', scope: 'project:C:/Work/Proj', createdAt: T0 });
  store.addRawMessage({ sessionId: 's', msgIndex: 1, role: 'user', text: '全局原话', createdAt: T0 });
  const out = store.exportAll();
  // 行级去重：lore keys 1 行 + fact data 1 行 + fact content&data 同 1 行 = 3 行
  assert.equal(out.sensitiveHits, 3);
  assert.equal(out.redacted, 3);
  assert.equal(out.rawRedacted, 0);
  const [loreBad, loreGood, dataOnly, both] = out.memories;
  assert.equal(loreBad.keys, '秘密*');
  assert.equal(loreBad.index_body, '', 'keys 命中时派生的 index_body 一并清空');
  assert.equal(loreBad.content, '一条世界书');
  assert.equal(loreBad.sensitiveRedacted, true);
  assert.equal(loreGood.keys, '咖啡,茶', '正常 lore keys 不误伤');
  assert.equal(loreGood.index_body.includes('咖啡'), true);
  assert.equal('sensitiveRedacted' in loreGood, false);
  assert.equal(dataOnly.keys, '');
  assert.equal(dataOnly.data, '{}');
  assert.equal(dataOnly.index_body.length > 0, true);
  assert.equal(both.content, '我的*');
  assert.equal(both.data, '{}');
  assert.equal(both.index_body, '');
  const dumped = JSON.stringify(out);
  for (const secret of ['hunter2', '13800138000', '密码是']) assert.equal(dumped.includes(secret), false, `导出包泄漏了 ${secret}`);
  // raw 行透传 scope（旧库无 scope 列时则不带该字段）
  const cols = store.db.prepare('PRAGMA table_info(raw_messages)').all().map((c) => c.name);
  if (cols.includes('scope')) {
    assert.equal(out.raw[0].scope, 'project:c:/work/proj');
    assert.equal(out.raw[1].scope, 'global');
  }
  // includeSensitive=true：keys 原样导出、不计数 redacted
  const full = store.exportAll({ includeSensitive: true });
  assert.equal(full.redacted, 0);
  assert.equal(full.sensitiveHits, 3);
  assert.equal(full.memories[0].keys, '秘密, 我的密码是 hunter2');
  assert.equal(full.memories[0].index_body.includes('一条'), true);
  assert.equal(full.memories[3].content, '我的密码是 hunter2');
});

test('importAll：lore keys 命中敏感规则整条拒绝并只写打码审计', () => {
  const store = makeStore();
  const payload = {
    schemaVersion: 1,
    memories: [
      { kind: 'lore', content: '普通触发说明', keys: 'my password is hunter2' },
      { kind: 'lore', content: '安全触发说明', keys: '安全,触发词' },
    ],
  };
  const r = store.importAll(payload, { by: 'import' });
  assert.equal(r.ok, true);
  assert.equal(r.added, 1);
  assert.equal(r.rejected, 1);
  assert.equal(r.errors.length, 1);
  assert.ok(r.errors[0].rules.includes('nl:password'));
  const rows = memRows(store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, '安全触发说明');
  const auditRow = store.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get();
  assert.equal(auditRow.value.includes('hunter2'), false);
  assert.equal(JSON.stringify(auditRow.value).includes('nl:password'), true);
});

test('importAll：token 跨 content/data 与 keys 分裂时整条拒绝，不写审计原文', () => {
  const store = makeStore();
  const payload = {
    schemaVersion: 1,
    memories: [
      { kind: 'lore', content: 'alpha prefix sk-1234567890', keys: 'abcdefghijklmnop beta suffix' },
      { kind: 'lore', content: '普通触发说明', data: { tail: 'abcdefghijklmnop beta suffix' }, keys: 'alpha prefix sk-1234567890' },
      { kind: 'lore', content: '安全触发说明', keys: '安全,触发词' },
    ],
  };
  const r = store.importAll(payload, { by: 'import' });
  assert.equal(r.ok, true);
  assert.equal(r.added, 1);
  assert.equal(r.rejected, 2);
  assert.equal(r.errors.length, 2);
  for (const e of r.errors) assert.ok(e.rules.includes('token') && e.rules.includes('split:boundary'), e.rules.join(','));
  const rows = memRows(store);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, '安全触发说明');
  const auditRow = store.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get();
  assert.equal(auditRow.value.includes('1234567890'), false);
  assert.equal(auditRow.value.includes('abcdefghijklmnop'), false);
  assert.equal(auditRow.value.includes('split:boundary'), true);
});

test('exportAll：旧库已存的跨 content/keys 分裂行默认导出把两侧都脱敏并清空 index_body', () => {
  const store = makeStore();
  store.db.prepare("INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, created_at, updated_at) VALUES ('lore', 'global', ?, '{}', 'leaked-index', ?, 3, 'import', 'auto', ?, ?)")
    .run('alpha prefix sk-1234567890', 'abcdefghijklmnop beta suffix', T0, T0);
  const out = store.exportAll();
  assert.equal(out.sensitiveHits, 1);
  assert.equal(out.redacted, 1);
  const row = out.memories[0];
  assert.equal(row.content, 'al*');
  assert.equal(row.keys, 'ab*');
  assert.equal(row.data, '{}');
  assert.equal(row.index_body, '');
  assert.equal(row.sensitiveRedacted, true);
  const dumped = JSON.stringify(out);
  assert.equal(dumped.includes('1234567890'), false);
  assert.equal(dumped.includes('abcdefghijklmnop'), false);
  const full = store.exportAll({ includeSensitive: true });
  assert.equal(full.sensitiveHits, 1);
  assert.equal(full.memories[0].content, 'alpha prefix sk-1234567890');
});

// M1-C 原话档案测试：addRawMessage（校验/截断/ON CONFLICT 更新/FTS 触发器）、searchRaw、readRaw 分页。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { tokenize } from '../lib/normalize.js';
import { normalizeScope } from '../lib/scope.js';
import { attachRaw } from '../lib/store/raw.js';

const NOW = '2026-06-01T00:00:00.000Z';

function makeStore({ raw } = {}) {
  const state = { now: new Date(NOW) };
  const clock = () => state.now;
  const db = openDatabase({ clock });
  const config = raw ? { ...Config, raw: { ...Config.raw, ...raw } } : Config;
  const store = { db, config, clock, log: () => {} };
  attachRaw(store);
  return { store, state };
}

test('attachRaw 幂等、缺 store.db 抛错', () => {
  const { store } = makeStore();
  const fn = store.addRawMessage;
  attachRaw(store);
  assert.equal(store.addRawMessage, fn);
  assert.throws(() => attachRaw({}), /store\.db/);
});

test('addRawMessage：校验、插入、FTS 触发器同步、返回 id/inserted', () => {
  const { store } = makeStore();
  const bad = [
    [{ sessionId: '', msgIndex: 0, role: 'user', text: 'x' }, '空 sessionId'],
    [{ sessionId: 12, msgIndex: 0, role: 'user', text: 'x' }, '非字符串 sessionId'],
    [{ sessionId: 's', msgIndex: -1, role: 'user', text: 'x' }, '负 msgIndex'],
    [{ sessionId: 's', msgIndex: 1.5, role: 'user', text: 'x' }, '非整 msgIndex'],
    [{ sessionId: 's', msgIndex: 0, role: 'system', text: 'x' }, 'role 非法'],
    [{ sessionId: 's', msgIndex: 0, role: 'user', text: 42 }, 'text 非字符串'],
    [{ sessionId: 's', msgIndex: 0, role: 'user', text: 'x', createdAt: 'bad' }, 'createdAt 非法'],
    [null, '非对象'],
  ];
  for (const [input, why] of bad) {
    const r = store.addRawMessage(input);
    assert.equal(r.ok, false, why);
    assert.equal(r.error, 'invalid', why);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_messages').get().n, 0);

  const res = store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '我昨天在学机器学习课程' });
  assert.equal(res.ok, true);
  assert.equal(res.inserted, true);
  assert.ok(Number.isInteger(res.id) && res.id > 0);
  const row = store.db.prepare('SELECT * FROM raw_messages WHERE id = ?').get(res.id);
  assert.equal(row.session_id, 's1');
  assert.equal(row.msg_index, 0);
  assert.equal(row.role, 'user');
  assert.equal(row.text, '我昨天在学机器学习课程');
  assert.equal(row.index_body, tokenize(row.text).indexBody);
  assert.equal(row.deleted, 0);
  assert.equal(row.created_at, NOW);
  assert.equal(row.updated_at, NOW);
  // FTS 外部内容表由 raw_ai 触发器维护，不手写 raw_fts
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_fts').get().n, 1);
  // assistant + 显式 createdAt
  const r2 = store.addRawMessage({ sessionId: 's1', msgIndex: 1, role: 'assistant', text: '加油，机器学习很有意思', createdAt: '2026-05-31T10:00:00.000Z' });
  assert.equal(r2.inserted, true);
  assert.equal(store.db.prepare('SELECT created_at FROM raw_messages WHERE id = ?').get(r2.id).created_at, '2026-05-31T10:00:00.000Z');
  // 同 msgIndex 不同会话互不冲突
  const r3 = store.addRawMessage({ sessionId: 's2', msgIndex: 0, role: 'user', text: '另一个会话' });
  assert.equal(r3.inserted, true);
  assert.notEqual(r3.id, res.id);
});

test('addRawMessage：超过 config.raw.maxChars 按码点截断（emoji 不劈开、不产生落单代理项）', () => {
  const { store } = makeStore({ raw: { maxChars: 5 } });
  const text = '😀😀😀abcdef'; // 码点：3 个 emoji + 6 个字母 = 9
  const r = store.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text });
  const row = store.db.prepare('SELECT text FROM raw_messages WHERE id = ?').get(r.id);
  assert.equal([...row.text].length, 5);
  assert.equal(row.text, '😀😀😀ab');
  assert.equal(row.text.isWellFormed ? row.text.isWellFormed() : true, true);
  // 默认 4000 码点（含 emoji 按码点计）
  const { store: def } = makeStore();
  const big = '😀'.repeat(4001);
  const rd = def.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text: big });
  const t = def.db.prepare('SELECT text FROM raw_messages WHERE id = ?').get(rd.id).text;
  assert.equal([...t].length, 4000);
  assert.equal(t, '😀'.repeat(4000));
});

test('addRawMessage：唯一键 (session_id,msg_index) 冲突时更新同一条（保留 id/created_at，重置 deleted），FTS 同步更新', () => {
  const { store, state } = makeStore();
  const first = store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '我喜欢喝咖啡', createdAt: '2026-05-30T00:00:00.000Z' });
  assert.equal(first.inserted, true);
  assert.equal(store.searchRaw('咖啡').length, 1);
  state.now = new Date('2026-06-02T00:00:00.000Z');
  const second = store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'assistant', text: '其实我喜欢喝茶', createdAt: '2026-04-01T00:00:00.000Z' });
  assert.equal(second.ok, true);
  assert.equal(second.inserted, false);
  assert.equal(second.id, first.id);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_messages').get().n, 1);
  const row = store.db.prepare('SELECT * FROM raw_messages WHERE id = ?').get(first.id);
  assert.equal(row.role, 'assistant');
  assert.equal(row.text, '其实我喜欢喝茶');
  assert.equal(row.index_body, tokenize('其实我喜欢喝茶').indexBody);
  assert.equal(row.created_at, '2026-05-30T00:00:00.000Z', '保留原 created_at');
  assert.equal(row.updated_at, '2026-06-02T00:00:00.000Z', 'updated_at 取当前时钟');
  assert.equal(row.deleted, 0);
  // FTS 旧词不再命中、新词命中（触发器删旧插新）
  assert.deepEqual(store.searchRaw('咖啡'), []);
  assert.equal(store.searchRaw('喝茶').length, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_fts').get().n, 1);
  // 软删除后重发同 msgIndex → deleted 重置 0 且可再搜索
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE id = ?').run(first.id);
  assert.deepEqual(store.searchRaw('喝茶'), []);
  const third = store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '重发：喜欢乌龙茶' });
  assert.equal(third.inserted, false);
  assert.equal(third.id, first.id);
  assert.equal(store.db.prepare('SELECT deleted FROM raw_messages WHERE id = ?').get(first.id).deleted, 0);
  assert.equal(store.searchRaw('乌龙').length, 1);
});

test('searchRaw：FTS5 中文词元 OR、bm25 排序、未删除过滤、preview≤200 码点带截断标记、limit 保护', () => {
  const { store, state } = makeStore();
  const long = '咖啡'.repeat(150); // 300 码点
  const a = store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: long });
  state.now = new Date('2026-06-01T00:00:01.000Z');
  const b = store.addRawMessage({ sessionId: 's1', msgIndex: 1, role: 'assistant', text: '咖啡和茶都行' });
  state.now = new Date('2026-06-01T00:00:02.000Z');
  const c = store.addRawMessage({ sessionId: 's2', msgIndex: 0, role: 'user', text: '只聊机器学习' });
  const deleted = store.addRawMessage({ sessionId: 's2', msgIndex: 1, role: 'user', text: '咖啡已删除' });
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE id = ?').run(deleted.id);

  const hits = store.searchRaw('咖啡', { limit: 10 });
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((h) => h.messageId).sort((x, y) => x - y), [a.id, b.id].sort((x, y) => x - y));
  assert.equal(hits.some((h) => h.messageId === deleted.id), false);
  const ha = hits.find((h) => h.messageId === a.id);
  assert.equal(ha.sessionId, 's1');
  assert.equal(ha.msgIndex, 0);
  assert.equal(ha.role, 'user');
  assert.equal(ha.createdAt, '2026-06-01T00:00:00.000Z');
  assert.equal([...ha.preview].length, 200);
  assert.equal(ha.truncated, true);
  assert.equal(ha.length, 300);
  const hb = hits.find((h) => h.messageId === b.id);
  assert.equal(hb.preview, '咖啡和茶都行');
  assert.equal(hb.truncated, false);
  // 所有结果字段齐全
  for (const key of ['messageId', 'sessionId', 'msgIndex', 'role', 'createdAt', 'preview', 'truncated', 'length', 'score']) assert.ok(key in hits[0]);
  // 多词 OR
  const orHits = store.searchRaw('乌龙 机器学习', { limit: 10 });
  assert.ok(orHits.some((h) => h.messageId === c.id));
  // 默认 limit=5；limit=1 只回 1；limit=0/空查询/停用词 → []
  for (let i = 2; i < 9; i += 1) store.addRawMessage({ sessionId: 's3', msgIndex: i, role: 'user', text: `咖啡 第${i}条` });
  assert.equal(store.searchRaw('咖啡').length, 5);
  assert.equal(store.searchRaw('咖啡', { limit: 1 }).length, 1);
  assert.deepEqual(store.searchRaw('咖啡', { limit: 0 }), []);
  assert.deepEqual(store.searchRaw(''), []);
  assert.deepEqual(store.searchRaw('的了是'), []);
  assert.deepEqual(store.searchRaw(null), []);
  assert.equal(store.searchRaw('咖啡', { limit: 1000 }).length, 9);
});

test('readRaw：按码点分页 offset/maxChars、nextOffset/truncated、not_found/已删除、参数校验', () => {
  // 写入上限 20 码点：14 码点原文完整入库；读取默认页大小也是 20，分页时显式传 maxChars: 10
  const { store } = makeStore({ raw: { maxChars: 20 } });
  const text = 'a😀bcdefghijklm'; // 14 码点
  const r = store.addRawMessage({ sessionId: 's1', msgIndex: 3, role: 'user', text, createdAt: '2026-05-01T00:00:00.000Z' });
  const p1 = store.readRaw(r.id, { maxChars: 10 });
  assert.equal(p1.ok, true);
  assert.equal(p1.messageId, r.id);
  assert.equal(p1.sessionId, 's1');
  assert.equal(p1.msgIndex, 3);
  assert.equal(p1.role, 'user');
  assert.equal(p1.createdAt, '2026-05-01T00:00:00.000Z');
  assert.equal(p1.text, 'a😀bcdefghi');
  assert.equal(p1.offset, 0);
  assert.equal(p1.length, 14);
  assert.equal(p1.truncated, true);
  assert.equal(p1.nextOffset, 10);
  const p2 = store.readRaw(r.id, { offset: p1.nextOffset, maxChars: 10 });
  assert.equal(p2.text, 'jklm');
  assert.equal(p2.offset, 10);
  assert.equal(p2.truncated, false);
  assert.equal(p2.nextOffset, null);
  // 自定义更小分页
  const p3 = store.readRaw(r.id, { offset: 1, maxChars: 3 });
  assert.equal(p3.text, '😀bc');
  assert.equal(p3.nextOffset, 4);
  assert.equal(p3.truncated, true);
  // 读取从中间到结尾
  const p4 = store.readRaw(r.id, { offset: 12, maxChars: 10 });
  assert.equal(p4.text, 'lm');
  assert.equal(p4.nextOffset, null);
  assert.equal(p4.truncated, false);
  // offset 超出长度 → 空串、无更多
  const p5 = store.readRaw(r.id, { offset: 100, maxChars: 5 });
  assert.equal(p5.ok, true);
  assert.equal(p5.text, '');
  assert.equal(p5.nextOffset, null);
  assert.equal(p5.truncated, false);
  // maxChars 超过 config.raw.maxChars(20) 被夹到上限 20 → 一次读完 14 码点
  const p6 = store.readRaw(r.id, { offset: 0, maxChars: 999 });
  assert.equal([...p6.text].length, 14);
  assert.equal(p6.nextOffset, null);
  assert.equal(p6.truncated, false);
  // 默认（不传 maxChars）走 config.raw.maxChars=20
  const p7 = store.readRaw(r.id);
  assert.equal(p7.text, text);
  assert.equal(p7.nextOffset, null);
  // 参数校验
  assert.equal(store.readRaw(r.id, { offset: -1 }).error, 'invalid');
  assert.equal(store.readRaw(r.id, { offset: 1.5 }).error, 'invalid');
  assert.equal(store.readRaw(r.id, { offset: '0' }).error, 'invalid');
  assert.equal(store.readRaw(r.id, { maxChars: 0 }).error, 'invalid');
  assert.equal(store.readRaw(r.id, { maxChars: -2 }).error, 'invalid');
  assert.equal(store.readRaw(r.id, { maxChars: '5' }).error, 'invalid');
  // 不存在 / 非法 id / 已删除
  assert.deepEqual(store.readRaw(999999), { ok: false, error: 'not_found' });
  assert.deepEqual(store.readRaw('abc'), { ok: false, error: 'not_found' });
  assert.deepEqual(store.readRaw(null), { ok: false, error: 'not_found' });
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE id = ?').run(r.id);
  assert.deepEqual(store.readRaw(r.id), { ok: false, error: 'not_found' });
  assert.deepEqual(store.searchRaw('a😀').length, 0);
});

test('getRawMessage 返回整行（含已删除），不存在返回 null', () => {
  const { store } = makeStore();
  const r = store.addRawMessage({ sessionId: 's', msgIndex: 0, role: 'user', text: '原文' });
  const row = store.getRawMessage(r.id);
  assert.equal(row.id, r.id);
  assert.equal(row.text, '原文');
  assert.equal(row.session_id, 's');
  assert.equal(row.deleted, 0);
  assert.equal(store.getRawMessage(999), null);
  assert.equal(store.getRawMessage('x'), null);
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE id = ?').run(r.id);
  assert.equal(store.getRawMessage(r.id).deleted, 1);
});

test('addRawMessage scope：规范化 project 路径、缺省/空为 global、非法报 invalid；重发未传 scope 保留原 scope', () => {
  const { store } = makeStore();
  const A = 'E:/proj/alpha';
  const B = 'E:\\proj\\beta\\';
  const scopeA = normalizeScope(A);
  const scopeB = normalizeScope(B);
  assert.notEqual(scopeA, scopeB);

  const a = store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'user', text: '项目 A 的原话', scope: A });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(a.id).scope, scopeA);
  assert.deepEqual(Object.keys(a).sort(), ['id', 'inserted', 'ok'], '返回结构不新增字段');

  const b = store.addRawMessage({ sessionId: 'sB', msgIndex: 0, role: 'user', text: '项目 B 的原话', scope: B });
  assert.equal(b.ok, true);
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(b.id).scope, scopeB);

  // 缺省 / 空串 → global
  const def = store.addRawMessage({ sessionId: 'sG1', msgIndex: 0, role: 'user', text: '缺省 scope 的原话' });
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(def.id).scope, 'global');
  const empty = store.addRawMessage({ sessionId: 'sG2', msgIndex: 0, role: 'user', text: '空 scope 的原话', scope: '' });
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(empty.id).scope, 'global');

  // 非法 scope：invalid('scope ...')，不落库
  for (const bad of [123, true, {}, [], Symbol('x')]) {
    const r = store.addRawMessage({ sessionId: 'sBad', msgIndex: 0, role: 'user', text: '非法 scope 的原话', scope: bad });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid');
    assert.match(r.message ?? '', /scope/u);
  }
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM raw_messages WHERE session_id = 'sBad'").get().n, 0);

  // 重发同 (session_id,msg_index) 未传 scope：保留原 scope
  const a2 = store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'assistant', text: '项目 A 重发更新后的原话' });
  assert.equal(a2.ok, true);
  assert.equal(a2.inserted, false);
  assert.equal(a2.id, a.id);
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(a.id).scope, scopeA, '未传 scope 不丢失原 scope');
  // 显式传新 scope：更新 scope
  const a3 = store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'assistant', text: '项目 A 迁移到 B 的原话', scope: B });
  assert.equal(a3.inserted, false);
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(a.id).scope, scopeB);
  // 显式传 '' → 归一为 global 并更新
  const a4 = store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'user', text: '项目 A 退回 global 的原话', scope: '' });
  assert.equal(a4.ok, true);
  assert.equal(store.db.prepare('SELECT scope FROM raw_messages WHERE id = ?').get(a.id).scope, 'global');
});

test('searchRaw scope：严格等值过滤（含 top-K 回退全量路径）；缺省只命中 global；项目 A/B 互不可见', () => {
  const { store } = makeStore();
  const scopeA = normalizeScope('E:/proj/alpha');
  const scopeB = normalizeScope('E:/proj/beta');
  // 60 条 global 高相关短文本（top-K=48 会被 global 占满），2 条项目 A，1 条项目 B
  const globalIds = [];
  for (let i = 0; i < 60; i += 1) {
    globalIds.push(store.addRawMessage({ sessionId: 'sG', msgIndex: i, role: 'user', text: `咖啡 公共 ${i}` }).id);
  }
  const aIds = [
    store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'user', text: '咖啡 木星基地独有内容 第一条', scope: 'E:/proj/alpha' }).id,
    store.addRawMessage({ sessionId: 'sA', msgIndex: 1, role: 'assistant', text: '咖啡 木星基地独有内容 第二条', scope: 'E:/proj/alpha' }).id,
  ];
  const bId = store.addRawMessage({ sessionId: 'sB', msgIndex: 0, role: 'user', text: '咖啡 金星基地独有内容', scope: 'E:/proj/beta' }).id;

  // 项目 A：limit=2 时 top-K 全是 global，被 scope 过滤后不足 → 回退全量查询补足
  const hitsA = store.searchRaw('咖啡', { limit: 2, scope: 'E:/proj/alpha' });
  assert.deepEqual(hitsA.map((h) => h.messageId).sort((x, y) => x - y), aIds.slice().sort((x, y) => x - y));
  // 项目 B：只有自己的 1 条
  const hitsB = store.searchRaw('咖啡', { limit: 10, scope: 'E:/proj/beta' });
  assert.deepEqual(hitsB.map((h) => h.messageId), [bId]);
  // 缺省 scope → 只命中 global（不把 global 当跨项目可见）
  const hitsDefault = store.searchRaw('咖啡', { limit: 100 });
  assert.equal(hitsDefault.length, 60);
  assert.ok(hitsDefault.every((h) => globalIds.includes(h.messageId)));
  for (const id of [...aIds, bId]) assert.equal(hitsDefault.some((h) => h.messageId === id), false);
  // 显式 scope:'global' 与缺省一致
  const hitsGlobal = store.searchRaw('咖啡', { limit: 100, scope: 'global' });
  assert.deepEqual(hitsGlobal.map((h) => h.messageId).sort((x, y) => x - y), globalIds.slice().sort((x, y) => x - y));
  // 项目只搜独有词 → 不命中其他 scope
  assert.deepEqual(store.searchRaw('木星', { limit: 10, scope: 'E:/proj/beta' }), []);
  assert.deepEqual(store.searchRaw('金星', { limit: 10, scope: 'E:/proj/alpha' }), []);
  assert.deepEqual(store.searchRaw('木星', { limit: 10 }), []);
  assert.deepEqual(store.searchRaw('金星', { limit: 10 }), []);
  // 项目 A 搜不到项目 B 的独有词，反之亦然；项目搜不到 global 行
  assert.deepEqual(store.searchRaw('公共', { limit: 10, scope: 'E:/proj/alpha' }), []);
  assert.equal(hitsA.length, 2);
});

test('readRaw scope：跨 scope 统一 not_found（不泄漏 text/length）、参数校验顺序不变；getRawMessage 跨 scope 返回 null', () => {
  const { store } = makeStore();
  const scopeA = normalizeScope('E:/proj/alpha');
  const scopeB = normalizeScope('E:/proj/beta');
  const a = store.addRawMessage({ sessionId: 'sA', msgIndex: 0, role: 'user', text: '项目 A 的机密原话内容', scope: 'E:/proj/alpha' });
  const g = store.addRawMessage({ sessionId: 'sG', msgIndex: 0, role: 'user', text: 'global 的原话内容' });
  assert.equal(a.ok, true);

  // 跨 scope / 缺省 / 不存在 / 已删：同一个 {ok:false,error:'not_found'}
  const cross = store.readRaw(a.id, { scope: 'E:/proj/beta' });
  assert.deepEqual(cross, { ok: false, error: 'not_found' });
  assert.deepEqual(cross, store.readRaw(999999, { scope: 'E:/proj/beta' }));
  assert.equal('text' in cross, false);
  assert.equal('length' in cross, false);
  assert.equal('messageId' in cross, false);
  // 缺省 scope 只读 global：项目行 not_found；global 行可读
  assert.deepEqual(store.readRaw(a.id), { ok: false, error: 'not_found' });
  assert.equal(store.readRaw(g.id).ok, true);
  // 项目 scope 读 global 行 → not_found（global 不是项目可见池）
  assert.deepEqual(store.readRaw(g.id, { scope: 'E:/proj/alpha' }), { ok: false, error: 'not_found' });
  // 读自己可见
  const own = store.readRaw(a.id, { scope: 'E:/proj/alpha' });
  assert.equal(own.ok, true);
  assert.equal(own.text, '项目 A 的机密原话内容');
  assert.equal(own.length, '项目 A 的机密原话内容'.length);
  // 参数校验优先于 scope 查询：非法 offset/maxChars 仍返回 invalid
  assert.equal(store.readRaw(a.id, { scope: 'E:/proj/beta', offset: -1 }).error, 'invalid');
  assert.equal(store.readRaw(a.id, { scope: 'E:/proj/beta', maxChars: 0 }).error, 'invalid');
  // 已删：本 scope 也 not_found
  store.db.prepare('UPDATE raw_messages SET deleted = 1 WHERE id = ?').run(a.id);
  assert.deepEqual(store.readRaw(a.id, { scope: 'E:/proj/alpha' }), { ok: false, error: 'not_found' });

  // getRawMessage：缺省/显式 global 只拿 global 行；项目 scope 严格匹配；跨 scope null
  assert.equal(store.getRawMessage(g.id).id, g.id);
  assert.equal(store.getRawMessage(g.id, 'global').id, g.id);
  assert.equal(store.getRawMessage(g.id, 'E:/proj/alpha'), null);
  assert.equal(store.getRawMessage(a.id), null);
  assert.equal(store.getRawMessage(a.id, 'E:/proj/beta'), null);
  const rowA = store.getRawMessage(a.id, 'E:/proj/alpha');
  assert.equal(rowA.id, a.id);
  assert.equal(rowA.scope, scopeA);
  assert.equal(rowA.deleted, 1, 'getRawMessage 仍包含已删除行，仅增加 scope 过滤');
  assert.equal(store.getRawMessage(g.id, scopeB), null);
});

test('addRawMessage：敏感原话整条拒绝、不写 FTS、不覆盖已有行，审计只留打码预览', () => {
  const { store } = makeStore();
  const secret = '我的密钥是 sk-1234567890abcdefghijklmnop';
  const bad = store.addRawMessage({ sessionId: 's-sec', msgIndex: 0, role: 'user', text: secret, by: 'import' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'sensitive');
  assert.ok(Array.isArray(bad.rules) && bad.rules.length > 0);
  assert.equal(JSON.stringify(bad).includes('sk-1234567890abcdefghijklmnop'), false, '错误结果不回显完整密钥');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM raw_messages').get().n, 0);
  const hit = store.db.prepare("SELECT count(*) AS n FROM raw_fts WHERE raw_fts MATCH '\"sk\"'").get().n;
  assert.equal(hit, 0);
  const audit = JSON.parse(store.db.prepare("SELECT value FROM meta WHERE key = 'blocked_audit'").get().value);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].kind, 'raw');
  assert.equal(audit[0].by, 'import');
  assert.equal(JSON.stringify(audit).includes('sk-1234567890abcdefghijklmnop'), false, '审计不含敏感原文');

  const ok = store.addRawMessage({ sessionId: 's-sec', msgIndex: 1, role: 'user', text: '普通对话内容' });
  assert.equal(ok.ok, true);
  // 同 (session_id,msg_index) 重发为敏感内容：拒绝更新，保留原行
  const overwrite = store.addRawMessage({ sessionId: 's-sec', msgIndex: 1, role: 'user', text: '密码是 hunter2' });
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.error, 'sensitive');
  const row = store.readRaw(ok.id);
  assert.equal(row.ok, true);
  assert.equal(row.text, '普通对话内容');
});

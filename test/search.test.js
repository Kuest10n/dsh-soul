// M1-C 检索层测试：FTS 中文召回、rel/综合分公式、注入判定三分支、stale、scope/visible/kind、
// 排序、getProfiles、getLatestEpisode、matchLore、recordAccess、markStale、1001 语料 27 样本验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { normalizeScope } from '../lib/scope.js';
import { tokenize, querySplit, idf } from '../lib/normalize.js';
import { normalizeForExact } from '../lib/store/checks.js';
import { attachSearch } from '../lib/store/search.js';
import { seedVisibleMemories } from '../lib/store/seed.js';
import { buildCorpus, RETRIEVAL_SAMPLES } from './fixtures/quality-corpus.js';

const NOW = '2026-06-01T00:00:00.000Z';
const DAY = 86400000;
const daysAgo = (n) => new Date(Date.parse(NOW) - n * DAY).toISOString();
const approx = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

function makeStore(overrides = {}) {
  const clock = overrides.clock ?? (() => new Date(NOW));
  const db = openDatabase({ clock });
  const config = overrides.config ?? Config;
  const logs = [];
  const store = { db, config, clock, log: (m) => logs.push(m), logs };
  attachSearch(store);
  return store;
}

test('attachSearch 幂等、缺 store.db 抛错', () => {
  const store = makeStore();
  const fn = store.searchMemories;
  attachSearch(store);
  assert.equal(store.searchMemories, fn);
  assert.throws(() => attachSearch({}), /store\.db/);
});

test('FTS 中文整词召回与 rel/综合分公式（importance 与 recency）', () => {
  const store = makeStore();
  seedVisibleMemories(store, [
    { content: '用户喜欢喝咖啡', importance: 3, updated_at: NOW },
    { content: '用户喜欢喝茶', importance: 3, updated_at: NOW },
    { content: '用户在学人工智能', importance: 3, updated_at: NOW },
  ]);
  const r = store.searchMemories('咖啡');
  assert.equal(r.length, 1);
  assert.equal(r[0].content, '用户喜欢喝咖啡');
  assert.equal(r[0].rel, 1);
  approx(r[0].recency, 1, 1e-12);
  approx(r[0].score, 2 * 1 + 0.5 * 1 + 0.5 * 0.6, 1e-12);
  assert.equal(r[0].injectEligible, true);
  assert.equal(r[0].matchedWholeWords.includes('咖啡'), true);
  assert.equal(typeof r[0].data, 'string');
  assert.deepEqual(r[0].dataObj, {});
  // 可见列齐全
  for (const key of ['id', 'kind', 'content', 'keys', 'data', 'scope', 'importance', 'pinned', 'stale', 'review', 'origin', 'updated_at', 'created_at', 'valid_from', 'valid_to', 'version', 'last_accessed_at', 'access_count']) {
    assert.ok(key in r[0], `缺列 ${key}`);
  }
  const ai = store.searchMemories('人工智能');
  assert.equal(ai.length, 1);
  assert.equal(ai[0].content, '用户在学人工智能');
  assert.deepEqual([...ai[0].matchedWholeWords].sort(), ['人工', '智能']);
  // 空/停用词查询
  assert.deepEqual(store.searchMemories(''), []);
  assert.deepEqual(store.searchMemories('的了是'), []);
  assert.deepEqual(store.searchMemories(null), []);
});

test('双字兜底：整词未命中、相邻双字命中也能召回', () => {
  const store = makeStore();
  seedVisibleMemories(store, [{ content: '线索方案还在整理', importance: 3, updated_at: NOW }]);
  const r = store.searchMemories('检索方案');
  assert.equal(r.length, 1);
  assert.equal(r[0].matchedWholeWords.includes('检索'), false);
  assert.ok(r[0].matchedBigrams.includes('索方'));
  assert.ok(r[0].rel < 0.5);
});

test('rel = 0.85*加权覆盖率 + 0.15*子串加分（按 idf 真值手工复算）', () => {
  const store = makeStore();
  const A = '用户喜欢喝咖啡';
  const B = '用户周末喜欢带相机去西湖边拍照';
  seedVisibleMemories(store, [{ content: A, updated_at: NOW }, { content: B, updated_at: NOW }]);
  const q = '用户喜欢喝咖啡和拍照';
  const res = store.searchMemories(q, { limit: 10 });
  const a = res.find((x) => x.content === A);
  assert.ok(a, 'A 应被召回');
  const docs = [A, B];
  const { words } = querySplit(q);
  const dfOf = (w) => docs.filter((d) => tokenize(d).tokens.includes(w)).length;
  const idfOf = (w) => idf(docs.length, dfOf(w));
  const wordsOfA = new Set(tokenize(A).words);
  const matched = words.filter((w) => wordsOfA.has(w));
  assert.deepEqual([...matched].sort(), ['咖啡', '喜欢', '用户'].sort());
  const denom = words.reduce((s, w) => s + idfOf(w), 0);
  const got = matched.reduce((s, w) => s + idfOf(w), 0);
  const cov = got / denom;
  const sub = normalizeForExact(A).includes(normalizeForExact(q));
  assert.equal(sub, false);
  approx(a.rel, 0.85 * cov + 0.15 * 0, 1e-12);
  assert.equal(a.wholeHits, 3);
  // 子串加分：查询是候选原文的去标点子串
  const res2 = store.searchMemories('西湖边', { limit: 10 });
  const b = res2.find((x) => x.content === B);
  assert.ok(b);
  const sub2 = normalizeForExact(B).includes(normalizeForExact('西湖边'));
  assert.equal(sub2, true);
  const idfSide = (w) => idf(2, docs.filter((d) => tokenize(d).tokens.includes(w)).length);
  const w2 = querySplit('西湖边').words;
  const cov2 = w2.reduce((s, w) => s + (new Set(tokenize(B).words).has(w) ? idfSide(w) : 0), 0) / w2.reduce((s, w) => s + idfSide(w), 0);
  approx(b.rel, 0.85 * cov2 + 0.15, 1e-12);
});

test('注入判定分支1：整词命中≥2（即便每个词都是高频词）', () => {
  const store = makeStore();
  const docs = [];
  for (let i = 0; i < 10; i += 1) docs.push({ content: `用户喜欢记录 第${i}条`, updated_at: NOW });
  seedVisibleMemories(store, docs);
  // 单词都不罕见：idf(10, df=10)=ln(1+10/11)=0.642 < ln(5)=1.609
  assert.ok(idf(10, 10) < Math.log(10 / 2));
  const tool = store.searchMemories('用户喜欢', { limit: 20 });
  assert.equal(tool.length, 10);
  const w0 = tool[0];
  assert.equal(w0.wholeHits, 2);
  assert.equal(w0.injectEligible, true);
  const inj = store.searchMemories('用户喜欢', { limit: 20, forInjection: true });
  assert.equal(inj.length, 10);
});

test('注入判定分支2：单个整词且 idf≥ln(N/2) 才注入（df=1 过、df=2 不过）', () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => ({ content: `归档记录 编号 ${i}`, updated_at: NOW }));
  const passStore = makeStore();
  seedVisibleMemories(passStore, [{ content: '用户喜欢喝咖啡', updated_at: NOW }, ...filler(99)]);
  assert.ok(idf(100, 1) >= Math.log(100 / 2));
  const hit = passStore.searchMemories('咖啡', { forInjection: true });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].wholeHits, 1);
  assert.equal(hit[0].bigramHits, 1);
  assert.equal(hit[0].injectEligible, true);
  assert.equal(hit[0].rel, 1);

  const failStore = makeStore();
  seedVisibleMemories(failStore, [
    { content: '用户喜欢喝咖啡', updated_at: NOW },
    { content: '用户也喜欢喝咖啡', updated_at: NOW },
    ...filler(98),
  ]);
  assert.ok(idf(100, 2) < Math.log(100 / 2));
  const tool = failStore.searchMemories('咖啡', { limit: 10 });
  assert.equal(tool.length, 2, '工具式检索不过滤命中判定');
  for (const row of tool) {
    assert.equal(row.wholeHits, 1);
    assert.equal(row.injectEligible, false);
  }
  assert.deepEqual(failStore.searchMemories('咖啡', { forInjection: true }), []);

  // N=1001 阈值两侧数值（df=0 / df=1 过阈值；df=2 不过）
  const threshold = Math.log(1001 / 2);
  approx(idf(1001, 0), 6.909753, 1e-6);
  approx(idf(1001, 1), 6.2176036, 1e-6);
  approx(threshold, 6.215608, 1e-6);
  assert.ok(idf(1001, 0) >= threshold && idf(1001, 1) >= threshold);
  assert.ok(idf(1001, 2) < threshold);
  assert.ok(idf(1001, 4) < threshold);
});

test('注入判定分支3：双字命中≥3 且 rel≥0.5（idf 低、整词仅 1 个也能注入）；rel<0.5 不注入', () => {
  const docs = Array.from({ length: 40 }, (_, i) => ({ content: `布尔什维克 记录 编号 ${i}`, updated_at: NOW }));
  const store = makeStore();
  seedVisibleMemories(store, docs);
  // 单词高频：idf(40,40)=ln(1+40/41)=0.681 < ln(20)=2.996
  assert.ok(idf(40, 40) < Math.log(40 / 2));
  const q = '布尔什维克';
  const tool = store.searchMemories(q, { limit: 50 });
  assert.equal(tool.length, 40);
  const w = tool[0];
  assert.equal(w.wholeHits, 1);
  assert.ok(w.bigramHits >= 4, `bigramHits=${w.bigramHits}`);
  assert.ok(w.rel >= 0.5, `rel=${w.rel}`);
  assert.equal(w.injectEligible, true);
  assert.equal(store.searchMemories(q, { limit: 50, forInjection: true }).length, 40);

  // 负例：同一篇只命中 1 个高频整词 + 4 个双字；查询还含多个别处不存在的词 → rel<0.5 → 不注入
  const q2 = '布尔什维克 巧克力 奥林匹克 马拉松 摄影';
  const tool2 = store.searchMemories(q2, { limit: 50 });
  assert.ok(tool2.length > 0);
  const t = tool2[0];
  assert.equal(t.wholeHits, 1);
  assert.ok(t.bigramHits >= 3, `bigramHits=${t.bigramHits}`);
  assert.ok(t.rel < 0.5, `rel=${t.rel}`);
  assert.equal(t.injectEligible, false);
  // 手工复算 rel：只有「布尔什维克」命中整词，子串不成立，其余查询整词 df=0
  const qWords = querySplit(q2).words;
  const tokensOf = (c) => new Set(tokenize(c).tokens);
  const dfOf = (word) => docs.filter((d) => tokensOf(d.content).has(word)).length;
  const denom = qWords.reduce((s, word) => s + idf(40, dfOf(word)), 0);
  const got = qWords.filter((word) => new Set(tokenize(docs[0].content).words).has(word)).reduce((s, word) => s + idf(40, dfOf(word)), 0);
  approx(t.rel, 0.85 * (got / denom), 1e-12);
  assert.deepEqual(store.searchMemories(q2, { forInjection: true }), []);
});

test('stale：注入时 rel<0.7 排除、rel≥0.7 保留；工具式照常带 stale 标记返回', () => {
  const store = makeStore();
  seedVisibleMemories(store, [
    { content: '用户喜欢喝咖啡', stale: 1, updated_at: NOW }, // rel≈0.55（缺「拍照」且非子串）
    { content: '用户喜欢喝咖啡和拍照', stale: 1, updated_at: NOW }, // rel=1.0（子串+整词全覆盖）
    { content: '用户喜欢喝咖啡', stale: 0, updated_at: NOW }, // 非 stale 对照
  ]);
  const q = '用户喜欢喝咖啡和拍照';
  const tool = store.searchMemories(q, { limit: 10 });
  assert.equal(tool.length, 3);
  const low = tool.find((r) => r.id === 1);
  const high = tool.find((r) => r.id === 2);
  const fresh = tool.find((r) => r.id === 3);
  assert.ok(low.rel >= 0.5 && low.rel < 0.7, `low.rel=${low.rel}`);
  assert.equal(high.rel, 1);
  assert.equal(low.stale, 1);
  assert.equal(high.stale, 1);
  assert.equal(fresh.stale, 0);
  assert.equal(low.injectEligible, true);
  for (const r of tool) assert.equal(r.stale, r.id === 2 ? 1 : r.id === 1 ? 1 : 0);
  const inj = store.searchMemories(q, { limit: 10, forInjection: true });
  assert.deepEqual(inj.map((r) => r.id), [2, 3]);
  // 阈值走 config：把 staleMinRelevance 降到 0.5 → 低 rel 的 stale 行也保留
  const lowTh = makeStore({ config: { ...Config, decay: { ...Config.decay, staleMinRelevance: 0.5 } } });
  seedVisibleMemories(lowTh, [
    { content: '用户喜欢喝咖啡', stale: 1, updated_at: NOW },
    { content: '用户喜欢喝咖啡和拍照', stale: 1, updated_at: NOW },
    { content: '用户喜欢喝咖啡', stale: 0, updated_at: NOW },
  ]);
  assert.equal(lowTh.searchMemories(q, { limit: 10, forInjection: true }).length, 3);
});

test('scope 隔离与 global 合并、visible 过滤、kind 过滤、limit 保护', () => {
  const scopeA = normalizeScope('test-ws-a');
  const scopeB = normalizeScope('test-ws-b');
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { content: '咖啡 A 事实', scope: scopeA, kind: 'fact', updated_at: NOW },
    { content: '咖啡 B 事实', scope: scopeB, kind: 'fact', updated_at: NOW },
    { content: '咖啡 G 事实', scope: 'global', kind: 'fact', updated_at: NOW },
    { content: '咖啡 A 世界书', scope: scopeA, kind: 'lore', keys: '咖啡', updated_at: NOW },
    { content: '咖啡 A 待确认', scope: scopeA, kind: 'fact', review: 'pending', updated_at: NOW },
    { content: '咖啡 A 已拒绝', scope: scopeA, kind: 'fact', review: 'rejected', updated_at: NOW },
    { content: '咖啡 A 已归档', scope: scopeA, kind: 'fact', updated_at: NOW },
    { content: '咖啡 A 进展', scope: scopeA, kind: 'episode', updated_at: NOW },
  ]);
  store.db.prepare('UPDATE memories SET archived = 1 WHERE id = ?').run(seeded.ids[6]);
  const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(ids(store.searchMemories('咖啡', { scope: scopeA, limit: 20 })), [seeded.ids[0], seeded.ids[2], seeded.ids[3], seeded.ids[7]].sort((a, b) => a - b));
  assert.deepEqual(ids(store.searchMemories('咖啡', { scope: scopeB, limit: 20 })), [seeded.ids[1], seeded.ids[2]].sort((a, b) => a - b));
  assert.deepEqual(ids(store.searchMemories('咖啡', { limit: 20 })), [seeded.ids[2]]);
  assert.deepEqual(ids(store.searchMemories('咖啡', { scope: scopeA, kind: 'lore', limit: 20 })), [seeded.ids[3]]);
  assert.deepEqual(ids(store.searchMemories('咖啡', { scope: scopeA, kind: 'profile', limit: 20 })), []);
  // 未审核/已拒绝/已归档都不出现
  const all = store.searchMemories('咖啡', { scope: scopeA, limit: 20 });
  for (const bad of [seeded.ids[4], seeded.ids[5], seeded.ids[6]]) assert.equal(all.some((r) => r.id === bad), false);
  // limit
  assert.equal(store.searchMemories('咖啡', { scope: scopeA, limit: 2 }).length, 2);
  assert.deepEqual(store.searchMemories('咖啡', { scope: scopeA, limit: 0 }), []);
  // 默认 limit=5：塞 12 条只回 5；负数 limit 夹到 0；超大 limit 夹到 100
  const many = Array.from({ length: 12 }, (_, i) => ({ content: `咖啡 条目 ${i}`, kind: 'fact', updated_at: NOW }));
  seedVisibleMemories(store, many);
  assert.equal(store.searchMemories('咖啡', { scope: scopeA }).length, 5);
  assert.deepEqual(store.searchMemories('咖啡', { scope: scopeA, limit: -3 }), []);
  assert.equal(store.searchMemories('咖啡', { scope: scopeA, limit: 1000 }).length, 16); // 4 原有 + 12 filler（<100 上限）
});

test('排序：pinned 优先 → 综合分（2rel+0.5recency+0.5importance/5）→ updated_at → id', () => {
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { content: '咖啡 pinned 旧 重要度1', pinned: 1, importance: 1, updated_at: daysAgo(150), created_at: daysAgo(150) },
    { content: '咖啡 新 重要度5', importance: 5, updated_at: NOW },
    { content: '咖啡 旧 重要度5', importance: 5, updated_at: daysAgo(30), created_at: daysAgo(30) },
    { content: '咖啡 新 重要度1', importance: 1, updated_at: NOW },
    { content: '咖啡 同分 A', importance: 3, updated_at: NOW },
    { content: '咖啡 同分 B', importance: 3, updated_at: NOW },
  ]);
  const rows = store.searchMemories('咖啡', { limit: 10, now: NOW });
  assert.equal(rows.length, 6);
  // pinned 永远第一，即便综合分最低
  assert.equal(rows[0].id, seeded.ids[0]);
  approx(rows[0].recency, Math.exp(-150 / 30), 1e-9);
  approx(rows[0].rel, 1, 1e-12);
  approx(rows[0].score, 2 * 1 + 0.5 * Math.exp(-150 / 30) + 0.5 * (1 / 5), 1e-9);
  // 其余按综合分降序
  for (let i = 2; i < rows.length; i += 1) assert.ok(rows[i - 1].score >= rows[i].score - 1e-12);
  // 同为 rel=1：importance5 新 > importance5 旧（recency 衰减）> importance1 新 > importance3 同分
  const byContent = Object.fromEntries(rows.map((r) => [r.content, r]));
  approx(byContent['咖啡 旧 重要度5'].recency, Math.exp(-1), 1e-9);
  approx(byContent['咖啡 旧 重要度5'].score, 2 + 0.5 * Math.exp(-1) + 0.5, 1e-9);
  approx(byContent['咖啡 新 重要度5'].score, 2 + 0.5 + 0.5, 1e-9);
  approx(byContent['咖啡 新 重要度1'].score, 2 + 0.5 + 0.1, 1e-9);
  approx(byContent['咖啡 同分 A'].score, 2 + 0.5 + 0.3, 1e-9);
  // 综合分：新 imp5 = 2+0.5+0.5 = 3.0；同分 A/B imp3 = 2+0.5+0.3 = 2.8；旧 imp5 = 2+0.5e^-1+0.5 ≈ 2.684；新 imp1 = 2.6
  const order = rows.slice(1).map((r) => r.content);
  assert.deepEqual(order, ['咖啡 新 重要度5', '咖啡 同分 A', '咖啡 同分 B', '咖啡 旧 重要度5', '咖啡 新 重要度1']);
  // 未来时间夹到 0：recency=1
  const future = makeStore();
  seedVisibleMemories(future, [{ content: '咖啡 未来', importance: 3, updated_at: '2027-01-01T00:00:00.000Z' }]);
  const f = future.searchMemories('咖啡', { now: NOW });
  approx(f[0].recency, 1, 1e-12);
  approx(f[0].score, 2 + 0.5 + 0.3, 1e-12);
  // 时间解析用 Date.parse 语义：带 +08:00 的旧时刻 recency 小于更晚的 Z 时刻
  const tz = makeStore();
  seedVisibleMemories(tz, [
    { content: '咖啡 早', importance: 3, updated_at: '2026-05-01T00:00:00+08:00' }, // UTC 04-30T16:00Z
    { content: '咖啡 晚', importance: 3, updated_at: '2026-04-30T20:00:00Z' },
  ]);
  const tr = tz.searchMemories('咖啡', { now: '2026-05-01T00:00:00Z', limit: 10 });
  assert.equal(tr[0].content, '咖啡 晚');
  assert.ok(tr[0].recency > tr[1].recency);
});

test('getProfiles：scope 优先、user 先于 persona、缺失跳过、可见过滤', () => {
  const scopeA = normalizeScope('test-ws-a');
  const scopeC = normalizeScope('test-ws-c');
  const store = makeStore();
  seedVisibleMemories(store, [
    { kind: 'profile', scope: 'global', keys: 'persona', content: '全局人格', updated_at: NOW },
    { kind: 'profile', scope: 'global', keys: 'user', content: '全局用户画像', updated_at: NOW },
    { kind: 'profile', scope: scopeA, keys: 'user', content: 'A 用户画像', updated_at: NOW },
    { kind: 'profile', scope: scopeC, keys: 'user', content: 'C 待确认画像', review: 'pending', updated_at: NOW },
    { kind: 'profile', scope: 'global', keys: 'other', content: '非 user/persona', updated_at: NOW },
  ]);
  const pA = store.getProfiles(scopeA);
  assert.deepEqual(pA.map((r) => r.keys), ['user', 'persona']);
  assert.equal(pA[0].content, 'A 用户画像');
  assert.equal(pA[1].content, '全局人格');
  assert.equal(typeof pA[0].data, 'string');
  const pC = store.getProfiles(scopeC); // 本地 pending 不可见 → 回退 global user
  assert.equal(pC[0].content, '全局用户画像');
  assert.equal(pC[1].content, '全局人格');
  const pB = store.getProfiles(normalizeScope('test-ws-b'));
  assert.deepEqual(pB.map((r) => r.content), ['全局用户画像', '全局人格']);
  const empty = makeStore();
  assert.deepEqual(empty.getProfiles(scopeA), []);
});

test('getLatestEpisode：按 Date.parse 取最大 updated_at（同刻取大 id）、scope 可见、data 解析', () => {
  const scopeA = normalizeScope('test-ws-a');
  const scopeB = normalizeScope('test-ws-b');
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { kind: 'episode', scope: 'global', content: '全局进展', data: { summary: '全局进展', decisions: ['d1'], open_loops: ['o1'] }, updated_at: '2026-05-01T00:00:00+08:00' },
    { kind: 'episode', scope: scopeA, content: 'A 进展较早', updated_at: '2026-04-30T20:00:00Z' },
    { kind: 'episode', scope: scopeA, content: 'A 进展较晚', data: { summary: 'A 摘要', decisions: ['采用方案甲'], open_loops: ['待验证'] }, updated_at: '2026-04-30T23:00:00Z' },
    { kind: 'episode', scope: scopeA, content: 'A 待确认进展', review: 'pending', updated_at: '2026-05-31T00:00:00Z' },
    { kind: 'episode', scope: scopeA, content: 'A 已拒绝进展', review: 'rejected', updated_at: '2026-05-31T00:00:00Z' },
  ]);
  store.db.prepare('UPDATE memories SET archived = 1 WHERE id = ?').run(seeded.ids[4]);
  const a = store.getLatestEpisode(scopeA);
  assert.equal(a.content, 'A 进展较晚');
  assert.deepEqual(a.dataObj, { summary: 'A 摘要', decisions: ['采用方案甲'], open_loops: ['待验证'] });
  assert.equal(a.archived, 0);
  // scopeB 无自己的进展 → 回退 global 最新一条（全局那条是 04-30T16:00Z，被 scopeB 的可见范围包含）
  const b = store.getLatestEpisode(scopeB);
  assert.equal(b.content, '全局进展');
  assert.deepEqual(b.dataObj, { summary: '全局进展', decisions: ['d1'], open_loops: ['o1'] });
  // 同刻大 id 优先 + 缺失字段规范化
  const tie = makeStore();
  const t = seedVisibleMemories(tie, [
    { kind: 'episode', content: '同刻 A', data: { summary: 's', decisions: ['not-array? no'] }, updated_at: NOW },
    { kind: 'episode', content: '同刻 B', data: { summary: 's2', decisions: ['x'], open_loops: [] }, updated_at: NOW },
  ]);
  assert.equal(tie.getLatestEpisode().id, t.ids[1]);
  assert.deepEqual(tie.getLatestEpisode().dataObj, { summary: 's2', decisions: ['x'], open_loops: [] });
  // data 缺失/非法字段容错
  const loose = makeStore();
  seedVisibleMemories(loose, [{ kind: 'episode', content: '没 data 的进展', updated_at: NOW }]);
  assert.deepEqual(loose.getLatestEpisode().dataObj, { summary: '没 data 的进展', decisions: [], open_loops: [] });
  assert.equal(makeStore().getLatestEpisode(), null);
});

test('matchLore：纯中文≥2 子串、含 ASCII 字母数字整词、单字子串、pinned 优先/updated 降序、scope', () => {
  const scopeA = normalizeScope('test-ws-a');
  const scopeB = normalizeScope('test-ws-b');
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { kind: 'lore', scope: 'global', keys: '咖啡,coffee,AI', content: '世界书：咖啡/coffee/AI', updated_at: NOW, pinned: 0 },
    { kind: 'lore', scope: scopeA, keys: '机器学习,茶', content: 'A 世界书：机器学习与茶', updated_at: daysAgo(1), created_at: daysAgo(1) },
    { kind: 'lore', scope: scopeA, keys: '咖啡', content: 'A 置顶咖啡', pinned: 1, updated_at: daysAgo(100), created_at: daysAgo(100) },
    { kind: 'lore', scope: scopeB, keys: '咖啡', content: 'B 世界书咖啡', updated_at: NOW },
    { kind: 'lore', scope: scopeA, keys: '咖啡', content: 'A 待确认世界书', review: 'pending', updated_at: NOW },
    { kind: 'lore', scope: scopeA, keys: '咖啡', content: 'A 已拒绝世界书', review: 'rejected', updated_at: NOW },
  ]);
  const text = '早上喝了咖啡，看了点 AI 新闻，顺便学习机器学习。';
  const hits = store.matchLore(text, scopeA);
  assert.deepEqual(hits.map((h) => h.id), [seeded.ids[2], seeded.ids[0], seeded.ids[1]]); // pinned → updated_at desc
  assert.deepEqual(hits.find((h) => h.id === seeded.ids[0]).matchedTriggers, ['咖啡', 'AI']);
  assert.deepEqual(hits.find((h) => h.id === seeded.ids[1]).matchedTriggers, ['机器学习']);
  assert.deepEqual(hits.find((h) => h.id === seeded.ids[2]).matchedTriggers, ['咖啡']);
  // scopeB：无自己咖啡的？B 有咖啡，global 也有咖啡 → B 优先排序：updated_at 同为 NOW 时 id 小者在前
  const bHits = store.matchLore('来杯咖啡', scopeB);
  assert.deepEqual(bHits.map((h) => h.id), [seeded.ids[0], seeded.ids[3]]);
  // 整词边界：coffee 在 "coffeemaker" 里不算；大小写不敏感；"AI2" 不算 AI；"开会" 里不含 AI 整词
  assert.equal(store.matchLore('I love Coffee!', scopeA).some((h) => h.id === seeded.ids[0]), true);
  assert.equal(store.matchLore('this coffeemaker is new', scopeA).some((h) => h.id === seeded.ids[0]), false);
  assert.equal(store.matchLore('AI2 计划', scopeA).some((h) => h.id === seeded.ids[0]), false);
  assert.equal(store.matchLore('咖啡机坏了', scopeA).some((h) => h.id === seeded.ids[0]), true); // 纯中文触发词按子串
  // 单字触发词「茶」按子串匹配（允许但管理页会提示误触发风险）
  const tea = store.matchLore('喝茶时间', scopeA);
  assert.deepEqual(tea.map((h) => h.id), [seeded.ids[1]]);
  assert.deepEqual(tea[0].matchedTriggers, ['茶']);
  // 空/非字符串
  assert.deepEqual(store.matchLore('', scopeA), []);
  assert.deepEqual(store.matchLore(null, scopeA), []);
  assert.deepEqual(store.matchLore(123, scopeA), []);
  // pending/rejected 不出现
  const all = store.matchLore('咖啡', scopeA);
  assert.equal(all.some((h) => h.id === seeded.ids[4] || h.id === seeded.ids[5]), false);
});

test('recordAccess：只动未归档行的 last_accessed_at/access_count，不改 updated_at/version/content，不写历史', () => {
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { content: '可见事实', updated_at: daysAgo(3), created_at: daysAgo(3), version: 4 },
    { content: '待确认事实', review: 'pending', updated_at: NOW },
    { content: '已归档事实', updated_at: NOW },
  ]);
  store.db.prepare('UPDATE memories SET archived = 1 WHERE id = ?').run(seeded.ids[2]);
  const before = store.db.prepare('SELECT * FROM memories WHERE id = ?').get(seeded.ids[0]);
  const histBefore = store.db.prepare('SELECT count(*) AS n FROM memory_history').get().n;
  const at = '2026-06-02T03:04:05.000Z';
  const res = store.recordAccess([seeded.ids[0], seeded.ids[0], seeded.ids[1], seeded.ids[2], 99999, 'abc', null], at);
  assert.deepEqual(res, { ok: true, updated: 2 });
  const after = store.db.prepare('SELECT * FROM memories WHERE id = ?').get(seeded.ids[0]);
  assert.equal(after.last_accessed_at, at);
  assert.equal(after.access_count, 1);
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(after.version, before.version);
  assert.equal(after.content, before.content);
  assert.equal(after.history ?? null, null);
  // pending 也计入（口径：archived=0 即可，见契约）
  const pend = store.db.prepare('SELECT * FROM memories WHERE id = ?').get(seeded.ids[1]);
  assert.equal(pend.access_count, 1);
  // archived 不动
  const arch = store.db.prepare('SELECT * FROM memories WHERE id = ?').get(seeded.ids[2]);
  assert.equal(arch.access_count, 0);
  assert.equal(arch.last_accessed_at, null);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_history').get().n, histBefore);
  // 空数组 no-op；再次累计
  const acc = store.db.prepare('SELECT access_count FROM memories WHERE id = ?').get(seeded.ids[0]).access_count;
  assert.deepEqual(store.recordAccess([]), { ok: true, updated: 0 });
  assert.equal(store.db.prepare('SELECT access_count FROM memories WHERE id = ?').get(seeded.ids[0]).access_count, acc);
  store.recordAccess([seeded.ids[0]], at);
  assert.equal(store.db.prepare('SELECT access_count FROM memories WHERE id = ?').get(seeded.ids[0]).access_count, acc + 1);
  // 缺省 at 用 store 时钟
  store.recordAccess([seeded.ids[0]]);
  assert.equal(store.db.prepare('SELECT last_accessed_at FROM memories WHERE id = ?').get(seeded.ids[0]).last_accessed_at, NOW);
  assert.deepEqual(store.recordAccess('not-array'), { ok: false, error: 'invalid', message: 'ids 必须是数组' });
  assert.equal(store.recordAccess([seeded.ids[0]], 'not-a-date').ok, false);
});

test('markStale：valid_to 过期、久未访问（严格 > daysUnused）、minImportance、pinned 豁免、幂等、开关', () => {
  const store = makeStore();
  const seeded = seedVisibleMemories(store, [
    { content: 'valid_to 过期', importance: 2, valid_to: '2026-05-01T00:00:00Z', updated_at: NOW },
    { content: 'valid_to 未到', importance: 2, valid_to: '2026-07-01T00:00:00Z', updated_at: NOW },
    { content: '久未访问恰 90 天', importance: 2, updated_at: daysAgo(90), created_at: daysAgo(90) }, // 边界：不标
    { content: '久未访问 90 天多 1ms', importance: 2, updated_at: new Date(Date.parse(NOW) - 90 * DAY - 1).toISOString(), created_at: daysAgo(200) },
    { content: '最近访问过', importance: 2, updated_at: daysAgo(200), created_at: daysAgo(200), last_accessed_at: daysAgo(10) },
    { content: '访问在 90 天前', importance: 2, updated_at: NOW, last_accessed_at: daysAgo(91) },
    { content: '重要 3 不标', importance: 3, updated_at: daysAgo(400), created_at: daysAgo(400) },
    { content: '置顶不标', importance: 1, pinned: 1, updated_at: daysAgo(400), created_at: daysAgo(400) },
    { content: '已归档不标', importance: 1, updated_at: daysAgo(400), created_at: daysAgo(400) },
    { content: '已 stale 不重复计数', importance: 1, stale: 1, updated_at: daysAgo(400), created_at: daysAgo(400) },
  ]);
  // 构造边界：updated_at 恰为 now-90 天（daysAgo(90) 正是此刻）→ 不标（严格大于）；90 天多 1ms → 标
  store.db.prepare('UPDATE memories SET archived = 1 WHERE id = ?').run(seeded.ids[8]);
  const res = store.markStale(NOW);
  assert.deepEqual(res, { ok: true, marked: 3 }); // 行 0、3、5；行 9 已 stale=1 不重复计数
  const staleOf = (i) => store.db.prepare('SELECT stale FROM memories WHERE id = ?').get(seeded.ids[i]).stale;
  assert.equal(staleOf(0), 1);
  assert.equal(staleOf(1), 0);
  assert.equal(staleOf(2), 0);
  assert.equal(staleOf(3), 1);
  assert.equal(staleOf(4), 0);
  assert.equal(staleOf(5), 1);
  assert.equal(staleOf(6), 0);
  assert.equal(staleOf(7), 0);
  assert.equal(staleOf(8), 0);
  assert.equal(staleOf(9), 1);
  // 幂等：第二次不再重复计数，也不会把其他行莫名标记
  assert.deepEqual(store.markStale(NOW), { ok: true, marked: 0 });
  assert.equal(staleOf(0), 1);
  // 时间比较按 Date.parse：valid_to 带 +08:00 偏移（等价 UTC 2026-05-31T15:59:59Z < NOW）
  const tz = makeStore();
  const t = seedVisibleMemories(tz, [
    { content: '偏移 valid_to 过期', importance: 2, valid_to: '2026-05-31T23:59:59+08:00', updated_at: NOW },
    { content: '偏移 valid_to 未过期', importance: 2, valid_to: '2026-06-01T08:00:00+08:00', updated_at: NOW }, // UTC 00:00:00Z == now，不早于
  ]);
  assert.deepEqual(tz.markStale(NOW), { ok: true, marked: 1 });
  assert.equal(tz.db.prepare('SELECT stale FROM memories WHERE id = ?').get(t.ids[0]).stale, 1);
  assert.equal(tz.db.prepare('SELECT stale FROM memories WHERE id = ?').get(t.ids[1]).stale, 0);
  // 禁用开关
  const off = makeStore({ config: { ...Config, decay: { ...Config.decay, enabled: false } } });
  seedVisibleMemories(off, [{ content: '过期但关闭', importance: 1, valid_to: '2020-01-01T00:00:00Z', updated_at: daysAgo(400) }]);
  assert.deepEqual(off.markStale(NOW), { ok: true, marked: 0 });
  assert.equal(off.db.prepare('SELECT stale FROM memories').get().stale, 0);
  // 自定义阈值
  const custom = makeStore({ config: { ...Config, decay: { ...Config.decay, daysUnused: 10, minImportance: 3 } } });
  seedVisibleMemories(custom, [{ content: '11 天未访问 重要3', importance: 3, updated_at: daysAgo(11), created_at: daysAgo(11) }]);
  assert.deepEqual(custom.markStale(NOW), { ok: true, marked: 1 });
});

test('1001 语料 × 27 个 RETRIEVAL_SAMPLES：期望命中/不命中/空结果/注入漏召/置顶排序', () => {
  const store = makeStore();
  const corpus = buildCorpus();
  assert.equal(corpus.memories.length, 1001);
  const seeded = seedVisibleMemories(store, corpus.memories);
  assert.equal(seeded.inserted, 1001);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM memories_fts').get().n, 1001);
  assert.equal(RETRIEVAL_SAMPLES.length, 27);
  const report = [];
  const deviations = [];
  let missCount = 0;
  for (const sample of RETRIEVAL_SAMPLES) {
    const tool = store.searchMemories(sample.query, { limit: 10 });
    const inj = store.searchMemories(sample.query, { limit: 10, forInjection: true });
    const exp = sample.expect ?? {};
    // 注入结果必须是工具结果的子集，且每条都 eligible
    for (const r of inj) {
      assert.equal(r.injectEligible, true);
      assert.ok(tool.some((t) => t.id === r.id));
    }
    report.push({ id: sample.id, tool: tool.length, inj: inj.length, topId: tool[0] ? tool[0].id : null, topRel: tool[0] ? Number(tool[0].rel.toFixed(4)) : null, topScore: tool[0] ? Number(tool[0].score.toFixed(4)) : null });
    if (sample.expectedMiss) {
      // 计划 §3.2 + lead 裁决：工具式检索（forInjection=false）不做命中判定过滤，低 rel 候选照常返回；
      // 注入式（forInjection=true）与「预期召回不到」语义对应。fixtures 文档把 expectedMiss 写成「召回为空」，
      // 指的是注入召回；实际工具式结果如实记为偏差（不改 fixtures）。
      missCount += 1;
      assert.deepEqual(inj, [], `${sample.id}: 注入式检索应漏召（expectedMiss）`);
      assert.ok(tool.every((r) => r.injectEligible === false), `${sample.id}: 工具式命中但不该 eligible`);
      for (const [content, verdict] of Object.entries(exp)) {
        if (verdict === '不命中') assert.ok(!inj.some((r) => r.content === content), `${sample.id}: 注入结果不应含「${content}」`);
      }
      if (tool.length > 0) deviations.push({ id: sample.id, kind: 'expectedMiss-tool-returns-low-rel', toolCount: tool.length, top: tool[0].content.slice(0, 16), rel: Number(tool[0].rel.toFixed(4)), inj: 0 });
      if (sample.topShouldBe) assert.equal(tool[0]?.content, sample.topShouldBe, `${sample.id}: top 不符合`);
      continue;
    }
    for (const [content, verdict] of Object.entries(exp)) {
      const found = tool.some((r) => r.content === content);
      if (verdict === '命中') {
        assert.equal(found, true, `${sample.id}: 期望「${content.slice(0, 14)}」命中`);
        continue;
      }
      if (found) {
        // 偏差（r26）：fixtures 的「不命中」按注入命中判定书写；计划 §3.2 的 OR 召回（此处是双字「预算」）仍会
        // 把该条作为低 rel 候选返回工具式检索，但它不 eligible、不会进入注入结果。如实记录，不改 fixtures。
        const row = tool.find((r) => r.content === content);
        assert.equal(row.injectEligible, false, `${sample.id}: 返回了「${content.slice(0, 14)}」但它必须不 eligible`);
        assert.ok(!inj.some((r) => r.content === content), `${sample.id}: 注入结果不应含「${content.slice(0, 14)}」`);
        deviations.push({ id: sample.id, kind: 'not-hit-means-not-injected', content: content.slice(0, 16), rel: Number(row.rel.toFixed(4)), inj: 0 });
      } else {
        assert.equal(inj.some((r) => r.content === content), false);
      }
    }
    if (sample.expectEmpty) assert.deepEqual(tool, [], `${sample.id}: 工具式检索应为空`);
    if (sample.topShouldBe) assert.equal(tool[0]?.content, sample.topShouldBe, `${sample.id}: top 不符合`);
  }
  assert.equal(missCount, 3);
  // 三条 expectedMiss 的工具式低 rel 候选确实存在（与 fixtures 文档的「空」表述不同，按 plan 公式如实记录）
  assert.deepEqual(deviations.map((d) => d.id).sort(), ['r11-what-drink-do-i-like', 'r24-budget-common-word-limitation', 'r26-budget-100', 'r27-ielts-bigram-only-limitation']);
  const r24 = store.searchMemories('预算', { limit: 10 });
  assert.equal(r24.length, 2);
  assert.equal(r24.every((r) => r.injectEligible === false), true);
  const r27 = store.searchMemories('雅思', { limit: 10 });
  assert.equal(r27.length, 1);
  assert.equal(r27[0].injectEligible, false);
  approx(r27[0].rel, 0.15, 1e-12);
  const r11tool = store.searchMemories('我喜欢什么饮料', { limit: 10 });
  assert.equal(r11tool.length, 4);
  assert.ok(r11tool.some((r) => r.content === '用户喜欢喝茶'));
  assert.equal(r11tool.every((r) => r.injectEligible === false), true);
  const r26tool = store.searchMemories('100 万预算', { limit: 10 });
  assert.deepEqual(r26tool.map((r) => r.content), ['预算是 100 万', '预算 900 万']);
  assert.equal(r26tool[0].injectEligible, true);
  assert.equal(r26tool[1].injectEligible, false);
  assert.equal(store.searchMemories('100 万预算', { limit: 10, forInjection: true }).length, 1);
  // 代表性断言（期望的具体排序/数值）
  const r10 = store.searchMemories('人工智能', { limit: 5 });
  assert.deepEqual(r10.slice(0, 2).map((r) => r.content), ['用户在学人工智能', '人的智能，人工成本很高']);
  assert.equal(r10[0].rel, 1);
  approx(r10[1].rel, 0.85, 1e-12);
  assert.ok(r10[0].score > r10[1].score);
  const r20 = store.searchMemories('用户喜欢喝咖啡吗', { limit: 5 });
  assert.equal(r20[0].content, '用户喜欢喝咖啡');
  assert.equal(r20[0].rel, 0.85);
  assert.ok(r20.some((r) => r.content === '用户喜欢喝茶'));
  // 27 条样本的实测汇总（写入 docs/m1-search-contract.md 表）
  console.log('SAMPLES_REPORT ' + JSON.stringify(report));
});

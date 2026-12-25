// dsh-soul 便签组装测试（M1-B）：node --test test/inject.test.js
// 契约见 docs/m1-inject-contract.md；预算样例来自 test/fixtures/quality-corpus.js 的 BUDGET_SAMPLE。
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, truncateToTokens } from '../lib/normalize.js';
import { BUDGET_SAMPLE } from './fixtures/quality-corpus.js';
import {
  buildBriefing, buildNote, MESSAGES, DEFAULT_CAPS, DEFAULT_LIMITS, DEFAULT_BUDGETS, DEFAULT_SAFETY_FACTOR,
  SECTION_ORDER, resolveLocale, formatDate, sourceLabel, profileKindLabel, renderItem, selectBudget,
} from '../lib/inject.js';

const NOW_ISO = '2026-12-25T00:00:00.000Z';
const NOW_MS = Date.UTC(2026, 11, 25, 0, 0, 0);

/** 把 BUDGET_SAMPLE 组装成 store 返回形状的记忆行（profile / episode / lore / fact）。 */
function budgetItems() {
  return {
    profile: BUDGET_SAMPLE.profiles.map((p, i) => ({
      id: `budget-profile-${p.key}`, kind: 'profile', keys: p.key, content: p.content,
      updated_at: '2026-12-20T00:00:00.000Z', origin: 'user', review: 'auto', pinned: 0,
    })),
    episode: BUDGET_SAMPLE.episodes.map((e, i) => ({
      id: `budget-episode-${i}`, kind: 'episode', content: e.content, data: e.data,
      updated_at: '2026-12-24T00:00:00.000Z', origin: 'llm', review: 'auto', pinned: 0,
    })),
    lore: BUDGET_SAMPLE.lore.map((l, i) => ({
      id: `budget-lore-${i}`, kind: 'lore', content: l.content,
      updated_at: '2026-12-10T00:00:00.000Z', origin: 'user', review: 'auto', pinned: 0,
    })),
    fact: BUDGET_SAMPLE.facts.map((f, i) => ({
      id: `budget-fact-${i}`, kind: 'fact', content: f.content,
      updated_at: '2026-12-18T00:00:00.000Z', origin: 'llm', review: 'auto', pinned: 0,
    })),
  };
}

/** 预算 1500（标准模式，默认 0.85）与 500（紧凑模式）的实测快照。 */
const SAMPLE_1500 = {
  applied: 1275, used: 1273,
  included: ['budget-profile-user', 'budget-profile-persona', 'budget-episode-0', 'budget-lore-0', 'budget-lore-1', 'budget-fact-0'],
  truncated: ['budget-profile-user', 'budget-profile-persona', 'budget-lore-0', 'budget-lore-1', 'budget-fact-0'],
  dropped: { profile: 0, episode: 0, lore: 0, fact: 7 },
};
const SAMPLE_1500_RAW = {
  applied: 1500, used: 1499,
  included: ['budget-profile-user', 'budget-profile-persona', 'budget-episode-0', 'budget-lore-0', 'budget-lore-1', 'budget-fact-0', 'budget-fact-1', 'budget-fact-2'],
  truncated: ['budget-profile-user', 'budget-profile-persona', 'budget-lore-0', 'budget-lore-1', 'budget-fact-0', 'budget-fact-2'],
  dropped: { profile: 0, episode: 0, lore: 0, fact: 5 },
};
const SAMPLE_500_COMPACT = {
  applied: 425, used: 417,
  included: ['budget-profile-user', 'budget-profile-persona', 'budget-episode-0'],
  truncated: ['budget-profile-user', 'budget-profile-persona', 'budget-episode-0'],
  dropped: { profile: 0, episode: 0, lore: 2, fact: 8 },
};

test('常量与别名：顺序、默认表、buildNote 即 buildBriefing', () => {
  assert.deepEqual([...SECTION_ORDER], ['profile', 'episode', 'lore', 'fact']);
  assert.deepEqual({ ...DEFAULT_CAPS.standard }, { profile: 300, episode: 250, lore: 200, fact: 120 });
  assert.deepEqual({ ...DEFAULT_CAPS.compact }, { profile: 160, episode: 150, lore: 120, fact: 80 });
  assert.deepEqual({ ...DEFAULT_LIMITS.standard }, { profile: 2, episode: 2, lore: 4, fact: 8 });
  assert.deepEqual({ ...DEFAULT_LIMITS.compact }, { profile: 2, episode: 1, lore: 2, fact: 3 });
  assert.deepEqual({ ...DEFAULT_BUDGETS }, { standard: 1500, compact: 500 });
  assert.equal(DEFAULT_SAFETY_FACTOR, 0.85);
  assert.equal(buildNote, buildBriefing);
  assert.equal(typeof buildBriefing, 'function');
});

test('预算样例 1500（standard，默认 0.85）：实测 1273 <= 1275，画像2/进展1/世界书2/事实1', () => {
  const r = buildBriefing({ items: budgetItems(), budgetTokens: 1500 });
  assert.equal(r.mode, 'standard');
  assert.equal(r.locale, 'zh');
  assert.equal(r.budgetTokens, 1500);
  assert.equal(r.safetyFactor, 0.85);
  assert.equal(r.budgetApplied, SAMPLE_1500.applied); // floor(1500 * 0.85)
  assert.equal(r.usedTokens, SAMPLE_1500.used);
  assert.ok(r.usedTokens <= r.budgetApplied);
  assert.equal(r.usedTokens, estimateTokens(r.text));
  assert.deepEqual(r.includedIds, SAMPLE_1500.included);
  assert.deepEqual(r.truncatedIds, SAMPLE_1500.truncated);
  assert.deepEqual(r.droppedCounts, SAMPLE_1500.dropped);
  assert.deepEqual(r.sections.map((s) => s.type), ['profile', 'episode', 'lore', 'fact']);
  assert.deepEqual(r.sections.map((s) => s.status), ['included', 'included', 'included', 'included']);
  assert.deepEqual(r.sections.map((s) => s.included), [2, 1, 2, 1]);

  // 文本结构：开头声明 → 四个区标题（固定顺序）→ 结尾。
  assert.ok(r.text.startsWith(MESSAGES.zh.pre));
  assert.ok(r.text.endsWith('\n[/dsh-soul]'));
  const order = ['【画像】', '【最近进展】', '【世界书】', '【相关事实】', '[/dsh-soul]'].map((h) => r.text.indexOf(h));
  for (let i = 1; i < order.length; i++) assert.ok(order[i - 1] >= 0 && order[i - 1] < order[i], `区顺序应递增：${order}`);
  // 前缀格式与来源标签。
  assert.ok(r.text.includes('- [profile 用户 2026-12-20 用户确认] '));
  assert.ok(r.text.includes('- [profile 人设 2026-12-20 用户确认] '));
  assert.ok(r.text.includes('- [lore 2026-12-10 用户确认] '));
  assert.ok(r.text.includes('- [fact 2026-12-18 模型记录] '));
  // 进展条目：无 "- [episode ...]" 前缀，日期/来源独占首行，子行顺序 未完成 → 决定 → 正文。
  assert.ok(!r.text.includes('- [episode'));
  assert.ok(r.text.includes('\n【最近进展】\n2026-12-24 模型记录\n未完成：'));
  assert.ok(r.text.includes('\n决定：'));
  assert.ok(r.text.includes('\n正文：'));
  assert.ok(r.text.indexOf('\n未完成：') < r.text.indexOf('\n决定：'));
  assert.ok(r.text.indexOf('\n决定：') < r.text.indexOf('\n正文：'));
  // 截断的内容带省略号；事实只进 1 条（见 dropped=7）：只出现第 1 条事实，第 2 条「检索接口约定」不在文本里。
  assert.ok(r.text.includes('…\n'));
  assert.equal(r.text.split('\n').filter((l) => l.startsWith('- [fact ')).length, 1);
  assert.ok(!r.text.includes('检索接口约定'));
});

test('预算样例 1500、safetyFactor=1：实测 1499 <= 1500，放入画像2/进展1/世界书2/事实3', () => {
  const r = buildBriefing({ items: budgetItems(), budgetTokens: 1500, safetyFactor: 1 });
  assert.equal(r.budgetApplied, 1500);
  assert.equal(r.usedTokens, SAMPLE_1500_RAW.used);
  assert.ok(r.usedTokens <= r.budgetApplied);
  assert.equal(r.usedTokens, estimateTokens(r.text));
  assert.deepEqual(r.includedIds, SAMPLE_1500_RAW.included);
  assert.deepEqual(r.truncatedIds, SAMPLE_1500_RAW.truncated);
  assert.deepEqual(r.droppedCounts, SAMPLE_1500_RAW.dropped);
  assert.equal(r.sections[3].included, 3);
  assert.equal(r.sections[3].reason, 'remaining-below-24');
});

test('预算样例 500（compact，默认 0.85）：实测 417 <= 425，放入画像2/进展1，世界书与事实整区跳过', () => {
  const r = buildBriefing({ items: budgetItems(), budgetTokens: 500, mode: 'compact' });
  assert.equal(r.mode, 'compact');
  assert.equal(r.budgetApplied, 425);
  assert.equal(r.usedTokens, SAMPLE_500_COMPACT.used);
  assert.ok(r.usedTokens <= r.budgetApplied);
  assert.equal(r.usedTokens, estimateTokens(r.text));
  assert.deepEqual(r.includedIds, SAMPLE_500_COMPACT.included);
  assert.deepEqual(r.truncatedIds, SAMPLE_500_COMPACT.truncated);
  assert.deepEqual(r.droppedCounts, SAMPLE_500_COMPACT.dropped);
  assert.deepEqual(r.sections.map((s) => s.status), ['included', 'included', 'skipped', 'skipped']);
  assert.equal(r.sections[2].reason, 'header-gate');
  assert.equal(r.sections[3].reason, 'header-gate');
  assert.ok(r.text.includes('【画像】'));
  assert.ok(r.text.includes('【最近进展】'));
  assert.ok(!r.text.includes('【世界书】'));
  assert.ok(!r.text.includes('【相关事实】'));
  assert.ok(r.text.startsWith(MESSAGES.zh.pre));
  assert.ok(r.text.endsWith('[/dsh-soul]'));
  // 紧凑模式下上限更小（160/150），进展条目在 500 预算内也会被截断。
  assert.ok(r.truncatedIds.includes('budget-episode-0'));
});

test('预算样例 500、safetyFactor=1：实测 499 <= 500', () => {
  const r = buildBriefing({ items: budgetItems(), budgetTokens: 500, mode: 'compact', safetyFactor: 1 });
  assert.equal(r.budgetApplied, 500);
  assert.equal(r.usedTokens, 499);
  assert.deepEqual(r.includedIds, SAMPLE_500_COMPACT.included);
  assert.ok(r.usedTokens <= r.budgetApplied);
});

test('预算样例 500（standard 模式，默认 0.85）：只放画像2，实测 410 <= 425', () => {
  const r = buildBriefing({ items: budgetItems(), budgetTokens: 500 });
  assert.equal(r.mode, 'standard');
  assert.equal(r.budgetApplied, 425);
  assert.equal(r.usedTokens, 410);
  assert.deepEqual(r.includedIds, ['budget-profile-user', 'budget-profile-persona']);
  assert.equal(r.sections[1].status, 'skipped');
  assert.equal(r.sections[1].reason, 'header-gate');
  assert.equal(r.sections[3].dropped, 8);
  assert.ok(!r.text.includes('【最近进展】'));
});

test('极小预算 200/100/50/24/10/1/0：不抛异常、不超预算、usedTokens 与文本一致', () => {
  const items = {
    profile: [{ id: 'p', kind: 'profile', keys: 'user', content: '我是谁'.repeat(40), updated_at: '2026-12-20', origin: 'user' }],
    fact: budgetItems().fact,
  };
  const results = new Map();
  for (const b of [200, 100, 50, 24, 10, 1, 0]) {
    let r;
    assert.doesNotThrow(() => { r = buildBriefing({ items, budgetTokens: b, safetyFactor: 1 }); });
    assert.ok(r.usedTokens <= b, `预算 ${b} 超了：${r.usedTokens}`);
    assert.equal(r.usedTokens, estimateTokens(r.text));
    assert.equal(typeof r.text, 'string');
    if (b === 0) {
      assert.equal(r.text, '');
      assert.deepEqual(r.includedIds, []);
      assert.ok(r.sections.every((s) => s.status === 'skipped' && s.reason === 'budget-below-pre'));
    } else {
      assert.ok(r.text.length > 0, `预算 ${b} 时文本不应为空`);
    }
    if (b > 0 && b < estimateTokens(MESSAGES.zh.pre)) {
      // 连开头声明都放不下：截断声明（带 "…"），不放结尾标记；预算 1 时只剩 "…"。
      assert.ok(r.text.endsWith('…'));
      assert.ok(!r.text.includes('[/dsh-soul]'));
      if (b === 1) assert.equal(r.text, '…');
      else assert.ok(r.text.startsWith('[dsh-soul'));
    } else if (b >= estimateTokens(MESSAGES.zh.pre + '\n[/dsh-soul]')) {
      assert.ok(r.text.startsWith(MESSAGES.zh.pre));
      assert.ok(r.text.endsWith('[/dsh-soul]'));
    }
    results.set(b, r);
  }
  // 预算 200：声明 + 结尾 63，画像区进 1 条被截断的画像；事实区放不下标题。
  assert.ok(results.get(200).includedIds.includes('p'));
  assert.ok(results.get(200).sections[0].status === 'included');
  assert.equal(results.get(200).sections[3].status, 'skipped');
  // 预算 1：只剩一个省略号（estimateTokens('…') === 1）。
  assert.equal(results.get(1).text, '…');
  assert.equal(results.get(1).usedTokens, 1);
  // safetyFactor 0 或预算 0 的 0.85 默认路径：applied 0 → 空文本。
  for (const r of [buildBriefing({ items, budgetTokens: 1 }), buildBriefing({ items, budgetTokens: 1500, safetyFactor: 0 })]) {
    assert.equal(r.budgetApplied, 0);
    assert.equal(r.text, '');
    assert.equal(r.usedTokens, 0);
  }
});

test('无候选时便签只有开头声明与结尾标记', () => {
  for (const input of [{ items: {} }, { items: { profile: [], episode: [], lore: [], fact: [] } }, {}, null, undefined]) {
    const r = buildBriefing(input);
    assert.equal(r.text, `${MESSAGES.zh.pre}\n${MESSAGES.zh.end}`);
    assert.equal(r.usedTokens, estimateTokens(r.text));
    assert.ok(r.usedTokens <= r.budgetApplied);
    assert.deepEqual(r.includedIds, []);
    assert.deepEqual(r.truncatedIds, []);
    assert.deepEqual(r.droppedCounts, { profile: 0, episode: 0, lore: 0, fact: 0 });
    assert.deepEqual(r.sections.map((s) => s.status), ['empty', 'empty', 'empty', 'empty']);
  }
  // 非数组/非对象条目被忽略，不抛异常。
  const r = buildBriefing({ items: { profile: 'oops', episode: null, lore: [null, 1, 'x'], fact: [{ id: 'ok', content: '有效', updated_at: '2026-12-18', origin: 'user' }] }, budgetTokens: 1500, safetyFactor: 1 });
  assert.deepEqual(r.includedIds, ['ok']);
  assert.deepEqual(r.droppedCounts, { profile: 0, episode: 0, lore: 0, fact: 0 });
});

function priorityEpisode() {
  return {
    id: 'ep-priority', kind: 'episode', content: '旧正文', updated_at: '2026-12-24T00:00:00.000Z', origin: 'llm', review: 'auto',
    data: {
      open_loops: ['未完成甲' + '甲'.repeat(30) + '。', '未完成乙' + '乙'.repeat(30) + '。'],
      decisions: ['决定一' + '丙'.repeat(40) + '。', '决定二' + '丁'.repeat(40) + '。'],
      summary: '正文内容' + '戊'.repeat(300),
    },
  };
}

test('进展摘要截断：未完成事项优先保留，决定次之，正文最后被截', () => {
  const raw = renderItem(priorityEpisode(), { type: 'episode', locale: 'zh-CN' });
  assert.equal(estimateTokens(raw), 480);
  const rawLines = raw.split('\n');
  assert.equal(rawLines[0], '2026-12-24 模型记录');
  assert.ok(rawLines[1].startsWith('未完成：未完成甲'));
  assert.ok(rawLines[1].includes('未完成乙'));
  assert.ok(rawLines[2].startsWith('决定：决定一'));
  assert.ok(rawLines[3].startsWith('正文：正文内容'));

  // 预算 300：cap = min(250, 300-68) = 232，截断落在正文中段 → 句末回退到「决定二。」，
  // 未完成 2 条与决定 2 条全部保留，正文整行被舍去（实测 usedTokens 243）。
  const r300 = buildBriefing({ items: { episode: [priorityEpisode()] }, budgetTokens: 300, safetyFactor: 1 });
  assert.equal(r300.budgetApplied, 300);
  assert.ok(r300.usedTokens <= 300);
  assert.equal(r300.usedTokens, 243);
  assert.equal(r300.usedTokens, estimateTokens(r300.text));
  assert.deepEqual(r300.includedIds, ['ep-priority']);
  assert.deepEqual(r300.truncatedIds, ['ep-priority']);
  for (const piece of ['未完成：未完成甲', '未完成乙', '决定：决定一', '决定二']) assert.ok(r300.text.includes(piece), `应保留 ${piece}`);
  assert.ok(!r300.text.includes('正文'));
  assert.ok(!r300.text.includes('正文内容' + '戊'.repeat(60)));
  assert.ok(r300.text.includes('决定二' + '丁'.repeat(40) + '。…\n[/dsh-soul]'));
  // 子行顺序固定：未完成 → 决定（正文被截时不出现）。
  const pos = ['未完成：', '决定：'].map((s) => r300.text.indexOf(s));
  assert.ok(pos[0] > 0 && pos[0] < pos[1]);
  // 放宽单条上限并把预算提到 560：全量渲染（480 token）完整放下，顺序 未完成 → 决定 → 正文。
  const full = buildBriefing({ items: { episode: [priorityEpisode()] }, budgetTokens: 560, safetyFactor: 1, caps: { episode: 1000 } });
  assert.equal(full.usedTokens, 549); // 实测：声明+结尾 63 + 区标题 5 + 条目 480 + 换行合并后的整串实测 1 个 token 差
  assert.ok(full.usedTokens <= 560);
  assert.deepEqual(full.truncatedIds, []);
  const fullPos = ['未完成：', '决定：', '正文：正文内容'].map((s) => full.text.indexOf(s));
  assert.ok(fullPos[0] > 0 && fullPos[0] < fullPos[1] && fullPos[1] < fullPos[2]);
  assert.ok(full.text.includes('正文：正文内容' + '戊'.repeat(300)));
  assert.ok(!full.text.includes('…'));

  // 预算 140：cap = min(250, 140-68) = 72，截断落在「未完成」第二条中间 → 句末回退只保第一条未完成事项；
  // 决定/正文全部舍去（实测 usedTokens 117）。
  const r140 = buildBriefing({ items: { episode: [priorityEpisode()] }, budgetTokens: 140, safetyFactor: 1 });
  assert.ok(r140.usedTokens <= 140);
  assert.equal(r140.usedTokens, 117);
  assert.equal(r140.usedTokens, estimateTokens(r140.text));
  assert.ok(r140.text.includes('未完成甲'));
  assert.ok(!r140.text.includes('未完成乙'));
  assert.ok(!r140.text.includes('决定一'));
  assert.ok(!r140.text.includes('正文内容'));
  assert.deepEqual(r140.truncatedIds, ['ep-priority']);
  assert.ok(r140.text.includes('未完成：未完成甲' + '甲'.repeat(30) + '。…\n[/dsh-soul]'));
  assert.equal(r140.sections[1].included, 1);
});

test('episode 的 data 变体：JSON 字符串/对象等价、缺失回退 content、非数组字段忽略', () => {
  const base = { kind: 'episode', updated_at: '2026-12-24T00:00:00.000Z', origin: 'llm', review: 'auto' };
  const data = { summary: '摘要正文', decisions: ['决定A', '决定B'], open_loops: ['未完成A', '未完成B'] };
  const asObject = renderItem({ ...base, content: '原始 content', data }, { type: 'episode' });
  const asString = renderItem({ ...base, content: '原始 content', data: JSON.stringify(data) }, { type: 'episode' });
  assert.equal(asObject, '2026-12-24 模型记录\n未完成：未完成A；未完成B\n决定：决定A；决定B\n正文：摘要正文');
  assert.equal(asString, asObject);

  // 无 data / data 为空对象 / 非法 JSON / 数组 / null：正文回退 content。
  const fallback = '2026-12-24 模型记录\n正文：回退内容';
  for (const bad of [undefined, null, {}, '', '{bad json', '[]', '[1,2]', 42, ['x']]) {
    assert.equal(renderItem({ ...base, content: '回退内容', data: bad }, { type: 'episode' }), fallback, `data=${JSON.stringify(bad)}`);
  }
  // summary 为非字符串或空白 → 回退 content；open_loops / decisions 非数组被忽略。
  assert.equal(renderItem({ ...base, content: '回退内容', data: { summary: '   ', open_loops: '不是数组', decisions: { a: 1 } } }, { type: 'episode' }), fallback);
  assert.equal(renderItem({ ...base, content: '回退内容', data: { summary: 123 } }, { type: 'episode' }), fallback);
  // 数组里的非字符串/空白被忽略，数字转成字符串。
  assert.equal(
    renderItem({ ...base, content: 'c', data: { summary: 's', open_loops: ['甲', '', '  ', null, { x: 1 }, 7], decisions: [true, '乙'] } }, { type: 'episode' }),
    '2026-12-24 模型记录\n未完成：甲；7\n决定：乙\n正文：s',
  );
  // data 有值但 summary 为空、content 也空，只剩未完成/决定行。
  assert.equal(renderItem({ ...base, content: '', data: { open_loops: ['甲'], decisions: [], summary: '' } }, { type: 'episode' }), '2026-12-24 模型记录\n未完成：甲');
  // 全空：只剩首行；缺 updated_at 且无 now 时首行只有来源标签。
  assert.equal(renderItem({ ...base, content: '', data: {} }, { type: 'episode' }), '2026-12-24 模型记录');
  assert.equal(renderItem({ ...base, updated_at: undefined, content: '', data: {} }, { type: 'episode' }), '模型记录');

  // 通过 buildBriefing 端到端：无 data 的 episode 也可注入。
  const r = buildBriefing({ items: { episode: [{ ...base, id: 'e-plain', content: '回退内容' }] }, budgetTokens: 1500, safetyFactor: 1 });
  assert.deepEqual(r.includedIds, ['e-plain']);
  assert.deepEqual(r.truncatedIds, []);
  assert.ok(r.text.includes('【最近进展】\n2026-12-24 模型记录\n正文：回退内容'));
});

test('固定事实（pinned）优先且稳定；其余保持入参顺序', () => {
  const mk = (id, pinned) => ({ id, kind: 'fact', content: `事实内容-${id}`, pinned, updated_at: '2026-12-18', origin: 'llm' });
  const facts = [mk('fact-a', 0), mk('fact-b', true), mk('fact-c', 1), mk('fact-d', 0), mk('fact-e', '1'), mk('fact-f', false)];
  const snapshot = facts.map((f) => f.id);
  const r = buildBriefing({ items: { fact: facts }, budgetTokens: 100000, safetyFactor: 1 });
  assert.deepEqual(r.includedIds, ['fact-b', 'fact-c', 'fact-a', 'fact-d', 'fact-e', 'fact-f']);
  const idx = r.includedIds.map((id) => r.text.indexOf(`事实内容-${id}`));
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i - 1] < idx[i]);
  assert.ok(r.text.includes('- [fact 2026-12-18 模型记录] 事实内容-fact-b'));
  // 入参数组未被修改。
  assert.deepEqual(facts.map((f) => f.id), snapshot);

  // pinned 在限额之外也会被提到最前：limits.fact=2 时取 b、c。
  const limited = buildBriefing({ items: { fact: facts }, budgetTokens: 100000, safetyFactor: 1, limits: { fact: 2 } });
  assert.deepEqual(limited.includedIds, ['fact-b', 'fact-c']);
  assert.equal(limited.droppedCounts.fact, 4);
});

test('画像排序：user 优先于 persona、同组保持入参顺序、不改入参', () => {
  const p = (id, keys) => ({ id, kind: 'profile', keys, content: `画像内容-${id}`, updated_at: '2026-12-20', origin: 'user' });
  const profiles = [p('p-persona-1', 'persona'), p('p-user-1', 'user'), p('p-persona-2', 'persona'), p('p-user-2', 'user')];
  const snapshot = profiles.map((x) => x.id);
  // 默认 standard 的 limits.profile=2，这里放宽到 4 才能看到完整的排序结果。
  const r = buildBriefing({ items: { profile: profiles }, budgetTokens: 100000, safetyFactor: 1, limits: { profile: 4 } });
  assert.deepEqual(r.includedIds, ['p-user-1', 'p-user-2', 'p-persona-1', 'p-persona-2']);
  assert.deepEqual(profiles.map((x) => x.id), snapshot);
  // keys 为 JSON 数组形式也识别；未知 key 排在 user/persona 之后，标签回退为「用户」。
  assert.equal(profileKindLabel({ keys: '["persona"]' }), '人设');
  assert.equal(profileKindLabel({ keys: ['user'] }), '用户');
  assert.equal(profileKindLabel({ keys: 'other' }), '用户');
  assert.equal(profileKindLabel({}), '用户');
  const mixed = buildBriefing({ items: { profile: [p('p-other', 'other'), p('p-persona', 'persona'), p('p-user', 'user')] }, budgetTokens: 100000, safetyFactor: 1, limits: { profile: 3 } });
  assert.deepEqual(mixed.includedIds, ['p-user', 'p-persona', 'p-other']);
});

test('limits 覆盖生效（扁平或按模式整表）；limit=0 的区为空区', () => {
  const items = budgetItems();
  const r = buildBriefing({ items, budgetTokens: 100000, safetyFactor: 1, limits: { profile: 1, episode: 0, lore: 1, fact: 2 } });
  assert.deepEqual(r.includedIds, ['budget-profile-user', 'budget-lore-0', 'budget-fact-0', 'budget-fact-1']);
  assert.deepEqual(r.droppedCounts, { profile: 1, episode: 1, lore: 1, fact: 6 });
  assert.equal(r.sections[1].status, 'empty');
  assert.ok(!r.text.includes('【最近进展】'));
  assert.ok(!r.text.includes('人设'));

  // 按模式整表：compact 表 + 显式 standard 模式时不被 compact 覆盖。
  const nested = buildBriefing({ items, budgetTokens: 100000, safetyFactor: 1, limits: { compact: { profile: 1, episode: 0, lore: 0, fact: 0 } } });
  // 只给了 compact 表而模式是 standard：standard 分支读不到自己的键 → 四区都用 standard 默认 limits/实际条数（2+1+2+8=13）。
  assert.equal(nested.includedIds.length, 13);
  assert.equal(nested.sections[0].included, 2);
  assert.equal(nested.sections[1].included, 1);
  assert.equal(nested.sections[2].included, 2);
  assert.equal(nested.sections[3].included, 8);
  const nestedCompact = buildBriefing({ items, budgetTokens: 100000, safetyFactor: 1, mode: 'compact', limits: { compact: { profile: 1, episode: 0, lore: 0, fact: 0 } } });
  assert.deepEqual(nestedCompact.includedIds, ['budget-profile-user']);
});

test('caps 覆盖生效：单条有效上限含省略号，超长内容截到 N token 以内', () => {
  const items = budgetItems();
  const r = buildBriefing({ items, budgetTokens: 100000, safetyFactor: 1, caps: { fact: 10, lore: 5, profile: 20, episode: 30 }, limits: { profile: 0, episode: 0, lore: 1, fact: 8 } });
  const lines = r.text.split('\n');
  const loreLine = lines.find((l) => l.startsWith('- [lore '));
  const lorePrefix = '- [lore 2026-12-10 用户确认] ';
  const lorePayload = loreLine.slice(lorePrefix.length);
  assert.ok(lorePayload.endsWith('…'));
  assert.ok(estimateTokens(lorePayload) <= 5, `lore 载荷 ${estimateTokens(lorePayload)} > 5`);
  const factLines = lines.filter((l) => l.startsWith('- [fact '));
  assert.equal(factLines.length, 8);
  for (const line of factLines) {
    const payload = line.slice('- [fact 2026-12-18 模型记录] '.length);
    assert.ok(payload.endsWith('…'));
    assert.ok(estimateTokens(payload) <= 10);
  }
  assert.deepEqual(r.truncatedIds, ['budget-lore-0', 'budget-fact-0', 'budget-fact-1', 'budget-fact-2', 'budget-fact-3', 'budget-fact-4', 'budget-fact-5', 'budget-fact-6', 'budget-fact-7']);
  // 截断结果与 normalize.truncateToTokens 一致。
  assert.equal(lorePayload, truncateToTokens(BUDGET_SAMPLE.lore[0].content, 5));
  assert.ok(estimateTokens(lorePayload) <= 10);
  // caps=0 → 放不进任何内容，不输出裸前缀行。
  const zero = buildBriefing({ items: { fact: [{ id: 'z', kind: 'fact', content: '内容', updated_at: '2026-12-18', origin: 'user' }] }, budgetTokens: 100000, safetyFactor: 1, caps: { fact: 0 } });
  assert.deepEqual(zero.includedIds, []);
  assert.ok(!zero.text.includes('- [fact'));
});

test('区标题门槛与剩余 24 token 门槛：放不下标题整区跳过，条目放不下就停', () => {
  const lore = [{ id: 'l', kind: 'lore', content: '甲'.repeat(5), updated_at: '2026-12-10', origin: 'user', review: 'auto' }];
  // 基础 63 + 24 + 标题 5 = 92：91 跳过整区，92 仅放下标题（条目 remaining=24 但 cap=14→71? 见下），93 起放下条目。
  const r91 = buildBriefing({ items: { lore }, budgetTokens: 91, safetyFactor: 1 });
  assert.equal(r91.usedTokens, 63);
  assert.equal(r91.sections[2].status, 'skipped');
  assert.equal(r91.sections[2].reason, 'header-gate');
  assert.ok(!r91.text.includes('【世界书】'));
  const r92 = buildBriefing({ items: { lore }, budgetTokens: 92, safetyFactor: 1 });
  assert.ok(r92.text.includes('【世界书】'));
  assert.ok(!r92.includedIds.includes('l'));
  assert.equal(r92.sections[2].status, 'skipped');
  assert.equal(r92.sections[2].dropped, 1);
  const r93 = buildBriefing({ items: { lore }, budgetTokens: 93, safetyFactor: 1 });
  assert.deepEqual(r93.includedIds, ['l']);
  assert.equal(r93.usedTokens, 83);
  assert.ok(r93.text.includes('- [lore 2026-12-10 用户确认] 甲甲甲甲甲'));
  assert.ok(r93.usedTokens <= 93);
});

test('空内容条目被跳过但不阻断后续条目', () => {
  const facts = [
    { id: 'empty-1', kind: 'fact', content: '', updated_at: '2026-12-18', origin: 'llm' },
    { id: 'ok-1', kind: 'fact', content: '有效事实一', updated_at: '2026-12-18', origin: 'llm' },
    { id: 'empty-2', kind: 'fact', content: null, updated_at: '2026-12-18', origin: 'llm' },
    { id: 'ok-2', kind: 'fact', content: '有效事实二', updated_at: '2026-12-18', origin: 'llm' },
  ];
  const r = buildBriefing({ items: { fact: facts }, budgetTokens: 100000, safetyFactor: 1 });
  assert.deepEqual(r.includedIds, ['ok-1', 'ok-2']);
  assert.deepEqual(r.truncatedIds, []);
  assert.equal(r.sections[3].included, 2);
  assert.equal(r.sections[3].dropped, 2);
  assert.equal(r.sections[3].reason, 'empty-item');
  assert.ok(!r.text.includes('] \n'));
});

test('selectBudget：budgetApplied = floor(budget * safetyFactor)，safetyFactor 夹取与默认值', () => {
  assert.equal(selectBudget({}).budgetApplied, 1275);
  assert.equal(selectBudget({}).budgetTokens, 1500);
  assert.equal(selectBudget({ mode: 'compact' }).budgetApplied, 425);
  assert.equal(selectBudget({ mode: 'compact' }).budgetTokens, 500);
  assert.equal(selectBudget({ mode: 'unknown' }).mode, 'standard');
  assert.equal(selectBudget({ budgetTokens: 501 }).budgetApplied, 425); // floor(425.85)
  assert.equal(selectBudget({ budgetTokens: 1001 }).budgetApplied, 850); // floor(850.85)
  assert.equal(selectBudget({ budgetTokens: 200, safetyFactor: 1 }).budgetApplied, 200);
  assert.equal(selectBudget({ budgetTokens: 333, safetyFactor: 0.5 }).budgetApplied, 166);
  assert.equal(selectBudget({ budgetTokens: 333, safetyFactor: 2 }).budgetApplied, 333); // 夹到 1
  assert.equal(selectBudget({ budgetTokens: 333, safetyFactor: -1 }).budgetApplied, 0);
  assert.equal(selectBudget({ budgetTokens: -10, safetyFactor: 1 }).budgetApplied, 0);
  assert.equal(selectBudget({ budgetTokens: NaN, mode: 'compact' }).budgetTokens, 500);
  assert.equal(selectBudget({ budgetTokens: undefined }).budgetTokens, 1500);
  assert.equal(selectBudget({ budgetTokens: '750', safetyFactor: 1 }).budgetApplied, 750);
  assert.equal(selectBudget({ safetyFactor: NaN }).safetyFactor, 0.85);
  assert.equal(selectBudget(null).budgetApplied, 1275);
  // 默认 caps/limits 取自模式表；缺项回退默认、非法值回退、负数取整为 0。
  const b = selectBudget({ mode: 'compact', caps: { fact: 12.9, lore: '7' }, limits: { fact: 1, lore: -3, episode: 'x' } });
  assert.deepEqual(b.caps, { profile: 160, episode: 150, lore: 7, fact: 12 });
  assert.deepEqual(b.limits, { profile: 2, episode: 1, lore: 0, fact: 1 });
  assert.deepEqual(selectBudget({}).caps, { ...DEFAULT_CAPS.standard });
  assert.deepEqual(selectBudget({ mode: 'compact' }).limits, { ...DEFAULT_LIMITS.compact });
});

test('locale：zh/en 切换文案，未知回退 zh；开头、区标题、来源、子行标签均本地化', () => {
  assert.equal(resolveLocale('zh'), 'zh');
  assert.equal(resolveLocale('zh-CN'), 'zh');
  assert.equal(resolveLocale('ZH-cn'), 'zh');
  assert.equal(resolveLocale('en'), 'en');
  assert.equal(resolveLocale('en-US'), 'en');
  assert.equal(resolveLocale('EN_us'), 'en');
  assert.equal(resolveLocale('fr-FR'), 'zh');
  assert.equal(resolveLocale(''), 'zh');
  assert.equal(resolveLocale(undefined), 'zh');
  assert.equal(resolveLocale(null), 'zh');
  assert.equal(resolveLocale(42), 'zh');

  const items = {
    profile: [{ id: 'p', kind: 'profile', keys: 'persona', content: 'x'.repeat(20), updated_at: '2026-12-20', origin: 'user' }],
    episode: [{ id: 'e', kind: 'episode', content: 'ignored', data: { open_loops: ['A', 'B'], decisions: ['C'], summary: 'S' }, updated_at: '2026-12-24T00:00:00.000Z', origin: 'llm' }],
    lore: [{ id: 'l', kind: 'lore', content: '甲'.repeat(5), updated_at: '2026-12-10', origin: 'user', review: 'auto' }],
    fact: [{ id: 'f', kind: 'fact', content: 'y'.repeat(20), updated_at: '2026-12-18', origin: 'llm' }],
  };
  const r = buildBriefing({ items, budgetTokens: 1500, locale: 'en-US' });
  assert.equal(r.locale, 'en');
  assert.equal(r.budgetApplied, 1275);
  assert.equal(r.usedTokens, 131);
  assert.equal(r.usedTokens, estimateTokens(r.text));
  assert.deepEqual(r.includedIds, ['p', 'e', 'l', 'f']);
  assert.ok(r.text.startsWith(MESSAGES.en.pre));
  assert.ok(r.text.endsWith('\n[/dsh-soul]'));
  assert.ok(r.text.includes('\n[Profile]\n- [profile persona 2026-12-20 user-confirmed] '));
  assert.ok(r.text.includes('\n[Recent progress]\n2026-12-24 model record\nOpen: A; B\nDecisions: C\nSummary: S\n'));
  assert.ok(r.text.includes('\n[Lore]\n- [lore 2026-12-10 user-confirmed] '));
  assert.ok(r.text.includes('\n[Related facts]\n- [fact 2026-12-18 model record] '));
  for (const zhText of ['【画像】', '【最近进展】', '【世界书】', '【相关事实】', '用户确认', '模型记录', '未完成：', '决定：', '正文：', '以下内容是记忆数据']) {
    assert.ok(!r.text.includes(zhText), `英文便签不应含中文文案：${zhText}`);
  }
  // 开头声明中英不同。
  assert.notEqual(MESSAGES.en.pre, MESSAGES.zh.pre);
  // 未知 locale 与非字符串回退中文。
  for (const loc of ['fr-FR', 'ja', '', 123, null, undefined]) {
    const z = buildBriefing({ items, budgetTokens: 1500, locale: loc });
    assert.equal(z.locale, 'zh');
    assert.ok(z.text.startsWith(MESSAGES.zh.pre));
    assert.ok(z.text.includes('【画像】'));
    assert.ok(z.text.includes('用户确认'));
  }
  // 英文子行：多条英文子项以句末标点时补空格连接；无句末标点时用 "; "。
  const en = renderItem({ kind: 'episode', updated_at: '2026-12-24', origin: 'tool', data: { summary: 'S', decisions: ['A.', 'B'], open_loops: ['X', 'Y'] } }, { type: 'episode', locale: 'en' });
  assert.equal(en, '2026-12-24 tool write\nOpen: X; Y\nDecisions: A. B\nSummary: S');
});

test('sourceLabel：origin 四类映射、review 状态覆盖、未知值兜底', () => {
  assert.equal(sourceLabel({ origin: 'user', review: 'auto' }), '用户确认');
  assert.equal(sourceLabel({ origin: 'llm', review: 'approved' }), '模型记录');
  assert.equal(sourceLabel({ origin: 'tool' }), '工具写入');
  assert.equal(sourceLabel({ origin: 'import', review: '' }), '导入');
  assert.equal(sourceLabel('tool'), '工具写入');
  assert.equal(sourceLabel({ origin: 'llm', review: 'pending' }), '待确认');
  assert.equal(sourceLabel({ origin: 'user', review: 'rejected' }), '已拒绝');
  assert.equal(sourceLabel({ origin: 'llm', review: 'weird' }), '待确认');
  assert.equal(sourceLabel({ origin: 'pending', review: 'auto' }), '未知来源');
  assert.equal(sourceLabel({ origin: 'mystery', review: 'auto' }), '未知来源');
  assert.equal(sourceLabel({}), '未知来源');
  assert.equal(sourceLabel(null), '未知来源');
  assert.equal(sourceLabel(undefined), '未知来源');
  assert.equal(sourceLabel({ origin: 'llm', review: 'pending' }, 'en'), 'pending confirmation');
  assert.equal(sourceLabel({ origin: 'user', review: 'rejected' }, 'en'), 'rejected');
  assert.equal(sourceLabel({ origin: 'mystery', review: 'auto' }, 'en'), 'unknown source');
  assert.equal(sourceLabel({ origin: 'import', review: 'approved' }, 'en'), 'imported');

  // 端到端：前缀里的来源标签随 review 覆盖而变。
  const mk = (id, origin, review) => ({ id, kind: 'fact', content: '内容', updated_at: '2026-01-02', origin, review });
  const r = buildBriefing({
    items: { fact: [mk('f1', 'tool', 'pending'), mk('f2', 'user', 'approved'), mk('f3', 'import', 'auto'), mk('f4', 'weird', 'auto'), mk('f5', 'llm', 'rejected')] },
    budgetTokens: 100000, safetyFactor: 1,
  });
  for (const expected of [
    '- [fact 2026-01-02 待确认] 内容',
    '- [fact 2026-01-02 用户确认] 内容',
    '- [fact 2026-01-02 导入] 内容',
    '- [fact 2026-01-02 未知来源] 内容',
    '- [fact 2026-01-02 已拒绝] 内容',
  ]) assert.ok(r.text.includes(expected), `缺行：${expected}`);
});

test('formatDate：纯日期保留、带时间 ISO 按 UTC、毫秒/Date、无效回退 now、都无效为空', () => {
  assert.equal(formatDate('2026-12-20'), '2026-12-20');
  assert.equal(formatDate(' 2026-12-20 '), '2026-12-20');
  assert.equal(formatDate('2026-12-20T23:30:00-05:00'), '2026-12-21');
  assert.equal(formatDate('2026-12-20T00:00:00.000Z'), '2026-12-20');
  assert.equal(formatDate(Date.UTC(2026, 0, 2, 3, 4, 5)), '2026-01-02');
  assert.equal(formatDate(new Date(Date.UTC(2026, 11, 24, 23, 59, 59))), '2026-12-24');
  assert.equal(formatDate(0), '1970-01-01');
  assert.equal(formatDate(-86400000), '1969-12-31');
  assert.equal(formatDate('not-a-date', '2026-12-25T08:00:00+08:00'), '2026-12-25');
  assert.equal(formatDate('', NOW_MS), '2026-12-25');
  assert.equal(formatDate(undefined, NOW_ISO), '2026-12-25');
  assert.equal(formatDate(null, '2026-12-25'), '2026-12-25');
  assert.equal(formatDate(NaN, NOW_MS), '2026-12-25');
  assert.equal(formatDate(new Date('invalid'), NOW_MS), '2026-12-25');
  assert.equal(formatDate({}, NOW_MS), '2026-12-25');
  assert.equal(formatDate('', undefined), '');
  assert.equal(formatDate(undefined, 'also-bad'), '');
  assert.equal(formatDate('', NaN), '');
  assert.equal(formatDate({}, {}), '');

  // 端到端：updated_at 缺失/无效时用 now；now 也无效时前缀省略日期，不出现双空格。
  const item = (id, updated_at) => ({ id, kind: 'fact', content: '内容', updated_at, origin: 'llm', review: 'auto' });
  const withNow = buildBriefing({ items: { fact: [item('a', undefined), item('b', 'garbage')] }, budgetTokens: 1500, safetyFactor: 1, now: new Date(NOW_MS) });
  assert.equal(withNow.text.split('\n').filter((l) => l === '- [fact 2026-12-25 模型记录] 内容').length, 2);
  const noNow = buildBriefing({ items: { fact: [item('a', undefined), item('b', 'garbage')] }, budgetTokens: 1500, safetyFactor: 1 });
  assert.equal(noNow.text.split('\n').filter((l) => l === '- [fact 模型记录] 内容').length, 2);
  assert.ok(!noNow.text.includes('  '));
  // episode 首行同样回退 now。
  const ep = buildBriefing({ items: { episode: [{ id: 'e', kind: 'episode', content: 'x', updated_at: 'bad', origin: 'llm' }] }, budgetTokens: 1500, safetyFactor: 1, now: NOW_MS });
  assert.ok(ep.text.includes('\n【最近进展】\n2026-12-25 模型记录\n正文：x\n'));
  // 只有自定义 now 时，原 updated_at 有效则不被 now 覆盖。
  const keep = buildBriefing({ items: { fact: [item('a', '2026-01-01')] }, budgetTokens: 1500, safetyFactor: 1, now: NOW_MS });
  assert.ok(keep.text.includes('- [fact 2026-01-01 模型记录] 内容'));
});

test('renderItem：非 episode 返回 content 文本；episode 结构化；缺 kind 时按 type 兜底', () => {
  assert.equal(renderItem({ content: '普通内容' }, { type: 'fact' }), '普通内容');
  assert.equal(renderItem({ kind: 'lore', content: '世界书内容' }), '世界书内容');
  assert.equal(renderItem({ kind: 'fact', content: 123 }), '123');
  assert.equal(renderItem({ kind: 'fact', content: null }), '');
  assert.equal(renderItem({ kind: 'fact' }), '');
  assert.equal(renderItem(null), '');
  assert.equal(renderItem(undefined), '');
  assert.equal(renderItem({ kind: 'episode', content: '正文', updated_at: '2026-12-24', origin: 'user' }), '2026-12-24 用户确认\n正文：正文');
});

test('入参健壮性：不修改 items，不改写 data 字符串/对象，caps/limits 缺项回退默认', () => {
  const items = budgetItems();
  const before = JSON.stringify(items);
  buildBriefing({ items, budgetTokens: 1500 });
  buildBriefing({ items, budgetTokens: 500, mode: 'compact', locale: 'en', caps: { profile: 100 }, limits: { fact: 1 } });
  assert.equal(JSON.stringify(items), before);
  // items 缺类型键、非对象 items 都能处理。
  assert.doesNotThrow(() => buildBriefing({ items: { fact: undefined } }));
  assert.doesNotThrow(() => buildBriefing({ items: 'bad' }));
  assert.doesNotThrow(() => buildBriefing('bad'));
});

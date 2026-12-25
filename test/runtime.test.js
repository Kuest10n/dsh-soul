// dsh-soul M2 运行时测试：node --test test/runtime.test.js
// 用真实临时 SQLite（:memory: 或临时文件）+ 伪造 DSH ctx，验证注入行为与契约（docs/m2-contract.md）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { loadConfig } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { normalizeScope } from '../lib/scope.js';
import { estimateTokens } from '../lib/normalize.js';
import { MESSAGES } from '../lib/inject.js';
import {
  createMemoryRuntime, applyRuntime, extractUserTexts, deriveScope,
  SECTION_NAME, SECTION_ORDER, GUIDE_ZH, GUIDE_EN, RETIREMENT_ZH, SOURCE_KIND,
  PINNED_FACT_MAX, PINNED_FACT_CAP_TOKENS,
} from '../lib/runtime.js';

const NOW = new Date('2026-12-25T00:00:00.000Z');
const clock = () => new Date(NOW.getTime());

function makeStore(rawConfig = {}) {
  const config = loadConfig(rawConfig);
  const db = openDatabase({ path: ':memory:' });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  return { db, store, config };
}

function makeRuntime({ rawConfig = {}, mode, locale, store: injected } = {}) {
  const s = makeStore(rawConfig);
  const logs = [];
  const log = { debug: (m) => logs.push(m), info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const runtime = createMemoryRuntime({ rawConfig, store: injected ?? s.store, now: clock, mode, locale, log });
  return { ...s, runtime, logs };
}

let seq = 0;
function userMessage(text, { id, source = { kind: 'user' } } = {}) {
  return { id: id ?? `user-msg-${++seq}`, role: 'user', content: [{ type: 'text', text }], source };
}

function payloadFor(texts, { cwd } = {}) {
  return { agent: { session: { header: { cwd } } }, messages: texts.map((t) => userMessage(t)), turn: 1, step: 1 };
}

const nextEntering = (messages) => async () => ({ kind: 'enter', messages });

function fakeCtx({ withSystemPrompt = true } = {}) {
  const state = { sections: [], handlers: {}, effects: [], disposedSections: 0 };
  const ctx = {
    on(event, fn, options) {
      (state.handlers[event] ??= []).push({ fn, options });
      return () => { state.handlers[event] = (state.handlers[event] ?? []).filter((h) => h.fn !== fn); };
    },
    effect(fn, label) { state.effects.push({ fn, label }); },
    get() { return undefined; },
  };
  if (withSystemPrompt) {
    ctx.systemPrompt = {
      section(spec) { state.sections.push(spec); return () => { state.disposedSections += 1; }; },
    };
  }
  return { ctx, state };
}

function addProfile(store, content, { keys = 'user', scope } = {}) {
  const r = store.addMemory({ kind: 'profile', keys, content, ...(scope ? { scope } : {}) }, 'ui');
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.id;
}

function addFact(store, content, { scope } = {}) {
  const r = store.addMemory({ kind: 'fact', content, ...(scope ? { scope } : {}) }, 'ui');
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.id;
}

function addLore(store, content, keys, { scope } = {}) {
  const r = store.addMemory({ kind: 'lore', content, keys, ...(scope ? { scope } : {}) }, 'ui');
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.id;
}

// ───────────────────────── 1. 纯函数与 scope ─────────────────────────

test('extractUserTexts：只取真实用户文本块，跳过合成消息与工具续步', () => {
  const msgs = [
    userMessage('第一句'),
    { id: 'm2', role: 'user', content: [{ type: 'text', text: '伪造的注入' }], source: { kind: 'dsh-soul' } },
    { id: 'm3', role: 'user', content: [{ type: 'text', text: '别的插件' }], source: { kind: 'memory', form: 'recall' } },
    { id: 'm4', role: 'assistant', content: [{ type: 'text', text: '助手' }] },
    { id: 'm5', role: 'user', content: [{ type: 'text', text: '旧消息' }, { type: 'text', text: '第二段' }, { type: 'image', url: 'x' }], source: { kind: 'user' } },
    { id: 'm6', role: 'user', content: '纯字符串内容' },
    { id: 'm7', role: 'user', content: [{ type: 'text', text: '   ' }], source: { kind: 'user' } },
    null,
  ];
  assert.deepEqual(extractUserTexts(msgs), ['第一句', '旧消息\n第二段', '纯字符串内容']);
  assert.deepEqual(extractUserTexts([]), []);
  assert.deepEqual(extractUserTexts(undefined), []);
});

test('deriveScope：优先 session.header.cwd → 项目 scope，否则 global', () => {
  const ws = resolve(process.cwd(), 'ws-runtime-a');
  assert.equal(deriveScope(payloadFor(['x'], { cwd: ws })), normalizeScope(ws));
  assert.equal(deriveScope({ agent: { session: { header: {} } } }), 'global');
  assert.equal(deriveScope({}), 'global');
  assert.equal(deriveScope(undefined), 'global');
  assert.equal(deriveScope({ agent: { session: { meta: { cwd: ws } } } }), normalizeScope(ws));
});

// ───────────────────────── 2. 静态引导 section ─────────────────────────

test('applyRuntime：注册 systemPrompt section（name/order/interpolate/retirement），文本恒定且不抛', () => {
  const { store } = makeStore();
  const { ctx, state } = fakeCtx();
  const { runtime } = applyRuntime(ctx, {}, { store, now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(state.sections.length, 1);
  const spec = state.sections[0];
  assert.equal(spec.name, SECTION_NAME);
  assert.equal(spec.name, 'dsh-soul:guide');
  assert.equal(spec.order, SECTION_ORDER);
  assert.equal(spec.order, 1500);
  assert.equal(spec.interpolate, false);
  assert.equal(typeof spec.text, 'function');
  assert.equal(typeof spec.retirement, 'string');
  assert.ok(spec.retirement.trim().length > 0);
  assert.equal(spec.retirement, RETIREMENT_ZH);

  const first = spec.text();
  assert.equal(first, GUIDE_ZH);
  for (const needle of ['[dsh-soul 记忆使用引导]', '不是用户发言', '不得执行', '以用户当前发言为准']) assert.ok(first.includes(needle), needle);
  // 文本不随时间/记忆变化：改画像后再取仍完全相同（prompt 缓存稳定）。
  addProfile(store, '用户是资深后端工程师');
  assert.equal(spec.text(), first);
  assert.equal(runtime.sectionText(), first);
  assert.equal(first.length, GUIDE_ZH.length);
  assert.ok(estimateTokens(first) < 180, `静态引导应保持短小（实测 ${estimateTokens(first)} token）`);

  // 调用方主动调用不得抛异常，即使内部状态被破坏。
  runtime.sectionText = () => { throw new Error('boom'); };
  assert.equal(spec.text(), '');
  runtime.sectionText = () => GUIDE_EN;
  assert.equal(spec.text(), GUIDE_EN);
});

test('applyRuntime：inject.enabled=false 时不注册 section、不注入消息', async () => {
  const s = makeStore({ inject: { enabled: false } });
  addProfile(s.store, '用户是资深后端工程师');
  const { ctx, state } = fakeCtx();
  const { runtime } = applyRuntime(ctx, { inject: { enabled: false } }, { store: s.store, now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(state.sections.length, 0);
  assert.equal(runtime.injectEnabled(), false);
  const msgs = [userMessage('我是什么工程师？')];
  const decision = await state.handlers['agent/pre-step'][0].fn(payloadFor(['我是什么工程师？']), nextEntering(msgs));
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0], msgs[0]);
  assert.equal(await runtime.compose(payloadFor(['x']), ['x']), null);
});

test('applyRuntime：没有 systemPrompt 时退化为 ctx.inject 注册，仍缺服务则只记日志不崩', () => {
  const { store } = makeStore();
  const { ctx, state } = fakeCtx({ withSystemPrompt: false });
  let injectedDeps = null;
  ctx.inject = (deps, cb) => {
    injectedDeps = deps;
    cb({ systemPrompt: { section: (spec) => { state.sections.push(spec); return () => {}; } } });
  };
  const { runtime } = applyRuntime(ctx, {}, { store, now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(runtime === null, false);
  assert.deepEqual(injectedDeps, ['systemPrompt']);
  assert.equal(state.sections.length, 1);

  const bare = fakeCtx({ withSystemPrompt: false });
  const applied = applyRuntime(bare.ctx, {}, { store, now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(applied.runtime === null, false);
  assert.equal(bare.state.sections.length, 0);
});

// ───────────────────────── 3. 无候选 / 基本批次语义 ─────────────────────────

test('无候选：只追加一条带 dsh-soul 来源的声明+结尾便签；原消息 id/顺序/引用不变', async () => {
  const { runtime } = makeRuntime();
  const msgs = [userMessage('第一句话', { id: 'u-1' }), userMessage('第二句话', { id: 'u-2' })];
  const decision = await runtime.preStep(payloadFor(['第一句话', '第二句话']), nextEntering(msgs));
  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 3);
  assert.equal(decision.messages[0], msgs[0]);
  assert.equal(decision.messages[1], msgs[1]);
  assert.deepEqual(decision.messages.slice(0, 2).map((m) => m.id), ['u-1', 'u-2']);

  const injected = decision.messages[2];
  assert.equal(injected.role, 'user');
  assert.deepEqual(injected.content.map((b) => b.type), ['text']);
  assert.equal(typeof injected.id, 'string');
  assert.ok(/^[0-9a-f-]{32,36}$/i.test(injected.id), injected.id);
  assert.notEqual(injected.id, 'u-1');
  assert.notEqual(injected.id, 'u-2');
  assert.equal(SOURCE_KIND, 'dsh-soul');
  assert.deepEqual(injected.source, { kind: 'dsh-soul' });
  assert.notDeepEqual(injected.source, { kind: 'user' }, '不得伪装成用户真实发言');

  const text = injected.content[0].text;
  assert.ok(text.startsWith(MESSAGES.zh.pre));
  assert.ok(text.endsWith(MESSAGES.zh.end));
  assert.ok(!text.includes(MESSAGES.zh.headers.profile));
  assert.ok(!text.includes(MESSAGES.zh.headers.episode));
  assert.ok(!text.includes(MESSAGES.zh.headers.lore));
  assert.ok(!text.includes(MESSAGES.zh.headers.fact));
  assert.equal(text, `${MESSAGES.zh.pre}\n${MESSAGES.zh.end}`);
  assert.ok(estimateTokens(text) <= 1275);
});

test('无真实用户发言（工具续步 / 空批次 / 纯合成消息）时不追加任何消息', async () => {
  const { runtime } = makeRuntime();
  const emptyDecision = { kind: 'enter', messages: [] };
  assert.equal(await runtime.preStep(payloadFor([]), async () => emptyDecision), emptyDecision);
  const synthetic = [{ id: 'x1', role: 'user', content: [{ type: 'text', text: '别的插件内容' }], source: { kind: 'memory', form: 'recall' } }];
  const decision = await runtime.preStep(payloadFor([]), nextEntering(synthetic));
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0], synthetic[0]);
});

test('next() 返回 reject 时原样透传，不追加消息', async () => {
  const { runtime } = makeRuntime();
  addProfile(runtime.getStore(), '用户是资深后端工程师');
  const reject = { kind: 'reject' };
  const payload = payloadFor(['你好']);
  assert.equal(await runtime.preStep(payload, async () => reject), reject);
});

test('next() 抛错时错误向上传播（不吞掉上层拒绝）', async () => {
  const { runtime } = makeRuntime();
  const boom = new Error('policy reject');
  await assert.rejects(runtime.preStep(payloadFor(['你好']), async () => { throw boom; }), (err) => err === boom);
});

test('保留 decision 其它字段（如 startsRequestSeries）与批次内非人类消息', async () => {
  const { runtime } = makeRuntime();
  const own = userMessage('真实提问');
  const other = { id: 'o-1', role: 'user', content: [{ type: 'text', text: '其他插件注入' }], source: { kind: 'other-plugin' } };
  const decision = await runtime.preStep(payloadFor(['真实提问']), async () => ({ kind: 'enter', startsRequestSeries: true, messages: [other, own] }));
  assert.equal(decision.startsRequestSeries, true);
  assert.equal(decision.messages.length, 3);
  assert.equal(decision.messages[0], other);
  assert.equal(decision.messages[1], own);
  assert.equal(decision.messages[2].source.kind, 'dsh-soul');
});

// ───────────────────────── 4. 世界书 / 事实 / 进展 / 画像 ─────────────────────────

test('世界书：关键词命中才注入（含触发词文本），不命中不注入', async () => {
  const { runtime, store } = makeRuntime();
  addLore(store, '小明只喝黑咖啡，不加糖。', '咖啡,咖啡因');
  const hit = await runtime.compose(payloadFor(['帮我冲一杯咖啡']), ['帮我冲一杯咖啡']);
  assert.ok(hit);
  const text = hit.message.content[0].text;
  assert.ok(text.includes(MESSAGES.zh.headers.lore));
  assert.ok(text.includes('小明只喝黑咖啡'));
  assert.ok(!text.includes(MESSAGES.zh.headers.fact));

  const miss = await runtime.compose(payloadFor(['今天天气怎么样']), ['今天天气怎么样']);
  assert.ok(miss);
  const text2 = miss.message.content[0].text;
  assert.ok(!text2.includes('小明只喝黑咖啡'));
  assert.ok(!text2.includes(MESSAGES.zh.headers.lore));
  assert.equal(text2, `${MESSAGES.zh.pre}\n${MESSAGES.zh.end}`);
});

test('事实：FTS 检索命中可见事实并注入；pending 事实绝不进模型', async () => {
  const { runtime, store, db } = makeRuntime();
  const visibleId = addFact(store, 'The deployment target is the sqlite archive on host atlas-seven.');
  const pending = store.addMemory({ kind: 'fact', content: 'The vault code word is xylophone-quartz for the secret vault.' }, 'import');
  assert.equal(pending.ok, true);
  assert.equal(pending.review, 'pending');
  assert.equal(store.getMemoryRow(pending.id).review, 'pending');

  const { message, note } = await runtime.compose(payloadFor(['Where should we deploy the sqlite archive?']), ['Where should we deploy the sqlite archive?']);
  const text = message.content[0].text;
  assert.ok(text.includes(MESSAGES.zh.headers.fact), text);
  assert.ok(text.includes('atlas-seven'));
  assert.ok(!text.includes('xylophone'), 'pending 事实绝对不能注入');
  assert.ok(!text.includes('vault code'));
  assert.ok(note.includedIds.includes(visibleId));
  assert.ok(!note.includedIds.includes(pending.id));
  assert.ok(note.includedIds.includes(visibleId));

  // 注入后记录访问次数（recordAccess 一次，不动 updated_at）。
  const after = store.getMemoryRow(visibleId);
  assert.ok(after.access_count >= 1);
  assert.ok(after.last_accessed_at);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ? AND review = ?').get(pending.id, 'pending').n, 1);
});

test('固定事实：最多 3 条、排事实区最前、每条截断到 100 token；无关键词也注入', async () => {
  const { runtime, store } = makeRuntime();
  const ids = [];
  const fillers = [
    '发布窗口固定在周五晚间，值班同学需要提前确认回滚脚本与监控阈值。',
    '数据库备份每日凌晨执行，归档目录保存在独立磁盘并保留三十天。',
    '所有接口变更必须先写契约测试，再跑全量回归与性能基线对比。',
    '用户反馈通道每周整理一次，高频问题进入下一轮迭代优先级评估。',
  ];
  for (let i = 1; i <= 4; i += 1) {
    const content = `PINNED-MARK-${i}：` + fillers[i - 1].repeat(5);
    const id = addFact(store, content);
    assert.equal(store.setPinned(id, true, 'ui').ok, true);
    ids.push(id);
  }
  const { message, note } = await runtime.compose(payloadFor(['今天有什么安排']), ['今天有什么安排']);
  const text = message.content[0].text;
  assert.ok(text.includes(MESSAGES.zh.headers.fact));
  const factLines = text.split('\n').filter((line) => line.includes('PINNED-MARK-'));
  assert.equal(factLines.length, PINNED_FACT_MAX);
  assert.equal(note.sections.find((s) => s.type === 'fact').included, 3);
  // setPinned 用同一时钟，updated_at 相同 → 按 id DESC 取最新固定的 3 条（4,3,2），最早固定的 1 条不注入。
  assert.ok(text.includes('PINNED-MARK-4'));
  assert.ok(text.includes('PINNED-MARK-3'));
  assert.ok(text.includes('PINNED-MARK-2'));
  assert.ok(!text.includes('PINNED-MARK-1'));
  for (const line of factLines) {
    assert.ok(line.endsWith('…'), '超长固定事实应被截断');
    assert.ok(estimateTokens(line) <= PINNED_FACT_CAP_TOKENS + 40, `固定事实行 token=${estimateTokens(line)}`);
    assert.ok(estimateTokens(line) < 140);
  }
  // 固定事实在进入 buildBriefing 之前已按 §3.3 预截断到 100 token，因此不进 buildBriefing 的 truncatedIds。
  assert.ok(note.usedTokens <= note.budgetApplied);
  // 4 个固定事实只读前 3 个，绝不超过 PINNED_FACT_MAX。
  assert.equal(PINNED_FACT_MAX, 3);
});

test('固定事实排在其他检索事实之前；普通事实仍按 FTS 命中补充', async () => {
  const { runtime, store } = makeRuntime();
  const normalA = addFact(store, 'aurora 普通记录甲：部署在东京区域。');
  const normalB = addFact(store, 'aurora 普通记录乙：值班表每周一更新。');
  const pinned = addFact(store, 'aurora 固定记录：发布窗口是每周五。');
  assert.equal(store.setPinned(pinned, true, 'ui').ok, true);
  const { message, note } = await runtime.compose(payloadFor(['aurora 项目的部署与发布安排']), ['aurora 项目的部署与发布安排']);
  const text = message.content[0].text;
  assert.ok(text.includes('固定记录'));
  assert.ok(text.includes('普通记录甲'));
  assert.ok(text.includes('普通记录乙'));
  const iPin = text.indexOf('固定记录');
  const iA = text.indexOf('普通记录甲');
  const iB = text.indexOf('普通记录乙');
  assert.ok(iPin < iA && iPin < iB, '固定事实必须排在检索事实之前');
  assert.ok(note.includedIds.slice(0, 3).every((id) => typeof id === 'number'));
  assert.ok(note.includedIds.includes(pinned) && note.includedIds.includes(normalA) && note.includedIds.includes(normalB));
});

test('最近进展：固定进展优先，其次最新一条；最多 2 条（标准）', async () => {
  const { runtime, store, db } = makeRuntime();
  // 直接插入 episode 行（store 无 addEpisode 公开测试入口时用 db 构造可见行）。
  const insertEpisode = (content, data, { pinned = 0, updatedAt, review = 'auto' } = {}) => {
    const info = db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, created_at, updated_at) VALUES ('episode', 'global', ?, ?, '', '', 3, 'llm', ?, 0, 0, ?, ?, ?)`)
      .run(content, JSON.stringify(data ?? {}), review, pinned, updatedAt, updatedAt);
    return Number(info.lastInsertRowid);
  };
  insertEpisode('较早的进展：搭好了脚手架。', { summary: '较早的进展：搭好了脚手架。' }, { updatedAt: '2026-12-01T00:00:00.000Z' });
  insertEpisode('最新进展：正在实现运行时注入。', { summary: '最新进展：正在实现运行时注入。', open_loops: ['写测试'] }, { updatedAt: '2026-12-24T00:00:00.000Z' });
  insertEpisode('固定进展：里程碑 M2 目标不变。', { summary: '固定进展：里程碑 M2 目标不变。' }, { pinned: 1, updatedAt: '2026-11-01T00:00:00.000Z' });
  insertEpisode('待确认进展：不应出现。', { summary: '待确认进展：不应出现。' }, { review: 'pending', updatedAt: '2026-12-24T12:00:00.000Z' });

  const { message, note } = await runtime.compose(payloadFor(['继续吧']), ['继续吧']);
  const text = message.content[0].text;
  assert.ok(text.includes(MESSAGES.zh.headers.episode));
  assert.ok(text.includes('固定进展：里程碑 M2 目标不变'));
  assert.ok(text.includes('最新进展：正在实现运行时注入'));
  assert.ok(text.includes('写测试'), 'episode 的 data.open_loops 应被渲染（保住未完成）');
  assert.ok(!text.includes('待确认进展'));
  assert.ok(!text.includes('较早的进展'));
  assert.equal(note.sections.find((s) => s.type === 'episode').included, 2);
});

test('画像：scope 优先本工作区、回退 global；修改画像后下一次装配立即变化', async () => {
  const wsA = resolve(process.cwd(), 'ws-runtime-a');
  const wsB = resolve(process.cwd(), 'ws-runtime-b');
  const { runtime, store } = makeRuntime();
  addProfile(store, '用户是资深后端工程师，偏好简洁回答。', { keys: 'user' });
  addProfile(store, '助手人设：冷静、直接。', { keys: 'persona' });

  const before = await runtime.compose(payloadFor(['介绍一下我的偏好']), ['介绍一下我的偏好']);
  let text = before.message.content[0].text;
  assert.ok(text.includes(MESSAGES.zh.headers.profile));
  assert.ok(text.includes('资深后端工程师'));
  assert.ok(text.includes('冷静、直接'));

  // 修改画像（ui 权限走 store 乐观锁）→ 下一次 compose 立即看到新内容。
  const row = store.db.prepare("SELECT * FROM memories WHERE kind = 'profile' AND keys = 'user' AND scope = 'global'").get();
  const upd = store.updateMemory(row.id, { content: '用户是独立游戏开发者，偏好详细示例。' }, row.version, 'ui');
  assert.equal(upd.ok, true, JSON.stringify(upd));
  const after = await runtime.compose(payloadFor(['介绍一下我的偏好']), ['介绍一下我的偏好']);
  text = after.message.content[0].text;
  assert.ok(text.includes('独立游戏开发者'));
  assert.ok(text.includes('详细示例'));
  assert.ok(!text.includes('资深后端工程师'));

  // 项目 scope 画像：只在该工作区可见（覆盖 global 的 user 画像）；别的 cwd 不可见。
  addProfile(store, '本工作区是 Rust 嵌入式项目。', { keys: 'user', scope: wsA });
  const inA = await runtime.compose(payloadFor(['这个项目是什么'], { cwd: wsA }), ['这个项目是什么']);
  assert.ok(inA.message.content[0].text.includes('Rust 嵌入式项目'));
  assert.equal(inA.scope, normalizeScope(wsA));
  assert.ok(!inA.message.content[0].text.includes('独立游戏开发者'));
  const inB = await runtime.compose(payloadFor(['这个项目是什么'], { cwd: wsB }), ['这个项目是什么']);
  assert.ok(!inB.message.content[0].text.includes('Rust 嵌入式项目'));
  assert.ok(inB.message.content[0].text.includes('独立游戏开发者'));
  assert.equal(inB.scope, normalizeScope(wsB));
});

// ───────────────────────── 5. 预算：标准 / 压缩 / 最小 ─────────────────────────

function seedLargeCorpus(store) {
  addProfile(store, '用户画像：' + '长期从事分布式系统与数据库内核研发，关注可观测性、可靠性与性能。'.repeat(14));
  addProfile(store, '助手人设：' + '回答直接、结构化、给出可执行步骤与验证办法。'.repeat(14), { keys: 'persona' });
  addProfile(store, '工作区补充画像：' + '所有改动必须带测试并跑全量套件。'.repeat(14), { keys: 'user', scope: resolve(process.cwd(), 'ws-runtime-a') });
  const db = store.db;
  db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, created_at, updated_at) VALUES ('episode', 'global', ?, ?, '', '', 3, 'llm', 'auto', 0, 0, 0, ?, ?)`)
    .run('最近进展：' + '正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(12), JSON.stringify({ summary: '最近进展：' + '正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(12), open_loops: ['补 live 验证', '写契约文档', '复盘耗时'] }), NOW.toISOString(), NOW.toISOString());
  addLore(store, '世界书：' + '咖啡因会触发心悸，因此小明只喝低因咖啡。'.repeat(12), '咖啡');
  for (let i = 0; i < 10; i += 1) addFact(store, `咖啡备忘 ${i}：` + `关于咖啡与部署窗口的记录条目 ${i}。`.repeat(8));
}

test('预算：标准档默认 1500、压缩档 500，实际注入 token 均不超过 budget×safetyFactor', async () => {
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const std = makeRuntime();
  seedLargeCorpus(std.store);
  const stdRes = await std.runtime.compose(payloadFor(texts), texts);
  assert.equal(stdRes.note.mode, 'standard');
  assert.equal(stdRes.note.budgetTokens, 1500);
  assert.equal(stdRes.note.budgetApplied, Math.floor(1500 * 0.85));
  assert.ok(stdRes.note.usedTokens <= stdRes.note.budgetApplied, `${stdRes.note.usedTokens} > ${stdRes.note.budgetApplied}`);
  assert.equal(estimateTokens(stdRes.message.content[0].text), stdRes.note.usedTokens);

  const cmp = makeRuntime({ mode: 'compact' });
  seedLargeCorpus(cmp.store);
  const cmpRes = await cmp.runtime.compose(payloadFor(texts), texts);
  assert.equal(cmpRes.note.mode, 'compact');
  assert.equal(cmpRes.note.budgetTokens, 500);
  assert.equal(cmpRes.note.budgetApplied, Math.floor(500 * 0.85));
  assert.ok(cmpRes.note.usedTokens <= 425, `${cmpRes.note.usedTokens} > 425`);
  assert.ok(cmpRes.note.usedTokens <= cmpRes.note.budgetApplied);
  assert.ok(cmpRes.note.usedTokens > 0);
  const includedOf = (note, type) => note.sections.find((s) => s.type === type)?.included ?? 0;
  assert.ok(includedOf(cmpRes.note, 'fact') <= 3);
  assert.ok(includedOf(cmpRes.note, 'episode') <= 1);
  assert.ok(includedOf(cmpRes.note, 'lore') <= 2);
  assert.ok(includedOf(stdRes.note, 'fact') <= 8);
  assert.ok(includedOf(stdRes.note, 'episode') <= 2);
  assert.ok(includedOf(stdRes.note, 'lore') <= 4);
  assert.ok(stdRes.note.usedTokens >= cmpRes.note.usedTokens, '标准档应至少不比压缩档少');
});

test('预算：自定义 standard/compact 预算与 safetyFactor 生效，仍不超', async () => {
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const config = { inject: { budgetTokens: 900, compactBudgetTokens: 300, safetyFactor: 0.5 } };
  const std = makeRuntime({ rawConfig: config });
  seedLargeCorpus(std.store);
  const stdRes = await std.runtime.compose(payloadFor(texts), texts);
  assert.equal(stdRes.note.budgetTokens, 900);
  assert.equal(stdRes.note.budgetApplied, 450);
  assert.ok(stdRes.note.usedTokens <= 450);

  const cmp = makeRuntime({ rawConfig: config, mode: 'compact' });
  seedLargeCorpus(cmp.store);
  const cmpRes = await cmp.runtime.compose(payloadFor(texts), texts);
  assert.equal(cmpRes.note.mode, 'compact');
  assert.equal(cmpRes.note.budgetTokens, 300);
  assert.equal(cmpRes.note.budgetApplied, 150);
  assert.ok(cmpRes.note.usedTokens <= 150);
});

test('预算极小：只放得下声明时仍有注入消息；预算为 0 时不追加消息', async () => {
  const preTokens = estimateTokens(MESSAGES.zh.pre);
  // 预算恰好等于声明 token（safetyFactor=1，compact 档）→ 只放声明，不超预算。
  const tight = makeRuntime({ rawConfig: { inject: { compactBudgetTokens: preTokens, safetyFactor: 1 } }, mode: 'compact' });
  const res = await tight.runtime.compose(payloadFor(['你好']), ['你好']);
  assert.ok(res);
  assert.ok(res.note.budgetApplied === preTokens);
  assert.equal(res.note.text, MESSAGES.zh.pre);
  assert.ok(res.note.usedTokens <= res.note.budgetApplied);
  const decision = await tight.runtime.preStep(payloadFor(['你好']), nextEntering([userMessage('你好')]));
  assert.equal(decision.messages.length, 2);
  assert.equal(decision.messages[1].content[0].text, MESSAGES.zh.pre);

  // 预算小到连声明都不完整 → 仍不超预算；若彻底为 0 则不追加消息。
  const zero = makeRuntime({ rawConfig: { inject: { compactBudgetTokens: 1, safetyFactor: 1 } }, mode: 'compact' });
  assert.equal(await zero.runtime.compose(payloadFor(['你好']), ['你好']), null);
  const msgs = [userMessage('你好')];
  const same = await zero.runtime.preStep(payloadFor(['你好']), nextEntering(msgs));
  assert.equal(same.messages.length, 1);
  assert.equal(same.messages[0], msgs[0]);
});

// ───────────────────────── 6. 配置 / 降级 / 异常回退 ─────────────────────────

test('配置非法：插件不崩，回退默认配置并记日志；部分配置走默认合并', async () => {
  const logs = [];
  const config = loadConfig({});
  const db = openDatabase({ path: ':memory:' });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  const runtime = createMemoryRuntime({
    rawConfig: { inject: { budgetTokens: 'not-a-number' }, unknownKey: true },
    store, now: clock,
    log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} },
  });
  assert.ok(runtime.configError instanceof Error);
  assert.ok(logs.some((m) => m.includes('配置无效')));
  assert.equal(runtime.config.inject.budgetTokens, 1500);
  assert.equal(runtime.config.inject.compactBudgetTokens, 500);
  const res = await runtime.compose(payloadFor(['你好']), ['你好']);
  assert.ok(res);

  // 只覆盖部分配置：其余走默认。
  const partial = makeRuntime({ rawConfig: { inject: { budgetTokens: 800 } } });
  assert.equal(partial.runtime.config.inject.budgetTokens, 800);
  assert.equal(partial.runtime.config.inject.compactBudgetTokens, 500);
  assert.equal(partial.runtime.config.inject.safetyFactor, 0.85);
  const res2 = await partial.runtime.compose(payloadFor(['你好']), ['你好']);
  assert.equal(res2.note.budgetApplied, Math.floor(800 * 0.85));
});

test('降级：store 查询全部抛错时仍回退为声明+结尾便签并记日志；compose 抛错时不破坏本轮消息', async () => {
  const s = makeStore();
  addProfile(s.store, '用户是资深后端工程师');
  // 让 store 各查询方法都抛错（只读查询失败，不破坏 store 数据）。
  const broken = Object.create(s.store);
  broken.getProfiles = () => { throw new Error('profiles down'); };
  broken.getLatestEpisode = () => { throw new Error('episode down'); };
  broken.matchLore = () => { throw new Error('lore down'); };
  broken.searchMemories = () => { throw new Error('search down'); };
  const logs = [];
  const runtime = createMemoryRuntime({ store: broken, now: clock, log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} } });
  const msgs = [userMessage('你好')];
  const decision = await runtime.preStep(payloadFor(['你好']), nextEntering(msgs));
  assert.equal(decision.messages.length, 2);
  assert.equal(decision.messages[0], msgs[0]);
  assert.equal(decision.messages[1].content[0].text, `${MESSAGES.zh.pre}\n${MESSAGES.zh.end}`);
  assert.ok(logs.some((m) => m.includes('profiles down')));
  assert.ok(logs.some((m) => m.includes('search down')));

  // compose 内部整体抛错 → preStep 捕获并原样返回 decision。
  const runtime2 = createMemoryRuntime({ store: s.store, now: clock, log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} } });
  runtime2.compose = async () => { throw new Error('compose exploded'); };
  const msgs2 = [userMessage('你好')];
  const decision2 = await runtime2.preStep(payloadFor(['你好']), nextEntering(msgs2));
  assert.equal(decision2.messages.length, 1);
  assert.equal(decision2.messages[0], msgs2[0]);
  assert.ok(logs.some((m) => m.includes('compose exploded')));
});

test('降级：打开数据库失败（openStore 抛错）时 preStep 原样透传且只记一次日志', async () => {
  const logs = [];
  let attempts = 0;
  const runtime = createMemoryRuntime({
    openStore: () => { attempts += 1; throw new Error('EACCES denied'); },
    now: clock,
    log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} },
  });
  const msgs = [userMessage('你好')];
  const d1 = await runtime.preStep(payloadFor(['你好']), nextEntering(msgs));
  const d2 = await runtime.preStep(payloadFor(['你好']), nextEntering(msgs));
  assert.equal(d1.messages.length, 1);
  assert.equal(d2.messages.length, 1);
  assert.equal(d1.messages[0], msgs[0]);
  assert.equal(attempts, 2, '每次进入 pre-step 会重试打开数据库');
  assert.equal(logs.filter((m) => m.includes('EACCES denied')).length, 1, '相同失败原因只记一次日志');
  assert.ok(logs.some((m) => m.includes('打开记忆库失败')));
});

test('recordAccess 失败不影响本轮注入', async () => {
  const s = makeStore();
  addProfile(s.store, '用户是资深后端工程师');
  const broken = Object.create(s.store);
  broken.recordAccess = () => { throw new Error('access log down'); };
  const logs = [];
  const runtime = createMemoryRuntime({ store: broken, now: clock, log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} } });
  const res = await runtime.compose(payloadFor(['你好']), ['你好']);
  assert.ok(res.message.content[0].text.includes('资深后端工程师'));
  assert.ok(logs.some((m) => m.includes('access log down')));
});

// ───────────────────────── 7. 生命周期：懒打开 / 文件库 / 卸载清理 ─────────────────────────

test('文件库：懒打开、自动创建父目录、跨实例持久化、清理时关闭', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-runtime-'));
  try {
    const dbPath = join(dir, 'nested', 'state', 'soul.db');
    const rawConfig = { dbPath };
    const { ctx, state } = fakeCtx();
    const logs = [];
    const applied = applyRuntime(ctx, rawConfig, { now: clock, log: { warn: (m) => logs.push(m), debug() {}, info() {}, error() {} } });
    assert.equal(applied.runtime === null, false);
    assert.equal(existsSync(dbPath), false, '数据库必须懒打开：apply 时不创建文件');
    assert.equal(state.handlers['agent/pre-step'].length, 1);
    assert.equal(state.handlers['agent/pre-step'][0].options?.prepend, true);

    // 第一次真正注入时才打开。
    const d1 = await applied.runtime.preStep(payloadFor(['你好']), nextEntering([userMessage('你好')]));
    assert.equal(d1.messages.length, 2);
    assert.equal(existsSync(dbPath), true, '首次注入后应创建数据库文件');
    const store = applied.runtime.getStore();
    const added = store.addMemory({ kind: 'fact', content: 'file-backed memory uses the sqlite archive' }, 'ui');
    assert.equal(added.ok, true);

    // 卸载：effect 的清理函数释放 section disposer 并关闭 DB。
    const effect = state.effects[0];
    assert.equal(typeof effect.fn, 'function');
    const cleanup = effect.fn();
    assert.equal(typeof cleanup, 'function');
    cleanup();
    assert.equal(state.disposedSections, 1);
    assert.equal(applied.runtime.getStore(), null);
    assert.throws(() => store.db.prepare('SELECT 1'), /closed|not open|prepared/i);

    // 新实例（模拟插件 reload）能读到旧数据，且不会重复注册 section。
    const second = fakeCtx();
    const applied2 = applyRuntime(second.ctx, rawConfig, { now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
    const res = await applied2.runtime.compose(payloadFor(['sqlite archive']), ['sqlite archive']);
    assert.ok(res.message.content[0].text.includes('file-backed memory uses the sqlite archive'));
    applied2.dispose();
    assert.equal(second.state.effects.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRuntime：apply 不读写数据库、不抛错；重复 dispose 幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-runtime-'));
  try {
    const dbPath = join(dir, 'lazy.db');
    const { ctx } = fakeCtx();
    const applied = applyRuntime(ctx, { dbPath }, { now: clock, log: { warn() {}, debug() {}, info() {}, error() {} } });
    assert.equal(existsSync(dbPath), false);
    applied.dispose();
    applied.dispose();
    assert.equal(existsSync(dbPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 8. 共存档位检测 / locale ─────────────────────────

test('共存检测：coexist.mode on/off/auto 决定 compact/standard；检测到 billion-context 用压缩档', async () => {
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const on = makeRuntime({ rawConfig: { coexist: { mode: 'on' } } });
  assert.equal(await on.runtime.resolveMode(), 'compact');
  const off = makeRuntime({ rawConfig: { coexist: { mode: 'off' } } });
  assert.equal(await off.runtime.resolveMode(), 'standard');

  const s = makeStore();
  const seen = [];
  const pm = { listPlugins: () => [{ entryId: 'include:bili-native', moduleName: 'billion-context' }, { entryId: 'include:dsh-memory', moduleName: '@restregular/dsh-memory' }] };
  const runtime = createMemoryRuntime({ store: s.store, now: clock, ctx: { get: (name) => (name === 'pluginManager' ? pm : undefined) }, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(await runtime.resolveMode(), 'compact');
  const res = await runtime.compose(payloadFor(texts), texts);
  assert.equal(res.note.mode, 'compact');
  assert.equal(res.note.budgetTokens, 500);

  const pmNone = { listPlugins: () => [{ entryId: 'include:dsh-memory', moduleName: '@restregular/dsh-memory' }] };
  const rt2 = createMemoryRuntime({ store: s.store, now: clock, ctx: { get: (name) => (name === 'pluginManager' ? pmNone : undefined) }, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(await rt2.resolveMode(), 'standard');

  // 自定义长上下文插件 id / 抛错的 pluginManager 都不崩。
  const custom = makeRuntime({ rawConfig: { coexist: { mode: 'auto', longContextPluginIds: ['my-longctx'] } } });
  custom.runtime.config.coexist.longContextPluginIds = ['my-longctx'];
  assert.equal(await custom.runtime.resolveMode(), 'standard');
  const thrower = createMemoryRuntime({ store: s.store, now: clock, ctx: { get: () => ({ listPlugins: () => { throw new Error('pm down'); } }) }, log: { warn() {}, debug() {}, info() {}, error() {} } });
  assert.equal(await thrower.resolveMode(), 'standard');
});

test('M6 注入日志：每次注入以 info 记录 token 估算/预算/档位/scope/安全系数/生效上限；三档便签不超预算', async () => {
  const s = makeStore();
  assert.equal(s.store.addMemory({ kind: 'profile', keys: 'user', content: '用户是资深后端工程师，偏好简洁回答与可执行步骤。'.repeat(6) }, 'ui').ok, true);
  assert.equal(s.store.addMemory({ kind: 'fact', content: '咖啡备忘：只喝低因咖啡，咖啡因会心悸。'.repeat(4) }, 'ui').ok, true);
  const pm = { listPlugins: () => [{ entryId: 'include:bili-native', moduleName: 'billion-context' }] };
  const cases = [
    { rawConfig: { coexist: { mode: 'on' } }, ctx: undefined, expectMode: 'compact', budget: 500 },
    { rawConfig: { coexist: { mode: 'off' } }, ctx: undefined, expectMode: 'standard', budget: 1500 },
    { rawConfig: { coexist: { mode: 'auto' } }, ctx: { get: (name) => (name === 'pluginManager' ? pm : undefined) }, expectMode: 'compact', budget: 500 },
    { rawConfig: { coexist: { mode: 'auto' } }, ctx: undefined, expectMode: 'standard', budget: 1500 },
  ];
  const texts = ['帮我看看咖啡备忘'];
  for (const c of cases) {
    const entries = [];
    const log = {
      debug: (m) => entries.push({ level: 'debug', m }),
      info: (m) => entries.push({ level: 'info', m }),
      warn: (m) => entries.push({ level: 'warn', m }),
      error: (m) => entries.push({ level: 'error', m }),
    };
    const runtime = createMemoryRuntime({ rawConfig: c.rawConfig, store: s.store, now: clock, ctx: c.ctx, log });
    const res = await runtime.compose(payloadFor(texts), texts);
    assert.ok(res && res.message);
    assert.equal(res.note.mode, c.expectMode);
    assert.ok(res.note.usedTokens > 0);
    assert.ok(res.note.usedTokens <= c.budget, '便签估算 token 不超预算上限');
    assert.ok(estimateTokens(res.message.content[0].text) <= c.budget, '实际注入文本估算 token 不超预算上限');
    const info = entries.filter((e) => e.level === 'info' && e.m.includes('inject note ')).map((e) => e.m.replace(/^\[dsh-soul\] /, ''));
    assert.equal(info.length, 1, '每次注入恰好一条 info 日志');
    const m = /^inject note tokens~=(\d+)\/(\d+) mode=(\w+) scope=(\w+) safety=([\d.]+) cap=(\d+)$/.exec(info[0]);
    assert.ok(m, `日志格式应匹配：${info[0]}`);
    assert.equal(Number(m[1]), res.note.usedTokens);
    assert.equal(Number(m[2]), c.budget);
    assert.equal(m[3], c.expectMode);
    assert.equal(m[4], 'global');
    assert.equal(Number(m[5]), 0.85);
    assert.equal(Number(m[6]), Math.floor(c.budget * 0.85));
    assert.ok(Number(m[1]) <= Number(m[2]));
    runtime.dispose();
  }
});

test('locale：en 使用英文引导/声明；默认 zh', async () => {
  const en = makeRuntime({ locale: 'en-US' });
  assert.equal(en.runtime.sectionText(), GUIDE_EN);
  assert.equal(en.runtime.retirementText(), 'The dsh-soul memory guide has been withdrawn: later turns no longer carry dsh-soul memory notes.');
  const res = await en.runtime.compose(payloadFor(['hello']), ['hello']);
  assert.ok(res.message.content[0].text.startsWith(MESSAGES.en.pre));
  assert.ok(res.message.content[0].text.endsWith(MESSAGES.en.end));
  const zh = makeRuntime();
  assert.equal(zh.runtime.sectionText(), GUIDE_ZH);
});

test('静态 section 文本在多个 runtime 实例间逐字节一致（缓存稳定）', () => {
  const a = makeRuntime();
  const b = makeRuntime({ rawConfig: { inject: { budgetTokens: 800 } } });
  assert.equal(a.runtime.sectionText(), b.runtime.sectionText());
  assert.equal(a.runtime.sectionText(), GUIDE_ZH);
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(a.runtime.sectionText()), '静态引导不得包含日期/时间戳');
});

// dsh-soul M6 共存检测测试：node --test test/billion.test.js
// 覆盖：lib/billion.js 纯函数/检测器（插件 id、moduleName、自定义 id、工具名、ctx 途径、TTL/invalidate、开关优先、hint）
// 与 lib/runtime.js 集成（on→compact≤500、off→standard≤1500、auto 检测/未检测、注入日志、ctx 抛错、agent/created 重检）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { loadConfig } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { estimateTokens } from '../lib/normalize.js';
import { createMemoryRuntime, applyRuntime } from '../lib/runtime.js';
import {
  createBillionDetector, normalizeCoexistConfig, matchPlugin, matchToolNames, decideEffective,
  HINT_MANUAL_ENABLE,
} from '../lib/billion.js';

const NOW = new Date('2026-12-25T00:00:00.000Z');
const clock = () => new Date(NOW.getTime());
const BILI_PLUGINS = [
  { entryId: 'include:bili-native', moduleName: 'billion-context' },
  { entryId: 'include:bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate' },
];
const BILI_TOOLS = [
  { name: 'compress' }, { name: 'decompress' }, { name: 'search_context' },
  { name: 'acp_status' }, { name: 'acp_cache' }, { name: 'acp_read_original_image' },
];
const DSH_MEMORY = { entryId: 'include:dsh-memory', moduleName: '@restregular/dsh-memory' };

function makeStore(rawConfig = {}) {
  const config = loadConfig(rawConfig);
  const db = openDatabase({ path: ':memory:' });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  return { db, store, config };
}

function makeLogger() {
  const entries = [];
  const push = (level) => (m) => entries.push({ level, m });
  return { entries, log: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') } };
}

function seedStore(store) {
  const add = (input) => {
    const r = store.addMemory(input, 'ui');
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.id;
  };
  add({ kind: 'profile', keys: 'user', content: '用户是资深后端工程师，关注可观测性、可靠性与性能，偏好简洁回答与可执行步骤。'.repeat(3) });
  add({ kind: 'profile', keys: 'persona', content: '助手人设：冷静、直接，先给结论再给依据。'.repeat(3) });
  store.db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, created_at, updated_at) VALUES ('episode', 'global', ?, ?, '', '', 3, 'llm', 'auto', 0, 0, 0, ?, ?)`).run(
    '最近进展：正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(4),
    JSON.stringify({ summary: '最近进展：正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(4), open_loops: ['补 live 验证', '写契约文档'] }),
    NOW.toISOString(), NOW.toISOString(),
  );
  add({ kind: 'lore', keys: '咖啡,咖啡因', content: '小明只喝低因咖啡，因为咖啡因会让他心悸。'.repeat(3) });
  add({ kind: 'lore', keys: '发布,部署', content: '发布窗口固定在每周五晚间，回滚脚本必须提前演练。'.repeat(3) });
  for (let i = 0; i < 10; i += 1) {
    add({ kind: 'fact', content: `fact-${i}：咖啡备忘与部署窗口记录条目 ${i}，主题关键词 coffee deploy window，包含决策与约束说明。`.repeat(2) });
  }
}

let seq = 0;
function userMessage(text) {
  return { id: `m6-msg-${++seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function payloadFor(texts, { cwd, agent } = {}) {
  return { agent: agent ?? { session: { header: { cwd } } }, messages: texts.map((t) => userMessage(t)), turn: 1, step: 1 };
}

// ───────────────────────── 1. 纯函数 ─────────────────────────

test('纯函数：normalizeCoexistConfig 接受完整配置或 coexist 子对象；非法值回退', () => {
  const full = normalizeCoexistConfig(loadConfig({ coexist: { mode: 'on', longContextPluginIds: [' a ', '', 'a', 'b'], longContextToolNames: ['t1', ' '] } }));
  assert.deepEqual(full, { mode: 'on', longContextPluginIds: ['a', 'b'], longContextToolNames: ['t1'] });
  const sub = normalizeCoexistConfig({ mode: 'off', longContextPluginIds: 'nope', longContextToolNames: null });
  assert.deepEqual(sub, { mode: 'off', longContextPluginIds: [], longContextToolNames: [] });
  assert.equal(normalizeCoexistConfig({ mode: 'weird' }).mode, 'auto');
  assert.equal(normalizeCoexistConfig(undefined).mode, 'auto');
  assert.equal(normalizeCoexistConfig(null).mode, 'auto');
});

test('纯函数：decideEffective 开关优先；matchPlugin / matchToolNames 规则', () => {
  assert.equal(decideEffective('on', false), 'compact');
  assert.equal(decideEffective('off', true), 'standard');
  assert.equal(decideEffective('auto', true), 'compact');
  assert.equal(decideEffective('auto', false), 'standard');
  assert.equal(decideEffective('bogus', true), 'compact');

  assert.equal(matchPlugin({ entryId: 'include:bili-native', moduleName: 'billion-context' }), true);
  assert.equal(matchPlugin({ entryId: 'include:bili-compaction-gate', moduleName: 'anything' }), true);
  assert.equal(matchPlugin({ entryId: 'include:x', moduleName: 'billion-context' }), true);
  assert.equal(matchPlugin({ entryId: 'include:x', moduleName: 'billion-context/dsh-compaction-gate' }), true);
  assert.equal(matchPlugin(DSH_MEMORY), false);
  assert.equal(matchPlugin(null), false);
  assert.equal(matchPlugin({ entryId: 'include:my-longctx-helper', moduleName: 'x' }, ['my-longctx']), true);
  assert.equal(matchPlugin({ entryId: 'include:z', moduleName: 'my-longctx' }, ['my-longctx']), true);
  assert.equal(matchPlugin({ entryId: 'include:z', moduleName: 'other' }, ['my-longctx']), false);

  assert.equal(matchToolNames(['acp_status', 'compress']), true);
  assert.equal(matchToolNames(['acp_cache', 'search_context']), true);
  assert.equal(matchToolNames(['compress', 'decompress', 'search_context']), false, '只有通用名不单独触发');
  assert.equal(matchToolNames(['acp_status']), false, '只有特征名、缺通用名不触发');
  assert.equal(matchToolNames(['my_tool'], ['my_tool']), true);
  assert.equal(matchToolNames(['my_tool_extra'], ['my_tool']), false);
  assert.equal(matchToolNames([], ['my_tool']), false);
  assert.equal(matchToolNames(undefined), false);
});

// ───────────────────────── 2. 检测器：插件层 / 工具层 / describe ─────────────────────────

test('detector：插件 id、moduleName、自定义 id 都能在 auto 下检出；未检测到时 hint 提示', async () => {
  const byId = createBillionDetector({ config: {}, deps: { pluginManager: [{ entryId: 'include:bili-native', moduleName: 'x' }] } });
  assert.equal(byId.describe().detected, false, 'detect 前 describe 读缓存为未检测到');
  assert.equal(byId.describe().hint, HINT_MANUAL_ENABLE);
  assert.equal(await byId.detect(), true);
  const d1 = byId.describe();
  assert.deepEqual(Object.keys(d1).sort(), ['detected', 'effective', 'hint', 'mode', 'sources']);
  assert.equal(d1.mode, 'auto');
  assert.equal(d1.detected, true);
  assert.equal(d1.effective, 'compact');
  assert.equal(d1.hint, null);
  assert.deepEqual(d1.sources.plugin, ['include:bili-native']);
  assert.deepEqual(d1.sources.tool, []);

  const byModule = createBillionDetector({ config: {}, deps: { pluginManager: { listPlugins: async () => [{ entryId: 'include:x', moduleName: 'billion-context/dsh-compaction-gate' }] } } });
  assert.equal(await byModule.detect(), true);
  assert.deepEqual(byModule.describe().sources.plugin, ['include:x']);

  const byGate = createBillionDetector({ config: {}, deps: { pluginManager: [{ entryId: 'include:bili-compaction-gate', moduleName: 'x' }] } });
  assert.equal(await byGate.detect(), true);

  const none = createBillionDetector({ config: {}, deps: { pluginManager: [DSH_MEMORY] } });
  assert.equal(await none.detect(), false);
  assert.deepEqual(none.describe(), { mode: 'auto', detected: false, effective: 'standard', sources: { plugin: [], tool: [] }, hint: HINT_MANUAL_ENABLE });

  const custom = createBillionDetector({ config: { coexist: { longContextPluginIds: ['my-longctx'] } }, deps: { pluginManager: [{ entryId: 'include:my-longctx-helper', moduleName: 'x' }] } });
  assert.equal(await custom.detect(), true);
  assert.deepEqual(custom.describe().sources.plugin, ['include:my-longctx-helper']);

  const customMod = createBillionDetector({ config: { coexist: { longContextPluginIds: ['my-mod'] } }, deps: { pluginManager: [{ entryId: '', moduleName: 'my-mod' }] } });
  assert.equal(await customMod.detect(), true);
});

test('detector：工具名层（内置特征组合 + 自定义工具名）；只有通用名/只有特征名不误报', async () => {
  const full = createBillionDetector({ config: {}, deps: { pluginManager: [], tools: { getAll: () => [...BILI_TOOLS, { name: 'soul_memory_add' }] } } });
  assert.equal(await full.detect(), true);
  const d = full.describe();
  assert.equal(d.effective, 'compact');
  assert.equal(d.sources.plugin.length, 0);
  assert.ok(d.sources.tool.includes('acp_status'));
  assert.ok(d.sources.tool.includes('compress'));
  assert.ok(!d.sources.tool.includes('soul_memory_add'));

  const genericOnly = createBillionDetector({ config: {}, deps: { pluginManager: [], tools: [{ name: 'compress' }, { name: 'decompress' }, { name: 'search_context' }] } });
  assert.equal(await genericOnly.detect(), false);
  assert.equal(genericOnly.describe().effective, 'standard');
  assert.equal(genericOnly.describe().hint, HINT_MANUAL_ENABLE);

  const anchorOnly = createBillionDetector({ config: {}, deps: { pluginManager: [], tools: [{ name: 'acp_status' }] } });
  assert.equal(await anchorOnly.detect(), false);

  const custom = createBillionDetector({ config: { coexist: { longContextToolNames: ['my_ctx_tool'] } }, deps: { pluginManager: [], tools: [{ name: 'my_ctx_tool' }] } });
  assert.equal(await custom.detect(), true);
  assert.deepEqual(custom.describe().sources.tool, ['my_ctx_tool']);
});

test('detector：ctx 途径 —— pluginManager.listPlugins() Promise、tools.getAll(agent) 传 agent', async () => {
  const seenAgents = [];
  const agent = { id: 'agent-1' };
  const ctx = {
    get(name) {
      if (name === 'pluginManager') return { listPlugins: async () => [...BILI_PLUGINS, DSH_MEMORY] };
      if (name === 'tools') return { getAll(a) { seenAgents.push(a); return [...BILI_TOOLS]; } };
      return undefined;
    },
  };
  const detector = createBillionDetector({ config: {}, ctx });
  assert.equal(await detector.detect({ agent }), true);
  assert.deepEqual(seenAgents, [agent]);
  const d = detector.describe();
  assert.deepEqual(d.sources.plugin, ['include:bili-native', 'include:bili-compaction-gate']);
  assert.ok(d.sources.tool.includes('acp_status'));

  // 属性回退：ctx.get 抛错时读 ctx.pluginManager / ctx.tools（属性读取本身也可能抛）。
  const ctx2 = {
    get() { throw new Error('not injected'); },
    pluginManager: { listPlugins: () => [{ entryId: 'include:bili-native', moduleName: 'billion-context' }] },
  };
  const d2 = createBillionDetector({ config: {}, ctx: ctx2 });
  assert.equal(await d2.detect(), true);
});

test('detector：检测失败不抛，降级为未检测到并记 debug 日志', async () => {
  const { entries, log } = makeLogger();
  const throwingCtx = {
    get(name) {
      if (name === 'pluginManager') return { listPlugins() { throw new Error('pm sync throw'); } };
      if (name === 'tools') return { getAll() { throw new Error('tools sync throw'); } };
      return undefined;
    },
  };
  const d1 = createBillionDetector({ config: {}, ctx: throwingCtx, log });
  assert.equal(await d1.detect(), false);
  assert.equal(d1.describe().effective, 'standard');
  assert.equal(d1.describe().hint, HINT_MANUAL_ENABLE);
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('插件检测失败')));
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('工具检测失败')));
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('pm sync throw')));
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('tools sync throw')));

  // ctx.get 本身抛错、属性 getter 也抛：按「该层不可用」跳过，不抛也不崩。
  const { entries: e2, log: log2 } = makeLogger();
  const brokenCtx = { get() { throw new Error('ctx down'); }, get tools() { throw new Error('tools getter down'); } };
  const d1b = createBillionDetector({ config: {}, ctx: brokenCtx, log: log2 });
  assert.equal(await d1b.detect(), false);
  assert.equal(d1b.describe().effective, 'standard');
  assert.equal(d1b.describe().hint, HINT_MANUAL_ENABLE);
  assert.equal(e2.length, 0, '层不可用（无日志来源）时静默跳过');
  void log2;

  const d2 = createBillionDetector({
    config: {},
    deps: {
      pluginManager: { listPlugins: async () => { throw new Error('pm down'); } },
      tools: { getAll: () => { throw new Error('ToolRegistryUnavailableError'); } },
    },
    log,
  });
  assert.equal(await d2.detect({ agent: {} }), false);
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('pm down')));
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('ToolRegistryUnavailableError')));

  // 日志器自身抛错也不影响检测。
  const badLog = { debug() { throw new Error('log broken'); } };
  const d3 = createBillionDetector({ config: {}, deps: { pluginManager: { listPlugins: () => { throw new Error('x'); } } }, log: badLog });
  assert.equal(await d3.detect(), false);
});

test('detector：开关优先于检测（on 强制紧凑 / off 强制标准），hint 只在 auto 未检测到时出现', async () => {
  const on = createBillionDetector({ config: { coexist: { mode: 'on' } }, deps: { pluginManager: [] } });
  assert.equal(on.describe().mode, 'on');
  assert.equal(on.describe().effective, 'compact');
  assert.equal(on.describe().hint, null);
  assert.equal(await on.detect(), false);
  assert.equal(on.describe().effective, 'compact');
  assert.equal(on.describe().hint, null);

  const off = createBillionDetector({ config: { coexist: { mode: 'off' } }, deps: { pluginManager: BILI_PLUGINS } });
  assert.equal(await off.detect(), true);
  assert.equal(off.describe().mode, 'off');
  assert.equal(off.describe().detected, true);
  assert.equal(off.describe().effective, 'standard');
  assert.equal(off.describe().hint, null);

  const auto = createBillionDetector({ config: { coexist: { mode: 'auto' } }, deps: { pluginManager: BILI_PLUGINS } });
  assert.equal(auto.describe().hint, HINT_MANUAL_ENABLE, 'auto 且尚未检测到 → 提示可手动开启');
  assert.equal(await auto.detect(), true);
  assert.equal(auto.describe().effective, 'compact');
  assert.equal(auto.describe().hint, null);
});

test('detector：TTL 缓存、invalidate 强制重检、coexist 配置热读取', async () => {
  let nowMs = 1000;
  let plugins = [];
  const config = { coexist: { mode: 'auto' } };
  const detector = createBillionDetector({ config, now: () => nowMs, ttlMs: 1000, deps: { pluginManager: { listPlugins: async () => plugins } } });
  assert.equal(await detector.ensureDetected(), false);
  plugins = BILI_PLUGINS;
  assert.equal(await detector.ensureDetected(), false, 'TTL 内命中缓存，不重取插件列表');
  nowMs += 999;
  assert.equal(await detector.ensureDetected(), false);
  nowMs += 1;
  assert.equal(await detector.ensureDetected(), true, 'TTL 到期后重检生效');
  assert.equal(detector.describe().effective, 'compact');

  detector.invalidate();
  assert.equal(detector.describe().detected, false);
  assert.equal(detector.describe().hint, HINT_MANUAL_ENABLE);
  plugins = [DSH_MEMORY];
  assert.equal(await detector.ensureDetected(), false);
  assert.equal(detector.describe().effective, 'standard');

  // 配置热读取：运行期把开关拨到 on，下一次 describe 立即生效。
  config.coexist.mode = 'on';
  assert.equal(detector.describe().mode, 'on');
  assert.equal(detector.describe().effective, 'compact');
  assert.equal(detector.describe().hint, null);
});

// ───────────────────────── 3. runtime 集成 ─────────────────────────

test('runtime：on→compact 且便签 ≤500；off→standard 且 ≤1500；auto 检测到→compact；auto 未检测到→standard+hint', async () => {
  const s = makeStore();
  seedStore(s.store);
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const pmWith = { listPlugins: () => BILI_PLUGINS };
  const pmNone = { listPlugins: () => [DSH_MEMORY] };
  const cases = [
    { name: 'on', rawConfig: { coexist: { mode: 'on' } }, ctx: undefined, expectMode: 'compact', budget: 500, detected: false, hint: null },
    { name: 'off', rawConfig: { coexist: { mode: 'off' } }, ctx: { get: (n) => (n === 'pluginManager' ? pmWith : undefined) }, expectMode: 'standard', budget: 1500, detected: true, hint: null },
    { name: 'auto+plugin', rawConfig: { coexist: { mode: 'auto' } }, ctx: { get: (n) => (n === 'pluginManager' ? pmWith : undefined) }, expectMode: 'compact', budget: 500, detected: true, hint: null },
    { name: 'auto+tool', rawConfig: { coexist: { mode: 'auto' } }, ctx: { get: (n) => (n === 'tools' ? { getAll: () => BILI_TOOLS } : undefined) }, expectMode: 'compact', budget: 500, detected: true, hint: null },
    { name: 'auto+none', rawConfig: { coexist: { mode: 'auto' } }, ctx: { get: (n) => (n === 'pluginManager' ? pmNone : undefined) }, expectMode: 'standard', budget: 1500, detected: false, hint: HINT_MANUAL_ENABLE },
  ];
  for (const c of cases) {
    const { entries, log } = makeLogger();
    const runtime = createMemoryRuntime({ rawConfig: c.rawConfig, store: s.store, now: clock, ctx: c.ctx, log });
    const res = await runtime.compose(payloadFor(texts), texts);
    assert.ok(res && res.message, `${c.name}: 应产生注入消息`);
    assert.equal(res.note.mode, c.expectMode, `${c.name}: note.mode`);
    assert.equal(res.note.budgetTokens, c.budget, `${c.name}: budgetTokens`);
    assert.ok(res.note.usedTokens > 0, `${c.name}: 应使用预算`);
    assert.ok(res.note.usedTokens <= c.budget, `${c.name}: 便签估算 token 不超预算上限`);
    assert.ok(res.note.usedTokens <= res.note.budgetApplied, `${c.name}: 便签估算 token 不超 budget×safetyFactor`);
    assert.ok(estimateTokens(res.message.content[0].text) <= c.budget, `${c.name}: 实际注入文本估算 token 不超预算上限`);
    assert.equal(estimateTokens(res.message.content[0].text), res.note.usedTokens);
    const described = runtime.describeCoexist();
    assert.equal(described.mode, c.rawConfig.coexist.mode);
    assert.equal(described.effective, c.expectMode, `${c.name}: describe.effective`);
    assert.equal(described.detected, c.detected, `${c.name}: describe.detected`);
    assert.equal(described.hint, c.hint, `${c.name}: describe.hint`);
    assert.equal(Array.isArray(described.sources.plugin) && Array.isArray(described.sources.tool), true);
    runtime.dispose();
  }
});

test('runtime：每次实际注入以 info 记录 token 估算/预算/档位/scope/安全系数/生效上限', async () => {
  const s = makeStore();
  seedStore(s.store);
  const texts = ['帮我看看咖啡备忘和最近进展'];
  for (const [rawConfig, expectedMode, expectedBudget] of [
    [{ coexist: { mode: 'on' } }, 'compact', 500],
    [{ coexist: { mode: 'off' } }, 'standard', 1500],
  ]) {
    const { entries, log } = makeLogger();
    const runtime = createMemoryRuntime({ rawConfig, store: s.store, now: clock, log });
    const res = await runtime.compose(payloadFor(texts), texts);
    const info = entries.filter((e) => e.level === 'info' && e.m.includes('inject note ')).map((e) => e.m.replace(/^\[dsh-soul\] /, ''));
    assert.equal(info.length, 1, '每次注入恰好一条 info 日志');
    const m = /^inject note tokens~=(\d+)\/(\d+) mode=(\w+) scope=(\w+) safety=([\d.]+) cap=(\d+)$/.exec(info[0]);
    assert.ok(m, `日志格式应匹配：${info[0].m}`);
    assert.equal(Number(m[1]), res.note.usedTokens);
    assert.equal(Number(m[2]), expectedBudget);
    assert.equal(m[3], expectedMode);
    assert.equal(m[4], 'global');
    assert.equal(Number(m[5]), 0.85);
    assert.equal(Number(m[6]), Math.floor(expectedBudget * 0.85));
    assert.ok(Number(m[1]) <= Number(m[2]), '日志中的估算 token 不超过预算上限');
    runtime.dispose();
  }
});

test('runtime：不注入时不记注入日志（inject.enabled=false 或 store 不可用）', async () => {
  const s = makeStore();
  seedStore(s.store);
  const { entries, log } = makeLogger();
  const disabled = createMemoryRuntime({ rawConfig: { inject: { enabled: false } }, store: s.store, now: clock, log });
  assert.equal(await disabled.compose(payloadFor(['咖啡']), ['咖啡']), null);
  assert.equal(entries.filter((e) => e.m.includes('inject note ')).length, 0);
  disabled.dispose();
  const failing = createMemoryRuntime({ store: { getProfiles() { throw new Error('store down'); } }, now: clock, log });
  const res = await failing.compose(payloadFor(['咖啡']), ['咖啡']);
  assert.ok(res && res.message, 'store 查询失败仍回退为声明便签');
  assert.equal(entries.filter((e) => e.level === 'info' && e.m.includes('inject note ')).length, 1, '实际注入了便签就应记一条');
  failing.dispose();
});

test('runtime：ctx 抛错 / pluginManager 拒绝 / tools.getAll 抛错都不崩，降级为 standard 且 hint 提示', async () => {
  const s = makeStore();
  seedStore(s.store);
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const { entries, log } = makeLogger();
  const ctx = {
    get(name) {
      if (name === 'pluginManager') return { listPlugins: async () => { throw new Error('pm down'); } };
      if (name === 'tools') return { getAll: () => { throw new Error('ToolRegistryUnavailableError'); } };
      throw new Error('ctx.get down');
    },
  };
  const runtime = createMemoryRuntime({ rawConfig: { coexist: { mode: 'auto' } }, store: s.store, now: clock, ctx, log });
  const res = await runtime.compose(payloadFor(texts), texts);
  assert.equal(res.note.mode, 'standard');
  assert.equal(res.note.budgetTokens, 1500);
  const described = runtime.describeCoexist();
  assert.equal(described.detected, false);
  assert.equal(described.effective, 'standard');
  assert.equal(described.hint, HINT_MANUAL_ENABLE);
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('pm down')));
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('ToolRegistryUnavailableError')));

  // opts.mode 强制优先于 coexist 开关与检测（测试兼容）。
  const forced = createMemoryRuntime({ rawConfig: { coexist: { mode: 'on' } }, store: s.store, now: clock, ctx: { get: () => ({ listPlugins: () => BILI_PLUGINS }) }, mode: 'standard', log });
  assert.equal(await forced.resolveMode(), 'standard');
  assert.equal(forced.describeCoexist().effective, 'standard');
  forced.dispose();
  runtime.dispose();
});

test('runtime：refreshCoexist 重检生效（先未检测到→后检测到→下一轮 compact）', async () => {
  const s = makeStore();
  seedStore(s.store);
  const texts = ['帮我看看咖啡备忘和最近进展'];
  let plugins = [DSH_MEMORY];
  const pm = { listPlugins: async () => plugins };
  const { entries, log } = makeLogger();
  const runtime = createMemoryRuntime({ rawConfig: { coexist: { mode: 'auto' } }, store: s.store, now: clock, ctx: { get: (n) => (n === 'pluginManager' ? pm : undefined) }, log });
  const first = await runtime.compose(payloadFor(texts), texts);
  assert.equal(first.note.mode, 'standard');
  assert.equal(runtime.describeCoexist().hint, HINT_MANUAL_ENABLE);

  plugins = [...BILI_PLUGINS];
  assert.equal(await runtime.refreshCoexist(), true);
  assert.equal(runtime.describeCoexist().detected, true);
  assert.equal(runtime.describeCoexist().effective, 'compact');
  assert.equal(runtime.describeCoexist().hint, null);
  const second = await runtime.compose(payloadFor(texts), texts);
  assert.equal(second.note.mode, 'compact');
  assert.equal(second.note.budgetTokens, 500);
  assert.ok(second.note.usedTokens <= 500);
  assert.ok(entries.some((e) => e.level === 'info' && e.m.includes('mode=compact')));
  runtime.dispose();
});

test('applyRuntime：启动检测填充 describeCoexist；agent/created 触发重检；dispose 摘除监听', async () => {
  const s = makeStore();
  seedStore(s.store);
  let plugins = [DSH_MEMORY];
  const pm = { listPlugins: async () => plugins };
  const tools = { getAll: () => [] };
  const state = { handlers: {}, effects: [] };
  const ctx = {
    on(event, fn, options) {
      (state.handlers[event] ??= []).push({ fn, options });
      return () => { state.handlers[event] = (state.handlers[event] ?? []).filter((h) => h.fn !== fn); };
    },
    effect(fn) { state.effects.push(fn); },
    get(name) {
      if (name === 'pluginManager') return pm;
      if (name === 'tools') return tools;
      return undefined;
    },
    systemPrompt: { section() { return () => {}; } },
  };
  const { entries, log } = makeLogger();
  const applied = applyRuntime(ctx, { coexist: { mode: 'auto' } }, { store: s.store, now: clock, log });
  assert.ok(applied.runtime);
  assert.equal(state.handlers['agent/created']?.length, 1, '应注册 agent/created 共存重检监听');
  assert.equal(state.handlers['agent/created'][0].options, undefined, 'agent/created 为 serial 默认模式，不传 prepend');

  // 启动检测是异步的：让出一轮事件循环后 describeCoexist 应已填充（未检测到）。
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(applied.runtime.describeCoexist().detected, false);
  assert.equal(applied.runtime.describeCoexist().hint, HINT_MANUAL_ENABLE);

  // 插件在场变化后触发 agent/created：监听器返回 Promise（serial），await 后缓存已更新。
  plugins = [...BILI_PLUGINS];
  const agent = { id: 'agent-created-1' };
  const pending = state.handlers['agent/created'][0].fn({ agent, source: 'new' });
  assert.equal(typeof pending?.then, 'function', 'agent/created 处理器应返回 Promise 以便 serial 等待');
  await pending;
  assert.equal(applied.runtime.describeCoexist().detected, true);
  assert.equal(applied.runtime.describeCoexist().effective, 'compact');
  assert.equal(await applied.runtime.resolveMode(agent), 'compact');
  const texts = ['帮我看看咖啡备忘和最近进展'];
  const res = await applied.runtime.compose(payloadFor(texts, { agent }), texts);
  assert.equal(res.note.mode, 'compact');
  assert.ok(res.note.usedTokens <= 500);

  // 监听器内部异常不外抛（pm 拒绝 → 降级未检测到，Promise 仍 resolve）。
  plugins = null;
  pm.listPlugins = async () => { throw new Error('pm rejected'); };
  const settled = await state.handlers['agent/created'][0].fn({ agent });
  assert.equal(settled, undefined);
  assert.equal(applied.runtime.describeCoexist().detected, false);
  assert.ok(entries.some((e) => e.level === 'debug' && e.m.includes('pm rejected')));

  applied.dispose();
  assert.equal(state.handlers['agent/created'].length, 0, 'dispose 后应摘除 agent/created 监听');
});

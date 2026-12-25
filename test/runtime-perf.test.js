// dsh-soul M2 注入耗时采样：node --test test/runtime-perf.test.js
// 目的：真实 SQLite（:memory:）+ 小语料下，测完整 Host 注入函数（preStep：next() → 收集候选 → 组装 → 记录访问
//      → 追加消息）的耗时分布，≥50 次采样，输出 P50/P95/max，验收目标 P95 < 50ms（计划书 M2）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { openDatabase } from '../lib/db.js';
import { loadConfig } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { createMemoryRuntime, estimateTokens } from '../lib/runtime.js';

const NOW = new Date('2026-12-25T00:00:00.000Z');
const clock = () => new Date(NOW.getTime());
const SAMPLES = 60;
const P95_TARGET_MS = 50;

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function seed(store) {
  const config = loadConfig({});
  void config;
  const add = (input) => store.addMemory(input, 'ui');
  add({ kind: 'profile', keys: 'user', content: '用户是资深后端工程师，关注可观测性、可靠性与性能，偏好简洁回答与可执行步骤。'.repeat(3) });
  add({ kind: 'profile', keys: 'persona', content: '助手人设：冷静、直接，先给结论再给依据。'.repeat(3) });
  store.db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, created_at, updated_at) VALUES ('episode', 'global', ?, ?, '', '', 3, 'llm', 'auto', 0, 0, 0, ?, ?)`).run(
    '最近进展：正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(4),
    JSON.stringify({ summary: '最近进展：正在实现宿主运行时注入并补齐预算与降级测试。'.repeat(4), open_loops: ['补 live 验证', '写契约文档'] }),
    NOW.toISOString(), NOW.toISOString(),
  );
  add({ kind: 'lore', keys: '咖啡,咖啡因', content: '小明只喝低因咖啡，因为咖啡因会让他心悸。' });
  add({ kind: 'lore', keys: '发布,部署', content: '发布窗口固定在每周五晚间，回滚脚本必须提前演练。' });
  for (let i = 0; i < 16; i += 1) {
    add({ kind: 'fact', content: `fact-${i}：咖啡备忘与部署窗口记录条目 ${i}，主题关键词 coffee deploy window ${i}，包含决策与约束说明。` });
  }
}

test('Host 注入函数耗时：60 次采样 P95 < 50ms（真实 SQLite :memory:，小语料）', async () => {
  const config = loadConfig({});
  const db = openDatabase({ path: ':memory:' });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  seed(store);
  const infoLogs = [];
  const runtime = createMemoryRuntime({ store, config, now: clock, mode: 'standard', log: { warn() {}, debug() {}, info: (m) => infoLogs.push(m), error() {} } });
  const queries = [
    '帮我看看咖啡备忘和最近进展',
    '咖啡和部署窗口有什么安排？',
    '回顾一下最近进展与 open loops',
    '今天应该先做哪件事',
    'coffee deploy window 备忘',
  ];
  const invoke = async (i) => {
    const text = queries[i % queries.length];
    const msg = { id: `perf-${i}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
    const payload = { agent: { session: { header: {} } }, messages: [msg], turn: 1, step: 1 };
    const decision = await runtime.preStep(payload, async () => ({ kind: 'enter', messages: [msg] }));
    assert.equal(decision.messages.length, 2, '每次都应产生一条注入消息');
    assert.ok(estimateTokens(decision.messages[1].content[0].text) <= 1500, '标准档便签 token 不超 1500');
    return decision.messages[1];
  };

  // 预热 5 次（首次打开 store / 准备语句）。
  for (let i = 0; i < 5; i += 1) await invoke(i);

  const samples = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    const t0 = performance.now();
    await invoke(i + 100);
    samples.push(performance.now() - t0);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const max = sorted[sorted.length - 1];
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  // M6：每次实际注入都应留下一条 token 估算日志（5 次预热 + SAMPLES 次采样）。
  assert.equal(infoLogs.length, 5 + SAMPLES, '每次注入一条 info 日志');
  for (const line of infoLogs) {
    const m = /^\[dsh-soul\] inject note tokens~=(\d+)\/1500 mode=standard scope=global safety=0\.85 cap=1275$/.exec(line);
    assert.ok(m, `注入日志格式应匹配：${line}`);
    assert.ok(Number(m[1]) <= 1500, '日志中的 token 估算不超预算上限');
  }
  console.log(`[runtime-perf] samples=${SAMPLES} p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms mean=${mean.toFixed(3)}ms max=${max.toFixed(3)}ms target(p95)<${P95_TARGET_MS}ms`);
  assert.ok(samples.length >= 50);
  assert.ok(p95 < P95_TARGET_MS, `P95=${p95.toFixed(2)}ms 超过目标 ${P95_TARGET_MS}ms`);
  runtime.dispose();
});

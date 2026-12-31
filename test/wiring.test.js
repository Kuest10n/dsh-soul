// M3-B wiring 测试：真实 :memory: store + fake ctx + fake LLM → 事件抽取 / idle / 定时器 / pump / 降级 / DSH 适配 / dispose。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { normalizeScope } from '../lib/scope.js';
import { createSoulStore } from '../lib/store/index.js';
import { createWiring, extractEventMessage, textOfContent } from '../lib/wiring.js';
import { LLMError } from '../lib/llm.js';

const T0 = '2026-06-01T00:00:00.000Z';
const T0MS = Date.parse(T0);
const at = (min) => new Date(T0MS + min * 60000).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 提炼范围继承：自动提炼只写「会话所属项目」。需要真正写入的用例必须让 wiring 能解析出项目 scope
// （workingDirectory 服务 → 原话 scope → store.getSessionProjectScope → opts.scopeForSession）。
const PROJ = 'E:/proj/milkyway';
const PROJ_SCOPE = normalizeScope(PROJ);
const projWd = { get: () => PROJ };

function makeConfig({ capture = {}, llm = {}, openai = {}, remote = {} } = {}) {
  return {
    ...Config,
    // I1 门槛默认放到最宽，老用例不受影响；专门的门槛用例自己覆盖。
    capture: { ...Config.capture, shortSessionMinMessages: 1, shortSessionMinChars: 0, ...capture },
    llm: {
      ...Config.llm, ...llm,
      openai: { baseUrl: 'http://llm.local/v1', apiKey: 'sk-test-key', model: 'fake-model', ...openai },
      remote: { ...Config.llm.remote, ...remote },
    },
  };
}

function makeEnv(opts = {}) {
  const config = opts.config ?? makeConfig(opts);
  let clockNow = new Date(T0MS);
  const clock = () => clockNow;
  const db = openDatabase({ clock });
  const store = createSoulStore({ db, config, clock, log: () => {} });
  return { db, store, config, clock, setClock: (ms) => { clockNow = new Date(ms); } };
}

function makeCtx(services = {}) {
  const listeners = new Map();
  const effects = [];
  const injected = [];
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    services: { ...services },
    listeners, effects, injected,
    get(name) { return ctx.services[name]; },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name).delete(fn);
    },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args); },
    effect(fn) { effects.push(fn); return () => {}; },
    inject(deps, cb) { injected.push({ deps, cb }); return () => {}; },
  };
  return ctx;
}

const payload = (ops = [], summary = '用户说明了回答的偏好') => JSON.stringify({
  ops,
  episode: { summary, decisions: ['以后回答先给结论'], open_loops: [] },
});

function fakeLlm({ response, error } = {}) {
  const calls = [];
  return {
    route: { provider: 'openai' }, configured: true, calls,
    status() { return { provider: 'openai', configured: true, reason: 'openai_base_url', model: 'fake-model', maxOutputTokens: 1500, sendHistory: false }; },
    async complete(input) {
      calls.push(input);
      if (error) throw error;
      if (typeof response === 'function') return response(input, calls);
      return response ?? payload([{ op: 'add', kind: 'lesson', content: '用户希望回答先给结论再看论证', importance: 4, reason: '用户明确表达了回答顺序偏好' }]);
    },
  };
}

function fakeDshService() {
  const calls = [];
  return {
    calls,
    async prepareCall(config, signal, configure) {
      const call = { config, signal, configure };
      return {
        config,
        stream: async function* stream(options) {
          calls.push({ config, options, configure });
          const full = typeof stream.reply === 'string' ? stream.reply : payload([{ op: 'add', kind: 'lesson', content: '用户偏好简洁的直接结论', importance: 4, reason: '用户反复要求简洁' }]);
          const half = Math.floor(full.length / 2);
          yield { type: 'reasoning-delta', index: 0, text: '（内部推理，应被忽略）' };
          yield { type: 'text-delta', index: 0, text: full.slice(0, half) };
          yield { type: 'text-delta', index: 0, text: full.slice(half) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
}
const fakeSelection = (selection = { provider: 'deepseek', model: 'deepseek-chat' }) => ({ currentSelection: () => selection });

function userEvent(seq, text) {
  const blocks = Array.isArray(text) ? text.map((t) => ({ type: 'text', text: t })) : [{ type: 'text', text }];
  return { type: 'user/message', seq, time: T0, data: { id: `u${seq}`, role: 'user', content: blocks, source: { kind: 'user' } } };
}
function assistantEvent(seq, blocks) {
  return { type: 'assistant/message', seq, time: T0, data: { turn: 1, step: 1, stream: false, message: { id: `a${seq}`, role: 'assistant', content: blocks, source: { kind: 'model', provider: 'p', model: 'm' } } } };
}
const session = (id = 's1') => ({ header: { id }, id });
const jobsOf = (store, sid = 's1') => store.db.prepare('SELECT * FROM jobs WHERE session_id = ? ORDER BY from_msg_index ASC, id ASC').all(sid).map((r) => ({ ...r }));
const memoriesOf = (store, kind) => store.db.prepare('SELECT * FROM memories WHERE kind = ? ORDER BY id ASC').all(kind).map((r) => ({ ...r }));
const rawOf = (store, sid = 's1') => store.db.prepare('SELECT * FROM raw_messages WHERE session_id = ? ORDER BY msg_index ASC').all(sid).map((r) => ({ ...r }));

test('extractEventMessage / textOfContent：只取正文块、跳过合成便签与空文本、sessionId 与 seq 来源', () => {
  assert.equal(textOfContent([{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }]), '第一段\n第二段');
  assert.equal(textOfContent('  纯字符串  '), '纯字符串');
  assert.equal(textOfContent([{ type: 'tool-call', name: 'x' }, { type: 'reasoning', text: '想' }]), '');

  const user = extractEventMessage(session('hs'), userEvent(0, ['我叫小林，', '住在杭州。']));
  assert.deepEqual(user, { sessionId: 'hs', msgIndex: 0, role: 'user', text: '我叫小林，\n住在杭州。' });

  const assistant = extractEventMessage(session(), assistantEvent(2, [{ type: 'reasoning', text: '内部推理' }, { type: 'tool-call', name: 'search' }, { type: 'text', text: '好的，先给结论。' }]));
  assert.deepEqual(assistant, { sessionId: 's1', msgIndex: 2, role: 'assistant', text: '好的，先给结论。' });

  // 本插件便签（source.kind='dsh-soul'）与其他合成消息不当作原话
  const note = { type: 'user/message', seq: 9, data: { role: 'user', content: [{ type: 'text', text: '[dsh-soul 记忆便签] …' }], source: { kind: 'dsh-soul' } } };
  assert.equal(extractEventMessage(session(), note), null);
  // 空文本 / 纯工具块 / 纯推理 / 缺 seq / 非法 seq / role 不符
  assert.equal(extractEventMessage(session(), userEvent(3, '   ')), null);
  assert.equal(extractEventMessage(session(), assistantEvent(4, [{ type: 'tool-call', name: 'a' }])), null);
  assert.equal(extractEventMessage(session(), { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '无序号' }] } }), null);
  assert.equal(extractEventMessage(session(), { type: 'user/message', seq: '5', data: { role: 'user', content: [{ type: 'text', text: '字符串序号' }] } }), null);
  assert.equal(extractEventMessage(session(), { type: 'user/message', seq: 5, data: { role: 'assistant', content: [{ type: 'text', text: '角色不符' }] } }), null);
  assert.equal(extractEventMessage(null, { type: 'user/message', seq: 5, data: { role: 'user', content: [{ type: 'text', text: '无会话' }] } }), null);
  // sessionId 回退 session.id
  assert.equal(extractEventMessage({ id: 'fallback' }, userEvent(6, '用 session.id')).sessionId, 'fallback');
  // 非消息事件忽略
  assert.equal(extractEventMessage(session(), { type: 'turn/end', seq: 7, data: {} }), null);
});

// O3：固定「用户发言角色映射」——宿主 0.4.0-rc.1 下用户发言事件（user/message，source.kind='user'）必须映射成 role='user'，
// 不能被当成助手/机器会话；只有 source.kind 非 'user' 的合成消息才跳过。
test('O3：用户发言角色映射固定——user/message（source.kind=user）→ role=user，assistant/message → role=assistant', () => {
  const evt = { type: 'user/message', seq: 3, time: T0, data: { id: 'u3', role: 'user', content: [{ type: 'text', text: '继续任务' }], source: { kind: 'user' } } };
  assert.deepEqual(extractEventMessage(session('real'), evt), { sessionId: 'real', msgIndex: 3, role: 'user', text: '继续任务' });
  // 同一事件不带 source 时也按 user 处理（宿主老版本没有 source 字段）
  assert.equal(extractEventMessage(session('real'), { type: 'user/message', seq: 4, data: { role: 'user', content: [{ type: 'text', text: '老形状' }] } }).role, 'user');
  // 助手消息 → assistant
  const a = extractEventMessage(session('real'), { type: 'assistant/message', seq: 5, data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的' }], source: { kind: 'model', provider: 'p', model: 'm' } } } });
  assert.deepEqual(a, { sessionId: 'real', msgIndex: 5, role: 'assistant', text: '好的' });
  // 用户事件里混入 role=assistant（异常形状）不记录
  assert.equal(extractEventMessage(session('real'), { type: 'user/message', seq: 6, data: { role: 'assistant', content: [{ type: 'text', text: '角色不符' }] } }), null);
  // 合成便签（source.kind 非 user）不当作原话
  assert.equal(extractEventMessage(session('real'), { type: 'user/message', seq: 7, data: { role: 'user', content: [{ type: 'text', text: '[dsh-soul 记忆便签] …' }], source: { kind: 'dsh-soul' } } }), null);
});

test('事件 → raw：仅存 user/assistant 正文；便签/空文本/纯工具步骤跳过；重复 seq 幂等', () => {
  const env = makeEnv();
  const ctx = makeCtx();
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    ctx.emit('session/event', session(), userEvent(0, ['我叫小林，', '住在杭州。']));
    ctx.emit('session/event', session(), { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '[dsh-soul 记忆便签] 画像…' }], source: { kind: 'dsh-soul' } } });
    ctx.emit('session/event', session(), assistantEvent(2, [{ type: 'reasoning', text: '想' }, { type: 'tool-call', name: 'x' }, { type: 'text', text: '好的，我记住。' }]));
    ctx.emit('session/event', session(), assistantEvent(3, [{ type: 'tool-call', name: 'only-tool' }]));
    ctx.emit('session/event', session(), userEvent(4, '   '));
    ctx.emit('session/event', session(), { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '缺 seq' }] } });
    ctx.emit('session/event', session(), { type: 'turn/end', seq: 5, data: {} });
    const rows = rawOf(env.store);
    assert.deepEqual(rows.map((r) => [r.msg_index, r.role, r.text]), [[0, 'user', '我叫小林，\n住在杭州。'], [2, 'assistant', '好的，我记住。']]);
    // 同一 seq 重放（不重复）
    ctx.emit('session/event', session(), userEvent(0, ['我叫小林，', '住在杭州。']));
    assert.equal(rawOf(env.store).length, 2);
    assert.equal(jobsOf(env.store).length, 0);
    assert.equal(llm.calls.length, 0);
  } finally { wiring.dispose(); }
});

test('原话 scope：按会话工作区落库（workingDirectory.get(session) → project scope）；缺失/抛错回落 global 且不影响捕获', () => {
  const env = makeEnv();
  const llm = fakeLlm();
  const A = 'E:/proj/alpha';
  const B = 'E:\\proj\\beta\\';
  const scopeA = normalizeScope(A);
  const scopeB = normalizeScope(B);
  const wd = {
    get(s) {
      const id = s?.id ?? s?.header?.id;
      if (id === 'sA') return A;
      if (id === 'sB') return B;
      if (id === 'sErr') throw new Error('workingDirectory lookup failed');
      if (id === 'sBad') return 123; // 非字符串 → 回落 global
      return undefined;
    },
  };
  const ctx = makeCtx({ workingDirectory: wd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    ctx.emit('session/event', session('sA'), userEvent(0, '项目 A 的木星原话。'));
    ctx.emit('session/event', session('sB'), userEvent(0, '项目 B 的金星原话。'));
    ctx.emit('session/event', session('sErr'), userEvent(0, '工作区解析抛错时的通用原话。'));
    ctx.emit('session/event', session('sNone'), userEvent(0, '没有工作区映射的通用原话。'));
    ctx.emit('session/event', session('sBad'), userEvent(0, '工作区返回非字符串时的通用原话。'));

    assert.equal(rawOf(env.store, 'sA').length, 1);
    assert.equal(rawOf(env.store, 'sA')[0].scope, scopeA);
    assert.equal(rawOf(env.store, 'sB')[0].scope, scopeB);
    for (const sid of ['sErr', 'sNone', 'sBad']) {
      assert.equal(rawOf(env.store, sid).length, 1, `${sid} 的原话仍应照常捕获`);
      assert.equal(rawOf(env.store, sid)[0].scope, 'global', `${sid} 缺失/异常工作区回落 global`);
    }
    // 落库后的检索隔离：项目 scope 只命中自己的会话；默认只看 global
    assert.deepEqual(env.store.searchRaw('原话', { limit: 10, scope: A }).map((h) => h.sessionId), ['sA']);
    assert.deepEqual(env.store.searchRaw('原话', { limit: 10, scope: B }).map((h) => h.sessionId), ['sB']);
    const globalHits = env.store.searchRaw('原话', { limit: 10 });
    assert.deepEqual(globalHits.map((h) => h.sessionId).sort(), ['sBad', 'sErr', 'sNone']);
    assert.equal(env.store.readRaw(rawOf(env.store, 'sA')[0].id, { scope: B }).error, 'not_found');
    assert.equal(env.store.readRaw(rawOf(env.store, 'sA')[0].id, { scope: A }).ok, true);
    // 同一事件重放不重复、scope 不变
    ctx.emit('session/event', session('sA'), userEvent(0, '项目 A 的木星原话。'));
    assert.equal(rawOf(env.store, 'sA').length, 1);
    assert.equal(rawOf(env.store, 'sA')[0].scope, scopeA);
  } finally { wiring.dispose(); }
});

test('原话 scope：ctx.get("workingDirectory") 不可用时退回 ctx.workingDirectory 属性；两者皆无则 global', () => {
  const env = makeEnv();
  const llm = fakeLlm();
  const A = 'E:/proj/alpha';
  // ctx.get 返回 undefined，仅属性可用
  const ctx1 = makeCtx({});
  ctx1.workingDirectory = { get: (s) => (s?.id === 'sA' ? A : undefined) };
  const w1 = createWiring(ctx1, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    ctx1.emit('session/event', session('sA'), userEvent(0, '只有属性可用时的项目原话。'));
    assert.equal(rawOf(env.store, 'sA')[0].scope, normalizeScope(A));
  } finally { w1.dispose(); }
  // 两者皆无 → global
  const ctx2 = makeCtx({});
  delete ctx2.get;
  const w2 = createWiring(ctx2, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    ctx2.emit('session/event', session('sNoWd'), userEvent(0, '完全没有工作区服务时的原话。'));
    assert.equal(rawOf(env.store, 'sNoWd')[0].scope, 'global');
  } finally { w2.dispose(); }
});

test('10 条用户消息 → 自动 pump → 1 job done + lesson + episode 绑定（写入会话所属项目 scope）；健康可读', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, i === 9 ? '第9句：以后都这样。' : `第${i}句：以后回答先给结论。`));
    // G6：会话结束不再触发提炼——消息只落原话，任务由每日批处理（或手动「立即提炼」）入队。
    assert.equal(jobsOf(env.store).length, 0, '消息不再自动入队');
    const enq = await wiring.batchEnqueue();
    assert.equal(enq.ok, true);
    assert.equal(enq.enqueued, 1);
    const first = jobsOf(env.store);
    assert.equal(first.length, 1);
    assert.equal(first[0].from_msg_index, 0);
    assert.equal(first[0].to_msg_index, 9);
    const res = await wiring.pump();
    assert.equal(res.ok, true);
    assert.equal(res.processed, 1);
    const job = jobsOf(env.store)[0];
    assert.equal(job.status, 'done');
    assert.equal(job.attempts, 0);
    assert.equal(job.claimed_by, null);
    assert.equal(job.claimed_at, null);
    assert.equal(job.last_error, null);
    const lessons = memoriesOf(env.store, 'lesson');
    const episodes = memoriesOf(env.store, 'summary');
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].content, '用户希望回答先给结论再看论证');
    assert.equal(lessons[0].origin, 'llm');
    assert.equal(lessons[0].review, 'auto');
    // 范围继承：原话按会话工作区落库，自动提炼写入同一项目 scope（模型不再写 global）
    assert.equal(rawOf(env.store)[0].scope, PROJ_SCOPE);
    assert.equal(lessons[0].scope, PROJ_SCOPE);
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].content, '用户说明了回答的偏好');
    assert.equal(episodes[0].job_id, job.id);
    assert.equal(episodes[0].scope, PROJ_SCOPE);
    assert.equal(job.episode_memory_id, episodes[0].id);
    assert.deepEqual(JSON.parse(episodes[0].data).decisions, ['以后回答先给结论']);
    // 提示词：真实抽取模板、json=true、maxTokens 来自配置
    assert.equal(llm.calls.length, 1);
    assert.equal(llm.calls[0].json, true);
    assert.equal(llm.calls[0].maxTokens, 4000);
    assert.ok(llm.calls[0].system.includes('记忆管理员'));
    assert.ok(llm.calls[0].system.includes('JSON'));
    assert.ok(llm.calls[0].user.includes('第0句：以后回答先给结论。'));
    assert.ok(llm.calls[0].user.includes('第9句：以后都这样。'));
    const health = wiring.getHealth();
    assert.equal(health.ok, true);
    assert.equal(health.configured, true);
    assert.equal(health.llm.provider, 'openai');
    assert.equal(health.llm.configured, true);
    assert.equal(health.llm.apiKey, undefined);
    assert.equal(health.pending, 0);
    assert.equal(health.dropped, 0);
    assert.equal(health.failed, 0);
    assert.equal(health.done, 1);
    assert.equal(health.total, 1);
    assert.equal(health.capture.observeReady, true);
    assert.equal(health.capture.timer, false);
    assert.equal(health.capture.pumping, false);
    assert.equal(health.capture.lastJobError, null);
    assert.equal(health.capture.lastPump.processed, 1);
    // 后续消息不足阈值 → 不产生新任务（水位从 jobs 推导）
    ctx.emit('session/event', session(), userEvent(10, '第10条：收到。'));
    assert.equal(jobsOf(env.store).length, 1);
    assert.equal(rawOf(env.store).length, 11);
    assert.equal((await wiring.pump()).processed, 0);
  } finally { wiring.dispose(); }
});

test('提炼范围继承：会话拿不到项目（原话只有 global）→ 整个 job 跳过、不写任何记忆、不调模型，job 以 ok:true 收尾并记「提炼跳过」', async () => {
  const env = makeEnv();
  const logs = [];
  const ctx = makeCtx();
  // 抓「提炼跳过」日志：wiring 把 runner 的 log 转给 ctx.logger.info
  ctx.logger = { debug() {}, info(m) { logs.push(String(m)); }, warn() {}, error() {} };
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session('g1'), userEvent(i, `第${i}句：没有工作区归属的闲聊。`));
    assert.equal(jobsOf(env.store, 'g1').length, 0, 'G6：消息不再自动入队');
    await wiring.batchEnqueue();
    assert.equal(jobsOf(env.store, 'g1').length, 1, '入队不受范围影响');
    assert.equal(rawOf(env.store, 'g1').every((r) => r.scope === 'global'), true, '无工作区时原话落 global');
    assert.equal(env.store.getSessionProjectScope('g1'), null, '会话没有项目 scope');
    const res = await wiring.pump();
    assert.equal(res.ok, true, '跳过不是失败');
    assert.equal(res.processed, 1);
    const job = jobsOf(env.store, 'g1')[0];
    assert.equal(job.status, 'done', 'job 以成功结案');
    assert.equal(job.last_error, null);
    assert.equal(job.episode_memory_id, null);
    assert.equal(memoriesOf(env.store, 'lesson').length, 0);
    assert.equal(memoriesOf(env.store, 'fact').length, 0);
    assert.equal(memoriesOf(env.store, 'summary').length, 0);
    assert.equal(llm.calls.length, 0, '拿不到项目时不应调用模型');
    assert.ok(logs.some((m) => m.includes('提炼跳过')), `应记录「提炼跳过」日志，实际：${logs.join(' | ')}`);
    const health = wiring.getHealth();
    assert.equal(health.done, 1);
    assert.equal(health.failed, 0);
    assert.equal(health.capture.lastJobError, null);
  } finally { wiring.dispose(); }
});

test('G6：空闲不再入队；每日批处理（batchEnqueue）把未提炼的原话整体入队并提炼', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  let clockNow = new Date(T0MS);
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => clockNow });
  try {
    ctx.emit('session/event', session(), userEvent(0, '我最近在学吉他。'));
    ctx.emit('session/event', session(), assistantEvent(1, [{ type: 'text', text: '祝学得顺利！' }]));
    ctx.emit('session/event', session(), userEvent(2, '我更喜欢指弹。'));
    ctx.emit('session/event', session(), assistantEvent(3, [{ type: 'text', text: '指弹很有味道。' }]));
    assert.equal(jobsOf(env.store).length, 0, '消息不触发入队');
    ctx.emit('agent/status', { agent: { id: 'a' }, status: 'running' });
    clockNow = new Date(T0MS + 11 * 60000);
    ctx.emit('agent/status', { agent: { id: 'a' }, status: 'idle' });
    assert.equal(jobsOf(env.store).length, 0, '空闲不再入队（G6）');
    await wiring.batchEnqueue();
    const jobs = jobsOf(env.store);
    assert.equal(jobs.length, 1, '每日批处理把未提炼会话整体入队');
    assert.equal(jobs[0].status, 'pending');
    assert.equal(jobs[0].from_msg_index, 0);
    assert.equal(jobs[0].to_msg_index, 3);
    const res = await wiring.pump();
    assert.equal(res.processed, 1);
    assert.equal(jobsOf(env.store)[0].status, 'done');
    assert.equal(memoriesOf(env.store, 'summary').length, 1);
    assert.equal(llm.calls.length, 1);
    assert.ok(llm.calls[0].user.includes('我最近在学吉他。'));
    assert.ok(llm.calls[0].user.includes('指弹很有味道。'), '助手原话也在范围内');
  } finally { wiring.dispose(); }
});

test('dispose：停定时器、摘监听、flush 落盘剩余原话；幂等；不关 store', () => {
  const env = makeEnv();
  const ctx = makeCtx();
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  ctx.emit('session/event', session(), userEvent(0, '第一句：我在准备考试。'));
  ctx.emit('session/event', session(), userEvent(1, '第二句：考试在下个月。'));
  ctx.emit('session/event', session(), userEvent(2, '第三句：我有点紧张。'));
  assert.equal(jobsOf(env.store).length, 0);
  assert.equal(ctx.effects.length, 1);
  wiring.dispose();
  assert.equal(wiring.disposed, true);
  for (const set of ctx.listeners.values()) assert.equal(set.size, 0, '监听器已摘除');
  const jobs = jobsOf(env.store);
  assert.equal(jobs.length, 1, 'flush 把剩余 3 条落盘成任务');
  assert.equal(jobs[0].status, 'pending');
  assert.equal(jobs[0].from_msg_index, 0);
  assert.equal(jobs[0].to_msg_index, 2);
  assert.equal(wiring.lastFlush.ok, true);
  assert.equal(wiring.lastFlush.enqueued, 1);
  // 事件不再被记录；重复 dispose 无副作用；store 仍可读写
  ctx.emit('session/event', session(), userEvent(3, '退出后的消息不应入 raw'));
  assert.equal(rawOf(env.store).length, 3);
  wiring.dispose();
  assert.equal(jobsOf(env.store).length, 1);
  assert.equal(env.store.db.prepare('SELECT COUNT(*) AS c FROM raw_messages').get().c, 3);
  // dispose 后 pump 不再认领
  return wiring.pump().then((res) => {
    assert.equal(res.skipped, 'disposed');
    assert.equal(jobsOf(env.store)[0].status, 'pending');
  });
});

test('定时器：intervalMs 小值自动 tick 触发空闲入队并 pump；dispose 后不再轮询', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  let clockNow = new Date(T0MS);
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 10, now: () => clockNow });
  try {
    ctx.emit('session/event', session(), userEvent(0, '我在写一个记忆插件。'));
    ctx.emit('session/event', session(), userEvent(1, '它叫 dsh-soul。'));
    ctx.emit('session/event', session(), assistantEvent(2, [{ type: 'text', text: '听起来不错。' }]));
    ctx.emit('session/event', session(), assistantEvent(3, [{ type: 'text', text: '需要我帮忙吗？' }]));
    assert.equal(jobsOf(env.store).length, 0);
    assert.equal(wiring.getHealth().capture.timer, true);
    // G6：定时器只在「下次提炼」到点后跑每日批处理；把时钟拨到隔天 04:01 之后等它触发。
    clockNow = new Date(T0MS + (24 + 4) * 60 * 60000 + 60000);
    let jobs = [];
    for (let i = 0; i < 200 && jobs.length === 0; i += 1) {
      await sleep(10);
      jobs = jobsOf(env.store);
    }
    assert.equal(jobs.length, 1, '每日排期到点后应把未提炼会话落盘');
    await wiring.pump();
    for (let i = 0; i < 50 && jobsOf(env.store)[0].status !== 'done'; i += 1) await sleep(10);
    assert.equal(jobsOf(env.store)[0].status, 'done');
    assert.equal(memoriesOf(env.store, 'summary').length, 1);
    wiring.dispose();
    // dispose 后直接往库里塞一条未覆盖原话：若定时器还活着会把它入队
    env.store.addRawMessage({ sessionId: 's1', msgIndex: 4, role: 'assistant', text: '退出后的新原话', createdAt: at(11) });
    clockNow = new Date(T0MS + 30 * 60000);
    await sleep(60);
    assert.equal(jobsOf(env.store).length, 1, 'dispose 后定时器不再 tick');
  } finally { wiring.dispose(); }
});

test('降级：llm.provider=none → configured:false，不认领 pending 任务、不抛异常；健康显示未配置', async () => {
  const env = makeEnv({ llm: { provider: 'none' } });
  const ctx = makeCtx();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    env.store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '我早就在用这个插件了。', createdAt: T0 });
    env.store.enqueueJob({ sessionId: 's1', from: 0, to: 0, now: T0 });
    const health = wiring.getHealth();
    assert.equal(health.configured, false);
    assert.equal(health.llm.configured, false);
    assert.equal(health.llm.provider, 'none');
    assert.equal(health.pending, 1);
    assert.equal(health.dropped, 0);
    const res = await wiring.pump();
    assert.equal(res.skipped, 'not_configured');
    assert.equal(res.processed, 0);
    const job = jobsOf(env.store)[0];
    assert.equal(job.status, 'pending', '未配置不认领');
    assert.equal(job.attempts, 0);
    assert.equal(job.claimed_by, null);
    // 事件仍被捕获（raw 落库），不抛
    ctx.emit('session/event', session(), userEvent(1, '再说一句。'));
    assert.equal(rawOf(env.store).length, 2);
    assert.equal(wiring.getHealth().pending, 1);
  } finally { wiring.dispose(); }
});

test('auto 路由：ctx.llm + agentDefaultModel 可用 → 走 DSH 内部流式通道（累积 text-delta、忽略 reasoning）', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: fakeSelection(), workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    const health = wiring.getHealth();
    assert.equal(health.configured, true);
    assert.equal(health.llm.provider, 'dsh');
    assert.equal(health.llm.model, 'deepseek-chat');
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请用中文回复我。`));
    await wiring.batchEnqueue();
    const res = await wiring.pump();
    assert.equal(res.processed, 1);
    assert.equal(dsh.calls.length, 1);
    const { config, options } = dsh.calls[0];
    assert.equal(config.provider, 'deepseek');
    assert.equal(config.model, 'deepseek-chat');
    assert.equal(config.maxTokens, 4000);
    assert.ok(options.system.includes('记忆管理员'));
    assert.equal(options.messages.length, 1);
    assert.equal(options.messages[0].role, 'user');
    assert.equal(options.messages[0].content[0].type, 'text');
    assert.ok(options.messages[0].content[0].text.includes('第9句：请用中文回复我。'));
    const job = jobsOf(env.store)[0];
    assert.equal(job.status, 'done');
    assert.equal(memoriesOf(env.store, 'lesson').length, 1);
    assert.equal(memoriesOf(env.store, 'lesson')[0].content, '用户偏好简洁的直接结论');
    assert.equal(memoriesOf(env.store, 'lesson')[0].scope, PROJ_SCOPE);
    assert.equal(memoriesOf(env.store, 'summary').length, 1);
    assert.equal(job.episode_memory_id, memoriesOf(env.store, 'summary')[0].id);
  } finally { wiring.dispose(); }
});

test('可选注入：apply 时服务缺失 → configured:false 且登记 ctx.inject；服务到达后重建通道并可提炼', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const ctx = makeCtx({ workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    assert.equal(wiring.getHealth().configured, false);
    assert.equal(wiring.llm.configured, false);
    const names = ctx.injected.flatMap((item) => item.deps);
    assert.deepEqual(names.sort(), ['agentDefaultModel', 'llm']);
    // 服务晚到：把服务放进去并触发注入回调（inner 即带服务的 ctx；本实现从原 ctx 重新探测）
    const dsh = fakeDshService();
    ctx.services.llm = dsh;
    ctx.services.agentDefaultModel = fakeSelection();
    for (const item of ctx.injected) item.cb({});
    assert.equal(wiring.llm.configured, true);
    assert.equal(wiring.getHealth().llm.provider, 'dsh');
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `晚到服务的第${i}句。`));
    await wiring.batchEnqueue();
    const res = await wiring.pump();
    assert.equal(res.processed, 1);
    assert.equal(jobsOf(env.store)[0].status, 'done');
    assert.equal(memoriesOf(env.store, 'summary').length, 1);
    assert.equal(dsh.calls.length, 1);
  } finally { wiring.dispose(); }
});

test('auto 路由下 DSH 服务在但未选中模型（无第三方兜底）→ 跳过不认领，避免把 NOT_CONFIGURED 记成任务失败', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: fakeSelection(null) });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    env.store.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '先存着。', createdAt: T0 });
    env.store.enqueueJob({ sessionId: 's1', from: 0, to: 0, now: T0 });
    const res = await wiring.pump();
    assert.equal(res.skipped, 'no_model_selected');
    assert.equal(jobsOf(env.store)[0].status, 'pending');
    assert.equal(jobsOf(env.store)[0].attempts, 0);
    assert.equal(dsh.calls.length, 0);
  } finally { wiring.dispose(); }
});

test('提炼失败：fake llm 抛错 → job failed（attempts=1）不抛到宿主；健康显示 lastJobError 与失败计数', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm({ error: new Error('boom: upstream exploded') });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：随便聊聊。`));
    await wiring.batchEnqueue();
    const res = await wiring.pump();
    assert.equal(res.ok, true);
    assert.equal(res.processed, 1);
    const job = jobsOf(env.store)[0];
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 1);
    assert.equal(job.next_run_at, at(1), '第一次失败退避 1 分钟');
    assert.ok(String(job.last_error).includes('boom'));
    const health = wiring.getHealth();
    assert.equal(health.failed, 1);
    assert.equal(health.pending, 0);
    assert.equal(health.dropped, 0);
    assert.equal(health.capture.lastJobError.jobId, job.id);
    assert.ok(health.capture.lastJobError.code);
    assert.ok(health.capture.lastJobError.message.includes('boom'));
    assert.equal(health.capture.lastPump.failed, 1);
    assert.equal(memoriesOf(env.store, 'summary').length, 0);
    // 退避未到期不认领
    const again = await wiring.pump();
    assert.equal(again.processed, 0);
    assert.equal(jobsOf(env.store)[0].attempts, 1);
  } finally { wiring.dispose(); }
});

test('store 缺方法 → createWiring 返回降级对象，不抛异常；pump/getHealth/dispose 可用', async () => {
  const ctx = makeCtx();
  const wiring = createWiring(ctx, { store: {}, config: makeConfig(), intervalMs: 0 });
  assert.equal(wiring.degraded, true);
  assert.ok(wiring.problem.includes('store 缺少方法'));
  const health = wiring.getHealth();
  assert.equal(health.ok, true);
  assert.equal(health.degraded, true);
  assert.equal(health.configured, false);
  assert.equal(health.pending, null);
  assert.equal((await wiring.pump()).skipped, 'wiring_unavailable');
  assert.doesNotThrow(() => wiring.dispose());
  assert.equal(ctx.listeners.size, 0);
});

test('启动恢复：已有 done 任务的会话存在未覆盖原话 → createWiring 时 recoverJobs 补成 pending 任务并可被 pump 处理', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  // 「上一进程」：msg 0 已处理完（done 的 job 0..0），之后又落了几句原话但未入队（崩溃/退出遗留）
  env.store.addRawMessage({ sessionId: 's-legacy', msgIndex: 0, role: 'user', text: '第一句：我在学日语。', createdAt: T0, scope: PROJ });
  env.store.enqueueJob({ sessionId: 's-legacy', from: 0, to: 0, now: T0 });
  const claimed = env.store.claimNextJob({ workerId: 'old', now: T0 });
  const settled = env.store.settleJob(claimed.id, { ok: true, now: T0, workerId: 'old' });
  assert.equal(settled.status, 'done');
  for (let i = 1; i <= 3; i += 1) env.store.addRawMessage({ sessionId: 's-legacy', msgIndex: i, role: 'user', text: `遗留原话${i}`, createdAt: T0, scope: PROJ });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    assert.equal(wiring.recovered.ok, true);
    assert.equal(wiring.recovered.created, 1);
    const jobs = jobsOf(env.store, 's-legacy');
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].from_msg_index, 1);
    assert.equal(jobs[1].to_msg_index, 3);
    assert.equal(jobs[1].status, 'pending');
    assert.equal(jobs[1].attempts, 0);
    // 启动恢复本身不主动认领；下一次 pump（事件触发/空闲/定时器/统一 drain）再处理
    const res = await wiring.pump();
    assert.equal(res.processed, 1);
    assert.equal(jobsOf(env.store, 's-legacy')[1].status, 'done');
    assert.equal(memoriesOf(env.store, 'summary').length, 1);
    // 再建一个 wiring 不重复补建（幂等）
    const jobsBefore = jobsOf(env.store, 's-legacy').length;
    const wiring2 = createWiring(makeCtx(), { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(T0MS) });
    assert.equal(wiring2.recovered.created, 0);
    assert.equal(jobsOf(env.store, 's-legacy').length, jobsBefore);
    wiring2.dispose();
  } finally { wiring.dispose(); }
});

test('index.js 接线冒烟：apply → registerTools + wiring + getHealth；事件入队走真实 runtime store；cleanup 后降级', async () => {
  const plugin = await import('../index.js');
  assert.equal(plugin.name, 'dsh-soul');
  assert.deepEqual(plugin.inject, []);
  assert.equal(plugin.getWiring(), null);
  assert.equal(plugin.getHealth().problem, 'not_initialized');
  assert.equal(plugin.getHealth().llm.configured, false);

  const ctx = makeCtx();
  ctx.systemPrompt = { section() { return () => {}; } };
  const registered = [];
  ctx.tools = { register(def) { registered.push(def); return () => {}; } };
  const dispose = plugin.apply(ctx, { dbPath: ':memory:' });
  assert.equal(typeof dispose, 'function');
  const wiring = plugin.getWiring();
  assert.ok(wiring && wiring.degraded === false, '接线已建立');
  assert.equal(wiring.llm.configured, false, '无 DSH 服务且未配 openai → 提炼通道未配置但不降级');
  assert.ok(registered.length >= 7, '记忆工具已注册');
  assert.ok((ctx.listeners.get('session/event')?.size ?? 0) >= 1, 'session/event 监听已挂');

  const h0 = plugin.getHealth();
  assert.equal(h0.ok, true);
  assert.equal(h0.countsAvailable, true);
  assert.equal(h0.pending, 0);
  assert.equal(h0.capture.observeReady, true);
  assert.equal(h0.llm.configured, false);

  // 10 条用户消息经真实 runtime store 入库并触发入队；未配置 llm → 不被认领（attempts 仍 0）。
  for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session('idx'), userEvent(i, `冒烟测试第${i}句。`.repeat(10)));
  await wiring.batchEnqueue();
  const skipped = await wiring.pump();
  assert.equal(skipped.processed, 0);
  assert.equal(skipped.skipped, 'not_configured');
  const h1 = plugin.getHealth();
  assert.equal(h1.pending, 1);
  assert.equal(h1.done, 0);
  assert.equal(h1.dropped, 0);

  dispose();
  dispose(); // 幂等
  assert.equal(plugin.getWiring(), null);
  assert.equal(plugin.getHealth().problem, 'not_initialized');
  assert.equal(plugin.getHealth().pending, null);
  // cleanup 后事件监听已摘除：再 emit 不报错、不再入队
  assert.equal(ctx.listeners.get('session/event')?.size ?? 0, 0);
});

test('dispose：中止在飞 pump/LLM 并等待收尾；关闭后不写 store、不新增完成；重复 dispose 安全', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const started = [];
  let rejectLlm = null;
  const llm = {
    route: { provider: 'openai' }, configured: true,
    status() { return { provider: 'openai', configured: true, reason: 'openai_base_url', model: 'slow-mock', maxOutputTokens: 1500, sendHistory: false }; },
    complete(input) {
      started.push(input);
      return new Promise((_, reject) => {
        rejectLlm = reject;
        if (input.signal?.aborted) reject(new Error('mock llm aborted'));
        else input.signal?.addEventListener('abort', () => reject(new Error('mock llm aborted')), { once: true });
      });
    },
  };
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    // G6：提炼由批处理入队；这里手动 pump 让 mock LLM 一直悬挂
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    await wiring.batchEnqueue();
    assert.equal(jobsOf(env.store).length, 1);
    const inflight = wiring.pump();
    for (let i = 0; i < 200 && started.length === 0; i += 1) await sleep(5);
    assert.equal(jobsOf(env.store)[0].status, 'running');
    assert.equal(started.length, 1);
    assert.equal(started[0].signal?.aborted, false, 'LLM 调用应携带 wiring 的中止 signal（注入的 client 也一样）');
    const d1 = wiring.dispose();
    assert.equal(wiring.disposed, true, 'dispose 的同步部分立即生效');
    assert.equal(typeof d1?.then, 'function', '有在飞 pump 时 dispose 返回收尾 Promise');
    await d1;
    const res = await inflight;
    assert.equal(typeof res, 'object');
    assert.equal(rejectLlm !== null, true);
    // dispose 后：不写记忆、不写 episode、不结算 job（不触碰底层 store）
    const jobs = jobsOf(env.store);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'running', '关闭后不再 settle（留给下次启动按租约恢复）');
    assert.equal(memoriesOf(env.store, 'lesson').length, 0);
    assert.equal(memoriesOf(env.store, 'summary').length, 0);
    // 重复 dispose 安全：不抛、不再触发收尾
    const d2 = wiring.dispose();
    assert.doesNotThrow(() => wiring.dispose());
    if (d2 && typeof d2.then === 'function') await d2;
    // wiring.dispose 不关 store：UI 仍可写
    assert.equal(env.store.addMemory({ kind: 'rule', content: '关闭后 UI 仍可写', scope: 'global' }, 'ui').ok, true);
  } finally { wiring.dispose(); }
});

test('dispose 宽限：LLM 永不结束且不响应 abort 时 dispose 按时返回；迟到的成功结果也不写 store', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  let finishLlm = null;
  const llm = {
    route: { provider: 'openai' }, configured: true,
    status() { return { provider: 'openai', configured: true, reason: 'openai_base_url', model: 'stuck-mock', maxOutputTokens: 1500, sendHistory: false }; },
    complete() { return new Promise((resolve) => { finishLlm = resolve; }); }, // 完全忽略 signal
  };
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, disposeWaitMs: 30 });
  for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
  await wiring.batchEnqueue();
  const inflight = wiring.pump();
  for (let i = 0; i < 200 && jobsOf(env.store)[0].status !== 'running'; i += 1) await sleep(5);
  assert.equal(jobsOf(env.store)[0].status, 'running');
  const t0 = Date.now();
  await wiring.dispose();
  assert.ok(Date.now() - t0 < 1000, 'dispose 应在短超时内返回，不等待悬挂的 LLM');
  // 迟到的模型成功结果：applyExtraction/addEpisode/settle 全链路都必须被守卫挡住
  assert.equal(typeof finishLlm, 'function');
  finishLlm(payload([{ op: 'add', kind: 'lesson', content: '关闭后迟到的写入', importance: 4, reason: '迟到的提炼结果' }]));
  const res = await inflight;
  assert.equal(typeof res, 'object');
  assert.equal(jobsOf(env.store).length, 1);
  assert.equal(jobsOf(env.store)[0].status, 'running');
  assert.equal(memoriesOf(env.store, 'lesson').length, 0);
  assert.equal(memoriesOf(env.store, 'summary').length, 0);
  assert.equal(rawOf(env.store).length, 10, 'dispose 前已入 raw 的原话保持原样');
});

test('dispose 经由真实 createLlmClient(DSH) 路径：abort 传播到 prepareCall/stream 的 signal，在飞请求立即失败', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const ctx = makeCtx({ agentDefaultModel: fakeSelection(), workingDirectory: projWd });
  let streamSignal = null;
  const dsh = {
    async prepareCall(config, signal) {
      streamSignal = signal;
      return { config, stream: async function* () { await new Promise(() => {}); } }; // 永不结束的流
    },
  };
  ctx.services.llm = dsh;
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0 });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    await wiring.batchEnqueue();
    wiring.pump();
    for (let i = 0; i < 200 && streamSignal === null; i += 1) await sleep(5);
    assert.equal(jobsOf(env.store)[0].status, 'running');
    assert.ok(streamSignal instanceof AbortSignal);
    assert.equal(streamSignal.aborted, false);
    const t0 = Date.now();
    await wiring.dispose();
    assert.equal(streamSignal.aborted, true, 'dispose 应 abort 传给 DSH 的 signal');
    assert.ok(Date.now() - t0 < 1000, '真实 DSH 路由下 abort 应让在飞 pump 快速收尾');
    assert.equal(jobsOf(env.store)[0].status, 'running');
    assert.equal(memoriesOf(env.store, 'lesson').length, 0);
    assert.equal(memoriesOf(env.store, 'summary').length, 0);
  } finally { wiring.dispose(); }
});

test('G6：会话结束/消息不再触发提炼——原话照常入库，但不产生任何提炼任务', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    for (let i = 0; i < 12; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    ctx.emit('agent/status', { type: 'agent/status', status: 'idle' });
    ctx.emit('session/event', session(), { type: 'session/flush' });
    await sleep(20);
    assert.equal(rawOf(env.store).length, 12, '原话捕获逻辑不变：12 条都进了 raw_messages');
    assert.equal(jobsOf(env.store).length, 0, 'G6 会话结束与消息都不再入队提炼任务');
    assert.equal(llm.calls.length, 0, 'G6 也没有自动调用 LLM');
  } finally { wiring.dispose(); }
});

test('G6：每日排期到点只产生一个批次任务，重复 tick 不会重复入队', async () => {
  const env = makeEnv({ config: makeConfig({ capture: { schedule: { mode: 'daily', hour: 4, minute: 0 } } }) });
  let nowMs = T0MS;
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(nowMs) });
  try {
    for (let i = 0; i < 12; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    assert.equal(jobsOf(env.store).length, 0, '未到点时不入队');
    // 拨到「当天 04:01」（准点后 1 分钟，属于准点批次而不是补跑）
    { const d = new Date(nowMs); d.setDate(d.getDate() + 1); d.setHours(4, 1, 0, 0); nowMs = d.getTime(); }
    const first = await wiring.runDailyIfDue();
    assert.equal(first.ok, true);
    assert.equal(first.trigger, 'daily');
    const jobs1 = jobsOf(env.store).length;
    assert.ok(jobs1 >= 1, '到点后产生提炼任务');
    const second = await wiring.runDailyIfDue();
    assert.equal(second.skipped, 'not_due', '同一次到点只跑一批，下一 tick 立即变成未到点');
    assert.equal(jobsOf(env.store).length, jobs1, '没有重复入队');
  } finally { wiring.dispose(); }
});

test('G6：手动「立即提炼」产生一个批次并重置下次计时', async () => {
  const env = makeEnv({ config: makeConfig({ capture: { schedule: { mode: 'daily', hour: 4, minute: 0 } } }) });
  let nowMs = T0MS + 60 * 60000;
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(nowMs) });
  try {
    for (let i = 0; i < 12; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    const before = jobsOf(env.store).length;
    const res = await wiring.extractNow();
    assert.equal(res.ok, true);
    assert.equal(res.trigger, 'manual');
    assert.ok(res.enqueued >= 1, '手动提炼强制入队未提炼的原话');
    assert.ok(jobsOf(env.store).length > before, '手动提炼确实产生任务');
    const next = new Date(wiring.nextRunAt).getTime();
    assert.ok(next > nowMs, '下次计时被重置到未来的每日时刻');
    assert.equal(new Date(next).getHours(), 4, '重置后仍是 04:00 的每日时刻');
  } finally { wiring.dispose(); }
});

test('P2：下次提炼时间 = 明天 04:00，年份与当前一致（12-30 23:55 → 12-31 04:00，不出现跨年错位）', () => {
  const env = makeEnv({ config: makeConfig({ capture: { schedule: { mode: 'daily', hour: 4, minute: 0 } } }) });
  const ctx = makeCtx({ workingDirectory: projWd });
  const nowMs = new Date(2026, 11, 30, 23, 55, 0, 0).getTime();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm: fakeLlm(), intervalMs: 0, now: () => new Date(nowMs) });
  try {
    const next = new Date(wiring.nextRunAt);
    assert.equal(next.getFullYear(), 2026, '年份不跨年错位');
    assert.equal(next.getMonth(), 11);
    assert.equal(next.getDate(), 31, '次日');
    assert.equal(next.getHours(), 4);
    assert.equal(next.getMinutes(), 0);
    assert.equal(next.getSeconds(), 0);
    assert.ok(next.getTime() > nowMs, '必须晚于当前时刻');
  } finally { wiring.dispose(); }
});

test('H1：错过排期（关机跨过 04:00）后启动只补跑一个批次，之后恢复为未到点', async () => {
  const env = makeEnv({ config: makeConfig({ capture: { schedule: { mode: 'daily', hour: 4, minute: 0 } } }) });
  // 第一次启动：昨天 04:00 之后没跑过任何批次 → 上次提炼时间是空的
  let nowMs = T0MS;
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const day1 = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(nowMs) });
  try {
    for (let i = 0; i < 12; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请记住我偏好简短。`));
    // 模拟 DSH 停机：时钟直接跨过当天 04:00，期间没有任何 tick
    { const d = new Date(nowMs); d.setDate(d.getDate() + 2); d.setHours(9, 0, 0, 0); nowMs = d.getTime(); }
    const first = await day1.startupCatchUp();
    assert.equal(first.ok, true);
    assert.equal(first.trigger, 'catchup', '跨过排期后启动 → 补跑');
    assert.ok(first.enqueued >= 1, '补跑把未提炼的原话入队');
    const jobsAfterCatchUp = jobsOf(env.store).length;
    assert.ok(jobsAfterCatchUp >= 1);
    const again = await day1.runDailyIfDue();
    assert.equal(again.skipped, 'not_due', '补跑后同一天内不再重复入队');
    assert.equal(jobsOf(env.store).length, jobsAfterCatchUp, '没有第二个批次');
    // 重启一次（新的 wiring 实例）：上次提炼时间已持久化，仍然不补跑
    const day2 = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0, now: () => new Date(nowMs) });
    try {
      const restart = await day2.startupCatchUp();
      assert.equal(restart.skipped, 'not_due', 'H1 重启后靠持久化的上次提炼时间判定，不重复补跑');
      assert.equal(jobsOf(env.store).length, jobsAfterCatchUp, '重启也没有新增批次任务');
      const meta = env.store.db.prepare("SELECT value FROM meta WHERE key = 'capture.lastBatchAt'").get();
      assert.ok(meta && typeof meta.value === 'string', 'H1 上次提炼时间持久化在 meta 表');
    } finally { day2.dispose(); }
  } finally { day1.dispose(); }
});

// —— M2：线路测试按真实提炼复现（同提示词结构 + 同输出上限），结果三态 ——
test('M2：probeLlm 与正式提炼同构——真实抽取提示词 + 输出上限 4000（不再 8 token），返回 usable/模型/耗时', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm();
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    const r = await wiring.probeLlm();
    assert.equal(r.ok, true);
    assert.equal(r.state, 'usable');
    assert.equal(r.model, 'fake-model');
    assert.ok(Number.isFinite(r.ms) && r.ms >= 0, '必须带耗时 ms');
    assert.equal(llm.calls.length, 1);
    const call = llm.calls[0];
    assert.equal(call.maxTokens, 4000, '输出上限必须与正式提炼一致');
    assert.notEqual(call.maxTokens, 8);
    assert.equal(call.json, true);
    assert.ok(call.system.includes('记忆管理员'), '用真实抽取 system，而非「只回复 OK」连接测试');
    assert.ok(call.user.includes('<conversation>'), '用真实 <conversation> 提示词结构');
    assert.ok(call.user.includes('我习惯把回答先给结论'), '发送两句话的迷你会话');
    assert.ok(call.user.includes('以后请用中文回复我'));
  } finally { wiring.dispose(); }
});

test('M2：probeLlm 输出被截断 → state=truncated，提示换模型/提高上限（不误报线路不可用）', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm({ error: new LLMError('TRUNCATED', 'DSH 内部模型输出达到 max_tokens 上限', { retryable: false }) });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    const r = await wiring.probeLlm();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'truncated');
    assert.equal(r.code, 'TRUNCATED');
    assert.match(r.message, /不适合提炼|提高上限/u);
    assert.equal(llm.calls[0].maxTokens, 4000);
  } finally { wiring.dispose(); }
});

test('M2：probeLlm 模型报错 → state=unavailable，人话原因透传', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const llm = fakeLlm({ error: new LLMError('PROVIDER_ERROR', 'llm-pi-ai: no credential for provider route "a2a"', { retryable: false }) });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, llm, intervalMs: 0 });
  try {
    const r = await wiring.probeLlm();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'unavailable');
    assert.equal(r.code, 'PROVIDER_ERROR');
    assert.match(r.message, /no credential/u);
  } finally { wiring.dispose(); }
});

test('M2：probeLlm 未配置线路 → state=unavailable/code=not_configured，不发请求', async () => {
  const env = makeEnv();
  const ctx = makeCtx({ workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: makeConfig({ llm: { provider: 'none' } }), intervalMs: 0 });
  try {
    const r = await wiring.probeLlm();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'unavailable');
    assert.equal(r.code, 'not_configured');
    assert.ok(String(r.message).length > 0);
  } finally { wiring.dispose(); }
});

// —— Q2：「跟随宿主默认」= 宿主内部通道（auxiliaryModel 共享默认），与当前会话所选 provider 无关 ——
function fakeAux(route = { provider: 'deepseek-account', model: 'deepseek-flash' }) {
  const seen = [];
  return {
    route, seen,
    async select(descriptor, warn, primary, signal) {
      seen.push({ descriptor, primary, signal });
      return { route: this.route, configure: (controls) => ({ ...controls, reasoningEffort: 'off' }) };
    },
  };
}

test('Q2：宿主当前模型是 a2a（第三方 provider）时，「跟随宿主默认」仍走宿主内部通道（辅助模型），不碰 a2a', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const aux = fakeAux();
  let selectionReads = 0;
  const a2a = { currentSelection: () => { selectionReads += 1; return { provider: 'a2a', model: 'WorkSwarm-DeepSeek-V4.1-Flash-1214' }; } };
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: a2a, auxiliaryModel: aux, workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, `第${i}句：请用中文回复我。`));
    await wiring.batchEnqueue();
    const res = await wiring.pump();
    assert.equal(res.processed, 1);
    assert.equal(dsh.calls.length, 1);
    assert.equal(dsh.calls[0].config.provider, 'deepseek-account', '必须走宿主内部通道，而不是当前会话的 a2a');
    assert.equal(dsh.calls[0].config.model, 'deepseek-flash');
    assert.equal(typeof dsh.calls[0].configure, 'function', 'configure 原样交给 prepareCall');
    assert.equal(aux.seen.length, 1);
    assert.equal(aux.seen[0].primary, undefined, '不把当前会话模型当 primary 传下去（候选都不可用时不悄悄回落到 a2a）');
    assert.equal(aux.seen[0].descriptor.defaultModel, 'auxiliary');
    assert.equal(selectionReads, 0, '跟随宿主默认时不再读取当前会话选择');
    assert.equal(jobsOf(env.store)[0].status, 'done');
    assert.equal(wiring.getHealth().llm.model, 'deepseek-flash', '状态快照回填内部通道解析出的模型');
    // 线路测试（probeLlm）与正式提炼同一条通道
    const probe = await wiring.probeLlm();
    assert.equal(probe.ok, true);
    assert.equal(probe.model, 'deepseek-flash');
    assert.equal(dsh.calls[1].config.provider, 'deepseek-account');
    assert.equal(selectionReads, 0);
  } finally { wiring.dispose(); }
});

test('Q2：宿主换模型（a2a → deepseek-official）后不重建 wiring，下一次调用重新解析仍走内部通道', async () => {
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const aux = fakeAux();
  let current = { provider: 'a2a', model: 'WorkSwarm-DeepSeek-V4.1-Flash-1214' };
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: { currentSelection: () => current }, auxiliaryModel: aux, workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, '第' + i + '句：请用中文回复我。'));
    await wiring.batchEnqueue();
    assert.equal((await wiring.pump()).processed, 1);
    assert.equal(dsh.calls[0].config.provider, 'deepseek-account');
    // 宿主把当前模型换成 DeepSeek 官方：不重建 wiring，下一次调用重新解析
    current = { provider: 'deepseek-official', model: 'deepseek-flash' };
    aux.route = { provider: 'deepseek-official', model: 'deepseek-flash' };
    for (let i = 10; i < 20; i += 1) ctx.emit('session/event', session(), userEvent(i, '第' + i + '句：请用中文回复我。'));
    await wiring.batchEnqueue();
    assert.equal((await wiring.pump()).processed, 1);
    assert.equal(dsh.calls[1].config.provider, 'deepseek-official', '每次调用重新解析，宿主换模型立即生效');
    assert.equal(dsh.calls[1].config.model, 'deepseek-flash');
    assert.equal(aux.seen.length, 2);
    assert.equal(wiring.getHealth().llm.model, 'deepseek-flash');
  } finally { wiring.dispose(); }
});

test('Q2：显式指定模型（llm.provider+model）优先于宿主内部通道；无 auxiliaryModel 服务时回落当前会话选择', async () => {
  // 显式 pinned：不调用 aux.select
  const env = makeEnv({ llm: { provider: 'deepseek', model: 'qwen-max' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const aux = fakeAux();
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: fakeSelection(), auxiliaryModel: aux, workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx.emit('session/event', session(), userEvent(i, '第' + i + '句：请用中文回复我。'));
    await wiring.batchEnqueue();
    assert.equal((await wiring.pump()).processed, 1);
    assert.equal(dsh.calls[0].config.provider, 'deepseek', '显式指定的模型照旧生效');
    assert.equal(dsh.calls[0].config.model, 'qwen-max');
    assert.equal(aux.seen.length, 0, '显式指定时不走宿主内部通道');
  } finally { wiring.dispose(); }
  // 无 auxiliaryModel 服务（旧宿主）：回落当前会话选择
  const env2 = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh2 = fakeDshService();
  const ctx2 = makeCtx({ llm: dsh2, agentDefaultModel: fakeSelection(), workingDirectory: projWd });
  const wiring2 = createWiring(ctx2, { store: env2.store, config: env2.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    for (let i = 0; i < 10; i += 1) ctx2.emit('session/event', session(), userEvent(i, '第' + i + '句：请用中文回复我。'));
    await wiring2.batchEnqueue();
    assert.equal((await wiring2.pump()).processed, 1);
    assert.equal(dsh2.calls[0].config.provider, 'deepseek');
    assert.equal(dsh2.calls[0].config.model, 'deepseek-chat');
  } finally { wiring2.dispose(); }
});

test('Q2：宿主内部通道解析失败 / 调不通时，线路测试与任务都报不可用 + 原因（不会测试可用、任务失败）', async () => {
  // 1) 解析失败（候选都不可用、primary 也未选）：测试直接报不可用 + 原因
  const env = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const dsh = fakeDshService();
  const aux = { async select() { const e = new Error('Select a primary model or set an auxiliary model.'); e.code = 'AUXILIARY_MODEL_UNAVAILABLE'; throw e; } };
  const ctx = makeCtx({ llm: dsh, agentDefaultModel: { currentSelection: () => ({ provider: 'a2a', model: 'WorkSwarm' }) }, auxiliaryModel: aux, workingDirectory: projWd });
  const wiring = createWiring(ctx, { store: env.store, config: env.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    const r = await wiring.probeLlm();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'unavailable');
    assert.equal(r.code, 'NOT_CONFIGURED');
    assert.match(String(r.message), /解析提炼模型失败/u);
    assert.match(String(r.message), /auxiliary model/u);
    assert.equal(dsh.calls.length, 0, '解析失败时不会去调 a2a');
  } finally { wiring.dispose(); }

  // 2) 解析成功但调不通（例如该 provider 没有凭证）：测试报不可用 + 原因；任务同一路径失败，错误码一致
  const env2 = makeEnv({ llm: { provider: 'auto' }, openai: { baseUrl: '', model: '' } });
  const failing = { calls: [], async prepareCall() { const e = new Error('llm-pi-ai: no credential for provider route "a2a"'); throw e; } };
  const aux2 = fakeAux({ provider: 'deepseek-account', model: 'deepseek-flash' });
  const ctx2 = makeCtx({ llm: failing, agentDefaultModel: { currentSelection: () => ({ provider: 'a2a', model: 'WorkSwarm' }) }, auxiliaryModel: aux2, workingDirectory: projWd });
  const wiring2 = createWiring(ctx2, { store: env2.store, config: env2.config, intervalMs: 0, now: () => new Date(T0MS) });
  try {
    const r = await wiring2.probeLlm();
    assert.equal(r.ok, false);
    assert.equal(r.state, 'unavailable');
    assert.equal(r.code, 'PROVIDER_ERROR');
    assert.match(String(r.message), /no credential/u);
    for (let i = 0; i < 10; i += 1) ctx2.emit('session/event', session(), userEvent(i, '第' + i + '句：请用中文回复我。'));
    await wiring2.batchEnqueue();
    await wiring2.pump();
    const job = jobsOf(env2.store)[0];
    assert.equal(job.status, 'failed');
    assert.match(String(job.last_error), /PROVIDER_ERROR/u, '任务与线路测试同一个错误码');
    assert.match(String(job.last_error), /no credential/u);
  } finally { wiring2.dispose(); }
});

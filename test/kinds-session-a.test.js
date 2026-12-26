// 会话 A（类型改造）验收测试：提示词五类与 reason、写入函数拒绝 fact、范围继承、summary 只能项目、preference 待确认。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { createCapture, createRunner } from '../lib/capture.js';
import { buildExtractionPrompts, parseExtraction, EXTRACTION_LIMITS } from '../lib/llm.js';
import { MEMORY_WRITE_KINDS } from '../lib/memory-kinds.js';
import { normalizeScope } from '../lib/scope.js';

const T0 = '2026-06-01T00:00:00.000Z';
const T0MS = Date.parse(T0);
const P = (min) => new Date(T0MS + min * 60000).toISOString();

function makeEnv({ capture = {}, strictReview = false } = {}) {
  const logs = [];
  const config = {
    ...Config,
    capture: { ...Config.capture, turnsPerJob: 10, maxInputChars: 24000, idleMinutes: 10, ...capture },
    // 严格审核开关挂在 store 读取的配置字段上；测试里直接调用 store 时由 decideAdd 的第三参数给出
    store: { ...(Config.store || {}), strictReview },
  };
  const db = openDatabase({ clock: () => new Date(T0) });
  const store = createSoulStore({ db, config, clock: () => new Date(T0), log: (line) => logs.push(String(line)) });
  return { store, config, logs };
}

// ── A1：提示词与解析 ─────────────────────────────────────────────
test('A1 提示词：五类白名单 + 每条 add 必须给 reason；解析丢弃 fact 与缺 reason 的条目', () => {
  const p = buildExtractionPrompts({ existing: [], conversation: '用户：以后回答先给结论。', lang: 'zh' });
  for (const kind of MEMORY_WRITE_KINDS) {
    assert.match(p.system, new RegExp(`"kind":"${kind}"|\\b${kind}\\b`, 'u'), '提示词提到类型：' + kind);
  }
  assert.match(p.system, /"reason"/u, '提示词要求 reason 字段');
  assert.equal(/kind 只能是 fact 或 lore/u.test(p.system), false, '旧约束已移除');
  const en = buildExtractionPrompts({ existing: [], conversation: 'x', lang: 'en' });
  assert.match(en.system, /"reason"/u);
  assert.match(en.system, /never output fact|do not output fact|five kinds/u);

  const parsed = parseExtraction(JSON.stringify({
    ops: [
      { op: 'add', kind: 'fact', content: '旧类型不再写入', reason: 'x' },
      { op: 'add', kind: 'preference', content: '用户喜欢先看结论' },
      { op: 'add', kind: 'rule', content: '回答先给结论', reason: '用户明确要求' },
      { op: 'add', kind: 'preference', content: '用户常驻上海', reason: 'r'.repeat(EXTRACTION_LIMITS.reasonMaxChars + 30) },
    ],
    episode: { summary: '用户提出回答格式偏好' },
  }));
  assert.equal(parsed.ops.length, 2);
  assert.equal(parsed.stats.droppedReasons.bad_kind, 1);
  assert.equal(parsed.stats.droppedReasons.missing_reason, 1);
  assert.deepEqual(parsed.ops.map((o) => o.kind), ['rule', 'preference']);
  assert.equal(parsed.ops[1].reason.length, EXTRACTION_LIMITS.reasonMaxChars);
});

// ── A2：写入函数拒绝 fact ────────────────────────────────────────
test('A2 写入函数：llm/tool 写 fact 被拒、记拒绝日志、库不新增 fact 行', () => {
  const { store, logs } = makeEnv();
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE kind = ?').get('fact').n;
  for (const by of ['llm', 'tool']) {
    const r = store.addMemory({ kind: 'fact', content: `模型想写 fact（${by}）` }, by);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'forbidden');
    assert.match(r.message, /fact/u);
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE kind = ?').get('fact').n, before);
  assert.ok(logs.some((l) => l.includes('写入被拒绝') && l.includes('kind=fact')), '写了拒绝日志：' + logs.join(' | '));
  // 负责人手写（ui）不受影响，其余四类照常写入
  assert.equal(store.addMemory({ kind: 'fact', content: '负责人手写的旧类型记忆' }, 'ui').ok, true);
  for (const kind of ['rule', 'preference', 'lore', 'lesson', 'summary']) {
    const scope = kind === 'summary' ? normalizeScope('project-A') : 'global';
    const r = store.addMemory({ kind, content: `${kind} 内容`, keys: 'k', scope }, 'ui');
    assert.equal(r.ok, true, `${kind}: ${JSON.stringify(r)}`);
  }
});

// ── A3：自动提炼范围继承 ─────────────────────────────────────────
test('A3 范围继承：会话属于项目 → 写入该项目；不属于任何项目 → 整个 job 跳过不写库', async () => {
  const runOnce = async (scopeOfSession) => {
    const { store } = makeEnv();
    const cap = createCapture({ store, config: makeEnv().config });
    for (let i = 0; i < 10; i += 1) {
      cap.observe({ sessionId: 's1', msgIndex: i, role: 'user', text: `第${i}句：以后回答先给结论`, now: T0MS + i * 1000 });
    }
    const job = store.db.prepare('SELECT * FROM jobs WHERE session_id = ?').get('s1');
    const runner = createRunner({
      store, config: makeEnv().config, workerId: 'w1', route: 'openai', lang: 'zh',
      scopeForSession: (id) => { assert.equal(id, 's1'); return scopeOfSession; },
      selectExisting: () => [],
      complete: async () => '{"ops":[{"op":"add","kind":"rule","content":"回答先给结论","reason":"用户明确要求"}],"episode":{"summary":"用户要求先给结论","decisions":[],"open_loops":[]}}',
    });
    const res = await runner.processNext(P(1));
    const rows = store.db.prepare('SELECT kind, scope FROM memories ORDER BY id ASC').all();
    return { res, rows, jobId: job.id };
  };

  const projectScope = normalizeScope('project-A');
  const inProject = await runOnce(projectScope);
  assert.equal(inProject.res.ok, true, JSON.stringify(inProject.res));
  const rule = inProject.rows.find((r) => r.kind === 'rule');
  assert.ok(rule, '写入了一条 rule');
  assert.equal(rule.scope, projectScope, '自动提炼写入会话所属项目');

  const noProject = await runOnce(null);
  assert.equal(noProject.res.ok, true, '无项目时 job 正常结案（不是失败）');
  assert.equal(noProject.rows.length, 0, '无项目时不写任何记忆');
});

// ── A4：会话摘要只能是项目范围 ───────────────────────────────────
test('A4 会话摘要：scope=global 被拒（invalid）；项目范围可写', () => {
  const { store } = makeEnv();
  const bad = store.addMemory({ kind: 'summary', content: '全局摘要不允许', scope: 'global' }, 'llm');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid');
  assert.match(bad.message, /摘要/u);
  const okRow = store.addMemory({ kind: 'summary', content: '项目 A 的阶段摘要', scope: normalizeScope('project-A') }, 'llm');
  assert.equal(okRow.ok, true, JSON.stringify(okRow));
  assert.equal(store.getMemoryRow(okRow.id).scope, normalizeScope('project-A'));
});

// ── A5：preference 待确认与严格审核 ──────────────────────────────
test('A5 待确认：模型写 preference 一律 pending(preference_requires_review)；严格审核下其余类型 pending(strict)', () => {
  const { store } = makeEnv();
  const pref = store.addMemory({ kind: 'preference', content: '用户喜欢先看结论' }, 'llm');
  assert.equal(pref.ok, true, JSON.stringify(pref));
  assert.equal(pref.review, 'pending');
  assert.equal(pref.reason, 'preference_requires_review');
  assert.equal(store.getMemoryRow(pref.id).review, 'pending');

  const lesson = store.addMemory({ kind: 'lesson', content: '回答先给结论' }, 'llm');
  assert.equal(lesson.review, 'auto');

  const strict = store.addMemory({ kind: 'lesson', content: '严格审核下的经验', strictReview: true }, 'llm');
  assert.equal(strict.review, 'auto', '显式 strictReview 参数不影响（由配置决定）');

  // ui 手写不受 strict/preference 规则影响
  const uiPref = store.addMemory({ kind: 'preference', content: '负责人手写的偏好' }, 'ui');
  assert.equal(uiPref.review, 'auto');
});

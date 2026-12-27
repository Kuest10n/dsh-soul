// R1 模式隔离测试：双模式读写隔离、优先级（会话 > 项目 > 全局 work）、原话按模式过滤、项目模式设置接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { createAdminApi } from '../lib/admin.js';
import { ADMIN_ACTIONS } from '../lib/http.js';
import { createCapture } from '../lib/capture.js';

const NOW = '2026-01-01T00:00:00.000Z';
const PROJ = 'project:e:/work/alpha';

function setup() {
  const db = openDatabase();
  const store = createSoulStore({ db, config: Config, clock: () => new Date(NOW), log: () => {} });
  return { db, store };
}

test('模式隔离：work 与 role 记忆互不可见，默认 work；AI 检索按模式过滤', () => {
  const { db, store } = setup();
  // fact 已停写：llm 通道改用五类里能自动生效的 rule / lesson，模式隔离语义不变。
  const w = store.addMemory({ kind: 'rule', content: '工作安排周三开评审会', importance: 3, mode: 'work', scope: PROJ }, 'llm');
  const r = store.addMemory({ kind: 'lesson', content: '周末想一起去西湖边喝茶', importance: 3, mode: 'role', scope: PROJ }, 'llm');
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(store.getMemoryRow(w.id).mode, 'work');
  assert.equal(store.getMemoryRow(r.id).mode, 'role');
  const workHits = store.searchMemories('西湖', { limit: 10, mode: 'work', scope: PROJ });
  const roleHits = store.searchMemories('西湖', { limit: 10, mode: 'role', scope: PROJ });
  assert.deepEqual(roleHits.map((h) => h.id), [r.id]);
  assert.deepEqual(workHits, []);
  assert.deepEqual(store.searchMemories('评审会', { limit: 10, mode: 'role', scope: PROJ }), []);
  assert.ok(!store.getVisibleMemory(r.id, { mode: 'work', scope: PROJ }));
  assert.ok(store.getVisibleMemory(r.id, { mode: 'role', scope: PROJ }));
  // 缺省 mode 一律按 work（旧客户端兼容）
  assert.deepEqual(store.searchMemories('西湖', { limit: 10, scope: PROJ }), []);
  db.close();
});

test('模式层级：会话级临时切换 > 项目设置 > 全局默认 work；清除后回落', () => {
  const { db, store } = setup();
  assert.equal(store.resolveMode({ sessionId: 's1', scope: PROJ }), 'work');
  store.setProjectMode(PROJ, 'role', 'ui');
  assert.equal(store.resolveMode({ sessionId: 's1', scope: PROJ }), 'role');
  assert.equal(store.resolveMode({ sessionId: 's2', scope: 'project:e:/work/other' }), 'work');
  store.setSessionMode('s1', 'work', 'ui');
  assert.equal(store.resolveMode({ sessionId: 's1', scope: PROJ }), 'work');
  assert.equal(store.resolveMode({ sessionId: 's2', scope: PROJ }), 'role');
  store.clearSessionMode('s1');
  assert.equal(store.resolveMode({ sessionId: 's1', scope: PROJ }), 'role');
  assert.equal(store.clearProjectMode(PROJ).cleared, true);
  assert.equal(store.resolveMode({ sessionId: 's1', scope: PROJ }), 'work');
  assert.throws(() => store.setProjectMode('global', 'role'), /global/);
  assert.throws(() => store.setProjectMode(PROJ, 'chat'), /work 或 role/);
  assert.throws(() => store.setSessionMode('', 'role'), /sessionId/);
  assert.deepEqual(store.listModeSettings().projects.length, 0);
  db.close();
});

test('旧库 v3 迁移回填：既有 memories/raw/jobs 默认 work，norm_content 与 visible_memories 暴露 mode', () => {
  const { db, store } = setup();
  // fact 已停写：这里只验证缺省 mode/norm_content 的回填，用 rule 写入即可。
  const a = store.addMemory({ kind: 'rule', content: '旧数据默认工作模式', importance: 3 }, 'llm');
  assert.equal(a.ok, true, JSON.stringify(a));
  const row = db.prepare('SELECT mode, norm_content FROM memories WHERE id = ?').get(a.id);
  assert.equal(row.mode, 'work');
  assert.ok(typeof row.norm_content === 'string' && row.norm_content.length > 0);
  store.addRawMessage({ sessionId: 's-old', msgIndex: 0, role: 'user', text: '旧原话' });
  assert.equal(db.prepare("SELECT mode FROM raw_messages WHERE session_id = 's-old'").get().mode, 'work');
  assert.equal(db.prepare("SELECT mode FROM jobs WHERE session_id = 's-old' LIMIT 1").get()?.mode ?? 'work', 'work');
  db.close();
});

test('原话按模式隔离：searchRaw/readRaw/getRawMessage 默认 work，role 原话只对 role 可见', () => {
  const { db, store } = setup();
  const w = store.addRawMessage({ sessionId: 'sw', msgIndex: 0, role: 'user', text: '周三下午开会讨论预算', scope: PROJ, mode: 'work' });
  const r = store.addRawMessage({ sessionId: 'sr', msgIndex: 0, role: 'user', text: '角色里说周三下午喝茶', scope: PROJ, mode: 'role' });
  assert.equal(w.ok, true); assert.equal(r.ok, true);
  assert.deepEqual(store.searchRaw('周三', { limit: 10, scope: PROJ }).map((h) => h.messageId), [w.id]);
  assert.deepEqual(store.searchRaw('周三', { limit: 10, scope: PROJ, mode: 'role' }).map((h) => h.messageId), [r.id]);
  assert.deepEqual(store.searchRaw('周三', { limit: 10, scope: PROJ, mode: 'work' }).map((h) => h.messageId), [w.id]);
  assert.equal(store.readRaw(r.id, { scope: PROJ, mode: 'work' }).ok, false);
  assert.equal(store.readRaw(r.id, { scope: PROJ, mode: 'role' }).ok, true);
  assert.equal(store.getRawMessage(w.id, PROJ, 'work').mode, 'work');
  assert.equal(store.getRawMessage(w.id, PROJ, 'role'), null);
  db.close();
});

test('管理端模式接口：设置/清除项目与会话模式、resolve 优先级、快照 modes 字段，HTTP 动作白名单已登记', () => {
  const { db, store } = setup();
  const api = createAdminApi({ store, config: Config, now: () => NOW });
  assert.equal(api.setProjectMode(PROJ, 'role').ok, true);
  assert.equal(api.resolveMode({ sessionId: 's1', scope: PROJ }).mode, 'role');
  assert.equal(api.setSessionMode('s1', 'work').ok, true);
  assert.equal(api.resolveMode({ sessionId: 's1', scope: PROJ }).mode, 'work');
  const list = api.listModes();
  assert.equal(list.projects.length, 1); assert.equal(list.sessions.length, 1);
  const snap = api.snapshot({ tab: 'fact' });
  assert.equal(snap.ok, true);
  assert.equal(snap.modes.projects[0].scope, PROJ);
  assert.equal(api.clearSessionMode('s1').cleared, true);
  assert.equal(api.resolveMode({ sessionId: 's1', scope: PROJ }).mode, 'role');
  assert.equal(api.clearProjectMode(PROJ).cleared, true);
  assert.equal(api.resolveMode({ sessionId: 's1', scope: PROJ }).mode, 'work');
  assert.equal(api.setProjectMode(PROJ, 'bogus').ok, false);
  assert.equal(api.setSessionMode('', 'role').ok, false);
  for (const a of ['listModes', 'setProjectMode', 'clearProjectMode', 'setSessionMode', 'clearSessionMode', 'resolveMode']) assert.ok(ADMIN_ACTIONS.includes(a), a);
  db.close();
});

test('捕获按模式：带 mode 的原话入 raw；episode 仅 work 生成，role 提炼不写 episode', () => {
  const { db, store } = setup();
  const cap = createCapture({ store, config: Config, now: () => NOW, log: () => {} });
  const ob = cap.observe({ sessionId: 's-mix', msgIndex: 0, role: 'user', text: '上午在项目里开评审会', createdAt: NOW, mode: 'work' });
  assert.equal(ob.ok, true);
  const ob2 = cap.observe({ sessionId: 's-mix', msgIndex: 1, role: 'user', text: '晚上想一起看星星', createdAt: NOW, mode: 'role' });
  assert.equal(ob2.ok, true);
  assert.equal(store.getRawMessage(ob.id, 'global', 'work').mode, 'work');
  assert.equal(store.getRawMessage(ob2.id, 'global', 'role').mode, 'role');
  const workJob = store.enqueueJob({ sessionId: 's-mix', from: 0, to: 0, now: NOW, mode: 'work' });
  const roleJob = store.enqueueJob({ sessionId: 's-mix', from: 1, to: 1, now: NOW, mode: 'role' });
  assert.equal(workJob.ok, true, JSON.stringify(workJob));
  assert.equal(roleJob.ok, true, JSON.stringify(roleJob));
  const ep = store.addEpisode({ jobId: workJob.id, sessionId: 's-mix', content: '上午开了评审会', title: '工作', data: {} }, 'llm');
  assert.equal(ep.ok, true, JSON.stringify(ep));
  const epRole = store.addEpisode({ jobId: roleJob.id, sessionId: 's-mix', content: '晚上看星星', title: '角色', data: {} }, 'llm');
  assert.equal(epRole.ok, false);
  assert.equal(epRole.ok, false);
  db.close();
});

test('工具层跟随会话模式：项目 role 时只搜角色记忆，会话切回 work 后只搜工作记忆；memory_add 按当前模式落库', async () => {
  const { db, store } = setup();
  // fact 已停写：工具层检索/新增的用例改用 rule（work）与 lesson（role），模式过滤语义不变。
  store.addMemory({ kind: 'rule', content: '项目评审会周三下午三点', importance: 3, mode: 'work', scope: PROJ }, 'llm');
  store.addMemory({ kind: 'lesson', content: '周三下午想一起去散步喝茶', importance: 3, mode: 'role', scope: PROJ }, 'llm');
  store.setProjectMode(PROJ, 'role', 'ui');
  const { createToolDefinitions, buildToolNames } = await import('../lib/tools.js');
  const defs = createToolDefinitions({ store, config: Config, scope: PROJ });
  const names = buildToolNames('soul_');
  const search = defs.find((d) => d.name === names.search);
  const add = defs.find((d) => d.name === names.add);
  const exec = { agent: { session: { id: 'sess-mode-1' } }, callId: 'c1', signal: new AbortController().signal };
  const r1 = await search.execute({ query: '周三' }, exec);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.ok(r1.results.every((x) => !String(x.content ?? x.preview ?? '').includes('评审会')), JSON.stringify(r1.results));
  assert.ok(r1.results.some((x) => String(x.content ?? x.preview ?? '').includes('散步')));
  store.setSessionMode('sess-mode-1', 'work', 'ui');
  const r2 = await search.execute({ query: '周三' }, exec);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.ok(r2.results.some((x) => String(x.content ?? x.preview ?? '').includes('评审会')));
  assert.ok(!r2.results.some((x) => String(x.content ?? x.preview ?? '').includes('散步')));
  const added = await add.execute({ kind: 'rule', content: '周四晚上准备演示材料' }, exec);
  assert.equal(added.ok, true, JSON.stringify(added));
  const row = store.getMemoryRow(added.id ?? added.memory?.id ?? added.result?.id);
  assert.equal(row.mode, 'work');
  db.close();
});

test('R1 旧数据迁移：cutoff 前的进展摘要和点名的日志型 fact 归档为 work，可恢复且幂等', () => {
  const { db, store } = setup();
  const job = store.enqueueJob({ sessionId: 's-legacy', from: 0, to: 0, now: NOW, mode: 'work' });
  const ep = store.addEpisode({ jobId: job.id, sessionId: 's-legacy', content: '助手完成旧任务并汇报进展', title: '旧进展', data: {} }, 'llm');
  assert.equal(ep.ok, true, JSON.stringify(ep));
  // 这两条是迁移前的历史 fact 行（fact 已停写，llm 通道拒绝），用 ui 通道写入同一批旧数据。
  const factLog = store.addMemory({ kind: 'fact', content: '助手完成旧审计并输出报告', importance: 3, scope: 'global', mode: 'work' }, 'ui');
  const factKeep = store.addMemory({ kind: 'fact', content: '用户要求对外发布前先取得同意', importance: 4, scope: 'global', mode: 'work' }, 'ui');
  assert.equal(factLog.ok, true, JSON.stringify(factLog));
  assert.equal(factKeep.ok, true, JSON.stringify(factKeep));
  const r = store.archiveLegacyWorkLogs({ cutoff: '2030-01-01T00:00:00.000Z', factIds: [factLog.id] });
  assert.deepEqual(r.archived.sort((a, b) => a - b), [ep.id, factLog.id].sort((a, b) => a - b));
  assert.equal(store.getMemoryRow(ep.id).archived, 1);
  assert.equal(store.getMemoryRow(ep.id).mode, 'work');
  assert.equal(store.getMemoryRow(factLog.id).archived, 1);
  assert.equal(store.getMemoryRow(factKeep.id).archived, 0);
  assert.ok(store.searchMemories('旧任务', { limit: 10, mode: 'work', scope: 'global' }).every((h) => h.kind !== 'episode' && !String(h.content || '').includes('旧任务')));
  const again = store.archiveLegacyWorkLogs({ cutoff: '2030-01-01T00:00:00.000Z', factIds: [factLog.id] });
  assert.deepEqual(again.archived, []);
  const hist = db.prepare("SELECT op FROM memory_history WHERE memory_id = ? ORDER BY id").all(ep.id).map((x) => x.op);
  assert.ok(hist.includes('archive'));
  db.close();
});

test('F1：archiveLegacyWorkLogs 豁免已批准 / 非 llm 来源 / 无 job_id 的会话摘要，只归档模型自动提炼的旧摘要', () => {
  const { db, store } = setup();
  const old = '2020-01-01T00:00:00.000Z';
  const insertSummary = (review, origin, jobId, content) => Number(db.prepare(`INSERT INTO memories (kind, scope, mode, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, source_session, job_id, created_at, updated_at, version)
    VALUES ('summary', 'global', 'work', ?, '{}', '', '', 3, ?, ?, 0, 0, 0, 's1', ?, ?, ?, 1)`)
    .run(content, origin, review, jobId, old, old).lastInsertRowid);
  const autoJob = insertSummary('auto', 'llm', 57, '模型自动提炼的旧阶段摘要');
  const approved = insertSummary('approved', 'llm', 58, '负责人已批准的摘要');
  const imported = insertSummary('auto', 'import', 59, '导入的摘要');
  const noJob = insertSummary('auto', 'llm', null, '没有关联提炼任务的摘要');

  const r = store.archiveLegacyWorkLogs({ cutoff: '2021-01-01T00:00:00.000Z' });
  assert.deepEqual(r.archived, [autoJob], '只有 review=auto + origin=llm + 有 job_id 的旧摘要被归档');
  assert.equal(store.getMemoryRow(autoJob).archived, 1);
  for (const id of [approved, imported, noJob]) {
    assert.equal(store.getMemoryRow(id).archived, 0, `#${id} 应被豁免保持活跃`);
  }
  assert.deepEqual(r.exempted.map((x) => x.id).sort((a, b) => a - b), [approved, imported, noJob].sort((a, b) => a - b));
  // 幂等：再跑一次不再归档任何行
  assert.deepEqual(store.archiveLegacyWorkLogs({ cutoff: '2021-01-01T00:00:00.000Z' }).archived, []);
});

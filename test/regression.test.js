// M1 复核修复回归测试（F1/F2/F3）与 listMemories 读取接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { normalizeScope } from '../lib/scope.js';
import { TRANSFER_SCHEMA_VERSION } from '../lib/store/transfer.js';

const T0 = '2026-06-01T00:00:00.000Z';

function makeStore() {
  const db = openDatabase({ clock: () => new Date(T0) });
  return createSoulStore({ db, config: Config, clock: () => new Date(T0), log: () => {} });
}

test('F1：normalizeScope 对已带 project: 前缀的 scope 幂等', () => {
  const first = normalizeScope('E:\\Work\\Proj\\', 'win32');
  assert.equal(first, 'project:e:/work/proj');
  assert.equal(normalizeScope(first, 'win32'), first);
  assert.equal(normalizeScope('project:e:/work/proj', 'win32'), first);
  assert.equal(normalizeScope('  project:E:/Work/Proj/  ', 'win32'), first);
  const lx = normalizeScope('/home/User/Proj/', 'linux');
  assert.equal(normalizeScope(lx, 'linux'), lx);
  assert.throws(() => normalizeScope('project:   '), TypeError);
});

test('F2：updateMemory 改 profile keys 撞已有活跃 profile 返回 profile_exists 且不改库', () => {
  const store = makeStore();
  const user = store.addMemory({ kind: 'profile', keys: 'user', content: '画像A：用户偏好简洁' }, 'ui');
  const persona = store.addMemory({ kind: 'profile', keys: 'persona', content: '画像B：助手温和' }, 'ui');
  assert.equal(user.ok, true);
  assert.equal(persona.ok, true);
  const before = store.getMemoryRow(persona.id);
  const res = store.updateMemory(persona.id, { keys: 'user' }, 1, 'ui');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'profile_exists');
  assert.equal(res.existingId, user.id);
  const after = store.getMemoryRow(persona.id);
  assert.equal(after.keys, 'persona');
  assert.equal(after.version, before.version);
  // 未改 keys 的正常修改仍然允许
  const okPatch = store.updateMemory(persona.id, { content: '画像B：助手温和耐心' }, 1, 'ui');
  assert.equal(okPatch.ok, true);
});

test('F2 补充：改成已被占用的 keys 始终被拦截（含仅改 content）', () => {
  const store = makeStore();
  store.addMemory({ kind: 'profile', keys: 'user', content: '画像A' }, 'ui');
  const p = store.addMemory({ kind: 'profile', keys: 'persona', content: '画像B' }, 'ui');
  const res = store.updateMemory(p.id, { keys: 'user', content: '画像B2' }, 1, 'ui');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'profile_exists');
});

test('F3：importAll 遇 profile 同 (scope, keys) 冲突计入 skipped，不中断整批', () => {
  const store = makeStore();
  store.addMemory({ kind: 'profile', keys: 'user', content: '已有画像：用户偏好简洁' }, 'ui');
  const payload = {
    schemaVersion: TRANSFER_SCHEMA_VERSION,
    exportedAt: T0,
    memories: [
      { kind: 'profile', scope: 'global', keys: 'user', content: '导入画像：完全不同的内容', importance: 4 },
      { kind: 'fact', scope: 'global', keys: '', content: '导入事实：新的合法事实', importance: 3 },
    ],
    raw: [],
  };
  const res = store.importAll(payload);
  assert.equal(res.ok, true);
  assert.equal(res.added, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.invalid, 0);
  const rows = store.listMemories({ scope: 'global' }).items;
  assert.equal(rows.length, 2);
  const facts = rows.filter((r) => r.kind === 'fact');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].review, 'pending');
  const profiles = rows.filter((r) => r.kind === 'profile');
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].content, '已有画像：用户偏好简洁');
});

test('listMemories：过滤 scope/kind/pinned/archived/review、include global、排序与 dataObj', () => {
  const store = makeStore();
  const scopeA = normalizeScope('E:\\work\\projA', 'win32');
  store.addMemory({ kind: 'profile', keys: 'user', content: '全局用户画像' }, 'ui');
  store.addMemory({ kind: 'profile', keys: 'user', scope: scopeA, content: '项目A用户画像' }, 'ui');
  const ep = store.addMemory({ kind: 'episode', content: '进展摘要', data: { summary: '进展摘要', decisions: ['d1'], open_loops: ['o1'] }, scope: scopeA, importance: 3 }, 'ui');
  store.addMemory({ kind: 'fact', content: '待确认事实', scope: scopeA }, 'import');
  const arch = store.addMemory({ kind: 'fact', content: '归档事实', scope: scopeA }, 'ui');
  store.archiveMemory(arch.id, true, 'ui');
  assert.equal(ep.ok, true);
  const visibleA = store.listMemories({ scope: scopeA, archived: false }).items;
  assert.ok(visibleA.some((r) => r.content === '项目A用户画像'));
  assert.ok(visibleA.some((r) => r.content === '全局用户画像'), '项目 scope 列表包含 global');
  assert.ok(!visibleA.some((r) => r.content === '归档事实'));
  assert.equal(visibleA.length, 4);
  const profilesGlobal = store.listMemories({ scope: 'global', kind: 'profile', archived: false }).items;
  assert.equal(profilesGlobal.length, 1, "scope='global' 只看 global");
  assert.equal(profilesGlobal[0].content, '全局用户画像');
  const all = store.listMemories({}).items;
  assert.equal(all.length, 5);
  const total = store.listMemories({ limit: 2 }).total;
  assert.equal(total, 5);
  const epRow = store.listMemories({ kind: 'episode', scope: scopeA }).items[0];
  assert.deepEqual(epRow.dataObj, { summary: '进展摘要', decisions: ['d1'], open_loops: ['o1'] });
  assert.throws(() => store.listMemories(null), TypeError);
  assert.throws(() => store.listMemories({ pinned: 'yes' }), TypeError);
});

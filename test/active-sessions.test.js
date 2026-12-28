import test from 'node:test';
import assert from 'node:assert/strict';
import { createActiveSessionTracker } from '../lib/active-sessions.js';

function fakeCtx({ listSessions, hasOn = true } = {}) {
  const handlers = new Map();
  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      if (!listSessions) return undefined;
      return { listSessions };
    },
    on(name, fn) {
      handlers.set(name, fn);
      return () => { handlers.delete(name); };
    },
  };
  if (!hasOn) delete ctx.on;
  return { ctx, handlers };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('active-sessions: 快照只保留合法 header.id，并随刷新更新', async () => {
  let list = [
    { header: { id: 's1' } },
    { header: { id: 's2' }, live: true },
    { header: { id: '' } },
    { header: {} },
    null,
    'junk',
  ];
  const { ctx } = fakeCtx({ listSessions: async () => list });
  const tracker = createActiveSessionTracker(ctx, { timer: false });
  await tracker.refresh();
  assert.deepEqual([...tracker.activeSessionIds()].sort(), ['s1', 's2']);
  assert.equal(tracker.status().available, true);
  assert.equal(tracker.status().count, 2);

  list = [{ header: { id: 's3' } }];
  await tracker.refresh();
  assert.deepEqual([...tracker.activeSessionIds()], ['s3']);
  tracker.dispose();
});

test('active-sessions: 服务缺失、抛错或返回非数组时不可用（null 而非空集合）', async () => {
  const missing = createActiveSessionTracker(fakeCtx().ctx, { timer: false });
  await missing.refresh();
  assert.equal(missing.activeSessionIds(), null);
  missing.dispose();

  const failing = createActiveSessionTracker(fakeCtx({ listSessions: async () => { throw new Error('boom'); } }).ctx, { timer: false });
  await failing.refresh();
  assert.equal(failing.activeSessionIds(), null);
  assert.match(failing.status().lastError, /listSessions 失败/);
  failing.dispose();

  const bad = createActiveSessionTracker(fakeCtx({ listSessions: async () => ({ not: 'array' }) }).ctx, { timer: false });
  await bad.refresh();
  assert.equal(bad.activeSessionIds(), null);
  bad.dispose();
});

test('active-sessions: 快照超过 maxAgeMs 后返回 null，刷新后恢复', async () => {
  let now = 1_000_000;
  const { ctx } = fakeCtx({ listSessions: async () => [{ header: { id: 's1' } }] });
  const tracker = createActiveSessionTracker(ctx, { timer: false, maxAgeMs: 100, now: () => now });
  await tracker.refresh();
  assert.deepEqual([...tracker.activeSessionIds()], ['s1']);
  now += 100;
  assert.deepEqual([...tracker.activeSessionIds()], ['s1']);
  now += 1;
  assert.equal(tracker.activeSessionIds(), null);
  await tracker.refresh();
  assert.deepEqual([...tracker.activeSessionIds()], ['s1']);
  tracker.dispose();
});

test('active-sessions: 刷新期间通过 session/event 观察到的会话并入快照', async () => {
  const d = deferred();
  const { ctx, handlers } = fakeCtx({ listSessions: () => d.promise });
  const tracker = createActiveSessionTracker(ctx, { timer: false });
  const handler = handlers.get('session/event');
  assert.equal(typeof handler, 'function');
  // 列表快照尚未返回时，一个新会话发出了事件
  handler({ header: { id: 's-new' } }, { type: 'user/message' });
  d.resolve([{ header: { id: 's-old' } }]);
  const ok = await tracker.refresh();
  assert.equal(ok, true);
  assert.deepEqual([...tracker.activeSessionIds()].sort(), ['s-new', 's-old']);
  // 刷新完成后新事件立即并入当前快照，避免下一次同步删除误判
  handler({ id: 's-later' }, { type: 'assistant/message' });
  assert.deepEqual([...tracker.activeSessionIds()].sort(), ['s-later', 's-new', 's-old']);
  tracker.dispose();
});

test('active-sessions: 刷新失败时保留已有快照；dispose 摘监听、清快照并忽略在飞结果', async () => {  let fail = false;
  const { ctx, handlers } = fakeCtx({
    listSessions: async () => {
      if (fail) throw new Error('temporary failure');
      return [{ header: { id: 's1' } }];
    },
  });
  const tracker = createActiveSessionTracker(ctx, { timer: false });
  await tracker.refresh();
  fail = true;
  await tracker.refresh();
  assert.deepEqual([...tracker.activeSessionIds()], ['s1']);

  tracker.dispose();
  assert.equal(tracker.activeSessionIds(), null);
  assert.equal(handlers.has('session/event'), false);

  const d = deferred();
  const second = createActiveSessionTracker(fakeCtx({ listSessions: () => d.promise }).ctx, { timer: false });
  second.dispose();
  d.resolve([{ header: { id: 's2' } }]);
  await d.promise;
  assert.equal(second.activeSessionIds(), null);
});

// M4：标题在内存快照里（不落库），随刷新更新，过期返回 null。
test('active-sessions: sessionTitles 从宿主会话列表取标题与时间（不落库），过期返回 null', async () => {
  let now = 1_000_000;
  const list = [
    { header: { id: 's1', title: '整理会议纪要', updatedAt: '2026-12-28T10:00:00.000Z' } },
    { header: { id: 's2' } },
    { id: 's3', title: '顶层标题' },
  ];
  const { ctx } = fakeCtx({ listSessions: async () => list });
  const tracker = createActiveSessionTracker(ctx, { timer: false, maxAgeMs: 100, now: () => now });
  await tracker.refresh();
  const m = tracker.sessionTitles();
  assert.equal(m.get('s1').title, '整理会议纪要');
  assert.equal(m.get('s1').updatedAt, '2026-12-28T10:00:00.000Z');
  assert.equal(m.has('s2'), false, '既无标题也无时间的不进表');
  assert.equal(m.get('s3').title, '顶层标题');
  now += 101;
  assert.equal(tracker.sessionTitles(), null, '过期后返回 null');
  tracker.dispose();
  assert.equal(tracker.sessionTitles(), null);
});

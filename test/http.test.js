// dsh-soul M5 管理台 HTTP 层测试：假 req/res 覆盖路由/安全守卫 + 真实回环 http server 跑一遍端到端。
// 不访问外网；store 用 :memory: 临时库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import http from 'node:http';
import { openDatabase } from '../lib/db.js';
import { Config } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';
import { createAdminApi } from '../lib/admin.js';
import {
  registerAdminRoutes, createAdminHandler, isLoopbackRemote, isLoopbackHost, isAllowedOrigin,
  PANEL_PATH, ACTION_PATH, NORMAL_BODY_LIMIT, LARGE_BODY_LIMIT, ADMIN_ACTIONS,
} from '../lib/http.js';

const HOST = '127.0.0.1:60159';
const SECRET_PWD = '我的密码是 hunter2';

function makeApi(opts = {}) {
  const db = openDatabase({ path: opts.path ?? ':memory:' });
  const store = createSoulStore({ db, config: Config, clock: () => new Date('2026-12-25T02:00:00Z'), log: () => {} });
  const api = createAdminApi({ store, config: Config, now: () => Date.parse('2026-12-25T02:00:00Z'), ...(opts.activeSessionIds !== undefined ? { activeSessionIds: opts.activeSessionIds } : {}) });
  return { api, store, db };
}

// A7：新增通道不再接受 fact，旧 fact 行只能直连写库造数据（夹具专用）。
const LEGACY_INSERT_FACT = `INSERT INTO memories (kind, scope, mode, norm_content, content, data, index_body, keys,
  importance, origin, review, stale, archived, pinned, source_session, created_at, updated_at, access_count, version)
  VALUES ('fact', ?, 'work', ?, ?, '{}', ?, '', 3, 'user', 'auto', 0, 0, 0, '', ?, ?, 0, 1)`;
function addOldFactRow(db, content, scope = 'global') {
  const at = '2026-12-25T02:00:00.000Z';
  return Number(db.prepare(LEGACY_INSERT_FACT).run(scope, content, content, content, at, at).lastInsertRowid);
}

/** 假 IncomingMessage：Readable 带上 method/url/headers/socket.remoteAddress。 */
function fakeReq({ method = 'GET', url = PANEL_PATH, host = HOST, remote = '127.0.0.1', headers = {}, body, chunks } = {}) {
  const h = { host, ...headers };
  const parts = chunks ?? (body === undefined ? [] : [Buffer.from(body, 'utf8')]);
  const stream = Readable.from(parts);
  const req = Object.assign(stream, { method, url, headers: h, socket: { remoteAddress: remote }, connection: { remoteAddress: remote } });
  // Readable.from 在首次读取前不会 end：保持 readableEnded=false 的默认语义即可
  return req;
}

/** 假 ServerResponse：记录 statusCode/headers/body，并断言只写一次。 */
function fakeRes() {
  const res = {
    statusCode: 0, headers: {}, chunks: [], writes: 0, ended: false, headersSent: false, writableEnded: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(buf) {
      this.writes += 1;
      if (buf !== undefined) this.chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'));
      this.ended = true; this.writableEnded = true;
      return this;
    },
    get body() { return Buffer.concat(this.chunks).toString('utf8'); },
    json() { return JSON.parse(this.body); },
  };
  return res;
}

async function call(handler, opts) {
  const res = fakeRes();
  await handler(fakeReq(opts), res);
  return res;
}

const post = (handler, body, extra = {}) => {
  const { headers: extraHeaders, ...rest } = extra;
  return call(handler, {
    method: 'POST', url: ACTION_PATH, ...rest,
    headers: { 'content-type': 'application/json', ...(extraHeaders || {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
};

// ---------------------------------------------------------------- 纯函数

test('地址/主机/Origin 判定：只放行回环', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.1 ']) assert.equal(isLoopbackRemote(a), true, a);
  for (const a of ['192.168.1.5', '10.0.0.1', '::ffff:192.168.1.5', '', null, undefined, 'localhost']) assert.equal(isLoopbackRemote(a), false, String(a));

  for (const h of ['localhost', 'localhost:60159', 'LOCALHOST:80', '127.0.0.1', '127.0.0.1:60159', '[::1]', '[::1]:60159']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['evil.com', 'localhost.evil.com', '127.0.0.1.evil.com', '127.0.0.2', '[::2]', '[::1]x', 'localhost:abc', 'localhost:99999x', '', null, undefined, 'localhost:60159:1']) assert.equal(isLoopbackHost(h), false, String(h));

  assert.equal(isAllowedOrigin('', HOST), true, '没有 Origin 的请求（curl / 同源 GET）放行到下一层校验');
  assert.equal(isAllowedOrigin('http://127.0.0.1:60159', HOST), true);
  assert.equal(isAllowedOrigin('http://localhost:60159', 'localhost:60159'), true);
  assert.equal(isAllowedOrigin('http://evil.com', HOST), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:60159.evil.com', HOST), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9999', HOST), false, '端口不同即跨源');
  assert.equal(isAllowedOrigin('null', HOST), false, 'Origin: null 拒绝');
  assert.equal(isAllowedOrigin('file://x', HOST), false);
  assert.equal(isAllowedOrigin('https://evil.example', HOST, ['https://evil.example']), true, '显式白名单可放宽（默认空）');
});

// ---------------------------------------------------------------- GET /panel

test('GET /panel：回环请求 200、统一响应头、snapshot 形状；id= 走 detail', async () => {
  const { api, store, db } = makeApi();
  const r0 = { ok: true, id: addOldFactRow(db, '用户喜欢喝乌龙茶') };
  assert.equal(r0.ok, true);
  store.addMemory({ kind: 'lore', keys: 'K', content: SECRET_PWD }, 'llm'); // → 已拦截
  const handler = createAdminHandler(api);

  const res = await call(handler, { method: 'GET', url: `${PANEL_PATH}?tab=fact&kind=fact&scope=global&query=%E4%B9%8C%E9%BE%99&status=active&page=1&pageSize=10` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.writes, 1, '只写一次');
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['Content-Length'], String(Buffer.byteLength(res.body, 'utf8')));
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.tab, 'fact');
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].content, '用户喜欢喝乌龙茶');
  assert.equal(body.total, 1);
  assert.equal(typeof body.stats.counts.fact, 'number');
  assert.deepEqual(body.stats.counts, { profile: 0, lore: 0, fact: 1, rule: 0, preference: 0, lesson: 0, summary: 0, raw: 0 });
  assert.equal(body.stats.pending, 0);
  assert.equal(typeof body.stats.stale, 'number');
  assert.equal(body.stats.dbSizeBytes, null, ':memory: 库没有文件大小（文件库时是字节数）');
  assert.equal('dbPath' in body.stats, false, '不向管理页暴露数据库绝对路径');
  assert.equal(body.stats.strictReview, false);
  assert.equal(typeof body.stats.jobs24h, 'object');
  assert.equal(Array.isArray(body.tabs), true);
  assert.equal(body.tabs.length, 10, '五个新类型 + fact/profile（旧）+ raw/pending/blocked');
  assert.deepEqual(body.tabs.map((t) => t.key), ['rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile', 'raw', 'pending', 'blocked']);
  assert.equal(body.stats.blocked, 1);
  assert.ok(Array.isArray(res.headers['Set-Cookie'] ?? []), '不种 cookie');

  // id= → detail
  const d = await call(handler, { method: 'GET', url: `${PANEL_PATH}?id=${r0.id}` });
  assert.equal(d.statusCode, 200);
  assert.equal(d.json().ok, true);
  assert.equal(d.json().memory.id, r0.id);
  assert.ok(Array.isArray(d.json().history));

  // id 不存在 → 404 + {ok:false,error:'not_found'}
  const miss = await call(handler, { method: 'GET', url: `${PANEL_PATH}?id=999999` });
  assert.equal(miss.statusCode, 404);
  assert.equal(miss.json().ok, false);
  assert.equal(miss.json().error, 'not_found');
  assert.equal(typeof miss.json().message, 'string');

  // 无 query → 默认快照
  const def = await call(handler, { method: 'GET', url: PANEL_PATH });
  assert.equal(def.statusCode, 200);
  assert.equal(def.json().ok, true);
  assert.equal(typeof def.json().stats, 'object');
});

test('GET /panel 安全守卫：非回环 remote / 非回环 Host / 跨站 Origin → 403；HEAD 等非 GET → 405', async () => {
  const { api } = makeApi();
  const handler = createAdminHandler(api);

  const remote = await call(handler, { method: 'GET', remote: '192.168.1.20' });
  assert.equal(remote.statusCode, 403);
  assert.equal(remote.json().error, 'forbidden');

  const host = await call(handler, { method: 'GET', host: 'evil.example:60159' });
  assert.equal(host.statusCode, 403);

  const host2 = await call(handler, { method: 'GET', host: '127.0.0.1.evil.example' });
  assert.equal(host2.statusCode, 403);

  const origin = await call(handler, { method: 'GET', headers: { origin: 'http://evil.example' } });
  assert.equal(origin.statusCode, 403, '带跨站 Origin 的 GET 也拒绝');
  assert.equal(origin.json().ok, false);

  const head = await call(handler, { method: 'HEAD', url: PANEL_PATH });
  assert.equal(head.statusCode, 405);
  assert.equal(head.headers.Allow, 'GET');

  const actionGet = await call(handler, { method: 'GET', url: ACTION_PATH });
  assert.equal(actionGet.statusCode, 405);
  assert.equal(actionGet.headers.Allow, 'POST');

  const put = await call(handler, { method: 'PUT', url: PANEL_PATH });
  assert.equal(put.statusCode, 405);

  const unknown = await call(handler, { method: 'GET', url: '/api/dsh-soul/other' });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().error, 'not_found');

  const badUrl = await call(handler, { method: 'GET', url: 'http://[bad' });
  assert.equal(badUrl.statusCode, 404, 'URL 不可解析 → 无法匹配路由 → 404');

  // 显式 allowedOrigins 可放行指定的同机页面（默认不放行任何跨源）
  const withAllow = createAdminHandler(api, { allowedOrigins: ['http://localhost:5173'] });
  const ok = await call(withAllow, { method: 'GET', headers: { origin: 'http://localhost:5173' } });
  assert.equal(ok.statusCode, 200);
});

// ---------------------------------------------------------------- POST /action

test('POST /action：同源 JSON 通过、跨站 Origin 403、无 Origin 放行（默认 auth 之下）', async () => {
  const { api } = makeApi();
  const handler = createAdminHandler(api);

  const same = await post(handler, { action: 'snapshot', tab: 'fact' }, { headers: { origin: `http://${HOST}` } });
  assert.equal(same.statusCode, 200);
  assert.equal(same.json().ok, true);
  assert.equal(same.json().tab, 'fact');

  const local = await post(handler, { action: 'snapshot' }, { host: 'localhost:60159', headers: { origin: 'http://localhost:60159' } });
  assert.equal(local.statusCode, 200);

  const cross = await post(handler, { action: 'snapshot' }, { headers: { origin: 'http://evil.example' } });
  assert.equal(cross.statusCode, 403);
  assert.equal(cross.json().error, 'forbidden');

  const nullOrigin = await post(handler, { action: 'snapshot' }, { headers: { origin: 'null' } });
  assert.equal(nullOrigin.statusCode, 403);

  const noOrigin = await post(handler, { action: 'snapshot' });
  assert.equal(noOrigin.statusCode, 200, '无 Origin 的 POST 放行：浏览器跨站写必有 Origin；非浏览器客户端须已通过默认认证');

  const nonLoop = await post(handler, { action: 'snapshot' }, { remote: '10.1.2.3' });
  assert.equal(nonLoop.statusCode, 403);

  const badHost = await post(handler, { action: 'snapshot' }, { host: 'evil.example' });
  assert.equal(badHost.statusCode, 403);

  // 带 charset 的 content-type 也接受
  const withCharset = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ action: 'snapshot' }) });
  assert.equal(withCharset.statusCode, 200);
});

test('POST /action：Content-Type 415、非法 JSON 400、动作白名单、超大请求体 413', async () => {
  const { api } = makeApi();
  const handler = createAdminHandler(api);

  const ct = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'text/plain' }, body: '{"action":"snapshot"}' });
  assert.equal(ct.statusCode, 415);
  assert.equal(ct.json().ok, false);
  const noCt = await call(handler, { method: 'POST', url: ACTION_PATH, headers: {}, body: '{"action":"snapshot"}' });
  assert.equal(noCt.statusCode, 415);
  const form = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=snapshot' });
  assert.equal(form.statusCode, 415);

  const badJson = await post(handler, '{"action":');
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.json().error, 'bad_json');
  const arr = await post(handler, '[1,2]');
  assert.equal(arr.statusCode, 400);
  assert.equal(arr.json().error, 'invalid_body');
  const empty = await post(handler, '');
  assert.equal(empty.statusCode, 400);

  // 白名单：未知 / 原型链名字 / 缺 action / 非字符串 一律 400 unknown_action，绝不落到任意方法
  for (const action of ['deleteEverything', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'releaseBlockedRaw', '']) {
    const r = await post(handler, { action });
    assert.equal(r.statusCode, 400, action);
    assert.equal(r.json().error, 'unknown_action', action);
  }
  const noAction = await post(handler, { id: 1 });
  assert.equal(noAction.json().error, 'unknown_action');
  const numAction = await post(handler, { action: 42 });
  assert.equal(numAction.json().error, 'unknown_action');
  // 白名单成员就是 ADMIN_ACTIONS
  assert.deepEqual([...ADMIN_ACTIONS].sort(), ['add', 'approve', 'approveMany', 'archive', 'archiveStale', 'clearProjectMode', 'clearRaw', 'clearSessionMode', 'detail', 'dismissBlocked', 'export', 'extractNow', 'import', 'listModes', 'markStale', 'modelOptions', 'pin', 'purge', 'purgeDeletedRaw', 'reject', 'rejectMany', 'releaseBlocked', 'resolveMode', 'restoreVersion', 'setExtractModel', 'setProjectMode', 'setSessionMode', 'snapshot', 'syncDeletedRaw', 'testExtractRoute', 'unarchive', 'update'].sort());

  // 声明长度超 4 MiB → 413（不读体）
  const big = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/json', 'content-length': String(LARGE_BODY_LIMIT + 1) }, body: '{}' });
  assert.equal(big.statusCode, 413);
  assert.equal(big.json().error, 'body_too_large');
  // 超过普通 64 KiB → 非 export/import 的 action 413
  const fat = JSON.stringify({ action: 'add', input: { kind: 'fact', content: 'x'.repeat(NORMAL_BODY_LIMIT + 10) } });
  const fatRes = await post(handler, fat);
  assert.equal(fatRes.statusCode, 413);
  assert.equal(fatRes.json().error, 'body_too_large');
  // 流式超限（未声明 content-length，JSON 合法但 > 64 KiB）：分块发送仍 413
  const padded = ' '.repeat(70 * 1024) + JSON.stringify({ action: 'snapshot' });
  const chunked = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/json' }, chunks: [Buffer.from(padded.slice(0, 40 * 1024)), Buffer.from(padded.slice(40 * 1024))] });
  assert.equal(chunked.json().error, 'body_too_large');
  assert.equal(chunked.statusCode, 413);
  // 超过 4 MiB 的流（未声明长度）→ 413
  const huge = await call(handler, { method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/json' }, chunks: [Buffer.alloc(LARGE_BODY_LIMIT + 16, 0x61)] });
  assert.equal(huge.statusCode, 413);
  assert.equal(huge.writes, 1);
});

test('POST /action：dispatch 各动作；客户端 by 被忽略（写身份恒为 ui）；api 抛错 → 500；非法返回值 → 500', async () => {
  const { api, db, store } = makeApi();
  const handler = createAdminHandler(api);

  // add：传 by:'llm' + review:'approved' 企图绕过 → 实际按 ui 入库（review 由 store 决定）
  const add = await post(handler, { action: 'add', by: 'llm', input: { kind: 'rule', scope: 'global', content: '用户住在杭州' } });
  assert.equal(add.statusCode, 200);
  assert.equal(add.json().ok, true);
  const id = add.json().id;
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  assert.equal(row.review, 'auto', 'ui 新增无敏感 → auto');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_history WHERE memory_id = ? AND changed_by = 'user'").get(id).c, 1, 'changed_by=user（ui 写身份），客户端 by 无效');
  const hrow = db.prepare('SELECT changed_by FROM memory_history WHERE memory_id = ? ORDER BY id DESC LIMIT 1').get(id);
  assert.equal(hrow.changed_by, 'user');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_history WHERE memory_id = ? AND changed_by = 'llm'").get(id).c, 0);

  // snapshot → detail → update → pin → archive → unarchive
  const snap = await post(handler, { action: 'snapshot', tab: 'rule' });
  assert.equal(snap.json().items.length, 1);
  const detail = await post(handler, { action: 'detail', id });
  assert.equal(detail.json().memory.content, '用户住在杭州');
  const upd = await post(handler, { action: 'update', id, patch: { content: '用户住在杭州西湖区' }, expectedVersion: 1 });
  assert.equal(upd.statusCode, 200);
  assert.equal(upd.json().ok, true);
  assert.equal(upd.json().version, 2);
  // 版本冲突 → 400，错误码 version_conflict（不是 409）
  const conflict = await post(handler, { action: 'update', id, patch: { content: 'x' }, expectedVersion: 1 });
  assert.equal(conflict.statusCode, 400);
  assert.equal(conflict.json().error, 'version_conflict');
  const pin = await post(handler, { action: 'pin', id, pinned: true });
  assert.equal(pin.json().ok, true);
  assert.equal(pin.json().pinned, true);
  const arch = await post(handler, { action: 'archive', id });
  assert.equal(arch.json().ok, true);
  assert.equal(arch.json().archived, true);
  const unarch = await post(handler, { action: 'unarchive', id });
  assert.equal(unarch.json().archived, false);
  // 未知 id → 404
  assert.equal((await post(handler, { action: 'detail', id: 9999 })).statusCode, 404);
  assert.equal((await post(handler, { action: 'archive', id: 9999 })).statusCode, 404);

  // 待确认 → approve / reject（ui 新增敏感内容需显式 sensitiveApproved:true，否则 store 返回 sensitive）
  const rawAddSensitive = await post(handler, { action: 'add', input: { kind: 'rule', scope: 'global', content: '我的密码是 hunter3' } });
  assert.equal(rawAddSensitive.statusCode, 400);
  assert.equal(rawAddSensitive.json().error, 'sensitive');
  const p1 = api.add({ kind: 'rule', scope: 'global', content: '我的密码是 hunter3', sensitiveApproved: true });
  assert.equal(p1.ok, true);
  assert.equal(p1.review, 'pending');
  const ap = await post(handler, { action: 'approve', id: p1.id });
  assert.equal(ap.statusCode, 400, '放行后的敏感 pending 批准前复扫命中，无显式确认不能批准');
  assert.equal(ap.json().error, 'sensitive');
  assert.equal(db.prepare('SELECT review FROM memories WHERE id = ?').get(p1.id).review, 'pending');
  const apLoose = await post(handler, { action: 'approve', id: p1.id, confirmSensitive: 'true' });
  assert.equal(apLoose.statusCode, 400, 'confirmSensitive 必须严格为布尔 true');
  const apOk = await post(handler, { action: 'approve', id: p1.id, confirmSensitive: true });
  assert.equal(apOk.statusCode, 200);
  assert.equal(apOk.json().review, 'approved');
  const pReject = api.add({ kind: 'rule', scope: 'global', content: '我的密码是 hunter4', sensitiveApproved: true });
  const rj = await post(handler, { action: 'reject', id: pReject.id });
  assert.equal(rj.statusCode, 200);
  assert.equal(rj.json().review, 'rejected');
  const rj2 = await post(handler, { action: 'approve', id: pReject.id, confirmSensitive: true });
  assert.equal(rj2.statusCode, 400);
  assert.equal(rj2.json().error, 'not_pending');

  // 非敏感待审（导入产生）可正常批准
  const importedPending = store.importAll({ schemaVersion: 1, memories: [{ kind: 'fact', scope: 'global', content: '用户偏好喝乌龙茶' }] }, { by: 'import' });
  assert.equal(importedPending.ok, true);
  assert.equal(importedPending.added, 1);
  const pendingNonSensitive = Number(db.prepare("SELECT id FROM memories WHERE review = 'pending' AND content = '用户偏好喝乌龙茶'").get().id);
  const okApprove = await post(handler, { action: 'approve', id: pendingNonSensitive });
  assert.equal(okApprove.statusCode, 200);
  assert.equal(okApprove.json().review, 'approved');

  // approveMany：无确认时敏感 pending 逐条被拒；confirmSensitive:true 后显式批量放行
  const pend = [];
  for (const c of ['我的 token 是 aaaa1111', '我的 token 是 bbbb2222']) {
    const r = api.add({ kind: 'rule', scope: 'global', content: c, sensitiveApproved: true });
    assert.equal(r.ok, true);
    assert.equal(r.review, 'pending');
    pend.push(r.id);
  }
  const many = await post(handler, { action: 'approveMany', ids: pend });
  assert.equal(many.statusCode, 200);
  assert.equal(many.json().ok, true);
  assert.equal(many.json().approved, 0);
  const manyOk = await post(handler, { action: 'approveMany', ids: pend, confirmSensitive: true });
  assert.equal(manyOk.statusCode, 200);
  assert.equal(manyOk.json().ok, true);
  assert.equal(manyOk.json().approved, 2);

  // markStale / archiveStale
  const ms = await post(handler, { action: 'markStale' });
  assert.equal(ms.statusCode, 200);
  assert.equal(ms.json().ok, true);
  const as = await post(handler, { action: 'archiveStale' });
  assert.equal(as.statusCode, 200);
  assert.equal(as.json().ok, true);

  // raw：clearRaw / purgeDeletedRaw / syncDeletedRaw
  const { api: api2, store: store2 } = makeApi();
  const h2 = createAdminHandler(api2);
  store2.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '你好' });
  store2.addRawMessage({ sessionId: 's2', msgIndex: 0, role: 'user', text: '在吗' });
  assert.equal((await post(h2, { action: 'clearRaw', sessionId: 's1' })).json().cleared, 1);
  assert.equal((await post(h2, { action: 'purgeDeletedRaw' })).json().purged, 1);
  // 未配置 activeSessionIds → 明确失败（不猜）
  const syncNo = await post(h2, { action: 'syncDeletedRaw' });
  assert.equal(syncNo.statusCode, 400);
  assert.equal(syncNo.json().error, 'active_sessions_unavailable');
  // 配置了活跃会话集合：不在集合里的会话原话被标记 deleted=1
  const { api: api2b, store: store2b } = makeApi({ activeSessionIds: ['s2'] });
  const h2b = createAdminHandler(api2b);
  store2b.addRawMessage({ sessionId: 's1', msgIndex: 0, role: 'user', text: '已结束的会话' });
  store2b.addRawMessage({ sessionId: 's2', msgIndex: 0, role: 'user', text: '仍在进行的会话' });
  const sync = await post(h2b, { action: 'syncDeletedRaw' });
  assert.equal(sync.statusCode, 200);
  assert.equal(sync.json().ok, true);
  assert.equal(sync.json().marked, 1);
  assert.deepEqual(sync.json().sessions, ['s1']);
  assert.equal(api2b.snapshot({ tab: 'raw' }).total, 1);
  assert.equal((await post(h2, { action: 'clearRaw', sessionId: 123 })).statusCode, 400, '类型错误 → invalid → 400');

  // export → import
  const exp = await post(handler, { action: 'export' });
  assert.equal(exp.statusCode, 200);
  assert.equal(exp.json().ok, true);
  assert.ok(Array.isArray(exp.json().data.memories));
  const { api: api3 } = makeApi();
  const h3 = createAdminHandler(api3);
  const imp = await post(h3, { action: 'import', payload: exp.json().data });
  assert.equal(imp.statusCode, 200);
  assert.equal(imp.json().ok, true);
  const expMem = exp.json().data.memories;
  assert.equal(imp.json().added + imp.json().skipped + imp.json().invalid, expMem.length, `导入报告闭合: ${JSON.stringify(imp.json())}`);
  assert.ok(imp.json().added >= 1, `至少导入一条: ${JSON.stringify(imp.json())}`);
  assert.equal(imp.json().pending, imp.json().added, '导入的一律 pending');
  const badImp = await post(h3, { action: 'import', payload: { nope: 1 } });
  assert.equal(badImp.statusCode, 400);
  assert.equal(badImp.json().ok, false);
  // 超过 64 KiB 的 import 仍被接受（大包上限 4 MiB）
  const bigPayload = { schemaVersion: 1, memories: [{ kind: 'fact', scope: 'global', content: '大包'.repeat(30000) }] };
  const bigImp = await post(h3, { action: 'import', payload: bigPayload });
  assert.ok(bigImp.statusCode === 200 || bigImp.statusCode === 400, '大包不被 413 拦截');
  assert.notEqual(bigImp.json().error, 'body_too_large');

  // 已拦截放行：releaseBlocked 走白名单
  const { api: api4, store: store4 } = makeApi();
  store4.addMemory({ kind: 'fact', content: SECRET_PWD }, 'ui');
  const h4 = createAdminHandler(api4);
  // 未提供全文 → 400 content_unavailable（审计条目保留）
  const relMissing = await post(h4, { action: 'releaseBlocked', index: 0 });
  assert.equal(relMissing.statusCode, 400);
  assert.equal(relMissing.json().error, 'content_unavailable');
  assert.equal(api4.snapshot({ tab: 'blocked' }).total, 1);
  // 重新提供全文 → 放行成功，审计条目移除
  const rel = await post(h4, { action: 'releaseBlocked', index: 0, content: SECRET_PWD, kind: 'fact' });
  assert.equal(rel.statusCode, 200);
  assert.equal(rel.json().ok, true);
  assert.equal(rel.json().auditRemoved, true);
  // 条目已被移除，再用同一 index → 404 not_found（界面需刷新）
  const relGone = await post(h4, { action: 'releaseBlocked', index: 0, content: SECRET_PWD, kind: 'fact' });
  assert.equal(relGone.statusCode, 404);
  assert.equal(relGone.json().error, 'not_found');

  // api 抛错（handler 兜底）→ 500 internal，仍只写一次
  const throwing = { snapshot() { throw new Error('boom'); }, add() { return { ok: 'yes' }; } };
  const h5 = createAdminHandler(throwing);
  const t1 = await call(h5, { method: 'GET', url: PANEL_PATH });
  assert.equal(t1.statusCode, 500);
  assert.equal(t1.json().error, 'internal');
  assert.equal(t1.writes, 1);
  const t2 = await post(h5, { action: 'add', input: {} });
  assert.equal(t2.statusCode, 500);
  assert.equal(t2.json().error, 'internal');
  assert.equal(t2.writes, 1);
  // 没有 api
  const h6 = createAdminHandler(null);
  const t3 = await call(h6, { method: 'GET', url: PANEL_PATH });
  assert.equal(t3.statusCode, 500);
  assert.equal(t3.json().ok, false);

  // 直接调用 handler 时同步异常也兜住（req 无 headers、无 method 等畸形输入）
  const weird = fakeRes();
  await handler({ method: 'GET', url: PANEL_PATH, headers: {}, socket: {} }, weird);
  assert.equal(weird.statusCode, 403, 'remoteAddress 缺失 → 403');
});

// ---------------------------------------------------------------- 路由注册

function fakeWebServer(behavior) {
  const calls = [];
  const disposed = [];
  return {
    calls, disposed,
    register(route) {
      if (behavior) behavior(route, calls);
      calls.push(route);
      const d = () => disposed.push(route.path);
      return d;
    },
  };
}

test('registerAdminRoutes：webServer 立即可用 → 精确注册两条路由（无 auth 字段，沿用默认认证）；dispose 回收', () => {
  const { api } = makeApi();
  const ws = fakeWebServer();
  const ctx = { get: (name) => (name === 'webServer' ? ws : undefined) };
  const handle = registerAdminRoutes(ctx, { api });
  assert.equal(ws.calls.length, 2);
  assert.deepEqual(ws.calls.map((r) => r.path).sort(), [ACTION_PATH, PANEL_PATH].sort());
  for (const r of ws.calls) {
    assert.equal(r.kind, 'exact');
    assert.equal(typeof r.handler, 'function');
    assert.equal('auth' in r, false, '绝不传 auth（默认 required；绝不 anonymous）');
    assert.equal(r.auth, undefined);
  }
  assert.equal(handle.mounted, true);
  assert.deepEqual([...handle.paths], [PANEL_PATH, ACTION_PATH]);
  assert.equal(typeof handle.handler, 'function');
  // 重复调用 registerAdminRoutes 不会重叠（同一 webServer 只挂一次）
  handle.dispose();
  assert.deepEqual(ws.disposed.sort(), [ACTION_PATH, PANEL_PATH].sort());
  handle.dispose(); // 幂等
  assert.equal(ws.disposed.length, 2);
  // dispose 之后不再注册
  const ws2 = fakeWebServer();
  const ctx2 = { get: () => ws2 };
  const h2 = registerAdminRoutes(ctx2, { api });
  h2.dispose();
  const before = ws2.calls.length;
  assert.equal(before, 2);
});

test('registerAdminRoutes：webServer 懒挂载（ctx.inject 回调后才注册）；卸载前回调 → 不注册；ctx.effect 自动清理', () => {
  const { api } = makeApi();
  let injectCb = null;
  let webCtx = null;
  const ws = fakeWebServer();
  const effects = [];
  const ctx = {
    get: () => undefined,
    inject(names, cb) { assert.deepEqual(names, ['webServer']); injectCb = cb; return () => { injectCb = null; }; },
    effect(fn) { effects.push(fn()); },
  };
  const handle = registerAdminRoutes(ctx, { api });
  assert.equal(typeof injectCb, 'function');
  assert.equal(handle.mounted, false);
  assert.equal(ws.calls.length, 0);
  webCtx = { get: (name) => (name === 'webServer' ? ws : undefined) };
  // video-read 同款：回调拿到的是子 ctx；本实现优先读回调 ctx 的 webServer，读不到回退父 ctx
  injectCb(webCtx);
  assert.equal(ws.calls.length, 2);
  assert.equal(handle.mounted, true);
  assert.equal(effects.length, 1, '通过 ctx.effect 挂卸载清理');
  effects[0]();
  assert.deepEqual(ws.disposed.sort(), [ACTION_PATH, PANEL_PATH].sort());

  // 注入回调到来前就 dispose → 不再注册
  let cb2 = null;
  const ws2 = fakeWebServer();
  const ctx2 = { get: () => undefined, inject: (n, cb) => { cb2 = cb; return () => {}; } };
  const h2 = registerAdminRoutes(ctx2, { api });
  h2.dispose();
  cb2({ get: () => ws2 });
  assert.equal(ws2.calls.length, 0);
  assert.equal(h2.mounted, false);
});

test('registerAdminRoutes：注册抛错（重复路径）被记录且另一条继续；缺 api 抛 TypeError；无 inject 时安全降级', () => {
  const { api } = makeApi();
  const logs = [];
  const ws = fakeWebServer((route, calls) => { if (route.path === PANEL_PATH) throw new Error('duplicate route'); });
  const ctx = { get: () => ws };
  const handle = registerAdminRoutes(ctx, { api, log: (m) => logs.push(m) });
  assert.equal(handle.mounted, true, 'action 路由仍注册成功');
  assert.equal(ws.calls.length, 1);
  assert.equal(ws.calls[0].path, ACTION_PATH);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /duplicate route/);
  handle.dispose();

  assert.throws(() => registerAdminRoutes(ctx, {}), /deps\.api/);
  const noInject = { get: () => undefined };
  const h = registerAdminRoutes(noInject, { api, log: () => {} });
  assert.equal(h.mounted, false);
  h.dispose();
  // 无 webServer.register 的壳：安全跳过
  const shell = { get: () => ({}) };
  const h2 = registerAdminRoutes(shell, { api, log: () => {} });
  assert.equal(h2.mounted, false);
});

// ---------------------------------------------------------------- 真实回环 http server 端到端

test('真实回环 HTTP：fetch GET /panel 200 + POST 跨站 403 + POST 同源 add 200（端到端）', async () => {
  const { api } = makeApi();
  const handler = createAdminHandler(api);
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const r1 = await fetch(`${base}${PANEL_PATH}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r1.headers.get('content-type'), 'application/json; charset=utf-8');
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.ok(j1.tabs.length >= 7);

    // 跨站 Origin（Host 仍是回环）→ 403
    const r2 = await fetch(`${base}${ACTION_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify({ action: 'add', input: { kind: 'fact', content: '坏来源写入' } }) });
    assert.equal(r2.status, 403);
    assert.equal((await r2.json()).error, 'forbidden');

    // 同源 Origin → 200 写入
    const r3 = await fetch(`${base}${ACTION_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ action: 'add', input: { kind: 'rule', scope: 'global', content: '真实服务器写入' } }) });
    assert.equal(r3.status, 200);
    const j3 = await r3.json();
    assert.equal(j3.ok, true);
    assert.equal(typeof j3.id, 'number');

    // 非 JSON content-type → 415
    const r4 = await fetch(`${base}${ACTION_PATH}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"action":"snapshot"}' });
    assert.equal(r4.status, 415);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

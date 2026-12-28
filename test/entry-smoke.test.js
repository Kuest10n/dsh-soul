// M1 入口冒烟：用假宿主 ctx 走一遍 index.js apply() 的真实装配路径，
// 再经 HTTP /action 逐个调用 ADMIN_ACTIONS 里的全部管理动作——任何「未定义标识符」
// 都必须在这里暴露（回归：模型列表曾因 index.js 里调用未定义的 getService 而报
// "getService is not defined"）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Config } from '../lib/config.js';
import { PANEL_PATH, ACTION_PATH, ADMIN_ACTIONS } from '../lib/http.js';

const HOST = '127.0.0.1:60159';
const UNDEFINED_RE = /is not defined|before initialization|is not a function|ReferenceError/;

function fakeReq({ method = 'GET', url = PANEL_PATH, host = HOST, remote = '127.0.0.1', headers = {}, body } = {}) {
  const parts = body === undefined ? [] : [Buffer.from(body, 'utf8')];
  return Object.assign(Readable.from(parts), {
    method, url, headers: { host, ...headers }, socket: { remoteAddress: remote }, connection: { remoteAddress: remote },
  });
}
function fakeRes() {
  return {
    statusCode: 0, headers: {}, chunks: [], ended: false, headersSent: false, writableEnded: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(buf) { if (buf !== undefined) this.chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8')); this.ended = true; this.writableEnded = true; return this; },
    get body() { return Buffer.concat(this.chunks).toString('utf8'); },
    json() { return JSON.parse(this.body); },
  };
}

async function boot() {
  const plugin = await import('../index.js');
  const routes = new Map();
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    services: {
      webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      pluginManager: { listPlugins: async () => [] },
      tools: { register() { return () => {}; }, getAll: () => [] },
      // 模型列表来源（与 DSH 模型页同源）+ 配置写入：让 modelOptions/setExtractModel 走真实闭包。
      modelController: {
        catalog: async () => ({
          default: { provider: 'a2a', model: 'm1' },
          groups: [{ id: 'a2a', name: 'A2A', models: [{ id: 'm1', name: 'M1' }] }],
          failures: [],
        }),
      },
      configEditor: {
        entries: () => [{ name: 'dsh-soul' }],
        edit: async (_entry, mutate) => { mutate({ llm: {} }); },
      },
      workspaceRegistry: { list: () => [{ path: 'E:\\proj-a', name: 'proj-a' }] },
    },
    get(name) { return ctx.services[name]; },
    on() { return () => {}; },
    effect() { return () => {}; },
    inject() { return () => {}; },
  };
  const dispose = plugin.apply(ctx, { ...Config, dbPath: ':memory:' });
  await new Promise((r) => setTimeout(r, 25));
  const panel = routes.get(PANEL_PATH);
  const action = routes.get(ACTION_PATH);
  assert.equal(typeof panel, 'function', 'panel 路由应已注册');
  assert.equal(typeof action, 'function', 'action 路由应已注册');
  async function post(body) {
    const res = fakeRes();
    await action(fakeReq({ method: 'POST', url: ACTION_PATH, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), res);
    assert.ok(res.statusCode >= 200, '应有 HTTP 响应');
    return { status: res.statusCode, body: res.json() };
  }
  return { dispose, post };
}

test('M1 入口冒烟：逐个调用全部管理动作，任何未定义标识符都被抓住', async () => {
  const { dispose, post } = await boot();
  try {
    assert.ok(ADMIN_ACTIONS.length >= 30, '动作清单应完整：' + ADMIN_ACTIONS.length);
    for (const actionName of ADMIN_ACTIONS) {
      const { status, body } = await post({ action: actionName });
      assert.equal(typeof body.ok, 'boolean', `${actionName} 必须返回带 ok 的对象，实际：${JSON.stringify(body)}`);
      // 未定义标识符既可能被 async 动作原样透出（message: "xxx is not defined"），
      // 也可能被同步包装器吞成 fail('internal', "xxx 失败（内部错误）")——两种都不允许。
      assert.ok(!UNDEFINED_RE.test(String(body.message ?? '')), `${actionName} 暴露未定义标识符：${body.message}`);
      assert.notEqual(body.error, 'internal', `${actionName} 返回内部错误（可能是装配路径里的未定义标识符被吞掉）：${JSON.stringify(body)}`);
      assert.ok(status !== 500 || body.ok === true, `${actionName} 不应 500：${status} ${JSON.stringify(body)}`);
    }
  } finally { dispose(); }
});

test('M1 入口冒烟：模型列表经真实装配返回目录（回归 getService is not defined）', async () => {
  const { dispose, post } = await boot();
  try {
    const opts = await post({ action: 'modelOptions' });
    assert.equal(opts.body.ok, true, '模型列表必须可用，实际：' + JSON.stringify(opts.body));
    assert.equal(opts.body.groups[0].provider, 'a2a');
    assert.equal(opts.body.groups[0].models[0].id, 'm1');

    const saved = await post({ action: 'setExtractModel', provider: 'a2a', model: 'm1' });
    assert.equal(saved.body.ok, true, '写入模型选择应成功：' + JSON.stringify(saved.body));

    const probe = await post({ action: 'testExtractRoute' });
    assert.equal(probe.body.ok, true, '线路测试应返回结构化结果：' + JSON.stringify(probe.body));
    assert.equal(typeof probe.body.probe, 'object');
  } finally { dispose(); }
});

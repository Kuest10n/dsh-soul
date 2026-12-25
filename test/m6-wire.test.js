// lead 端到端接线测试（M6-B）：index.js apply → runtime(createBillionDetector) → createAdminApi → HTTP /api/dsh-soul/panel
// 验证 snapshot.coexist 在真实插件装配路径上按共存开关/检测结果正确产生（不依赖浏览器）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Config } from '../lib/config.js';
import { PANEL_PATH } from '../lib/http.js';

const HOST = '127.0.0.1:60159';

function fakeReq(url) {
  return Object.assign(Readable.from([]), {
    method: 'GET', url, headers: { host: HOST }, socket: { remoteAddress: '127.0.0.1' }, connection: { remoteAddress: '127.0.0.1' },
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

const BILI_PLUGIN = [{ entryId: 'include:bili-native', moduleName: 'billion-context', enabled: true, fiberPhase: 'active' }];
const BILI_TOOLS = ['acp_status', 'acp_cache', 'acp_read_original_image', 'compress', 'decompress', 'search_context'].map((name) => ({ name }));

async function boot({ plugins = [], tools = [], coexist = {} } = {}) {
  const plugin = await import('../index.js');
  const routes = new Map();
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    services: {
      webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      pluginManager: { listPlugins: async () => plugins },
      tools: { register() { return () => {}; }, getAll: () => tools },
    },
    get(name) { return ctx.services[name]; },
    on() { return () => {}; },
    effect() { return () => {}; },
    inject() { return () => {}; },
  };
  const dispose = plugin.apply(ctx, { dbPath: ':memory:', coexist: { ...Config.coexist, ...coexist } });
  // refreshCoexist() 在 applyRuntime 中异步启动（不阻塞 apply）；等一次事件循环让缓存落定。
  await new Promise((r) => setTimeout(r, 25));
  const handler = routes.get(PANEL_PATH);
  assert.equal(typeof handler, 'function', 'admin 面板路由应已注册到 webServer');
  async function snapshot() {
    const res = fakeRes();
    await handler(fakeReq(`${PANEL_PATH}?tab=profile`), res);
    assert.equal(res.statusCode, 200, res.body.slice(0, 200));
    return res.json();
  }
  return { dispose, snapshot };
}

test('M6 接线：auto + 检测到 billion-context 插件 → compact；每次快照实时读缓存', async () => {
  const { dispose, snapshot } = await boot({ plugins: BILI_PLUGIN });
  try {
    const r = await snapshot();
    assert.equal(r.ok, true);
    assert.ok(r.coexist, 'snapshot 必须带 coexist');
    assert.equal(r.coexist.mode, 'auto');
    assert.equal(r.coexist.detected, true);
    assert.equal(r.coexist.effective, 'compact');
    assert.equal(r.coexist.hint, null);
    assert.ok(r.coexist.sources.plugin.includes('include:bili-native'), JSON.stringify(r.coexist.sources));
    assert.equal(Array.isArray(r.scopes), true, 'M5-D scopes 字段仍存在');
  } finally { dispose(); }
});

test('M6 接线：auto + 未检测到 → standard 且提示手动开启；工具名命中亦触发 compact', async () => {
  const none = await boot();
  try {
    const r = await none.snapshot();
    assert.equal(r.coexist.mode, 'auto');
    assert.equal(r.coexist.detected, false);
    assert.equal(r.coexist.effective, 'standard');
    assert.equal(r.coexist.hint, 'manual_enable_when_installed');
  } finally { none.dispose(); }
  const byTools = await boot({ tools: BILI_TOOLS });
  try {
    const r = await byTools.snapshot();
    assert.equal(r.coexist.detected, true);
    assert.equal(r.coexist.effective, 'compact');
    assert.ok(r.coexist.sources.tool.length >= 1, JSON.stringify(r.coexist.sources));
  } finally { byTools.dispose(); }
});

test('M6 接线：开关优先——on 未检测也 compact 且不提示；off 检测到也 standard', async () => {
  const on = await boot({ coexist: { mode: 'on' } });
  try {
    const r = await on.snapshot();
    assert.equal(r.coexist.mode, 'on');
    assert.equal(r.coexist.effective, 'compact');
    assert.equal(r.coexist.hint, null);
  } finally { on.dispose(); }
  const off = await boot({ plugins: BILI_PLUGIN, coexist: { mode: 'off' } });
  try {
    const r = await off.snapshot();
    assert.equal(r.coexist.mode, 'off');
    assert.equal(r.coexist.effective, 'standard');
    assert.equal(r.coexist.hint, null);
  } finally { off.dispose(); }
});

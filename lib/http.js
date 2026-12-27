// dsh-soul M5 管理台 HTTP 层：把 createAdminApi() 挂到 DSH 的 webServer 精确路由上。
//  - GET  /api/dsh-soul/panel  ?tab&kind&scope&query&status&session&sort&page&pageSize&includeArchived[&id=detail]
//  - POST /api/dsh-soul/action { action, ...params }（action 走白名单，不接受任意方法名）
// 安全（本层二次校验，路由默认认证仍是第一道闸；绝不传 auth:'anonymous'）：
//  1) 仅回环 remoteAddress（127.0.0.1 / ::1 / ::ffff:127.0.0.1）；
//  2) Host 头必须是回环主机（localhost / 127.0.0.1 / [::1]，可带端口）→ 防 DNS rebinding；
//  3) 带 Origin 的请求必须与 Host 同源（或显式在 allowedOrigins 白名单）→ 防跨站；
//  4) POST 必须 Content-Type: application/json；请求体 JSON，普通 action 限 64 KiB，export/import 限 4 MiB；
//  5) 客户端传入的 by 等字段被白名单丢弃，写身份固定为 'ui'。
// 详见 docs/m5-admin-contract.md。
import { Buffer } from 'node:buffer';

export const PANEL_PATH = '/api/dsh-soul/panel';
export const ACTION_PATH = '/api/dsh-soul/action';
export const NORMAL_BODY_LIMIT = 64 * 1024;
export const LARGE_BODY_LIMIT = 4 * 1024 * 1024;
const LOOPBACK_REMOTES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LARGE_ACTIONS = new Set(['export', 'import']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (error, message, extra) => ({ ok: false, error, message, ...(extra ?? {}) });

function headerOf(req, name) {
  const h = req && req.headers;
  if (!h || typeof h !== 'object') return '';
  const v = h[name] ?? h[name.toLowerCase()];
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return '';
}

/** 仅接受回环地址（req.socket.remoteAddress / req.connection.remoteAddress）。 */
export function isLoopbackRemote(address) {
  return typeof address === 'string' && LOOPBACK_REMOTES.has(address.trim().toLowerCase());
}

/** Host 头只允许 localhost / 127.0.0.1 / [::1]（可带 :port）。 */
export function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string') return false;
  const host = hostHeader.trim().toLowerCase();
  if (host === '') return false;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return false;
    const rest = host.slice(end + 1);
    if (rest !== '' && !/^:\d{1,5}$/.test(rest)) return false;
    return host.slice(0, end + 1) === '[::1]';
  }
  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(host);
  if (!m) return false;
  return m[1] === 'localhost' || m[1] === '127.0.0.1';
}

/** Origin 缺省放行；一旦存在就必须同源（origin.host === Host），或显式在 allowedOrigins 里。 */
export function isAllowedOrigin(originHeader, hostHeader, allowedOrigins) {
  if (typeof originHeader !== 'string' || originHeader.trim() === '') return true;
  const origin = originHeader.trim();
  if (origin === 'null') return false;
  if (Array.isArray(allowedOrigins) && allowedOrigins.some((o) => typeof o === 'string' && o.trim() === origin)) return true;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.host.toLowerCase() === String(hostHeader ?? '').trim().toLowerCase();
}

function sendJson(res, status, body, extraHeaders) {
  if (!res || typeof res.writeHead !== 'function' || typeof res.end !== 'function') return;
  if (res.writableEnded === true || res.headersSent === true) return; // 只写一次
  let text;
  try {
    text = JSON.stringify(body ?? { ok: false, error: 'internal', message: '空响应' });
  } catch {
    text = JSON.stringify({ ok: false, error: 'internal', message: '响应序列化失败' });
    status = 500;
  }
  const buf = Buffer.from(text, 'utf8');
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(buf.length),
      ...(extraHeaders ?? {}),
    });
    res.end(buf);
  } catch {
    try { res.end(); } catch { /* 连接已断开 */ }
  }
}

/** 读取请求体（字符串），超过 limit 立即拒绝；超限后暂停读取并丢弃剩余数据（不销毁 socket，保证 413 能发出）。 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (!req || typeof req.on !== 'function') { reject(fail('bad_request', '无法读取请求体')); return; }
    if (req.readableEnded === true) { resolve(''); return; }
    const chunks = [];
    let size = 0;
    let done = false;
    const remove = (evt, fn) => { try { if (typeof req.removeListener === 'function') req.removeListener(evt, fn); } catch { /* 忽略 */ } };
    const cleanup = () => {
      remove('data', onData); remove('end', onEnd); remove('error', onError); remove('aborted', onAborted); remove('close', onClose);
    };
    const finish = (fn, value) => { if (done) return; done = true; cleanup(); fn(value); };
    function onData(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limit) {
        remove('data', onData);
        try { if (typeof req.resume === 'function') req.resume(); } catch { /* 忽略 */ }
        finish(reject, fail('body_too_large', `请求体超过 ${limit} 字节上限`));
        return;
      }
      chunks.push(buf);
    }
    function onEnd() { finish(resolve, Buffer.concat(chunks).toString('utf8')); }
    function onError() { finish(reject, fail('bad_request', '读取请求体失败')); }
    function onAborted() { finish(reject, fail('bad_request', '请求被中止')); }
    function onClose() { finish(reject, fail('bad_request', '请求在读取完成前关闭')); }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function pickBody(body, keys) {
  const out = {};
  for (const k of keys) if (body[k] !== undefined) out[k] = body[k];
  return out;
}

const ADD_KEYS = ['kind', 'scope', 'content', 'data', 'keys', 'importance', 'pinned', 'source_session', 'valid_from', 'valid_to', 'sensitiveApproved'];

// 动作白名单：每个 action 只把明确列出的参数转发给 api；客户端无法选择任意方法，也传不进 by。
const ACTIONS = {
  snapshot: (api, b) => api.snapshot(pickBody(b, ['tab', 'kind', 'scope', 'scopes', 'query', 'status', 'session', 'review', 'sort', 'page', 'pageSize', 'includeArchived'])),
  detail: (api, b) => api.detail(b.id),
  update: (api, b) => api.update(b.id, b.patch, b.expectedVersion),
  archive: (api, b) => api.archive(b.id),
  unarchive: (api, b) => api.unarchive(b.id),
  purge: (api, b) => api.purge(b.id),
  pin: (api, b) => api.pin(b.id, b.pinned),
  add: (api, b) => api.add(isObj(b.input) ? pickBody(b.input, ADD_KEYS) : pickBody(b, ADD_KEYS)),
  approve: (api, b) => api.approve(b.id, { confirmSensitive: b.confirmSensitive === true }),
  reject: (api, b) => api.reject(b.id),
  approveMany: (api, b) => api.approveMany(b.ids, { confirmSensitive: b.confirmSensitive === true }),
  rejectMany: (api, b) => api.rejectMany(b.ids),
  restoreVersion: (api, b) => api.restoreVersion(b.id, b.historyId),
  markStale: (api) => api.markStale(),
  archiveStale: (api) => api.archiveStale(),
  clearRaw: (api, b) => api.clearRaw(b.sessionId),
  purgeDeletedRaw: (api) => api.purgeDeletedRaw(),
  syncDeletedRaw: (api) => api.syncDeletedRaw(),
  export: (api, b) => api.exportData({ includeSensitive: b.includeSensitive === true }),
  import: (api, b) => api.importData(b.payload !== undefined ? b.payload : b.data),
  releaseBlocked: (api, b) => api.releaseBlocked(b.index, b.content, b.kind, b.keys),
  dismissBlocked: (api, b) => api.dismissBlocked(b.index),
  listModes: (api) => api.listModes(),
  setProjectMode: (api, b) => api.setProjectMode(b.scope, b.mode),
  clearProjectMode: (api, b) => api.clearProjectMode(b.scope),
  setSessionMode: (api, b) => api.setSessionMode(b.sessionId, b.mode),
  clearSessionMode: (api, b) => api.clearSessionMode(b.sessionId),
  resolveMode: (api, b) => api.resolveMode({ sessionId: b.sessionId, scope: b.scope }),
  // G6：维护区「立即提炼」——入队自上次提炼以来的全部未提炼会话并立刻跑一轮，然后重置每日计时。
  extractNow: (api) => api.extractNow(),
  // L2：提炼模型列表 / 写入选择 / 测试线路。
  modelOptions: (api) => api.modelOptions(),
  setExtractModel: (api, b) => api.setExtractModel({ provider: b.provider, model: b.model }),
  testExtractRoute: (api) => api.testExtractRoute(),
};
export const ADMIN_ACTIONS = Object.freeze(Object.keys(ACTIONS));

function statusOf(result) {
  if (!isObj(result)) return 500;
  if (result.ok === true) return 200;
  if (result.error === 'not_found') return 404;
  if (result.error === 'internal') return 500;
  return 400;
}

function runPanel(api, rawUrl) {
  let url;
  try { url = new URL(rawUrl ?? '', 'http://localhost'); } catch { return fail('bad_request', 'URL 不合法'); }
  const q = url.searchParams;
  const id = q.get('id');
  try {
    if (id !== null && id !== '') return api.detail(id);
    const p = { includeArchived: q.get('includeArchived') };
    for (const key of ['tab', 'kind', 'scope', 'query', 'status', 'session', 'review', 'sort', 'page', 'pageSize']) {
      const v = q.get(key);
      if (v !== null) p[key] = v;
    }
    return api.snapshot(p);
  } catch {
    return fail('internal', 'panel 处理失败');
  }
}

/**
 * 创建 Node 风格的 HTTP handler（async (req, res)）。
 * @param {object} api createAdminApi() 的返回值
 * @param {{allowedOrigins?: string[], log?: Function}} [options]
 */
export function createAdminHandler(api, options = {}) {
  const allowedOrigins = options?.allowedOrigins;
  const log = typeof options?.log === 'function' ? options.log : null;
  const say = (msg) => { try { if (log) log(msg); } catch { /* 忽略日志错误 */ } };

  return async function adminHandler(req, res) {
    try {
      // 提前拒绝（403/413/415/…）时请求体可能还没读：先排干再写响应，避免 keep-alive 连接上下一个请求被残留体污染。
      const drain = () => { try { if (req && typeof req.resume === 'function' && req.readableEnded !== true) req.resume(); } catch { /* 忽略 */ } };
      const reply = (status, body, extra) => { drain(); sendJson(res, status, body, extra); };
      if (!api || typeof api !== 'object') { reply(500, fail('internal', '管理台 API 未初始化')); return; }
      const method = String(req?.method ?? '').toUpperCase();
      const host = headerOf(req, 'host');
      const remote = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress;
      if (!isLoopbackRemote(remote)) { reply(403, fail('forbidden', '仅允许本机回环地址访问管理台')); return; }
      if (!isLoopbackHost(host)) { reply(403, fail('forbidden', 'Host 必须是本机回环地址')); return; }

      let pathname = null;
      try { pathname = new URL(req?.url ?? '', 'http://localhost').pathname; } catch { pathname = null; }
      if (pathname !== PANEL_PATH && pathname !== ACTION_PATH) { reply(404, fail('not_found', '未知路由')); return; }

      // 带 Origin 的请求一律要求同源（GET 通常不带 Origin；带上了也不允许跨站）。
      const origin = headerOf(req, 'origin');
      if (!isAllowedOrigin(origin, host, allowedOrigins)) { reply(403, fail('forbidden', '跨站请求被拒绝')); return; }

      if (pathname === PANEL_PATH) {
        if (method !== 'GET') { reply(405, fail('method_not_allowed', '/panel 只支持 GET'), { Allow: 'GET' }); return; }
        const result = runPanel(api, req.url);
        reply(statusOf(result), result);
        return;
      }

      // ---- POST /action
      if (method !== 'POST') { reply(405, fail('method_not_allowed', '/action 只支持 POST'), { Allow: 'POST' }); return; }
      const ct = headerOf(req, 'content-type').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') { reply(415, fail('unsupported_media_type', 'Content-Type 必须是 application/json')); return; }
      const declaredLength = Number(headerOf(req, 'content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > LARGE_BODY_LIMIT) {
        reply(413, fail('body_too_large', `请求体超过 ${LARGE_BODY_LIMIT} 字节上限`));
        return;
      }
      let raw;
      try {
        raw = await readBody(req, LARGE_BODY_LIMIT);
      } catch (err) {
        if (isObj(err) && err.error === 'body_too_large') { reply(413, err); return; }
        reply(400, isObj(err) && typeof err.message === 'string' ? err : fail('bad_request', '读取请求体失败'));
        return;
      }
      let body;
      try { body = JSON.parse(raw); } catch { reply(400, fail('bad_json', '请求体不是合法 JSON')); return; }
      if (!isObj(body)) { reply(400, fail('invalid_body', '请求体必须是 JSON 对象')); return; }
      const action = body.action;
      if (typeof action !== 'string' || action === '' || !Object.prototype.hasOwnProperty.call(ACTIONS, action)) {
        reply(400, fail('unknown_action', `未知 action：${typeof action === 'string' ? action.slice(0, 60) : String(typeof action)}`));
        return;
      }
      if (!LARGE_ACTIONS.has(action) && Buffer.byteLength(raw, 'utf8') > NORMAL_BODY_LIMIT) {
        reply(413, fail('body_too_large', `${action} 的请求体超过 ${NORMAL_BODY_LIMIT} 字节上限`));
        return;
      }
      let result;
      try {
        result = await ACTIONS[action](api, body);
      } catch (err) {
        say(`[dsh-soul] 管理台 action=${action} 异常: ${err && err.message ? err.message : String(err)}`);
        result = fail('internal', `${action} 执行失败`);
      }
      if (!isObj(result) || typeof result.ok !== 'boolean') result = fail('internal', `${action} 返回了非法结果`);
      reply(statusOf(result), result);
    } catch (err) {
      say(`[dsh-soul] 管理台 handler 异常: ${err && err.message ? err.message : String(err)}`);
      reply(500, fail('internal', '管理台处理请求失败'));
    }
  };
}

/**
 * 把管理台路由注册到 DSH webServer（懒挂载）。
 * @param {object} ctx  插件 ctx（Cordis：get('webServer') / inject(['webServer'], cb) / 可选 effect）
 * @param {{api: object, allowedOrigins?: string[], log?: Function, handler?: Function}} deps
 * @returns {{paths: readonly string[], handler: Function, mounted: boolean, dispose: () => void}}
 */
export function registerAdminRoutes(ctx, deps = {}) {
  const api = deps?.api;
  if (!api || typeof api !== 'object') throw new TypeError('registerAdminRoutes: 需要 deps.api（createAdminApi 的返回值）');
  const log = typeof deps?.log === 'function' ? deps.log : () => {};
  const say = (msg) => { try { log(msg); } catch { /* 忽略 */ } };
  const handler = typeof deps?.handler === 'function' ? deps.handler : createAdminHandler(api, { allowedOrigins: deps?.allowedOrigins, log });
  const disposers = [];
  const mountedOn = new WeakSet();
  let mountedCount = 0;
  let disposed = false;

  function readWebServer(target) {
    try { return typeof target?.get === 'function' ? target.get('webServer') : undefined; } catch { return undefined; }
  }

  function mount(target) {
    if (disposed) return;
    const webServer = readWebServer(target);
    if (!webServer || typeof webServer.register !== 'function') return;
    if (mountedOn.has(webServer)) return;
    mountedOn.add(webServer);
    for (const path of [PANEL_PATH, ACTION_PATH]) {
      try {
        // 不传 auth：沿用 DSH 路由默认认证（required）；绝不使用 auth:'anonymous'。
        const dispose = webServer.register({ kind: 'exact', path, handler });
        if (typeof dispose === 'function') disposers.push(dispose);
        mountedCount += 1;
      } catch (err) {
        say(`[dsh-soul] 管理台路由注册失败 ${path}: ${err && err.message ? err.message : String(err)}`);
      }
    }
  }

  if (readWebServer(ctx) !== undefined) {
    mount(ctx);
  } else if (typeof ctx?.inject === 'function') {
    // webServer 尚未就绪：等它出现后再注册（dsh-video-read 同款模式）。
    try {
      const off = ctx.inject(['webServer'], (webCtx) => { mount(readWebServer(webCtx) !== undefined ? webCtx : ctx); });
      if (typeof off === 'function') disposers.push(off);
    } catch (err) {
      say(`[dsh-soul] 管理台注入 webServer 失败: ${err && err.message ? err.message : String(err)}`);
    }
  } else {
    say('[dsh-soul] 管理台未挂载：ctx 既没有 webServer，也没有 inject');
  }

  const handle = {
    paths: Object.freeze([PANEL_PATH, ACTION_PATH]),
    handler,
    get mounted() { return mountedCount > 0; },
    dispose() {
      if (disposed) return;
      disposed = true;
      while (disposers.length > 0) {
        const d = disposers.pop();
        try { d(); } catch { /* 忽略卸载异常 */ }
      }
    },
  };

  // 若宿主提供 ctx.effect：插件卸载时自动释放路由（effect 返回清理函数）。
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => () => handle.dispose());
  } catch { /* effect 不可用时由调用方显式 handle.dispose() */ }

  return handle;
}

export default registerAdminRoutes;

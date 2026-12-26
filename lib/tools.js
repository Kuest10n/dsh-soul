// dsh-soul 工具层（M4）：计划书附录 C 的七个工具，全部是对 lib/store 的薄包装。
//
// 设计要点
// - 不直接写 SQL、不绕过 store 的权限 / 白名单 / 去重 / 注入 / 敏感闸门：写操作全部调用 store.addMemory / updateMemory / archiveMemory。
// - 只读同样走 store：搜索用 store.searchMemories（visible 视图 + scope + 仅 auto/approved）；按 id 读取用
//   store.getMemoryRow 后再按 visible_memories 视图的同一判定（archived=0 且 review∈{auto,approved}）与 scope 过滤，
//   （store 目前没有 getVisibleMemory，见 docs/m4-tools-contract.md 上游缺口；将来有了则优先使用）。
// - 任何异常都转成 { ok:false, error, message } 结构化结果，工具永不向 DSH 循环抛错。
// - 工具名默认带 `soul_` 前缀（docs/m1-decisions.md 裁决 B，避免与 dsh-memory 重名导致注册抛错）；
//   传 namePrefix:'' 可得到附录 C 的裸名。
//
// 稳定签名（单测与 runtime 共用）：
//   createToolDefinitions({ store, config?, now?, scope?, resolveScope?, namePrefix? }) -> ToolDefinition[]
//   registerTools(ctx, { store, config?, now?, scope?, resolveScope?, namePrefix? }) -> { definitions, names, dispose, disposed }
//   definition.execute(args, exec?)  —— 与已安装插件一致：args 为已解析参数对象，exec 为 DSH ToolExecution/ToolRunContext。
//   兼容：execute(toolExecution) 单参形式（对象含 arguments 且含 callId/signal/name 之一）会被识别为 ToolExecution。
import { Config } from './config.js';
import { normalizeScope } from './scope.js';
import { KINDS } from './store/checks.js';
import { MEMORY_WRITE_KINDS } from './memory-kinds.js';

export const DEFAULT_NAME_PREFIX = 'soul_';
export const SEARCH_LIMIT_DEFAULT = 5;
export const RAW_LIMIT_DEFAULT = 5;
export const READ_RAW_DEFAULT_MAX_CHARS = 1000;
export const READ_RAW_RAW_MAX_DEFAULT = 4000;
/** store.searchMemories / searchRaw 对 limit 的服务端上限（见 lib/store/search.js、raw.js）。 */
export const LIMIT_SERVER_MAX = 100;
/** 附录 C：memory_search_raw 的 preview 取前 300 字。 */
export const RAW_PREVIEW_CHARS = 300;

/** 附录 C 的七个工具名（裸名）；默认注册名 = DEFAULT_NAME_PREFIX + 裸名。 */
export const APPENDIX_C_TOOL_NAMES = Object.freeze({
  search: 'memory_search',
  get: 'memory_get',
  add: 'memory_add',
  update: 'memory_update',
  forget: 'memory_forget',
  searchRaw: 'memory_search_raw',
  readRaw: 'memory_read_raw',
});

/** 生成七个注册名。 */
export function buildToolNames(prefix = DEFAULT_NAME_PREFIX) {
  const p = prefix === undefined || prefix === null ? DEFAULT_NAME_PREFIX : String(prefix);
  const out = {};
  for (const [key, bare] of Object.entries(APPENDIX_C_TOOL_NAMES)) out[key] = p + bare;
  return Object.freeze(out);
}

// ───────────────────────────── 基础小工具 ─────────────────────────────

const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function fail(error, message, extra) {
  return { ok: false, error, message, ...(extra && typeof extra === 'object' ? extra : {}) };
}

function errorText(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message.slice(0, 500);
  try { return String(err).slice(0, 500); } catch { return 'unknown error'; }
}

/** 正整数 id：接受 5 / "5"；0、"abc"、负数、小数、null 一律 null。 */
function parseId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

/** 宽松整数解析（数字或纯数字字符串）；不合法返回 null。 */
function toInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  return null;
}

function parseLimit(value, fallback, serverMax, label = 'limit') {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  const n = toInt(value);
  if (n === null || n < 1) return { ok: false, error: 'invalid', message: `${label} 必须是正整数（默认 ${fallback}，服务端上限 ${serverMax}）` };
  return { ok: true, value: Math.min(n, serverMax) };
}

function firstCodePoints(text, count) {
  if (typeof text !== 'string' || text === '') return '';
  const points = Array.from(text);
  return points.length <= count ? text : points.slice(0, count).join('');
}

function rawMaxOf(config) {
  const configured = config?.raw?.maxChars ?? config?.rawMaxChars ?? Config?.raw?.maxChars;
  return Number.isSafeInteger(configured) && configured > 0 ? configured : READ_RAW_RAW_MAX_DEFAULT;
}

/** 把解析后的 scope（'global' 或 'project:<path>'）还原成 store.addMemory 接受的输入（'global' 或原始路径）。 */
function scopeForStoreWrite(scope) {
  if (scope === 'global') return 'global';
  return scope.startsWith('project:') ? scope.slice('project:'.length) : scope;
}

function resolveScopeSafe(resolver, exec) {
  try {
    const raw = typeof resolver === 'function' ? resolver(exec) : resolver;
    if (raw === undefined || raw === null || raw === '') return 'global';
    return normalizeScope(raw);
  } catch {
    return 'global';
  }
}

function inScope(row, scope) {
  return row.scope === 'global' || row.scope === scope;
}

/**
 * 读一条“可见”的记忆行：不存在 / archived / review 非 auto,approved / 属于其他项目 → null。
 * 优先 store.getVisibleMemory(id, scope)（上游将来补齐时）；否则 getMemoryRow + 与 visible_memories 等价的过滤。
 */
function visibleMemory(store, id, scope, mode = 'work') {
  if (typeof store.getVisibleMemory === 'function') {
    // 上游异常不在这里吞掉：交给 wrap 统一转为 internal，避免把数据库故障伪装成 not_found。
    const row = store.getVisibleMemory(id, { mode, scope });
    if (!isObj(row)) return null;
    if (Number(row.archived) !== 0) return null;
    if (row.review !== 'auto' && row.review !== 'approved') return null;
    if ((row.mode === 'role' ? 'role' : 'work') !== mode) return null;
    return inScope(row, scope) ? row : null;
  }
  if (typeof store.getMemoryRow !== 'function') return null;
  const row = store.getMemoryRow(id);
  if (!isObj(row)) return null;
  if (Number(row.archived) !== 0) return null;
  if (row.review !== 'auto' && row.review !== 'approved') return null;
  if ((row.mode === 'role' ? 'role' : 'work') !== mode) return null;
  return inScope(row, scope) ? row : null;
}

function parseData(value) {
  if (isObj(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    try { const parsed = JSON.parse(value); if (isObj(parsed)) return parsed; } catch { /* 保留为 {} */ }
  }
  return {};
}

/** memory_search 的条目字段：逐项照附录 C（id、kind、content、updated_at、importance、pinned、stale、review、origin）。 */
function toSearchItem(row) {
  return {
    id: Number(row.id),
    kind: row.kind,
    content: row.content,
    updated_at: row.updated_at,
    importance: Number(row.importance),
    pinned: Number(row.pinned) === 1,
    stale: Number(row.stale) === 1,
    review: row.review,
    origin: row.origin,
  };
}

/** memory_get / memory_update 的记忆详情（含 data 对象）。 */
function formatMemoryDetail(row) {
  return {
    id: Number(row.id),
    kind: row.kind,
    scope: row.scope,
    content: row.content,
    keys: row.keys ?? '',
    importance: Number(row.importance),
    pinned: Number(row.pinned) === 1,
    stale: Number(row.stale) === 1,
    review: row.review,
    origin: row.origin,
    valid_from: row.valid_from ?? null,
    valid_to: row.valid_to ?? null,
    data: parseData(row.data),
    created_at: row.created_at,
    updated_at: row.updated_at,
    version: Number(row.version),
  };
}

const REASON_TEXT = Object.freeze({
  strict: '严格审查模式：模型写入一律先进入待确认',
  lore_requires_review: '世界书（lore）写入必须经用户确认',
  dedup_correction: '疑似纠正已有记忆，需用户确认',
  dedup_duplicate: '疑似与已有记忆重复，需用户确认',
  injection: '内容含疑似提示注入模式，已转入待确认',
  sensitive_released: '敏感内容已打码并转入待确认',
});

function reasonText(reason) {
  return REASON_TEXT[reason] ?? String(reason);
}

function failureMessage(res, names) {
  const rules = Array.isArray(res.rules) && res.rules.length ? `（${res.rules.join('、')}）` : '';
  switch (res.error) {
    case 'sensitive':
      return `内容命中敏感信息规则${rules}，已拒绝写入且未保存任何内容${typeof res.preview === 'string' && res.preview ? `；打码预览：${res.preview}` : ''}。请去掉密钥、密码、证件号、手机号等敏感信息后重试。`;
    case 'duplicate_exact':
      return `与已有记忆 #${res.existingId ?? '?'} 内容重复（相似度 ${res.similarity ?? 1}），未写入；如要修改请先用 ${names.search} 找到该 id，再用 ${names.update} 更新。`;
    case 'profile_exists':
      return '该范围已存在画像。画像只能由用户在管理页修改，工具不能创建或覆盖画像。';
    case 'not_found':
      return `记忆不存在或当前不可见（不存在、待确认、已归档，或属于其他项目）${res.id !== undefined ? `，id=#${res.id}` : ''}。`;
    case 'not_in_whitelist':
      return `目标 id 不在本会话白名单：只能修改或归档本会话中 ${names.search} 返回过、或 ${names.add} 新增的 id。`;
    case 'forbidden':
      return '工具无权执行此操作（画像、世界书、固定条目、episode 等只能由用户在管理页或提炼流程处理）。';
    case 'version_conflict':
      return `版本冲突（当前版本 v${res.currentVersion ?? '?'}）：记忆已被其他操作修改，请先用 ${names.get} 重新读取后再重试。`;
    case 'invalid':
      return '参数不合法。';
    case 'internal':
      return typeof res.message === 'string' && res.message ? res.message : '工具内部错误。';
    default:
      return `操作失败（${String(res.error)}）。`;
  }
}

/** 统一整理 store 的失败结果：保留结构化字段（rules/preview/existingId/...），补齐可读 message。 */
function describeFailure(res, names) {
  const out = { ok: false, error: typeof res.error === 'string' && res.error ? res.error : 'unknown' };
  for (const key of ['id', 'rules', 'preview', 'existingId', 'similarity', 'currentVersion', 'kind', 'field', 'dedup']) {
    if (res[key] !== undefined) out[key] = res[key];
  }
  out.message = typeof res.message === 'string' && res.message ? res.message : failureMessage(out, names);
  return out;
}

/** 本会话白名单：key = session id（无会话时 'default'）；有界 Map，防止长驻插件无限增长。 */
function createWhitelist(maxSessions = 500, maxIdsPerSession = 500) {
  const map = new Map();
  return {
    add(key, id) {
      if (!Number.isSafeInteger(id) || id <= 0) return;
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
        if (map.size > maxSessions) map.delete(map.keys().next().value);
      }
      if (set.has(id)) { set.delete(id); set.add(id); return; } // 刷新为最近使用
      set.add(id);
      if (set.size > maxIdsPerSession) set.delete(set.values().next().value);
    },
    has(key, id) { return map.get(key)?.has(id) === true; },
    ids(key) { return [...(map.get(key) ?? [])]; },
    size() { return map.size; },
  };
}

function sessionKeyOf(exec) {
  const session = exec?.agent?.session;
  const id = session?.id ?? exec?.sessionId ?? exec?.session_id ?? exec?.session?.id ?? exec?.agent?.id;
  if (typeof id === 'string' && id) return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return 'default';
}

/**
 * 识别两种调用形式：
 * 1) DSH runtime：execute(args, exec) —— args 是已解析参数对象，exec 是 ToolExecution。
 * 2) 单参 ToolExecution 兼容：execute({ arguments:{...}, callId, signal, name, agent }).
 */
function normalizeCall(args, exec) {
  if (exec === undefined && isObj(args) && Object.prototype.hasOwnProperty.call(args, 'arguments')
    && (args.callId !== undefined || args.signal !== undefined || args.name !== undefined || args.agent !== undefined)) {
    return { args: isObj(args.arguments) ? args.arguments : {}, exec: args };
  }
  return { args: isObj(args) ? args : {}, exec: exec ?? undefined };
}

function renderValue(value) {
  try { return JSON.stringify(value); } catch { return '{"ok":false,"error":"internal","message":"工具结果无法序列化"}'; }
}

const OUTPUT = Object.freeze({
  schema: Object.freeze({ type: 'object', additionalProperties: true }),
  render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
});

const DEFAULT_SCOPE_NOTE = '范围（global 或当前项目）由运行时按会话工作区判定，模型不能通过参数指定。';
const DEFAULT_MODE_NOTE = '当前会话的记忆模式（work 工作 / role 角色）同样由运行时自动限定，模型不能通过参数指定。';

// ───────────────────────────── 工厂 ─────────────────────────────

/**
 * @param {object} deps
 * @param {object} deps.store   createSoulStore() 的返回值（或具备同名方法的等价对象）
 * @param {object} [deps.config] 插件配置（用于 raw.maxChars；缺省取 store.config 或 Config）
 * @param {Function|string|Date} [deps.now] 预留时钟；时间戳一律由 store 的 clock 生成（本层不写时间）
 * @param {string|Function} [deps.scope='global'] 默认范围或范围解析器
 * @param {Function} [deps.resolveScope] (exec) => 工作区路径 | 'project:...' | 'global'
 * @param {string} [deps.namePrefix='soul_'] 注册名前缀；'' 即附录 C 裸名
 * @returns {Array<object>} 七个符合 DSH 原始 ToolDefinition 形状的对象
 */
export function createToolDefinitions(deps = {}) {
  const { store } = deps;
  if (!store || typeof store !== 'object') throw new TypeError('createToolDefinitions: 需要 store');
  const config = deps.config ?? store.config ?? Config;
  void deps.now; // 预留：store 的 clock 才是时间戳唯一来源
  const prefix = deps.namePrefix === undefined || deps.namePrefix === null ? DEFAULT_NAME_PREFIX : String(deps.namePrefix);
  const names = buildToolNames(prefix);
  const resolveScope = typeof deps.resolveScope === 'function'
    ? deps.resolveScope
    : (typeof deps.scope === 'function' ? deps.scope : () => (typeof deps.scope === 'string' && deps.scope ? deps.scope : 'global'));
  const whitelist = createWhitelist();
  const rawMax = rawMaxOf(config);

  const wrap = (fn) => async (args, exec) => {
    const call = normalizeCall(args, exec);
    try {
      return await fn(call.args, call.exec);
    } catch (err) {
      return fail('internal', `工具执行异常（已捕获，不影响继续对话）：${errorText(err)}`);
    }
  };

  /** 解析当前工具调用所属会话的记忆模式（会话级 > 项目 > work），与 runtime.deriveSessionId 同序。 */
  function memoryModeOf(exec, scope) {
    if (typeof store.resolveMode !== 'function') return 'work';
    const session = exec?.agent?.session;
    const candidates = [
      session?.header?.id,
      session?.id,
      exec?.sessionId,
      exec?.session_id,
      exec?.session?.header?.id,
      exec?.session?.id,
      exec?.agent?.sessionId,
    ];
    let sessionId = null;
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim() !== '') { sessionId = value.trim(); break; }
    }
    try {
      return store.resolveMode({ sessionId, scope }) === 'role' ? 'role' : 'work';
    } catch {
      return 'work';
    }
  }

  // ── 1. memory_search ──
  const search = wrap(async (args, exec) => {
    if (typeof args.query !== 'string') return fail('invalid', 'query 必填，且必须是字符串');
    let kind;
    if (args.kind !== undefined && args.kind !== null) {
      if (typeof args.kind !== 'string' || !KINDS.includes(args.kind)) {
        return fail('invalid', `kind 可选，必须是 ${KINDS.join(' / ')} 之一`);
      }
      kind = args.kind;
    }
    const limitR = parseLimit(args.limit, SEARCH_LIMIT_DEFAULT, LIMIT_SERVER_MAX);
    if (!limitR.ok) return limitR;
    if (args.query.trim() === '') return { ok: true, count: 0, results: [] };
    if (typeof store.searchMemories !== 'function') return fail('internal', 'store.searchMemories 不可用');
    const scope = resolveScopeSafe(resolveScope, exec);
    const memoryMode = memoryModeOf(exec, scope);
    const opts = { scope, mode: memoryMode, limit: limitR.value };
    if (kind !== undefined) opts.kind = kind;
    const rows = await store.searchMemories(args.query, opts);
    if (!Array.isArray(rows)) return fail('internal', 'store.searchMemories 未返回列表');
    const key = sessionKeyOf(exec);
    const results = rows.map((row) => {
      const item = toSearchItem(row);
      whitelist.add(key, item.id);
      return item;
    });
    return { ok: true, count: results.length, results };
  });

  // ── 2. memory_get ──
  const get = wrap(async (args, exec) => {
    const id = parseId(args.id);
    if (id === null) return fail('invalid', 'id 必填，且必须是正整数（来自 memory_search 返回的 id）');
    if (typeof store.getMemoryRow !== 'function' && typeof store.getVisibleMemory !== 'function') {
      return fail('internal', 'store 缺少可见记忆读取接口（getMemoryRow / getVisibleMemory）');
    }
    const scope = resolveScopeSafe(resolveScope, exec);
    const memoryMode = memoryModeOf(exec, scope);
    const row = visibleMemory(store, id, scope, memoryMode);
    if (!row) return fail('not_found', `记忆不存在或当前不可见（不存在、待确认、已归档，或属于其他项目），id=#${id}。`);
    return { ok: true, memory: formatMemoryDetail(row) };
  });

  // ── 3. memory_add ──
  const add = wrap(async (args, exec) => {
    if (typeof store.addMemory !== 'function') return fail('internal', 'store.addMemory 不可用');
    // 只取附录 C 允许的字段：scope/review/pinned/origin 等不能由模型指定。
    const input = {};
    if (args.kind !== undefined) input.kind = args.kind;
    if (args.content !== undefined) input.content = args.content;
    if (args.keys !== undefined) input.keys = args.keys;
    if (args.importance !== undefined) input.importance = args.importance;
    const scope = resolveScopeSafe(resolveScope, exec);
    input.scope = scopeForStoreWrite(scope); // store.addMemory 内部 normalizeScope，须传原始路径或 'global'
    input.mode = memoryModeOf(exec, scope);
    const res = store.addMemory(input, 'tool');
    if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', 'store.addMemory 返回了无法识别的结果');
    if (!res.ok) return describeFailure(res, names);
    const key = sessionKeyOf(exec);
    whitelist.add(key, Number(res.id));
    const status = res.status === 'pending' || res.review === 'pending' ? 'pending' : (res.status ?? 'added');
    const pending = status === 'pending';
    const message = pending
      ? `已记为待确认（id=#${res.id}${res.reason ? `，原因：${reasonText(res.reason)}` : ''}）。在用户于管理页（dsh-soul 记忆管理页）确认之前，这条记忆不会出现在搜索、读取或注入中；请提示用户去管理页确认。`
      : `已写入长期记忆（id=#${res.id}，review=${res.review}）。`;
    return {
      ok: true,
      id: Number(res.id),
      status,
      review: res.review ?? (pending ? 'pending' : 'auto'),
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
      ...(res.dedup !== undefined ? { dedup: res.dedup } : {}),
      message,
    };
  });

  // ── 4. memory_update ──
  const update = wrap(async (args, exec) => {
    const id = parseId(args.id);
    if (id === null) return fail('invalid', 'id 必填，且必须是正整数（来自本会话 memory_search 返回或 memory_add 新增的 id）');
    const patch = {};
    if (args.content !== undefined) patch.content = args.content;
    if (args.keys !== undefined) patch.keys = args.keys;
    if (args.importance !== undefined) patch.importance = args.importance;
    if (Object.keys(patch).length === 0) return fail('invalid', '至少提供 content、keys、importance 之一');
    if (typeof store.updateMemory !== 'function') return fail('internal', 'store.updateMemory 不可用');
    const scope = resolveScopeSafe(resolveScope, exec);
    const key = sessionKeyOf(exec);
    const memoryMode = memoryModeOf(exec, scope);
    // 先判定可见性（不存在/待确认/归档/其他项目统一 not_found，不泄露存在性），再判本会话白名单。
    const row = visibleMemory(store, id, scope, memoryMode);
    if (!row) return fail('not_found', `记忆不存在或当前不可见（不存在、待确认、已归档，或属于其他项目），id=#${id}。`);
    if (!whitelist.has(key, id)) {
      return fail('not_in_whitelist', `目标 id #${id} 不在本会话白名单：只能修改本会话 ${names.search} 返回过、或 ${names.add} 新增的 id。`);
    }
    const version = Number(row.version);
    if (!Number.isSafeInteger(version)) return fail('internal', 'store 返回的记忆缺少有效版本号');
    // 权限（fact only、pinned/lore/profile 拒绝）、敏感、注入、版本冲突都在 store.updateMemory 内最终裁决。
    const res = store.updateMemory(id, patch, version, 'tool', whitelist.ids(key), memoryMode);
    if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', 'store.updateMemory 返回了无法识别的结果');
    if (!res.ok) return describeFailure(res.error === 'not_found' || res.error === 'not_in_whitelist' || res.error === 'version_conflict' ? { id, ...res } : res, names);
    const pending = res.review === 'pending';
    const out = {
      ok: true,
      id: Number(res.id ?? id),
      status: pending ? 'pending' : 'updated',
      version: res.version ?? null,
      review: res.review ?? null,
    };
    if (res.reason !== undefined) out.reason = res.reason;
    if (pending) {
      out.message = `已更新但转入待确认（id=#${out.id}${res.reason ? `，原因：${reasonText(res.reason)}` : ''}）：用户批准前不会出现在搜索、读取或注入中，请提示用户到管理页确认。`;
    } else {
      const after = visibleMemory(store, id, scope, memoryMode);
      if (after) out.memory = formatMemoryDetail(after);
      out.message = `已更新记忆（id=#${out.id}，version v${out.version}）。`;
    }
    return out;
  });

  // ── 5. memory_forget ──
  const forget = wrap(async (args, exec) => {
    const id = parseId(args.id);
    if (id === null) return fail('invalid', 'id 必填，且必须是正整数（来自本会话 memory_search 返回或 memory_add 新增的 id）');
    if (typeof store.archiveMemory !== 'function') return fail('internal', 'store.archiveMemory 不可用');
    const scope = resolveScopeSafe(resolveScope, exec);
    const key = sessionKeyOf(exec);
    const memoryMode = memoryModeOf(exec, scope);
    const row = visibleMemory(store, id, scope, memoryMode);
    if (!row) return fail('not_found', `记忆不存在或当前不可见（不存在、待确认、已归档，或属于其他项目），id=#${id}。`);
    if (!whitelist.has(key, id)) {
      return fail('not_in_whitelist', `目标 id #${id} 不在本会话白名单：只能归档本会话 ${names.search} 返回过、或 ${names.add} 新增的 id。`);
    }
    // 归档 = archived 置 1 并写 history（软删除，不物理删除）；tool 只能归档 fact，pinned/lore/profile 由 store 拒绝。
    const res = store.archiveMemory(id, true, 'tool', whitelist.ids(key), memoryMode);
    if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', 'store.archiveMemory 返回了无法识别的结果');
    if (!res.ok) return describeFailure({ id, ...res }, names);
    return {
      ok: true,
      id: Number(res.id ?? id),
      archived: true,
      ...(res.unchanged === true ? { unchanged: true } : {}),
      ...(res.version !== undefined ? { version: res.version } : {}),
      message: `已归档记忆（id=#${res.id ?? id}；软归档而非物理删除，变更已写入历史，可在管理页查看或恢复）。`,
    };
  });

  // ── 6. memory_search_raw ──
  const searchRaw = wrap(async (args, exec) => {
    if (typeof args.query !== 'string') return fail('invalid', 'query 必填，且必须是字符串');
    const limitR = parseLimit(args.limit, RAW_LIMIT_DEFAULT, LIMIT_SERVER_MAX);
    if (!limitR.ok) return limitR;
    if (args.query.trim() === '') return { ok: true, count: 0, results: [] };
    if (typeof store.searchRaw !== 'function') return fail('internal', 'store.searchRaw 不可用');
    // 原话与记忆一样严格按会话 scope 隔离（global 只看 global 行，项目只看本项目行）。
    const scope = resolveScopeSafe(resolveScope, exec);
    const memoryMode = memoryModeOf(exec, scope);
    const rows = store.searchRaw(args.query, { limit: limitR.value, scope, mode: memoryMode });
    if (!Array.isArray(rows)) return fail('internal', 'store.searchRaw 未返回列表');
    const fullOf = typeof store.getRawMessage === 'function' ? (mid) => store.getRawMessage(mid, scope, memoryMode) : null;
    const results = rows.map((row) => {
      let text = null;
      if (fullOf) {
        try {
          const full = fullOf(row.messageId);
          if (isObj(full) && typeof full.text === 'string') text = full.text;
        } catch { text = null; }
      }
      return {
        messageId: Number(row.messageId),
        session_id: row.sessionId,
        msg_index: row.msgIndex,
        role: row.role,
        created_at: row.createdAt,
        // 附录 C 要求 preview 为前 300 字；store.searchRaw 只给 200 字，这里用 store.getRawMessage 的全文自算。
        preview: text === null ? (typeof row.preview === 'string' ? row.preview : '') : firstCodePoints(text, RAW_PREVIEW_CHARS),
      };
    });
    return { ok: true, count: results.length, results };
  });

  // ── 7. memory_read_raw ──
  const readRaw = wrap(async (args, exec) => {
    const messageId = parseId(args.messageId);
    if (messageId === null) return fail('invalid', 'messageId 必填，且必须是正整数（来自 memory_search_raw 返回的 messageId）');
    let offset = 0;
    if (args.offset !== undefined && args.offset !== null) {
      const n = toInt(args.offset);
      if (n === null || n < 0) return fail('invalid', 'offset 必须是非负整数（默认 0）');
      offset = n;
    }
    let requested = Math.min(READ_RAW_DEFAULT_MAX_CHARS, rawMax);
    if (args.maxChars !== undefined && args.maxChars !== null) {
      const n = toInt(args.maxChars);
      if (n === null || n < 1) return fail('invalid', `maxChars 必须是正整数（默认 ${READ_RAW_DEFAULT_MAX_CHARS}，上限等于 raw.maxChars=${rawMax}）`);
      requested = Math.min(n, rawMax); // 超过 raw.maxChars 时按上限截断（与 store.readRaw 的 clamp 一致）
    }
    if (typeof store.readRaw !== 'function') return fail('internal', 'store.readRaw 不可用');
    const scope = resolveScopeSafe(resolveScope, exec);
    const memoryMode = memoryModeOf(exec, scope);
    const res = store.readRaw(messageId, { offset, maxChars: requested, scope, mode: memoryMode });
    if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', 'store.readRaw 返回了无法识别的结果');
    if (!res.ok) return describeFailure(res, names);
    return {
      ok: true,
      messageId: Number(res.messageId ?? messageId),
      session_id: res.sessionId,
      msg_index: res.msgIndex,
      role: res.role,
      created_at: res.createdAt,
      offset: res.offset,
      length: res.length,
      maxChars: requested,
      text: res.text,
      truncated: res.truncated === true,
      nextOffset: res.nextOffset ?? null,
    };
  });

  // ── 工具定义（原始 JSON Schema：DSH 支持的子集：type/properties/required/additionalProperties/enum/items/description/default） ──
  const scopeHint = ` ${DEFAULT_SCOPE_NOTE}${DEFAULT_MODE_NOTE}`;
  return [
    {
      name: names.search,
      description: `搜索长期记忆（事实卡、偏好、决定、进展摘要、画像、世界书）里与 query 相关的内容。只返回当前可见的记忆（不含待确认与已归档），stale=true 表示可能已过时。返回的 id 会进入本会话白名单，之后可用 ${names.update} / ${names.forget} 操作。${scopeHint}`,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词或自然语言问题，必填' },
          kind: { type: 'string', enum: [...KINDS], description: '可选：只搜某一类（profile / lore / fact / episode）' },
          limit: { type: 'integer', default: SEARCH_LIMIT_DEFAULT, description: '返回条数，默认 5，服务端上限 100' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: search,
    },
    {
      name: names.get,
      description: `按 id 读取一条可见记忆的完整详情（含 data）。只返回当前项目或 global 范围内已确认、未归档的记忆；待确认、已归档、其他项目的 id 一律视为不存在。${scopeHint}`,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: `记忆 id（${names.search} 返回的 id），必填` },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: get,
    },
    {
      name: names.add,
      description: `新增一条长期记忆。kind 只能是五类之一：rule（协作规范）、preference（用户偏好）、lore（带触发词的背景资料，keys 必填）、lesson（经验教训）、summary（会话摘要，仅项目范围）；profile（用户画像）与 episode 只能由用户在管理页或提炼流程写入，工具写入会被拒绝。写 lore、开启严格审查模式、或命中疑似重复/注入模式时返回 status="pending"，需用户在管理页确认后才生效；待确认内容不会出现在搜索、读取或注入中。敏感信息（密钥、密码、证件号、手机号等）会被拒绝且不保存。返回 id、status、review 与 message。${scopeHint}`,
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...MEMORY_WRITE_KINDS], description: '记忆类型：rule 协作规范 / preference 用户偏好 / lore 背景资料（keys 必填）/ lesson 经验教训 / summary 会话摘要' },
          content: { type: 'string', description: '记忆正文，必填' },
          keys: { type: 'string', description: '世界书触发词，lore 必填；逗号分隔（也接受字符串数组）' },
          importance: { type: 'integer', default: 3, description: '重要度 1..5 的整数，可选，默认 3；越界会被 store 拒绝' },
        },
        required: ['kind', 'content'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: add,
    },
    {
      name: names.update,
      description: `修改本会话已通过 ${names.search} 搜索到、或通过 ${names.add} 新增过的事实卡（fact）。id 必须在本会话白名单内；画像、世界书（lore）、episode、固定条目（pinned）会被拒绝。至少提供 content、keys、importance 之一；新内容命中注入模式会转为待确认。成功返回修改后的记忆详情、version 与 message。${scopeHint}`,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '要修改的记忆 id，必填，必须在当前会话白名单内' },
          content: { type: 'string', description: '新的正文，可选' },
          keys: { type: 'string', description: '新的触发词（仅 lore 有意义，工具不能改 lore），可选' },
          importance: { type: 'integer', description: '新的重要度 1..5 的整数，可选；越界会被 store 拒绝' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: update,
    },
    {
      name: names.forget,
      description: `归档（软删除，不物理删除）一条本会话白名单内的事实卡（fact）。归档后该记忆立即不出现在搜索、读取和注入中，变更写入历史并可在管理页恢复。画像、世界书（lore）、episode、固定条目（pinned）会被拒绝；不在本会话白名单的 id 会被拒绝。${scopeHint}`,
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '要归档的记忆 id，必填，必须在当前会话白名单内' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: forget,
    },
    {
      name: names.searchRaw,
      description: `在用户与助手的历史原话档案中搜索关键词，用于找回很久以前说过的话。仅检索当前工作区会话的原话；不同工作区/项目的原话互不可见。query 必填，为空字符串时返回空列表；只返回未删除消息，每条给 messageId、session_id、msg_index、role、created_at 与 preview（前 300 字）。要读全文请用 ${names.readRaw} 按 messageId 分页读取。`,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '原话检索词，必填；空串返回空列表' },
          limit: { type: 'integer', default: RAW_LIMIT_DEFAULT, description: '返回条数，默认 5，服务端上限 100' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: searchRaw,
    },
    {
      name: names.readRaw,
      description: `按 messageId 分页读取一条原话的完整正文。仅限当前工作区会话的原话；其他工作区/项目或已删除的 messageId 一律视为不存在。offset 默认 0，maxChars 默认 ${READ_RAW_DEFAULT_MAX_CHARS}、最大等于 raw.maxChars（默认 ${rawMax}）。返回 text、offset、length、truncated、nextOffset；truncated=true 时以 nextOffset 作为下一次的 offset 继续读，直到 nextOffset=null。`,
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'integer', description: `原话消息 id（${names.searchRaw} 返回的 messageId），必填` },
          offset: { type: 'integer', default: 0, description: '起始字符偏移（按 Unicode 码点），默认 0' },
          maxChars: { type: 'integer', default: READ_RAW_DEFAULT_MAX_CHARS, description: `本次最多读取的字符数，默认 ${READ_RAW_DEFAULT_MAX_CHARS}，上限等于 raw.maxChars（默认 ${rawMax}）` },
        },
        required: ['messageId'],
        additionalProperties: false,
      },
      output: OUTPUT,
      execute: readRaw,
    },
  ];
}

/** registerTools 默认的范围解析：优先用 ctx.workingDirectory.get(exec.agent.session)，否则退回 'global'。 */
export function makeCtxScopeResolver(ctx) {
  return (exec) => {
    const session = exec?.agent?.session;
    let wd = null;
    // Cordis 的 Service 属性读取要求 inject 声明；ctx.get(name) 免 inject，所以必须先试 ctx.get。
    try {
      if (typeof ctx?.get === 'function') {
        const viaGet = ctx.get('workingDirectory');
        if (viaGet) wd = viaGet;
      }
    } catch { /* 落回属性读取 */ }
    if (!wd) {
      try { wd = ctx?.workingDirectory ?? null; } catch { wd = null; }
    }
    if (session && wd && typeof wd.get === 'function') {
      try {
        const dir = wd.get(session);
        if (typeof dir === 'string' && dir.trim()) return dir;
      } catch { /* 落回下面的通用候选 */ }
    }
    for (const cand of [exec?.workingDirectory, exec?.cwd, exec?.agent?.workingDirectory, session?.workingDirectory]) {
      if (typeof cand === 'string' && cand.trim()) return cand;
    }
    return 'global';
  };
}

/**
 * 逐个 ctx.tools.register(def)（签名见 DSH tools 子系统：register(definition) 返回 dispose 函数）。
 * 任一注册失败（例如工具重名）会回滚已注册的前几个再抛出，避免半注册状态。
 * 同时通过 ctx.effect(() => dispose) 绑定插件卸载清理（若 ctx.effect 存在）。
 * @returns {{definitions: object[], names: string[], readonly disposed: boolean, dispose: () => void}}
 */
export function registerTools(ctx, deps = {}) {
  // 解析 tools 服务：优先注入的 deps.tools → ctx.get('tools')（免 inject）→ 属性读取（仅在已 inject 时可用）。
  let toolsService = deps.tools ?? null;
  if (!toolsService && typeof ctx?.get === 'function') {
    try { toolsService = ctx.get('tools') ?? null; } catch { toolsService = null; }
  }
  if (!toolsService) {
    try { toolsService = ctx?.tools ?? null; } catch { toolsService = null; }
  }
  if (!toolsService || typeof toolsService.register !== 'function') throw new TypeError('registerTools: 需要 tools.register（ctx.get("tools") 或 deps.tools）');
  const resolveScope = deps.resolveScope ?? makeCtxScopeResolver(ctx);
  const definitions = createToolDefinitions({ ...deps, resolveScope });
  const disposers = [];
  try {
    for (const def of definitions) {
      const returned = toolsService.register(def);
      disposers.push(typeof returned === 'function' ? returned : () => {});
    }
  } catch (err) {
    for (const dispose of [...disposers].reverse()) { try { dispose(); } catch { /* 回滚尽力而为 */ } }
    throw err;
  }
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) { try { d(); } catch { /* 卸载尽力而为 */ } }
  };
  if (typeof ctx.effect === 'function') {
    try { ctx.effect(() => dispose); } catch { /* effect 注册失败不影响手动 dispose */ }
  }
  return {
    definitions,
    names: definitions.map((d) => d.name),
    dispose,
    get disposed() { return disposed; },
  };
}

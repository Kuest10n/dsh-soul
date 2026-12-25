// lib/billion.js — M6：与 billion context 共存的检测与档位判定（零依赖、只读）。
//
// 实测依据（docs/api-found.md §4/§7/§9、docs/recon-events.md、docs/recon-llm-billion.md）：
//   - 插件层：ctx.get('pluginManager') / ctx.pluginManager 的 listPlugins(): Promise<PluginInfo[]>；
//     bili 的 entryId 含 bili-native / bili-compaction-gate，moduleName 为 billion-context 或
//     billion-context/dsh-compaction-gate；另支持 config.coexist.longContextPluginIds 自定义。
//   - 工具层：ctx.get('tools') / ctx.tools 的 getAll(agent): readonly ToolDefinition[]（同步，需 agent scope；
//     PTC root 只有 [run_code]、无 root 会抛 ToolRegistryUnavailableError → 该层跳过，交给插件层）。
//     bili 特征 = acp_* 工具与 compress/decompress/search_context 同时在工具表；另支持
//     config.coexist.longContextToolNames 自定义（精确匹配工具名）。
//   - 纪律：只读列表；不调用、不注册、不注销任何插件/工具；不依赖 Cordis 服务名；任何失败只 debug，
//     按「未检测到」降级，绝不抛到调用方。
// 契约与测试证据见 docs/m6-contract.md。
export const BILI_PLUGIN_ID_PATTERN = /bili-native|bili-compaction-gate/i;
export const BILI_MODULE_NAMES = Object.freeze(['billion-context', 'billion-context/dsh-compaction-gate']);
export const BILI_TOOL_ANCHORS = Object.freeze(['acp_status', 'acp_cache', 'acp_read_original_image']);
export const BILI_TOOL_GENERIC = Object.freeze(['compress', 'decompress', 'search_context']);
export const HINT_MANUAL_ENABLE = 'manual_enable_when_installed';
export const COEXIST_MODES = Object.freeze(['auto', 'on', 'off']);
export const DEFAULT_TTL_MS = 10000;

function textOf(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function errorText(err) {
  return err && typeof err.message === 'string' ? err.message : String(err);
}

function debugLog(log, message) {
  try { log?.debug?.(message); } catch { /* 日志失败不影响检测 */ }
}

/**
 * 归一化 coexist 配置。入参可以是完整配置对象（取其 .coexist）或 coexist 子对象本身；
 * 非法 mode 回退 'auto'，数组去空、去重。每次调用实时读取，允许运行时修改配置后下次检测生效。
 */
export function normalizeCoexistConfig(config) {
  const raw = config && typeof config === 'object' && config.coexist && typeof config.coexist === 'object'
    ? config.coexist
    : (config && typeof config === 'object' ? config : {});
  const mode = COEXIST_MODES.includes(raw.mode) ? raw.mode : 'auto';
  const list = (value) => (Array.isArray(value) ? [...new Set(value.map(textOf).filter((x) => x !== ''))] : []);
  return { mode, longContextPluginIds: list(raw.longContextPluginIds), longContextToolNames: list(raw.longContextToolNames) };
}

/** 单条插件信息是否命中：默认 bili 的 entryId/moduleName 规则，或自定义 longContextPluginIds。 */
export function matchPlugin(plugin, customIds = []) {
  if (!plugin || typeof plugin !== 'object') return false;
  const id = textOf(plugin.entryId ?? plugin.id);
  const mod = textOf(plugin.moduleName ?? plugin.name);
  if (BILI_PLUGIN_ID_PATTERN.test(id)) return true;
  if (BILI_MODULE_NAMES.includes(mod)) return true;
  return (Array.isArray(customIds) ? customIds : []).some((x) => x !== '' && (id.includes(x) || mod === x));
}

function matchedPluginHits(list, customIds) {
  const hits = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (!matchPlugin(p, customIds)) continue;
    const label = textOf(p.entryId ?? p.id) || textOf(p.moduleName ?? p.name);
    if (label !== '' && !hits.includes(label)) hits.push(label);
  }
  return hits;
}

function matchedToolHits(names, customNames) {
  const set = new Set((Array.isArray(names) ? names : []).map(textOf).filter((x) => x !== ''));
  const hits = [];
  for (const x of Array.isArray(customNames) ? customNames : []) if (set.has(x) && !hits.includes(x)) hits.push(x);
  // 内置规则：bili 特征工具（acp_*）与通用名（compress/decompress/search_context）同时在工具表才算命中；
  // 单独的 compress 等通用名可能来自别家插件，不单独触发。
  const hasAnchor = BILI_TOOL_ANCHORS.some((x) => set.has(x));
  const hasGeneric = BILI_TOOL_GENERIC.some((x) => set.has(x));
  if (hasAnchor && hasGeneric) {
    for (const x of [...BILI_TOOL_ANCHORS, ...BILI_TOOL_GENERIC]) if (set.has(x) && !hits.includes(x)) hits.push(x);
  }
  return hits;
}

/** 工具名集合是否命中 bili：特征工具组合在场，或命中自定义 longContextToolNames（精确匹配）。 */
export function matchToolNames(names, customNames = []) {
  return matchedToolHits(names, customNames).length > 0;
}

/** 开关优先于检测：on→compact、off→standard、auto→detected?compact:standard。 */
export function decideEffective(mode, detected) {
  if (mode === 'on') return 'compact';
  if (mode === 'off') return 'standard';
  return detected === true ? 'compact' : 'standard';
}

function resolvePluginSource(ctx, deps) {
  if (deps.pluginManager !== undefined) return deps.pluginManager;
  try {
    if (typeof ctx?.get === 'function') {
      const pm = ctx.get('pluginManager');
      if (pm !== undefined && pm !== null) return pm;
    }
  } catch { /* 落回属性读取 */ }
  try { return ctx?.pluginManager; } catch { return undefined; }
}

function resolveToolsSource(ctx, deps) {
  if (deps.tools !== undefined) return deps.tools;
  try {
    if (typeof ctx?.get === 'function') {
      const tools = ctx.get('tools');
      if (tools !== undefined && tools !== null) return tools;
    }
  } catch { /* 落回属性读取 */ }
  try { return ctx?.tools; } catch { return undefined; }
}

async function listPluginHits(source, customIds, log) {
  try {
    if (source === null || source === undefined) return [];
    let list = typeof source?.listPlugins === 'function' ? source.listPlugins() : (typeof source === 'function' ? source() : source);
    if (list && typeof list.then === 'function') list = await list;
    return matchedPluginHits(list, customIds);
  } catch (err) {
    debugLog(log, `长上下文插件检测失败（按未检测到处理）：${errorText(err)}`);
    return [];
  }
}

function listToolHits(source, customNames, agent, log) {
  try {
    if (source === null || source === undefined) return [];
    let listed;
    if (typeof source?.getAll === 'function') listed = agent === undefined ? source.getAll() : source.getAll(agent);
    else if (typeof source === 'function') listed = agent === undefined ? source() : source(agent);
    else listed = source;
    if (listed && typeof listed.then === 'function') {
      debugLog(log, '工具表检测跳过：getAll 返回 Promise（实测 getAll 为同步 API）');
      return [];
    }
    const names = (Array.isArray(listed) ? listed : []).map((t) => textOf(typeof t === 'string' ? t : (t && (t.name ?? t.id))));
    return matchedToolHits(names, customNames);
  } catch (err) {
    debugLog(log, `长上下文工具检测失败（按未检测到处理）：${errorText(err)}`);
    return [];
  }
}

/**
 * 创建共存检测器。
 * @param {object} [options]
 * @param {object} [options.config] 完整配置对象或 coexist 子对象（实时读取，不复制）
 * @param {object} [options.ctx] 宿主 ctx；只用于可选探测 pluginManager / tools
 * @param {object} [options.log] 日志器（只用 debug）；缺省静默
 * @param {object} [options.deps] 单测注入：{ pluginManager?, tools?, }（覆盖 ctx 探测）
 * @param {number} [options.ttlMs] auto 档缓存有效期（毫秒，默认 10000；0 表示每次重检）
 * @param {Function} [options.now] 时钟（返回毫秒时间戳；单测 TTL 用）
 * @returns {{detect: Function, ensureDetected: Function, describe: Function, invalidate: Function}}
 *   - detect({agent}?) → Promise<boolean>：强制重检两层并刷新缓存（不抛）。
 *   - ensureDetected({agent}?) → Promise<boolean>：缓存为空或超过 TTL 才重检。
 *   - describe() → {mode, detected, effective, sources:{plugin,tool}, hint}（同步读缓存）。
 *   - invalidate()：清空缓存，下次 ensureDetected 必重检。
 */
export function createBillionDetector(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ctx = opts.ctx ?? null;
  const log = opts.log ?? null;
  const deps = opts.deps && typeof opts.deps === 'object' ? opts.deps : {};
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0 ? opts.ttlMs : DEFAULT_TTL_MS;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const readConfig = () => normalizeCoexistConfig(opts.config);
  let state = { detected: false, sources: { plugin: [], tool: [] }, checkedAt: null };
  const clockNow = () => {
    try { const value = Number(nowFn()); return Number.isFinite(value) ? value : Date.now(); } catch { return Date.now(); }
  };

  async function detect(input = {}) {
    const agent = input && typeof input === 'object' ? input.agent : undefined;
    const cfg = readConfig();
    const plugin = await listPluginHits(resolvePluginSource(ctx, deps), cfg.longContextPluginIds, log);
    const tool = listToolHits(resolveToolsSource(ctx, deps), cfg.longContextToolNames, agent, log);
    state = { detected: plugin.length > 0 || tool.length > 0, sources: { plugin, tool }, checkedAt: clockNow() };
    return state.detected;
  }

  async function ensureDetected(input = {}) {
    if (state.checkedAt === null || clockNow() - state.checkedAt >= ttlMs) return detect(input);
    return state.detected;
  }

  function invalidate() {
    state = { detected: false, sources: { plugin: [], tool: [] }, checkedAt: null };
  }

  function describe() {
    const cfg = readConfig();
    const detected = state.detected === true;
    return {
      mode: cfg.mode,
      detected,
      effective: decideEffective(cfg.mode, detected),
      sources: { plugin: [...state.sources.plugin], tool: [...state.sources.tool] },
      hint: cfg.mode === 'auto' && !detected ? HINT_MANUAL_ENABLE : null,
    };
  }

  return { detect, ensureDetected, describe, invalidate };
}

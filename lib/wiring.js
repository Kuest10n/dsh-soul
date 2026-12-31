/**
 * lib/wiring.js — M3-B：把「真实会话事件 → capture 入队 → LLM 提炼 → episode」接到 DSH 运行时。
 *
 * 职责（只做接线与编排，不碰 SQL 写操作、不改 capture/llm 的语义）：
 *   1. 启动恢复：store.recoverJobs()（补建上次退出后未处理的原话范围）。
 *   2. 事件监听：ctx.on('session/event') 抽取 user/assistant 原话 → capture.observe()；
 *      ctx.on('agent/status') 在 status==='idle' 时 capture.tick() + pump()。
 *   3. 定时器：默认每 30s tick()+pump()（unref，不阻止进程退出）。
 *   4. LLM 组装：createLlmClient({ llmConfig, dshAdapter })；DSH 的 llm 服务经
 *      ctx.get('llm') ?? ctx.llm 探测，缺省时用 ctx.inject(['llm'], cb) 可选注入；
 *      当前模型来自 agentDefaultModel.currentSelection()。任何服务缺失只降级为
 *      configured:false（不认领、不报错），绝不抛到 Host。
 *   5. 单飞 pump：runner.drain({ max: 5, now })；!llm.configured 时直接跳过。
 *   6. dispose：清定时器 → 摘监听 → capture.flush()（落盘剩余原话）；不关 store
 *      （store 由 runtime.dispose 最后关闭，index.js 保证顺序 wiring → tools → runtime）。
 *   7. getHealth()：{ llm: llm.status(), pending, dropped, … } 供管理页/健康检查读取。
 *
 * 契约与已知局限见 docs/m3-wiring-contract.md。
 */
import { randomUUID } from 'node:crypto';
import { Config } from './config.js';
import { createCapture, createRunner } from './capture.js';
import { buildExtractionPrompts, createDSHAdapter, createLlmClient, prepareConversation } from './llm.js';
import { makeLogger } from './runtime.js';
import { normalizeScope } from './scope.js';
import { makeCtxScopeResolver } from './tools.js';

const DEFAULT_INTERVAL_MS = 30000;
// H1：超过这个宽限期才跑，说明是「关机错过排期」的补跑而不是准点批次。
const CATCHUP_GRACE_MS = 5 * 60000;
const PUMP_BATCH = 5;
const LLM_TIMEOUT_MS = 60000;
const CAPTURE_METHODS = ['recoverJobs', 'addRawMessage', 'enqueueJobs', 'listRawAfter', 'getJobWatermarks'];
const RUNNER_METHODS = ['claimNextJob', 'listRawRange', 'addEpisode', 'getMemoryRow'];

function messageOf(err) {
  return err && err.message ? String(err.message) : String(err);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 从消息 content 里只取正文文本块（跳过 reasoning / tool-call 等）；字符串 content 原样接受。 */
export function textOfContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** 稳定的消息序号：event.seq（每会话从 0 连续、持久、重载不重复）；缺失返回 null。 */
function indexOf(event) {
  if (Number.isInteger(event.seq) && event.seq >= 0) return event.seq;
  const inner = isObject(event.data) ? event.data.seq : undefined;
  if (Number.isInteger(inner) && inner >= 0) return inner;
  return null;
}

function sessionIdOf(session, event) {
  const candidates = [session?.header?.id, session?.id, event?.sessionId];
  for (const value of candidates) if (nonEmpty(value)) return value;
  return null;
}

/**
 * 纯函数：把一条 SessionEvent 抽取成 capture.observe 的入参；不该记录的事件返回 null。
 * - user/message：data 即 UserMessage；跳过 source.kind 非 'user' 的合成消息（含本插件 'dsh-soul' 便签）；
 * - assistant/message：data.message 为 AssistantMessage，只取 text 块（纯工具调用/推理步骤 → 空文本 → 跳过）；
 * - 空文本、缺 seq、缺 sessionId → 跳过。
 */
export function extractEventMessage(session, event) {
  if (!isObject(event)) return null;
  const type = event.type;
  if (type !== 'user/message' && type !== 'assistant/message') return null;
  const role = type === 'user/message' ? 'user' : 'assistant';
  const data = event.data;
  const msg = role === 'assistant' ? (isObject(data) ? data.message : null) : data;
  if (!isObject(msg)) return null;
  if (msg.role !== undefined && msg.role !== role) return null;
  if (role === 'user' && isObject(msg.source) && msg.source.kind !== undefined && msg.source.kind !== null && msg.source.kind !== 'user') return null;
  const text = textOfContent(msg.content);
  if (text === '') return null;
  const msgIndex = indexOf(event);
  if (msgIndex === null) return null;
  const sessionId = sessionIdOf(session, event);
  if (!sessionId) return null;
  return { sessionId, msgIndex, role, text };
}

/** 探一个可选服务：ctx.get(name) 优先，回退 ctx[name]；任何异常都当作不可用。 */
function getService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const value = ctx.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch { /* 服务未就绪 */ }
  try { return ctx ? ctx[name] ?? null : null; } catch { return null; }
}

function missingMethods(store, names) {
  return names.filter((name) => !store || typeof store[name] !== 'function');
}

function emptyCounts() {
  return { pending: null, running: null, failed: null, done: null, dropped: null, total: null };
}

/** 仅初始化失败的兜底 wiring：接口齐全、全部 no-op，绝不再抛异常。 */
function degradedWiring(reason, { intervalMs, capCfg, describe }) {
  const base = {
    degraded: true,
    problem: reason,
    capture: null,
    llm: null,
    runner: null,
    getHealth: () => ({
      ok: true, degraded: true, problem: reason, ...describe(),
      pending: null, dropped: null, failed: null, running: null, done: null, total: null, countsAvailable: false,
      capture: { enabled: capCfg.enabled !== false, observeReady: false, pumping: false, intervalMs, timer: false, lastPump: null, lastJobError: null, pumpState: null, schedule: null },
      updatedAt: new Date().toISOString(),
    }),
    pump: async () => ({ ok: true, processed: 0, skipped: 'wiring_unavailable', results: [] }),
    drain: async () => ({ ok: true, processed: 0, skipped: 'wiring_unavailable', results: [] }),
    dispose: () => {},
  };
  return base;
}

/**
 * 创建 dsh-soul 的运行接线。
 * @param {object} ctx 宿主上下文（Cordis ctx；测试可传 fake：on / effect / get / logger / inject）
 * @param {object} options { store, config?, log?, now?, intervalMs?, timer?, llm?, workerId?, idleRole? }
 *   - llm：测试/调用方可注入完整的 fake 客户端（需带 complete/configured/route/status）；缺省按 config.llm 组装。
 *   - now：时钟函数（默认 () => new Date()）；intervalMs：定时器间隔（默认 30000，<=0 关闭）；timer：false 则不起定时器。
 */
export function createWiring(ctx, options = {}) {
  const opts = isObject(options) ? options : {};
  const store = opts.store ?? null;
  const config = isObject(opts.config) ? opts.config : Config;
  const capCfg = isObject(config.capture) ? config.capture : Config.capture;
  const llmCfg = isObject(config.llm) ? config.llm : Config.llm;
  const logger = makeLogger(opts.log ?? (ctx && isObject(ctx.logger) ? ctx.logger : undefined));
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  // 原话归属会话所在工作区：与记忆工具复用同一套 workingDirectory → scope 解析。
  const resolveScope = makeCtxScopeResolver(ctx);
  const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : DEFAULT_INTERVAL_MS;
  const useTimer = opts.timer !== false;
  const workerId = nonEmpty(opts.workerId) ? opts.workerId : `soul-${process.pid}-${randomUUID().slice(0, 8)}`;
  const disposeWaitMs = Number.isFinite(opts.disposeWaitMs) ? Math.max(0, opts.disposeWaitMs) : 800;
  // 共享中止源：所有 LLM 调用都带上它的 signal；dispose 时 abort，正在飞的提炼请求会尽快以 ABORTED 失败。
  const abortController = new AbortController();
  const state = {
    disposed: false, disposePromise: null, capture: null, llm: null, runner: null, timer: null, pumping: false, pumpPromise: null,
    lastPump: null, lastJobError: null, llmProblem: null, wired: false, recovered: null,
    lastBatchAt: null, nextRunAt: null, lastBatch: null,
    pumpState: null, pumpStateJson: null, llmProbe: null,
    dshRoute: null, // 最近一次经宿主内部通道解析出的模型（仅供展示，不落库）
  };
  // G6：提炼频率 = 每天一次（默认 04:00 本地时间，可配置 capture.schedule.{mode,hour,minute}）。
  const scheduleCfg = (() => {
    const s = isObject(capCfg.schedule) ? capCfg.schedule : {};
    const mode = s.mode === 'off' ? 'off' : 'daily';
    const hour = Number.isFinite(s.hour) ? Math.trunc(s.hour) : 4;
    const minute = Number.isFinite(s.minute) ? Math.trunc(s.minute) : 0;
    return { mode, hour: Math.min(23, Math.max(0, hour)), minute: Math.min(59, Math.max(0, minute)) };
  })();
  const disposers = [];

  /** 给 llm 客户端套一层：complete 缺省携带 wiring 的中止 signal（注入的 fake 也能被 dispose 中断）。 */
  function withAbortSignal(client, signal) {
    if (!client || typeof client.complete !== 'function') return client;
    return Object.create(client, {
      complete: {
        enumerable: true, configurable: true, writable: true,
        value: (args = {}) => client.complete({ ...args, signal: args?.signal ?? signal }),
      },
    });
  }

  /** dispose 之后，runner 对 store 的任何方法调用都不再触碰真实 store：读返回空值、写返回结构化失败。 */
  function guardStoreForRunner(target) {
    if (!target || typeof target !== 'object') return target;
    return new Proxy(target, {
      get(obj, prop) {
        const value = Reflect.get(obj, prop, obj);
        if (typeof value !== 'function') return value;
        return (...args) => {
          if (state.disposed) {
            if (prop === 'claimNextJob' || prop === 'getJobById' || prop === 'getMemoryRow') return null;
            if (prop === 'listRawRange' || prop === 'searchMemories' || prop === 'listMemories') return [];
            return { ok: false, skipped: 'disposed', error: 'disposed', message: '插件已卸载：忽略 dispose 之后的存储调用' };
          }
          return value.apply(obj, args);
        };
      },
    });
  }
  const runnerStore = guardStoreForRunner(store);

  function isoNow(value) {
    const d = value === undefined ? nowFn() : value;
    const ms = d instanceof Date ? d.getTime() : (typeof d === 'number' ? d : Date.parse(String(d)));
    return Number.isFinite(ms) ? ms : null;
  }

  // Q2：「跟随宿主默认」= 宿主内部通道。宿主 auxiliaryModel 服务持有共享默认模型
  // （候选 deepseek-account / deepseek-official，凭证由宿主持有），与当前会话所选 provider（如 a2a）无关。
  // 不声明任务行、不落设置项；每次调用重新解析，宿主换模型后立即生效。
  const AUX_TASK = Object.freeze({
    id: 'dsh-soul.extract', settingsNs: 'auxiliary-model-dsh-soul.extract',
    label: { en: 'dsh-soul extraction', zh: 'dsh-soul 提炼' }, defaultModel: 'auxiliary', defaultEffort: 'inherit',
  });

  function auxiliaryService() {
    const svc = getService(ctx, 'auxiliaryModel');
    return svc && typeof svc.select === 'function' ? svc : null;
  }

  function describeLlm() {
    if (state.llm && typeof state.llm.status === 'function') {
      try {
        const status = state.llm.status();
        if (isObject(status)) {
          const safe = { ...status };
          delete safe.apiKey;
          // DSH 路由的模型不是配置项：走宿主内部通道时回填最近解析到的模型；
          // 未走内部通道（宿主没有 auxiliaryModel 服务）时才回填当前会话所选模型，便于管理页展示。
          if (safe.provider === 'dsh' && !nonEmpty(safe.model)) {
            try {
              if (auxiliaryService()) {
                if (state.dshRoute && nonEmpty(state.dshRoute.model)) safe.model = state.dshRoute.model;
              } else {
                const selected = getService(ctx, 'agentDefaultModel')?.currentSelection?.();
                if (selected && nonEmpty(selected.model)) safe.model = selected.model;
              }
            } catch { /* 读取选择失败不影响状态快照 */ }
          }
          return safe;
        }
      } catch { /* 落到兜底 */ }
    }
    return {
      provider: 'none', configured: false, reason: state.llmProblem ?? 'llm_not_initialized', model: '',
      maxOutputTokens: llmCfg.maxOutputTokens ?? Config.llm.maxOutputTokens, sendHistory: llmCfg.remote?.sendHistory === true,
    };
  }

  function describeBase() {
    const llm = describeLlm();
    return { llm, route: llm.provider ?? 'none', configured: llm.configured === true };
  }

  // —— 启动校验：store 缺关键方法 → 降级（不抛） ——
  const missing = missingMethods(store, [...CAPTURE_METHODS, ...RUNNER_METHODS]);
  if (missing.length > 0) {
    const reason = `store 缺少方法：${missing.join(', ')}`;
    logger.warn(`捕获接线降级（${reason}）`);
    return degradedWiring(reason, { intervalMs, capCfg, describe: describeBase });
  }

  // —— LLM：DSH 内部适配器 + openai 兼容兜底（或测试注入的 fake） ——
  function buildDshAdapter() {
    const llmService = getService(ctx, 'llm');
    const selectionService = getService(ctx, 'agentDefaultModel');
    if (!llmService || typeof llmService.prepareCall !== 'function') return null;
    // L2：profile 里显式写了 llm.provider+llm.model 就用它；否则跟随宿主默认（宿主内部通道）。
    const pinned = (() => {
      const pv = typeof llmCfg.provider === 'string' ? llmCfg.provider.trim() : '';
      const md = typeof llmCfg.model === 'string' ? llmCfg.model.trim() : '';
      if (pv === '' || md === '' || pv === 'auto') return null;
      return { provider: pv, model: md };
    })();
    const aux = auxiliaryService();
    if (!pinned && !aux && (!selectionService || typeof selectionService.currentSelection !== 'function')) return null;
    try {
      const selection = pinned ?? (aux
        ? async () => {
          // 不传 primary：候选模型都不可用时宁可报「没有可用模型」，也不悄悄回落到当前会话的第三方 provider。
          const sel = await aux.select(AUX_TASK, () => {}, undefined, abortController.signal);
          const route = sel?.route ?? {};
          state.dshRoute = { provider: route.provider ?? '', model: route.model ?? '' };
          return { provider: route.provider, model: route.model, configure: sel?.configure };
        }
        : () => selectionService.currentSelection());
      return createDSHAdapter(llmService, selection, { timeoutMs: LLM_TIMEOUT_MS });
    } catch (err) {
      logger.warn(`DSH 模型适配器不可用（将按配置回落第三方或视为未配置）：${messageOf(err)}`);
      return null;
    }
  }

  function rebuildLlm() {
    if (state.disposed) return;
    try {
      const rawLlm = (opts.llm && typeof opts.llm.complete === 'function')
        ? opts.llm
        : createLlmClient({ llmConfig: llmCfg, dshAdapter: buildDshAdapter(), signal: abortController.signal });
      state.llm = withAbortSignal(rawLlm, abortController.signal);
      state.llmProblem = null;
      state.runner = state.capture
        ? createRunner({
          store: runnerStore, config, llm: state.llm, workerId, now: nowFn, log: (m) => logger.info(m),
          // 范围继承：只写会话所属项目；拿不到项目时 runner 跳过并记日志（自动提炼永不写 global）。
          scopeForSession: (sessionId) => (typeof runnerStore.getSessionProjectScope === 'function' ? runnerStore.getSessionProjectScope(sessionId) : null),
        })
        : null;
    } catch (err) {
      state.llm = null; state.runner = null; state.llmProblem = messageOf(err);
      logger.warn(`LLM 初始化失败（提炼停用；捕获/注入不受影响）：${state.llmProblem}`);
    }
  }

  // —— 捕获：observe / tick / flush ——
  try {
    state.capture = createCapture({ store, config, now: nowFn, log: (m) => logger.info(m), idleRole: opts.idleRole, autoEnqueue: false });
  } catch (err) {
    const reason = `createCapture 失败：${messageOf(err)}`;
    logger.warn(`捕获接线降级（${reason}）`);
    return degradedWiring(reason, { intervalMs, capCfg, describe: describeBase });
  }
  rebuildLlm();

  function optionalInject() {
    if (opts.llm || typeof ctx?.inject !== 'function') return;
    const llmReady = getService(ctx, 'llm')?.prepareCall && getService(ctx, 'agentDefaultModel')?.currentSelection;
    if (llmReady && state.runner) return;
    const names = [];
    if (!getService(ctx, 'llm') || typeof getService(ctx, 'llm')?.prepareCall !== 'function') names.push('llm');
    const sel = getService(ctx, 'agentDefaultModel');
    if (!sel || typeof sel.currentSelection !== 'function') names.push('agentDefaultModel');
    for (const name of names) {
      try {
        ctx.inject([name], () => {
          if (state.disposed) return;
          rebuildLlm();
          logger.info(`检测到服务 ${name}：已重建提炼通道（configured=${state.llm?.configured === true}）`);
          schedulePump();
        });
      } catch (err) { logger.debug(`可选注入 ${name} 失败：${messageOf(err)}`); }
    }
  }

  // —— 启动恢复：补建未处理范围（不认领、不执行） ——
  try {
    state.recovered = store.recoverJobs({ now: nowFn() });
    if (state.recovered && state.recovered.ok === true && (state.recovered.created ?? 0) > 0) logger.info(`启动恢复：补建 ${state.recovered.created} 个任务`);
  } catch (err) { logger.warn(`启动恢复异常（不影响后续运行）：${messageOf(err)}`); }

  // —— pump（单飞） ——
  function skipPump(reason) {
    state.lastPump = { at: new Date(isoNow() ?? Date.now()).toISOString(), processed: 0, skipped: reason };
    return { ok: true, processed: 0, skipped: reason, results: [] };
  }

  /** 认领前的就绪判断：DSH 路由下若当前会话没有选中模型且无第三方兜底 → 不认领（避免把 NOT_CONFIGURED 记成任务失败）。 */
  function notReadyReason() {
    const llm = state.llm;
    if (!llm || !state.runner || llm.configured !== true) return 'not_configured';
    if (capCfg.enabled === false) return 'capture_disabled';
    if (!opts.llm && llm.route?.provider === 'dsh' && !nonEmpty(llmCfg.openai?.baseUrl)) {
      // 走宿主内部通道时不依赖当前会话所选模型。
      if (auxiliaryService()) return null;
      try {
        const selection = getService(ctx, 'agentDefaultModel')?.currentSelection?.();
        if (!selection || !nonEmpty(selection.provider) || !nonEmpty(selection.model)) return 'no_model_selected';
      } catch { return 'not_configured'; }
    }
    return null;
  }

  async function runPump(runner, nowArg) {
    const at = new Date(isoNow() ?? Date.now()).toISOString();
    try {
      const res = await runner.drain({ max: PUMP_BATCH, now: nowArg ?? nowFn() });
      const results = Array.isArray(res?.results) ? res.results : [];
      const processed = Number.isInteger(res?.processed) ? res.processed : results.filter((r) => r && r.jobId).length;
      const failed = [...results].reverse().find((r) => r && r.jobId && r.ok === false);
      if (failed) {
        state.lastJobError = { at, jobId: failed.jobId ?? null, code: failed.error?.code ?? 'JOB_FAILED', message: failed.error?.message ?? '' };
        logger.warn(`提炼任务失败 job=${failed.jobId} ${state.lastJobError.code}: ${state.lastJobError.message}（${failed.status ?? 'failed'}）`);
      }
      if (processed > 0 || failed) state.lastPump = { at, processed, failed: failed ? 1 : 0, ok: res?.ok !== false };
      // L1：认出几条、有没有报错，都落到 meta（只在变化时写）。
      writePumpStateIfChanged({
        at, ready: true, reason: null, claimed: processed,
        error: failed ? { code: failed.error?.code ?? 'PROBE', message: String(failed.error?.message ?? '').slice(0, 300), jobId: failed.jobId ?? null } : null,
      });
      return { ok: res?.ok !== false, processed, results, skipped: null };
    } catch (err) {
      state.lastJobError = { at, code: 'PUMP_ERROR', message: messageOf(err) };
      state.lastPump = { at, processed: 0, failed: 1, ok: false };
      logger.warn(`提炼执行异常（已隔离，不影响对话）：${messageOf(err)}`);
      return { ok: false, processed: 0, results: [], error: { code: 'PUMP_ERROR', message: messageOf(err) } };
    }
  }

  function pump(nowArg) {
    if (state.disposed) return Promise.resolve({ ok: true, processed: 0, skipped: 'disposed', results: [] });
    // 单飞：在飞期间的新触发（事件入队/定时器/显式调用）只置 pumpAgain，等本轮 drain 结束后再补跑一轮，
    // 避免「本轮恰好空跑、刚入队的任务要等下一个 30s 定时器」的竞态。
    if (state.pumping && state.pumpPromise) { state.pumpAgain = true; return state.pumpPromise; }
    // L1：先记一次「是否就绪」，未就绪也留痕（否则队列像凭空停摆）。
    const reason = notReadyReason();
    const nowIso = new Date(isoNow() ?? Date.now()).toISOString();
    if (reason) {
      writePumpStateIfChanged({ at: nowIso, ready: false, reason, claimed: 0, error: state.pumpState?.error ?? null });
      return Promise.resolve(skipPump(reason));
    }
    writePumpStateIfChanged({ at: nowIso, ready: true, reason: null, claimed: 0, error: state.pumpState?.error ?? null });
    const runner = state.runner;
    state.pumping = true;
    state.pumpAgain = false;
    const promise = (async () => {
      const first = await runPump(runner, nowArg);
      state.pumping = false;
      state.pumpPromise = null;
      if (state.pumpAgain && !state.disposed) {
        state.pumpAgain = false;
        const more = await pump(undefined);
        return { ...first, ok: first.ok && more.ok, processed: first.processed + more.processed, results: [...first.results, ...more.results] };
      }
      return first;
    })();
    promise.catch(() => {}); // 无 await 的触发（定时器/事件）也不能产生 unhandledRejection
    state.pumpPromise = promise;
    return promise;
  }

  function schedulePump() {
    try { const p = pump(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (err) { logger.warn(`pump 调度失败：${messageOf(err)}`); }
  }

  // —— G6/H1：每日提炼批次 ——
  /** 从 fromMs 起最近的 hour:minute（本地时区）；当天已过则顺延到明天。 */
  function computeNextRunAt(fromMs) {
    const base = new Date(fromMs);
    const at = new Date(base.getFullYear(), base.getMonth(), base.getDate(), scheduleCfg.hour, scheduleCfg.minute, 0, 0);
    if (at.getTime() <= fromMs) at.setDate(at.getDate() + 1);
    return at.getTime();
  }

  /** H1：不晚于 nowMs 的最近一次排期时刻（错过就是补跑窗口的起点）。 */
  function lastSlotAt(nowMs) {
    const base = new Date(nowMs);
    const at = new Date(base.getFullYear(), base.getMonth(), base.getDate(), scheduleCfg.hour, scheduleCfg.minute, 0, 0);
    if (at.getTime() > nowMs) at.setDate(at.getDate() - 1);
    return at.getTime();
  }

  // —— L1：pump 每次跳动的结果（只写变化）——
  const PUMP_STATE_KEY = 'capture.pumpState';
  function readPumpState() {
    try {
      const row = store?.db?.prepare('SELECT value FROM meta WHERE key = ?').get(PUMP_STATE_KEY);
      if (!row || typeof row.value !== 'string') return null;
      const st = JSON.parse(row.value);
      return st && typeof st === 'object' ? st : null;
    } catch { return null; }
  }
  function writePumpStateIfChanged(next) {
    const json = JSON.stringify(next);
    if (json === state.pumpStateJson) return;
    state.pumpStateJson = json;
    state.pumpState = next;
    try { store?.db?.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(PUMP_STATE_KEY, json); }
    catch (err) { logger.warn(`记录提炼状态失败（已忽略）：${messageOf(err)}`); }
  }
  /** H1：「上次提炼时间」持久化在 meta 表里，重启后仍能判断是否漏跑。 */
  const LAST_BATCH_KEY = 'capture.lastBatchAt';
  function readLastBatchAt() {
    try {
      const row = store?.db?.prepare('SELECT value FROM meta WHERE key = ?').get(LAST_BATCH_KEY);
      const ms = row && typeof row.value === 'string' ? Date.parse(row.value) : NaN;
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }
  /** K3：「上次提炼」的批次结果也落库，重启后照样显示（不再依赖内存）。 */
  const LAST_BATCH_RECORD_KEY = 'capture.lastBatch';
  function readLastBatchRecord() {
    try {
      const row = store?.db?.prepare('SELECT value FROM meta WHERE key = ?').get(LAST_BATCH_RECORD_KEY);
      if (!row || typeof row.value !== 'string') return null;
      const rec = JSON.parse(row.value);
      return rec && typeof rec === 'object' && typeof rec.at === 'string' ? rec : null;
    } catch { return null; }
  }
  function writeLastBatchRecord(rec) {
    try { store?.db?.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(LAST_BATCH_RECORD_KEY, JSON.stringify(rec)); }
    catch (err) { logger.warn(`记录上次批次结果失败（已忽略）：${messageOf(err)}`); }
  }
  function writeLastBatchAt(ms) {
    try {
      store?.db?.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(LAST_BATCH_KEY, new Date(ms).toISOString());
    } catch (err) { logger.warn(`记录上次提炼时间失败（已忽略）：${messageOf(err)}`); }
  }

  function scheduleInfo() {
    return {
      mode: scheduleCfg.mode, hour: scheduleCfg.hour, minute: scheduleCfg.minute,
      nextRunAt: state.nextRunAt === null ? null : new Date(state.nextRunAt).toISOString(),
      lastBatchAt: state.lastBatchAt ?? null,
      lastBatch: readLastBatchRecord() ?? state.lastBatch ?? null,
    };
  }

  /** 把「自上次提炼以来全部未提炼会话」的原话强制入队（force：不受阈值限制，只要求有未入队原话）。 */
  function batchEnqueue(nowArg) {
    if (!state.capture) return { ok: false, error: 'unavailable', scanned: 0, enqueued: 0 };
    const ids = typeof state.capture.sessions === 'function' ? state.capture.sessions() : [];
    const nowMs = nowArg ?? nowFn();
    const planned = [];
    for (const sid of ids) planned.push(state.capture.planJobs(sid, { trigger: 'force', batch: true, now: nowMs }));
    return { ok: true, scanned: ids.length, enqueued: planned.filter((p) => p && p.triggered === true).length, planned };
  }

  /** 一次批处理：入队 + pump + 重置计时。trigger = 'daily' | 'manual'。 */
  async function runBatch(trigger) {
    const startedAt = nowFn();
    const enq = batchEnqueue(startedAt);
    const res = await pump(startedAt);
    const finishedMs = nowFn().getTime();
    state.lastBatchAt = new Date(finishedMs).toISOString();
    const tally = tallyResults(res?.results ?? []);
    state.lastBatch = { trigger, at: state.lastBatchAt, scanned: enq.scanned ?? 0, enqueued: enq.enqueued ?? 0, processed: res?.processed ?? 0, succeeded: tally.ok, failed: tally.fail, split: tally.split };
    state.nextRunAt = scheduleCfg.mode === 'off' ? null : computeNextRunAt(finishedMs);
    writeLastBatchAt(finishedMs);
    writeLastBatchRecord(state.lastBatch);
    return { ok: res?.ok !== false && enq.ok !== false, ...state.lastBatch };
  }

  /** I2：一次批次的结果计数（拆分重试既不算成功也不算失败；跳过的会话不计）。 */
  function tallyResults(results) {
    let ok = 0; let fail = 0; let split = 0;
    for (const r of results) {
      if (!r || typeof r !== 'object') continue;
      if (r.skipped === 'truncated_split' || r.status === 'split') { split += 1; continue; }
      if (r.ok === true) { ok += 1; continue; }
      if (r.error) fail += 1;
    }
    return { ok, fail, split };
  }

  /** 手动「立即提炼」：等同一次每日批处理，并把下一次计时重置到下一个每日时刻。 */
  function extractNow() {
    if (state.disposed) return Promise.resolve({ ok: false, error: 'disposed' });
    return runBatch('manual');
  }

  /** H1：判定是否该跑批次。判据是「上次提炼时间 < 最近一次排期时刻」——所以关机期间错过的排期，
   *  在下次启动或空闲 tick 时一定会补跑一次；补跑完写入同一个 lastBatchAt，不会再重复入队。 */
  function runDailyIfDue() {
    if (scheduleCfg.mode === 'off') return Promise.resolve({ ok: true, skipped: 'schedule_off' });
    const nowMs = nowFn().getTime();
    if (state.nextRunAt === null || state.nextRunAt <= nowMs) state.nextRunAt = computeNextRunAt(nowMs);
    const slot = lastSlotAt(nowMs);
    const last = state.lastBatchAt === null ? readLastBatchAt() : Date.parse(state.lastBatchAt);
    if (last !== null && Number.isFinite(last)) state.lastBatchAt = new Date(last).toISOString();
    const storedBatch = readLastBatchRecord();
    if (storedBatch) state.lastBatch = storedBatch;
    state.pumpState = readPumpState();
    state.pumpStateJson = state.pumpState ? JSON.stringify(state.pumpState) : null;
    if (Number.isFinite(last) && last >= slot) return Promise.resolve({ ok: true, skipped: 'not_due' });
    // 到点后立刻跑算 daily；超过宽限期才跑说明是补跑（关机错过）。
    return runBatch(nowMs - slot > CATCHUP_GRACE_MS ? 'catchup' : 'daily');
  }

  /** H1：启动时调用一次；关机期间错过排期就立刻补跑一个批次，否则什么都不做。 */
  function startupCatchUp() {
    if (state.disposed) return Promise.resolve({ ok: false, error: 'disposed' });
    return runDailyIfDue().catch((err) => {
      logger.warn(`启动补跑失败（已隔离）：${messageOf(err)}`);
      return { ok: false, error: messageOf(err) };
    });
  }

  // —— 事件处理 ——
  let warnedEvents = '';
  function onSessionEvent(session, event) {
    if (state.disposed) return;
    try {
      const extracted = extractEventMessage(session, event);
      if (!extracted) {
        if (isObject(event) && (event.type === 'user/message' || event.type === 'assistant/message') && !Number.isInteger(event.seq) && warnedEvents !== 'seq') {
          warnedEvents = 'seq';
          logger.warn('会话事件缺少整数 seq：无法稳定编号，已跳过该事件的原话记录');
        }
        return;
      }
      // 原话归属会话所在工作区；scope 解析失败一律回落 'global'，不影响捕获。
      const scope = sessionScopeOf(session);
      // 原话按捕获时的会话模式打标（会话级切换 > 项目设置 > 默认 work）；解析异常回落 work。
      const mode = sessionModeOf(session, scope);
      const res = state.capture.observe({ ...extracted, scope, mode });
      if (res && res.ok === true && res.plan && res.plan.triggered === true) schedulePump();
    } catch (err) {
      const msg = messageOf(err);
      if (warnedEvents !== msg) { warnedEvents = msg; logger.warn(`会话事件处理失败（已忽略）：${msg}`); }
    }
  }

  /** 解析 session 所属 scope：resolver 返回 workingDirectory 路径 → normalizeScope；异常/缺失回落 'global'。 */
  function sessionScopeOf(session) {
    try {
      const raw = resolveScope({ agent: { session } });
      return typeof raw === 'string' && raw.trim() !== '' ? normalizeScope(raw) : 'global';
    } catch {
      return 'global';
    }
  }

  /** 解析会话当前模式：store.resolveMode({ sessionId, scope })；任何异常回落 'work'。 */
  function sessionModeOf(session, scope) {
    try {
      if (typeof store.resolveMode !== 'function') return 'work';
      const sessionId = sessionIdOf(session, null);
      if (!sessionId) return 'work';
      const mode = store.resolveMode({ sessionId, scope });
      return mode === 'role' ? 'role' : 'work';
    } catch {
      return 'work';
    }
  }

  function onAgentStatus(payload) {
    if (state.disposed) return;
    try {
      if (!isObject(payload) || payload.status !== 'idle') return;
      // G6：会话结束不再触发提炼（原话照常落库）；提炼只由每日批处理或维护区「立即提炼」触发。
    } catch (err) { logger.warn(`空闲触发处理失败（已忽略）：${messageOf(err)}`); }
  }

  function listen(name, handler) {
    if (typeof ctx?.on !== 'function') return;
    try {
      const off = ctx.on(name, handler);
      if (typeof off === 'function') disposers.push(off);
      else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
    } catch (err) { logger.warn(`注册监听 ${name} 失败：${messageOf(err)}`); }
  }

  // —— 定时器 ——
  function onInterval() {
    if (state.disposed) return;
    // G6：定时器只做「是否到每日提炼时刻」的判断，不再按空闲/轮次入队。
    try {
      const p = runDailyIfDue();
      if (p && typeof p.catch === 'function') p.catch((err) => logger.warn(`每日提炼批次失败（已隔离）：${messageOf(err)}`));
    } catch (err) { logger.warn(`每日提炼检查失败（已忽略）：${messageOf(err)}`); }
  }

  function startTimer() {
    if (!useTimer || !(intervalMs > 0) || typeof setInterval !== 'function') return;
    try {
      const timer = setInterval(onInterval, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      state.timer = timer;
    } catch (err) { logger.warn(`启动定时器失败（事件触发仍有效）：${messageOf(err)}`); }
  }

  // —— 健康检查（只读计数） ——
  function jobCounts() {
    try {
      const rows = store.db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
      const counts = { ...emptyCounts(), pending: 0, running: 0, failed: 0, done: 0, dropped: 0, total: 0, available: true };
      for (const row of rows) {
        const n = Number(row.n) || 0;
        const key = String(row.status);
        if (key !== 'total' && key !== 'available' && key in counts) counts[key] = n;
        counts.total += n;
      }
      return counts;
    } catch { return { ...emptyCounts(), available: false }; }
  }

  // L2/M2：按「正式提炼」同构地发一次真实请求验证线路——同一套抽取提示词结构 + 同一输出上限（不再用 8 token）。
  // 结果三态：usable（线路可用，带模型名与耗时）/ truncated（线路可用但输出被截断：不适合提炼）/ unavailable（不可用，人话原因）。
  async function probeLlm() {
    const llm = state.llm;
    // dsh 路由的模型由宿主内部通道解析（llm.model 为空）：调用发生时才知道，所以每次返回前现取。
    const modelOf = () => (nonEmpty(llm?.model) ? llm.model : (nonEmpty(describeLlm().model) ? describeLlm().model : null));
    if (!llm || llm.configured !== true) {
      return { ok: false, state: 'unavailable', code: 'not_configured', model: modelOf(), ms: 0, message: '提炼模型未配置（请选择提炼模型或配置 llm.openai）' };
    }
    const limit = Number.isInteger(llmCfg?.maxOutputTokens) && llmCfg.maxOutputTokens > 0 ? llmCfg.maxOutputTokens : Config.llm.maxOutputTokens;
    // 两句话的迷你会话 → 与正式提炼相同的 prepareConversation + buildExtractionPrompts（system/user/<conversation>/JSON）结构。
    let system;
    let user;
    try {
      const mini = [
        { role: 'user', msgIndex: 0, text: '我习惯把回答先给结论，再用要点展开。' },
        { role: 'user', msgIndex: 1, text: '以后请用中文回复我。' },
      ];
      const conv = prepareConversation(mini, { lang: 'zh', maxMessageChars: capCfg.maxMessageChars });
      const prompts = buildExtractionPrompts({ existing: [], conversation: conv.text, lang: 'zh' });
      system = prompts.system;
      user = prompts.user;
    } catch (err) {
      return { ok: false, state: 'unavailable', code: 'PROBE_ERROR', model: modelOf(), ms: 0, message: `构造测试提示词失败：${messageOf(err)}` };
    }
    const started = Date.now();
    try {
      const out = await llm.complete({ system, user, maxTokens: limit, json: true });
      return { ok: true, state: 'usable', code: null, model: modelOf(), ms: Date.now() - started, text: String(out ?? '').slice(0, 80), message: null };
    } catch (err) {
      const ms = Date.now() - started;
      const code = err?.code ?? 'PROBE_ERROR';
      if (code === 'TRUNCATED') {
        return {
          ok: false, state: 'truncated', code: 'TRUNCATED', model: modelOf(), ms,
          message: `线路可用，但模型输出在 ${limit} token 上限处被截断：该模型不适合提炼，请换模型或提高 llm.maxOutputTokens（当前 ${limit}）`,
        };
      }
      return { ok: false, state: 'unavailable', code, model: modelOf(), ms, message: String(err?.message ?? err).slice(0, 300) };
    }
  }

  function getHealth() {
    const counts = jobCounts();
    const base = describeBase();
    return {
      ok: true,
      ...base,
      pending: counts.pending,
      dropped: counts.dropped,
      failed: counts.failed,
      running: counts.running,
      done: counts.done,
      total: counts.total,
      countsAvailable: counts.available,
      capture: {
        enabled: capCfg.enabled !== false, observeReady: state.capture !== null, pumping: state.pumping, timer: state.timer !== null,
        intervalMs, lastPump: state.lastPump, lastJobError: state.lastJobError,
        pumpState: state.pumpState ?? readPumpState(),
        schedule: scheduleInfo(),
      },
      workerId,
      problem: null,
      updatedAt: new Date(isoNow() ?? Date.now()).toISOString(),
    };
  }

  /**
   * 清理：停定时器 → 摘监听 → abort 在飞 LLM → flush 剩余原话（同步；不关 store）→ 等 pump 收尾（短超时）。
   * 同步部分照旧立即生效；若当时有 pump 在飞，返回一个"已结束或超时"的 Promise（不抛）。
   * 即使调用方不 await，disposed 标志 + runnerStore 守卫也保证 pump 中断后不会再写 store。
   */
  function dispose() {
    if (state.disposed) return state.disposePromise ?? undefined;
    state.disposed = true;
    try { if (state.timer !== null) { clearInterval(state.timer); state.timer = null; } } catch { /* ignore */ }
    while (disposers.length > 0) {
      const off = disposers.pop();
      try { off(); } catch { /* ignore */ }
    }
    try { abortController.abort(); } catch { /* ignore */ }
    try {
      if (state.capture) {
        const res = state.capture.flush(nowFn());
        state.lastFlush = { at: new Date(isoNow() ?? Date.now()).toISOString(), ok: res?.ok === true, enqueued: res?.enqueued ?? 0 };
        if (res && res.ok === false) logger.warn(`退出时落盘剩余原话失败：${res.message ?? res.error}`);
      }
    } catch (err) { logger.warn(`退出时落盘剩余原话异常（已忽略）：${messageOf(err)}`); }
    const pending = state.pumpPromise;
    if (!pending || typeof pending.then !== 'function') return undefined;
    let timer = null;
    const wait = new Promise((resolve) => { timer = setTimeout(resolve, disposeWaitMs); if (timer && typeof timer.unref === 'function') timer.unref(); });
    state.disposePromise = Promise.race([pending.then(() => {}, () => {}), wait])
      .then(() => { if (timer) clearTimeout(timer); return undefined; }, () => { if (timer) clearTimeout(timer); return undefined; })
      .catch(() => undefined);
    return state.disposePromise;
  }

  state.nextRunAt = scheduleCfg.mode === 'off' ? null : computeNextRunAt(nowFn().getTime());
  listen('session/event', onSessionEvent);
  listen('agent/status', onAgentStatus);
  startTimer();
  optionalInject();
  if (typeof ctx?.effect === 'function') {
    try { ctx.effect(() => dispose, 'dsh-soul.wiring'); } catch { /* 不影响主流程 */ }
  }
  state.wired = true;

  return {
    get degraded() { return false; },
    get workerId() { return workerId; },
    get capture() { return state.capture; },
    get llm() { return state.llm; },
    get runner() { return state.runner; },
    get disposed() { return state.disposed; },
    get lastPump() { return state.lastPump; },
    get lastFlush() { return state.lastFlush ?? null; },
    get recovered() { return state.recovered; },
    getHealth,
    probeLlm,
    pumpState: () => state.pumpState ?? readPumpState(),
    pump,
    drain: (nowArg) => pump(nowArg),
    extractNow,
    runDailyIfDue,
    startupCatchUp,
    get schedule() { return scheduleInfo(); },
    batchEnqueue: (nowArg) => batchEnqueue(nowArg),
    get nextRunAt() { return scheduleInfo().nextRunAt; },
    dispose,
    tick: (nowArg) => { try { return state.capture ? state.capture.tick(nowArg ?? nowFn()) : { ok: false, error: 'no_capture' }; } catch (err) { return { ok: false, error: messageOf(err) }; } },
    flush: (nowArg) => { try { return state.capture ? state.capture.flush(nowArg ?? nowFn()) : { ok: false, error: 'no_capture' }; } catch (err) { return { ok: false, error: messageOf(err) }; } },
  };
}

export default createWiring;

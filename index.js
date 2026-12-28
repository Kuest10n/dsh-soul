/**
 * dsh-soul — "Soul Memory" Host plugin.
 *
 * M2: 记忆注入运行时。
 *   - 静态「记忆使用引导」通过 ctx.systemPrompt.section()（name: dsh-soul:guide, order: 1500）注册；
 *   - 每轮动态便签通过 agent/pre-step waterfall 追加一条 source.kind = 'dsh-soul' 的合成
 *     UserMessage（不伪装成用户发言）；
 *   - 数据库懒打开（config.dbPath），任何失败只记日志，不影响会话。
 * M3: 捕获与提炼接线（lib/wiring.js）：
 *   - 启动恢复 store.recoverJobs()；监听 session/event → capture.observe；
 *     agent/status idle + 30s 定时器 → capture.tick() + 提炼 pump；退出时 capture.flush()；
 *   - 提炼通道 = DSH 内部模型（可选注入 ctx.llm）或 llm.openai 兼容接口，未配置时只跳过不认领。
 * M4: 七个记忆工具（soul_memory_*），经 ctx.tools.register 注册。
 * M5: 管理台数据接口（lib/admin.js）+ 两条回环同源路由（lib/http.js）。
 * 契约见 docs/m2-contract.md、docs/m3-wiring-contract.md、docs/m4-tools-contract.md。
 */
import { applyRuntime } from './lib/runtime.js';
import { registerTools } from './lib/tools.js';
import { createWiring } from './lib/wiring.js';
import { createAdminApi } from './lib/admin.js';
import { registerAdminRoutes } from './lib/http.js';
import { createActiveSessionTracker } from './lib/active-sessions.js';
import { Config } from './lib/config.js';

export const name = 'dsh-soul';

/** 不声明必需服务：systemPrompt / pluginManager / tools / llm / agentDefaultModel 都是可选能力，用 ctx.get / ctx.inject 探测。 */
export const inject = [];

/** 当前活动插件的接线（仅用于健康检查/诊断；dispose 后清空）。 */
let activeWiring = null;

function warn(ctx, message) {
  try {
    const logger = ctx?.logger ?? console;
    if (typeof logger?.warn === 'function') logger.warn(`[dsh-soul] ${message}`);
  } catch { /* 日志失败不影响插件 */ }
}

function errText(err) {
  return err && err.message ? String(err.message) : String(err);
}

/** 读取可选服务：ctx.get(name) 免 inject；属性读取只在 Cordis 已注入该服务时可用，因此包在 try 里。 */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const svc = ctx.get(name);
      if (svc) return svc;
    }
  } catch { /* 落回属性读取 */ }
  try { return ctx?.[name] ?? null; } catch { return null; }
}

/** 接线初始化：任何失败只降级（捕获/提炼停用），绝不抛到 Host。 */
function initWiring(ctx, store, config) {
  try {
    const wiring = createWiring(ctx, { store, config });
    // H1：启动后立刻检查一次每日排期；关机期间错过的排期在这里补跑一个批次（失败只记警告）。
    try {
      const p = typeof wiring.startupCatchUp === 'function' ? wiring.startupCatchUp() : null;
      if (p && typeof p.catch === 'function') p.catch((err) => warn(ctx, `启动补跑提炼失败（已隔离）：${errText(err)}`));
    } catch (err) {
      warn(ctx, `启动补跑提炼失败（已隔离）：${errText(err)}`);
    }
    return wiring;
  } catch (err) {
    warn(ctx, `捕获/提炼接线初始化失败（捕获与提炼停用，注入与工具不受影响）：${errText(err)}`);
    return null;
  }
}

/** 健康检查（管理页/诊断用）：无活动接线时返回降级快照，不抛异常。 */
export function getHealth() {
  try {
    if (activeWiring && typeof activeWiring.getHealth === 'function') return activeWiring.getHealth();
  } catch { /* 落到降级快照 */ }
  const llm = Config.llm;
  return {
    ok: true, degraded: true, problem: 'not_initialized', llm: { provider: 'none', configured: false, reason: 'not_initialized', model: '', maxOutputTokens: llm.maxOutputTokens, sendHistory: llm.remote.sendHistory === true }, route: 'none', configured: false,
    pending: null, dropped: null, countsAvailable: false,
    capture: { enabled: Config.capture.enabled !== false, observeReady: false, pumping: false, timer: false, intervalMs: 0, lastPump: null, lastJobError: null },
    updatedAt: new Date().toISOString(),
  };
}

/** 当前活动接线对象（未初始化/已释放时为 null）；供诊断与测试使用。 */
export function getWiring() {
  return activeWiring;
}

export function apply(ctx, config = {}) {
  const { runtime, dispose: disposeRuntime } = applyRuntime(ctx, config ?? {});
  let tools = null;
  let wiring = null;
  let adminRoutes = null;
  let sessionTracker = null;
  if (runtime) {
    try {
      const store = typeof runtime.getStore === 'function' ? runtime.getStore() : null;
      const resolved = runtime.config ?? config ?? {};
      if (store) {
        wiring = initWiring(ctx, store, resolved);
        activeWiring = wiring;
      } else {
        warn(ctx, '存储不可用：捕获与提炼未启动（注入与工具不受影响）');
      }
      const toolsService = serviceOf(ctx, 'tools');
      if (store && toolsService && typeof toolsService.register === 'function') {
        tools = registerTools(ctx, { store, config: resolved, tools: toolsService });
      } else if (store) {
        warn(ctx, 'tools 服务不可用：记忆工具未注册（注入与存储不受影响）');
      }
      if (store) {
        try {
          try {
            sessionTracker = createActiveSessionTracker(ctx, { log: (m) => warn(ctx, m) });
          } catch (err) {
            warn(ctx, `活跃会话对账适配器初始化失败（同步删除将安全拒绝）：${errText(err)}`);
            sessionTracker = null;
          }
          const api = createAdminApi({
            store,
            config: resolved,
            llm: wiring?.llm ?? null,
            // sessionQuery.listSessions() 是异步的：这里只暴露同步快照；未就绪/过期时返回 null 交由管理端安全拒绝。
            activeSessionIds: sessionTracker ? () => sessionTracker.activeSessionIds() : undefined,
            // M4：会话标题只在内存快照里（不落库），管理页渲染会话列表时据此显示「标题 · 时间」。
            sessionTitles: sessionTracker ? () => sessionTracker.sessionTitles() : undefined,
            // M6：管理页读取共存档位/检测结果（实时取，不缓存；缺省或异常时返回 null，由 UI 静默降级）。
            describeCoexist: () => {
              try {
                return typeof runtime?.describeCoexist === 'function' ? runtime.describeCoexist() : null;
              } catch {
                return null;
              }
            },
            // G1：项目下拉的数据源 = 宿主本地工作区注册表（只读；取不到时返回空数组，客户端回退到库内 scopes）。
            projects: () => {
              try {
                const registry = serviceOf(ctx, 'workspaceRegistry');
                return registry && typeof registry.list === 'function' ? registry.list() : [];
              } catch {
                return [];
              }
            },
            // G6：提炼排期与「立即提炼」都来自 wiring（每日一次；手动触发会重置计时）。
            captureSchedule: () => {
              try {
                const health = wiring && typeof wiring.getHealth === 'function' ? wiring.getHealth() : null;
                return health?.capture?.schedule ?? null;
              } catch {
                return null;
              }
            },
            // I2/I3：诊断用用量——上次批次成功/失败数、今日字符量、待处理任务数。
            captureUsage: () => {
              try {
                const nowMs = Date.now();
                const midnight = new Date(nowMs).setHours(0, 0, 0, 0);
                const stats = store && typeof store.jobStats === 'function' ? store.jobStats({ since: new Date(midnight).toISOString() }) : null;
                const health = wiring && typeof wiring.getHealth === 'function' ? wiring.getHealth() : null;
                const last = health?.capture?.schedule?.lastBatch ?? null;
                return {
                  lastOk: Number.isInteger(last?.succeeded) ? last.succeeded : null,
                  lastFail: Number.isInteger(last?.failed) ? last.failed : null,
                  lastSplit: Number.isInteger(last?.split) ? last.split : null,
                  todayChars: stats && stats.ok === true ? stats.inputChars + stats.outputChars : null,
                  pending: stats && stats.ok === true ? stats.byStatus.pending + stats.byStatus.running + stats.byStatus.failed : null,
                };
              } catch {
                return null;
              }
            },
            extractNow: () => (wiring && typeof wiring.extractNow === 'function'
              ? wiring.extractNow()
              : Promise.resolve({ ok: false, error: 'unavailable' })),
            // L1：提炼状态来自 pump 落库的记录（未就绪也要说清原因）。
            extractState: () => {
              try { return wiring && typeof wiring.pumpState === 'function' ? wiring.pumpState() : null; } catch { return null; }
            },
            // L2：模型列表与线路测试。
            modelCatalog: () => {
              const svc = serviceOf(ctx, 'modelController');
              if (!svc || typeof svc.catalog !== 'function') return Promise.resolve(null);
              return svc.catalog();
            },
            probeLlm: () => (wiring && typeof wiring.probeLlm === 'function' ? wiring.probeLlm() : Promise.resolve({ ok: false, code: 'unavailable', message: '提炼未接线' })),
            // L2：把选择写回 profile 的插件配置（llm.provider / llm.model）。
            setLlmModel: async (provider, model) => {
              const editor = serviceOf(ctx, 'configEditor');
              if (!editor || typeof editor.edit !== 'function') return { ok: false, error: 'unavailable', message: '宿主未提供 configEditor' };
              const list = typeof editor.entries === 'function' ? editor.entries() : [];
              const entry = list.find((e) => String(e?.name ?? '') === 'dsh-soul' || String(e?.name ?? '').endsWith('/dsh-soul'))
                ?? list.find((e) => String(e?.name ?? '').includes('dsh-soul'))
                ?? list.find((e) => String(e?.id ?? '').includes('dsh-soul'));
              if (!entry) return { ok: false, error: 'unavailable', message: '未找到本插件的配置条目' };
              await editor.edit(entry, (current) => {
                const llmCfg = Object.assign({}, current?.llm ?? {});
                if (provider && model) { llmCfg.provider = provider; llmCfg.model = model; }
                else { delete llmCfg.provider; delete llmCfg.model; }
                return Object.assign({}, current ?? {}, { llm: llmCfg });
              });
              return { ok: true };
            },
          });
          adminRoutes = registerAdminRoutes(ctx, { api, log: (m) => { try { ctx?.logger?.info?.(m); } catch { /* ignore */ } } });
        } catch (err) {
          warn(ctx, `管理台接口初始化失败（记忆注入/工具不受影响）：${errText(err)}`);
        }
      }
    } catch (err) {
      warn(ctx, `注册记忆工具失败（注入与存储不受影响）：${errText(err)}`);
    }
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    // 清理顺序：adminRoutes（摘 HTTP 路由）→ wiring（停定时器/摘监听/flush）→ tools（注销工具）→ runtime（最后关 store）。
    try { if (adminRoutes && typeof adminRoutes.dispose === 'function') adminRoutes.dispose(); } catch { /* ignore */ }
    try { if (sessionTracker && typeof sessionTracker.dispose === 'function') sessionTracker.dispose(); } catch { /* ignore */ }
    sessionTracker = null;
    try { if (wiring && typeof wiring.dispose === 'function') wiring.dispose(); } catch { /* ignore */ }
    if (activeWiring === wiring) activeWiring = null;
    try { if (tools && typeof tools.dispose === 'function') tools.dispose(); } catch { /* ignore */ }
    try { disposeRuntime(); } catch { /* ignore */ }
  };
}

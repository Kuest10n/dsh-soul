// dsh-soul 捕获状态机与提炼编排（计划书 §4.3 / §4.1）。
// 纯逻辑、可注入时钟（now）与存储（store）：不读全局 Date.now，不直接写 SQL（只用 store 方法），不接真实事件。
// 接线（index.js / runtime）需要：session/event → capture.observe(entry)；agent/status idle 或定时器 → capture.tick()；
// 退出/禁用 → capture.flush()；启动 → store.recoverJobs()；worker → runner.processNext()。
import { Config } from './config.js';
import { splitRangeForInput } from './store/jobs.js';
import { scanSensitive } from './store/checks.js';
import { normalizeScope } from './scope.js';
import { EXTRACTION_LIMITS, extractMemory, normalizeExisting } from './llm.js';

function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function clip(text, n) { return [...String(text ?? '')].slice(0, n).join(''); }

/** 把 now 值（Date / 毫秒 / ISO 字符串）解析成毫秒；非法或 undefined → null。 */
function msOf(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') { const t = Date.parse(value); return Number.isNaN(t) ? null : t; }
  return null;
}

function clockOf(opts, store) {
  if (typeof opts.now === 'function') return opts.now;
  if (typeof store.clock === 'function') return store.clock;
  return () => new Date();
}

const TRIGGERS = new Set(['turns', 'idle', 'force', 'auto']);
// I2：截断任务的拆分层数上限（超过就判失败，避免无限拆分）。
const SPLIT_MAX_DEPTH = 2;

/** I3：字符口径的用量——输入含提示词，输出只算模型原文。 */
function usageOf(extraction, messageChars) {
  const meta = extraction?.meta ?? {};
  const promptChars = Number.isInteger(meta.promptChars) ? meta.promptChars : 0;
  const rawChars = Number.isInteger(meta.rawChars) ? meta.rawChars : null;
  return { inputChars: (Number.isInteger(messageChars) ? messageChars : 0) + promptChars, outputChars: rawChars };
}

/**
 * 捕获状态机。options: { store, config=Config, now?: () => Date|ms|ISO, log?, idleRole?: 'all'|'user' }。
 * store 需已 attachJobs + attachRawMessage（createSoulStore 或手工 attach）。
 * idleRole：空闲触发计数口径。计划书原文「至少 4 条未提炼消息」→ 默认 'all'（user+assistant）；'user' 只数用户消息。
 */
export function createCapture(opts = {}) {
  const { store, config = Config } = opts;
  if (!store || typeof store.addRawMessage !== 'function' || typeof store.enqueueJobs !== 'function' || typeof store.listRawAfter !== 'function') {
    throw new TypeError('createCapture: store 需要 attachRaw + attachJobs（缺 addRawMessage/enqueueJobs/listRawAfter）');
  }
  const cap = config.capture ?? Config.capture;
  const clock = clockOf(opts, store);
  const idleRole = opts.idleRole === 'user' ? 'user' : 'all';
  const autoEnqueue = opts.autoEnqueue !== false;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  // 内存态：只保存「最近一次消息活动时间」用于空闲判断；计数与水位都从 store（raw + jobs）推导，重启不丢。
  const sessions = new Map();

  function currentMs(value) {
    // 显式传入 now 但非法（如 'not-a-time'）→ 返回 null 让调用方报 invalid_now，不回退到时钟。
    if (value !== undefined && value !== null) return msOf(value);
    return msOf(clock());
  }

  /**
   * 规划并（条件满足时）入队。options: { trigger: 'turns'|'idle'|'force'|'auto', now }。
   * 未入队范围 = msg_index 严格大于该会话所有任务（任何状态）最大 to 的未删除原话；因此与 pending/running/failed/done/dropped 都不重叠。
   * 触发：turns = 未入队用户消息数 ≥ turnsPerJob；idle = 未入队消息数（idleRole=all 时含助手）≥ minIdleMessages 且距最近消息活动 > idleMinutes；
   * force = 有任何未入队原话（flush 用）；auto = turns 或 idle。
   */
  function planJobs(sessionId, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: false, error: 'invalid', message: 'sessionId 必须是非空字符串' };
    const o = isPlainObject(options) ? options : {};
    const trigger = TRIGGERS.has(o.trigger) ? o.trigger : 'auto';
    const nowMs = currentMs(o.now);
    if (nowMs === null) return { ok: false, error: 'invalid_now', message: 'now 不是合法时间' };
    const ts = new Date(nowMs).toISOString();
    const wm = store.getJobWatermarks(sessionId);
    const after = wm.lastCaptured === null || wm.lastCaptured === undefined ? -1 : wm.lastCaptured;
    const unassigned = store.listRawAfter(sessionId, after);
    const userMessages = unassigned.filter((m) => m.role === 'user').length;
    const totalMessages = unassigned.length;
    const base = { ok: true, sessionId, trigger, userMessages, totalMessages, lastCaptured: wm.lastCaptured, lastAnalysed: wm.lastAnalysed };
    // N3：没有任何用户发言的机器会话（如子代理会话）不参与提炼；已捕获的原话保留，只统计。
    if (typeof store.hasUserMessage === 'function' && !store.hasUserMessage(sessionId)) {
      // O4a：机器会话遗留的 pending 任务在入队时一律丢弃（reason='machine'，不执行）；已认领（running）的不动。
      let dropped = 0;
      let droppedJobIds = [];
      if (typeof store.dropMachinePendingJobs === 'function') {
        const d = store.dropMachinePendingJobs({ sessionId, now: ts });
        if (d && d.ok === true) { dropped = Number(d.dropped) || 0; droppedJobIds = Array.isArray(d.ids) ? d.ids : []; }
        if (dropped > 0) log(`[dsh-soul] capture: 机器会话 ${sessionId} 的 ${dropped} 个待处理任务已丢弃（reason=machine）`);
      }
      return { ...base, triggered: false, reason: 'machine', ranges: [], jobIds: [], jobs: [], inserted: 0, dropped, droppedJobIds };
    }
    if (totalMessages === 0) return { ...base, triggered: false, reason: 'empty', ranges: [], jobIds: [], jobs: [], inserted: 0 };

    let lastActivityMs = sessions.get(sessionId)?.lastActivityMs ?? null;
    if (lastActivityMs === null && typeof store.getRawLastActivity === 'function') lastActivityMs = msOf(store.getRawLastActivity(sessionId));
    const idleCount = idleRole === 'user' ? userMessages : totalMessages;
    const idleMs = lastActivityMs === null || lastActivityMs === undefined ? Infinity : nowMs - lastActivityMs;
    const idleOk = idleCount >= cap.minIdleMessages && idleMs > cap.idleMinutes * 60000;
    let reason = null;
    if (trigger === 'force') reason = 'flush';
    else if (trigger === 'turns') { if (userMessages >= cap.turnsPerJob) reason = 'turns'; }
    else if (trigger === 'auto') { if (userMessages >= cap.turnsPerJob) reason = 'turns'; else if (idleOk) reason = 'idle'; }
    else if (idleOk) reason = 'idle';
    const diag = { ...base, idleRole, idleMessages: idleCount, idleMs: Number.isFinite(idleMs) ? idleMs : null };
    if (trigger === 'force' && o.batch === true) {
      // I1：太短的会话不进批次（每日/手动都一样），避免拿 2 句话去换一次模型调用。
      const minMsgs = Number.isInteger(cap.shortSessionMinMessages) ? cap.shortSessionMinMessages : 3;
      const minChars = Number.isInteger(cap.shortSessionMinChars) ? cap.shortSessionMinChars : 300;
      const chars = unassigned.reduce((acc, m) => acc + (typeof m.text === 'string' ? [...m.text].length : 0), 0);
      if (unassigned.length < minMsgs || chars < minChars) {
        return { ...diag, chars, minMsgs, minChars, triggered: false, reason: 'too_short', ranges: [], jobIds: [], jobs: [], inserted: 0 };
      }
    }
    if (reason === null) {
      const why = trigger === 'turns' ? 'below_turns' : trigger === 'idle' ? 'not_idle' : 'below_threshold';
      return { ...diag, triggered: false, reason: why, ranges: [], jobIds: [], jobs: [], inserted: 0 };
    }
    // 模式隔离：一次未入队区间里可能跨模式（会话中途切换），按相邻同 mode 分组后分别切分与入队。
    const groups = [];
    for (const msg of unassigned) {
      const rawMode = msg && msg.mode === 'role' ? 'role' : 'work';
      const last = groups[groups.length - 1];
      if (last && last.mode === rawMode) last.messages.push(msg);
      else groups.push({ mode: rawMode, messages: [msg] });
    }
    const ranges = [];
    const jobs = [];
    let inserted = 0;
    for (const group of groups) {
      const groupRanges = splitRangeForInput(group.messages, cap.maxInputChars, cap.maxMessageChars);
      const enq = store.enqueueJobs(sessionId, groupRanges, ts, group.mode);
      if (!enq || enq.ok !== true) return { ...diag, triggered: false, reason: 'enqueue_failed', detail: enq, ranges: [], jobIds: [], jobs: [], inserted: 0 };
      for (const range of groupRanges) ranges.push(range);
      for (const job of enq.jobs ?? []) jobs.push(job);
      inserted += Number(enq.inserted) || 0;
    }
    let mergedPending = 0;
    let pendingAfter = null;
    if (typeof store.mergePendingJobs === 'function') {
      const m = store.mergePendingJobs({ now: ts });
      if (m && m.ok) { mergedPending = m.merged; pendingAfter = m.after; }
    }
    sessions.delete(sessionId);
    const out = {
      ...diag, triggered: true, reason, ranges, jobs, jobIds: jobs.map((j) => j.id), inserted, mergedPending, pendingAfter,
      fromMsgIndex: ranges[0]?.from, toMsgIndex: ranges[ranges.length - 1]?.to,
    };
    log(`[dsh-soul] capture: session=${sessionId} trigger=${reason} jobs=${out.jobIds.join(',')} ranges=${ranges.map((r) => `${r.from}-${r.to}`).join(',')}`);
    return out;
  }

  /** 收到一条已落库（或待落库）的原话：写 raw、刷新活动时间、按 turnsPerJob 尝试入队。 */
  function observe(entry) {
    if (!isPlainObject(entry)) return { ok: false, error: 'invalid', message: 'entry 必须是普通对象' };
    if (cap.enabled === false) return { ok: true, skipped: true, reason: 'capture_disabled' };
    const nowMs = currentMs(entry.now !== undefined ? entry.now : entry.at);
    if (nowMs === null) return { ok: false, error: 'invalid_now', message: 'now 不是合法时间' };
    const ts = new Date(nowMs).toISOString();
    const input = { sessionId: entry.sessionId, msgIndex: entry.msgIndex, role: entry.role, text: entry.text, createdAt: entry.createdAt ?? ts };
    // N3：没有任何用户发言的机器会话（如子代理会话）不捕获。
    // 助手消息在见到该会话第一条用户发言之前一律跳过；一旦有用户发言，之后的助手消息照常捕获。
    if (entry.role === 'assistant' && typeof store.hasUserMessage === 'function' && !store.hasUserMessage(entry.sessionId)) {
      return { ok: true, skipped: true, reason: 'machine_session' };
    }
    // 原话随会话所属工作区落库（scope 只由 wiring/调用方解析后传入；未传时由 store 缺省为 global）。
    if (entry.scope !== undefined && entry.scope !== null) input.scope = entry.scope;
    // 原话按捕获时的会话模式打标（§3.1）；未传时由 store 缺省为 work。
    if (entry.mode !== undefined && entry.mode !== null) input.mode = entry.mode;
    const res = store.addRawMessage(input);
    if (!res || res.ok !== true) return res ?? { ok: false, error: 'invalid', message: 'addRawMessage 失败' };
    sessions.set(entry.sessionId, { lastActivityMs: nowMs });
    // G6：每日提炼模式下原话只落库、不在会话进行中入队（autoEnqueue=false），由每日批处理统一认领。
    const plan = autoEnqueue
      ? planJobs(entry.sessionId, { trigger: 'turns', now: nowMs })
      : { ok: true, sessionId: entry.sessionId, triggered: false, reason: 'daily_only' };
    return { ok: true, id: res.id, inserted: res.inserted, plan };
  }

  /** 定时器/空闲回调：扫描所有已知会话（内存 + store），按 idle 规则入队。 */
  function tick(nowArg) {
    const nowMs = currentMs(nowArg);
    if (nowMs === null) return { ok: false, error: 'invalid_now', message: 'now 不是合法时间' };
    const ids = new Set(sessions.keys());
    if (typeof store.listCaptureSessions === 'function') for (const s of store.listCaptureSessions()) ids.add(s);
    const planned = [];
    for (const sid of ids) planned.push(planJobs(sid, { trigger: 'idle', now: nowMs }));
    // O4a：tick 时顺带把机器会话（无用户发言）遗留的 pending 任务全部丢弃（reason='machine'，不执行；已认领的不动）。
    // 逐个会话的 planJobs 已经丢过一次，这里再做一次全局清扫并合并计数（dropped = 本次 tick 丢弃的总数）。
    let dropped = planned.reduce((acc, p) => acc + (Number(p.dropped) || 0), 0);
    if (typeof store.dropMachinePendingJobs === 'function') {
      const d = store.dropMachinePendingJobs({ now: new Date(nowMs).toISOString() });
      if (d && d.ok === true) dropped += Number(d.dropped) || 0;
      if (dropped > 0) log(`[dsh-soul] capture: tick 丢弃机器会话待处理任务 ${dropped} 个（reason=machine）`);
    }
    return { ok: true, scanned: ids.size, enqueued: planned.filter((p) => p.triggered).length, dropped, planned };
  }

  /** 禁用/退出清理：把每个会话尚未入队的剩余原话强制落盘为任务（不受阈值限制）。 */
  function flush(nowArg) {
    const nowMs = currentMs(nowArg);
    if (nowMs === null) return { ok: false, error: 'invalid_now', message: 'now 不是合法时间' };
    const ids = new Set(sessions.keys());
    if (typeof store.listCaptureSessions === 'function') for (const s of store.listCaptureSessions()) ids.add(s);
    const planned = [];
    for (const sid of ids) planned.push(planJobs(sid, { trigger: 'force', now: nowMs }));
    return { ok: true, scanned: ids.size, enqueued: planned.filter((p) => p.triggered).length, planned };
  }

  /** 纯函数包装：按当前配置把 [{msgIndex,text}] 切成分段（与 jobs.splitRangeForInput 同一实现）。 */
  function splitInput(messages, maxChars) {
    const limit = Number.isInteger(maxChars) && maxChars >= 1 ? maxChars : cap.maxInputChars;
    return splitRangeForInput(messages, limit, cap.maxMessageChars);
  }

  /** 每会话水位（只读）：{ lastCaptured, lastAnalysed }。 */
  function watermarks(sessionId) { return store.getJobWatermarks(sessionId); }

  function sessionsKnown() { return [...new Set([...sessions.keys(), ...(typeof store.listCaptureSessions === 'function' ? store.listCaptureSessions() : [])])]; }

  return { observe, tick, flush, planJobs, splitInput, watermarks, sessions: sessionsKnown, get idleRole() { return idleRole; } };
}

/**
 * 把一次抽取结果应用到 store（薄封装）。ctx: { allowedIds, sessionId, scope }。
 * - add：store.addMemory({kind,content,keys,importance,scope,source_session,valid_*}, 'llm', allowedIds)
 * - update：store.getMemoryRow(id).version → store.updateMemory(id, patch, version, 'llm', allowedIds)
 * - archive：store.archiveMemory(id, true, 'llm', allowedIds)
 * 返回 { counts:{add:{ok,pending,rejected},update:{...},archive:{...}}, rejected:[{op,index,id,error,message}], applied:[...] }。
 * pending ⊆ ok（写入成功但进入待确认）；rejected 为 store 拒绝（白名单/画像不可改/版本冲突/去重/敏感等）。
 */
export function applyExtraction(store, parsed, ctx = {}) {
  const { allowedIds = [], sessionId = '', scope = 'global', mode = 'work' } = ctx;
  const ids = [...new Set([...allowedIds].map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const counts = { add: { ok: 0, pending: 0, rejected: 0 }, update: { ok: 0, pending: 0, rejected: 0 }, archive: { ok: 0, pending: 0, rejected: 0 } };
  const rejected = [];
  const applied = [];
  const ops = Array.isArray(parsed?.ops) ? parsed.ops : [];
  ops.forEach((op, index) => {
    let res;
    if (op.op === 'add') {
      const input = { kind: op.kind, content: op.content, keys: op.keys ?? '', importance: op.importance ?? 3, scope, mode };
      if (op.valid_from) input.valid_from = op.valid_from;
      if (op.valid_to) input.valid_to = op.valid_to;
      if (sessionId) input.source_session = sessionId;
      res = store.addMemory(input, 'llm', ids);
    } else if (op.op === 'update') {
      const row = store.getMemoryRow(op.id);
      if (!row) res = { ok: false, error: 'not_found', message: `记忆 #${op.id} 不存在` };
      else {
        const patch = { content: op.content };
        if (op.importance !== undefined) patch.importance = op.importance;
        if (op.valid_from !== undefined) patch.valid_from = op.valid_from;
        if (op.valid_to !== undefined) patch.valid_to = op.valid_to;
        res = store.updateMemory(op.id, patch, Number(row.version), 'llm', ids, mode);
      }
    } else {
      res = store.archiveMemory(op.id, true, 'llm', ids, mode);
    }
    const bucket = counts[op.op];
    if (res && res.ok === true) {
      const pending = res.status === 'pending' || res.review === 'pending';
      bucket.ok += 1;
      if (pending) bucket.pending += 1;
      applied.push({ op: op.op, index, id: res.id ?? op.id, review: res.review, status: res.status ?? null });
    } else {
      bucket.rejected += 1;
      rejected.push({ op: op.op, index, id: op.id, error: res?.error ?? 'unknown', message: res?.message ?? '' });
    }
  });
  return { counts, rejected, applied, rejectedTotal: rejected.length };
}

/**
 * 提炼执行器（worker）：认领 → 读原话 → 构造输入（含隐私候选）→ LLM → 应用 ops → addEpisode → settle。
 * options: { store, config=Config, llm?: createLlmClient 返回对象, complete?: fake async ({system,user,maxTokens,json})=>string,
 *            now?: 时钟, workerId?, log?, scopeForSession?: (sessionId)=>scope, scope?: 默认 'global',
 *            selectExisting?: async ({job,messages,routeKind})=>[{id,kind,content}], lang? }。
 * 未配置（llm.configured===false 且未注入 complete）时 processNext 不认领任务、立即返回未配置。
 * 隐私：routeKind==='dsh' 或 config.llm.remote.sendHistory===true 才发相似记忆候选（最多 5 条，每条截 200 码点并过敏感检查）；
 * 其余（含注入 complete 的 custom fake）默认不发历史。
 */
export function createRunner(opts = {}) {
  const { store, config = Config, llm = null } = opts;
  if (!store || typeof store.claimNextJob !== 'function' || typeof store.listRawRange !== 'function') {
    throw new TypeError('createRunner: store 需要 attachJobs + attachMemoryStore（缺 claimNextJob/listRawRange/getMemoryRow）');
  }
  const cap = config.capture ?? Config.capture;
  const llmCfg = config.llm ?? Config.llm;
  const clock = clockOf(opts, store);
  const workerId = typeof opts.workerId === 'string' && opts.workerId !== '' ? opts.workerId : `soul-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const injectedComplete = typeof opts.complete === 'function' ? opts.complete : null;
  const complete = injectedComplete ?? (llm && typeof llm.complete === 'function' ? (args) => llm.complete({ ...args, json: true }) : null);
  const configured = injectedComplete !== null || (llm !== null && typeof llm.complete === 'function' && llm.configured !== false);
  const routeKind = opts.route ?? (injectedComplete ? 'custom' : (llm?.route?.provider ?? 'custom'));
  const historyAllowed = routeKind === 'dsh' || llmCfg.remote?.sendHistory === true;

  async function selectExistingDefault(messages, mode = 'work') {
    if (!historyAllowed || typeof store.searchMemories !== 'function') return [];
    const query = clip(messages.map((m) => m.text).join('\n'), 4000);
    if (query.trim() === '') return [];
    let rows = [];
      try { rows = store.searchMemories(query, { limit: 10, mode }) ?? []; } catch { rows = []; }
    const out = [];
    for (const row of rows) {
      const id = Number(row?.id);
      const content = typeof row?.content === 'string' ? row.content.trim() : '';
      if (!Number.isInteger(id) || id <= 0 || content === '') continue;
      if (scanSensitive(content, '{}').hit) continue;
      out.push({ id, kind: typeof row.kind === 'string' ? row.kind : 'fact', content: clip(content, EXTRACTION_LIMITS.existingContentMaxChars) });
      if (out.length >= EXTRACTION_LIMITS.existingMax) break;
    }
    return out;
  }

  function resolveNowMs(nowArg) {
    const explicit = msOf(nowArg);
    if (explicit !== null) return explicit;
    return msOf(clock());
  }

  /** 处理一条已认领（running，claimed_by===workerId）的任务；业务失败不抛异常，统一 settle。 */
  async function processClaimed(job, nowArg) {
    const nowMs = resolveNowMs(nowArg);
    if (nowMs === null) throw new TypeError('processJob: now 不是合法时间');
    const ts = new Date(nowMs).toISOString();
    const jobId = Number(job?.id);
    if (!Number.isInteger(jobId) || jobId <= 0) throw new TypeError('processJob: 需要已认领的 job 行（含 id）');
    // 租约围栏：只处理「此刻仍归本 worker 持有」的 running 任务。过期被他人接管（claim 后 claimed_by 已变）、
    // 已完成/已失败/已丢弃的任务行再次投递时直接拒绝，不重复写 ops / 不改 episode / 不 settle。
    if (typeof store.getJobById === 'function') {
      const current = store.getJobById(jobId);
      if (!current || current.status !== 'running' || current.claimed_by !== workerId) {
        return { ok: false, jobId, status: 'not_running', skipped: 'claim_lost', episode: null, error: { code: current ? 'CLAIM_LOST' : 'NOT_FOUND', message: current ? `任务 #${jobId} 当前状态 ${current.status}，持有者 ${current.claimed_by ?? '无'}（本 worker ${workerId}）` : `任务 #${jobId} 不存在` } };
      }
    }
    const messages = store.listRawRange(job.session_id, Number(job.from_msg_index), Number(job.to_msg_index));
    if (messages.length === 0) {
      // 范围内的原话全部被删除：没有可提炼内容，直接成功关闭（不写 episode），避免永久重试。
      const settled = store.settleJob(jobId, { ok: true, now: ts, workerId });
      return { ok: settled.ok === true, jobId, status: settled.ok ? settled.status : 'settle_failed', skipped: 'empty', episode: null, counts: null, error: settled.ok ? undefined : { code: 'SETTLE_FAILED', message: settled.message ?? '' } };
    }
    const jobMode = job && job.mode === 'role' ? 'role' : 'work';
    // 范围继承：自动提炼只能写会话所属项目。拿不到项目（或解析成 global）就不写，并记日志。
    const scopeRaw = typeof opts.scopeForSession === 'function' ? opts.scopeForSession(job.session_id) : (opts.scope ?? 'global');
    let scope = null;
    try { scope = normalizeScope(scopeRaw); } catch { scope = null; }
    if (scope === null || scope === 'global') {
      log(`[dsh-soul] 提炼跳过 job=${jobId} session=${job.session_id}：会话不属于任何项目，本次不写入`);
      const settledSkip = store.settleJob(jobId, { ok: true, now: ts, workerId });
      return { ok: settledSkip.ok === true, jobId, status: settledSkip.ok ? settledSkip.status : 'settle_failed', skipped: 'no_project', episode: null, counts: null, scope: null, error: settledSkip.ok ? undefined : { code: 'SETTLE_FAILED', message: settledSkip.message ?? '' } };
    }
    const messageChars = messages.reduce((acc, m) => acc + (typeof m.text === 'string' ? [...m.text].length : 0), 0);
    let extraction = null;
    let counts = null;
    let rejectedOps = [];
    let rejectedTotal = 0;
    let appliedOps = [];
    try {
      let existing = typeof opts.selectExisting === 'function'
        ? await opts.selectExisting({ job, messages, routeKind, mode: jobMode })
        : await selectExistingDefault(messages, jobMode);
      existing = normalizeExisting(existing);
      const allowedIds = existing.map((e) => e.id);
      extraction = await extractMemory({
        messages, existing, llmConfig: llmCfg, complete: complete ?? undefined, route: routeKind, lang: opts.lang,
        maxMessageChars: cap.maxMessageChars, maxInputChars: cap.maxInputChars, maxOutputTokens: llmCfg.maxOutputTokens,
      });
      const ar = applyExtraction(store, extraction, { allowedIds, sessionId: job.session_id, scope, mode: jobMode });
      counts = ar.counts; rejectedOps = ar.rejected; rejectedTotal = ar.rejectedTotal; appliedOps = ar.applied;
      let ep = null;
      // §3.1：阶段进展摘要在工作模式落库为 kind='summary'（episode 已废弃）；角色模式在 R3 接入自己的场景提炼前不写摘要。
      if (jobMode === 'work') {
        ep = store.addEpisode({ jobId, content: extraction.episode.summary, data: extraction.episode, scope }, 'llm');
        if (!ep || ep.ok !== true) {
          const code = `EPISODE_${String(ep?.error ?? 'failed').toUpperCase()}`;
          const message = clip(ep?.message ?? `addEpisode 失败：${ep?.error ?? 'unknown'}`, 400);
          const settled = store.settleJob(jobId, { ok: false, error: clip(`${code}: ${message}`, 500), now: ts, workerId });
          return { ok: false, jobId, status: settled.ok ? settled.status : 'settle_failed', error: { code, message, rules: ep?.rules }, counts, rejected: rejectedTotal, rejectedOps, applied: appliedOps, stats: extraction.stats, dropped: extraction.stats.droppedOps, episode: null };
        }
      }
      // addEpisode 返回 ok:true 即写入成功；review='pending'（含注入/严格模式/lore）只是待用户确认，任务仍算 done。
      const usage = usageOf(extraction, messageChars);
      const settled = store.settleJob(jobId, { ok: true, now: ts, workerId, ...usage });
      return { ok: settled.ok === true, jobId, status: settled.ok ? settled.status : 'settle_failed', episode: ep ? { id: ep.id, created: ep.created, review: ep.review } : null, counts, rejected: rejectedTotal, rejectedOps, applied: appliedOps, stats: extraction.stats, dropped: extraction.stats.droppedOps, meta: extraction.meta };
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code !== '' ? err.code : 'RUNNER_ERROR';
      const error = { code, message: clip(String(err?.message ?? err), 500) };
      // I2：输出被 max_tokens 截断时不丢弃任务，把原话范围对半拆开重试；拆满两层还截断才算失败。
      if (code === 'TRUNCATED' && typeof store.splitJob === 'function') {
        const depth = Number(job.split_depth ?? 0);
        const idxs = messages.map((m) => Number(m.msg_index ?? m.msgIndex)).filter((n) => Number.isInteger(n));
        if (depth < SPLIT_MAX_DEPTH && idxs.length > 1) {
          const mid = Math.floor(idxs.length / 2);
          const split = store.splitJob(jobId, {
            halves: [{ from: idxs[0], to: idxs[mid - 1] }, { from: idxs[mid], to: idxs[idxs.length - 1] }],
            now: ts,
            reason: `SPLIT: 输出被截断（第 ${depth + 1} 层），已对半拆成两个任务重试`,
          });
          if (split && split.ok === true) {
            log(`[dsh-soul] 提炼截断 job=${jobId} → 拆成 ${split.jobs.map((j) => '#' + j.id).join(' / ')}（第 ${depth + 1} 层）`);
            return { ok: true, jobId, status: 'split', skipped: 'truncated_split', depth: depth + 1, children: split.jobs, error: { ...error, note: 'SPLIT' } };
          }
        }
        if (depth >= SPLIT_MAX_DEPTH) error.message = clip(`${error.message}（已拆满 ${SPLIT_MAX_DEPTH} 层仍截断）`, 500);
      }
      const failUsage = { inputChars: messageChars, outputChars: null };
      const settled = store.settleJob(jobId, { ok: false, error: clip(`${code}: ${error.message}`, 500), now: ts, workerId, ...failUsage });
      log(`[dsh-soul] 提炼失败 job=${jobId} code=${code}: ${error.message} → ${settled.ok ? settled.status : 'settle_failed'}`);
      if (typeof opts.onError === 'function') { try { opts.onError(err, job); } catch { /* 回调失败不影响结算 */ } }
      return { ok: false, jobId, status: settled.ok ? settled.status : 'settle_failed', error, counts, rejected: rejectedTotal, rejectedOps, applied: appliedOps, ...(extraction ? { stats: extraction.stats, dropped: extraction.stats.droppedOps } : {}), episode: null };
    }
  }

  /** 认领下一条可执行任务并处理；无任务时 { ok:true, idle:true }。 */
  async function processNext(nowArg) {
    if (!configured || complete === null) return { ok: false, jobId: null, configured: false, error: { code: 'NOT_CONFIGURED', message: '提炼通道未配置：不认领任务、不重试' } };
    const nowMs = resolveNowMs(nowArg);
    if (nowMs === null) return { ok: false, jobId: null, error: { code: 'INVALID_NOW', message: 'now 不是合法时间' } };
    const job = store.claimNextJob({ workerId, now: new Date(nowMs).toISOString() });
    if (!job) return { ok: true, idle: true, job: null, configured: true };
    return processClaimed(job, nowMs);
  }

  /** 循环处理直到空闲或达到 max。 */
  async function drain({ max = 10, now } = {}) {
    const results = [];
    for (let i = 0; i < max; i += 1) {
      const r = await processNext(now);
      results.push(r);
      if (!r.ok || r.idle) break;
    }
    return { ok: true, processed: results.filter((r) => r.jobId).length, results };
  }

  return { workerId, configured, routeKind, processNext, processClaimed, runJob: processClaimed, processJob: processClaimed, drain };
}

export default createCapture;

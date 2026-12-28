/**
 * lib/active-sessions.js — 把 DSH 的 sessionQuery 会话列表适配为管理端「同步删除」
 * 需要的同步活跃会话集合。
 *
 * sessionQuery.listSessions() 是异步接口，而管理页的 syncDeletedRaw 动作是同步的；
 * 因此这里维护一份带新鲜度的快照：
 *   - 成功刷新：known = listSessions() 返回的 header.id 集合 ∪ 刷新期间收到事件的会话；
 *   - 任一失败/过期/未就绪：activeSessionIds() 返回 null，管理端会安全拒绝同步删除，
 *     绝不把「未知」当成「空列表」误删原话；
 *   - session/event 观察到的会话立即并入快照，避免刷新间隙新会话被误判为已删除。
 */

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function msOfNow(now) {
  try {
    const value = typeof now === 'function' ? now() : Date.now();
    if (value instanceof Date) return value.getTime();
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  } catch {
    return Date.now();
  }
}

function sessionIdFromEvent(session, event) {
  const candidates = [session?.header?.id, session?.id, event?.sessionId];
  for (const value of candidates) if (isNonEmptyString(value)) return value;
  return null;
}

/**
 * @param {object} ctx Cordis 上下文（可选 ctx.get / ctx.on / ctx.logger）
 * @param {object} [opts] { intervalMs=15000, maxAgeMs=60000, timer=true, now=()=>Date.now(), log? }
 * @returns {{ activeSessionIds: () => Set<string>|null, sessionTitles: () => Map<string,{title:string|null,updatedAt:string|null}>|null, refresh: () => Promise<boolean>, dispose: () => void, status: () => object }}
 */
export function createActiveSessionTracker(ctx, opts = {}) {
  const options = opts !== null && typeof opts === 'object' ? opts : {};
  const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(1000, options.intervalMs) : 15000;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : 60000;
  const useTimer = options.timer !== false;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : null;

  let known = null;
  let titles = null;
  let updatedAt = -Infinity;
  let disposed = false;
  let refreshing = null;
  let pendingSeen = new Set();
  let warned = false;
  let lastError = null;
  let timer = null;
  let off = null;

  function warnOnce(message) {
    lastError = message;
    if (warned) return;
    warned = true;
    if (log) {
      try { log(message); } catch { /* 日志失败不影响适配器 */ }
    }
  }

  function getSessionQuery() {
    try {
      if (typeof ctx?.get === 'function') {
        const svc = ctx.get('sessionQuery');
        if (svc) return svc;
      }
    } catch { /* 回退属性读取 */ }
    try { return ctx?.sessionQuery ?? null; } catch { return null; }
  }

  function onSessionEvent(session, event) {
    if (disposed) return;
    const id = sessionIdFromEvent(session, event);
    if (!id) return;
    pendingSeen.add(id);
    if (known) known.add(id);
  }

  async function doRefresh() {
    if (disposed) return false;
    const svc = getSessionQuery();
    if (!svc || typeof svc.listSessions !== 'function') {
      warnOnce('sessionQuery.listSessions 不可用');
      return false;
    }
    let list;
    try {
      list = await svc.listSessions();
    } catch (err) {
      warnOnce(`sessionQuery.listSessions 失败：${err && err.message ? err.message : String(err)}`);
      return false;
    }
    if (disposed) return false;
    if (!Array.isArray(list)) {
      warnOnce('sessionQuery.listSessions 返回了非数组结果');
      return false;
    }
    const next = new Set();
    // M4：标题只挂在内存快照上（不落库），渲染会话列表时从这里取；取不到就由前端回退成短 ID。
    const nextTitles = new Map();
    for (const record of list) {
      const id = record?.header?.id ?? record?.id;
      if (!isNonEmptyString(id)) continue;
      next.add(id);
      const rawTitle = record?.header?.title ?? record?.title ?? record?.meta?.title ?? null;
      const rawUpdated = record?.header?.updatedAt ?? record?.updatedAt ?? record?.header?.updated_at ?? record?.lastActivityAt ?? null;
      const title = isNonEmptyString(rawTitle) ? String(rawTitle) : null;
      const upd = typeof rawUpdated === 'string' && rawUpdated !== '' ? rawUpdated : null;
      if (title !== null || upd !== null) nextTitles.set(id, { title, updatedAt: upd });
    }
    for (const id of pendingSeen) next.add(id);
    pendingSeen = new Set();
    known = next;
    titles = nextTitles;
    updatedAt = msOfNow(now);
    lastError = null;
    warned = false;
    return true;
  }

  function refresh() {
    if (disposed) return Promise.resolve(false);
    if (refreshing) return refreshing;
    refreshing = doRefresh()
      .catch(() => false)
      .then((ok) => { refreshing = null; return ok; });
    return refreshing;
  }

  function activeSessionIds() {
    if (disposed || !known) return null;
    const age = msOfNow(now) - updatedAt;
    if (!Number.isFinite(age) || age > maxAgeMs) return null;
    return new Set(known);
  }

  /** M4：id → { title, updatedAt } 的内存快照（与 activeSessionIds 同一份新鲜度，过期返回 null）。 */
  function sessionTitles() {
    if (disposed || !titles) return null;
    const age = msOfNow(now) - updatedAt;
    if (!Number.isFinite(age) || age > maxAgeMs) return null;
    return new Map(titles);
  }

  function status() {
    return {
      available: activeSessionIds() !== null,
      hasSnapshot: known !== null,
      count: known ? known.size : 0,
      titleCount: titles ? titles.size : 0,
      updatedAt: known ? new Date(updatedAt).toISOString() : null,
      lastError,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      try { clearInterval(timer); } catch { /* ignore */ }
      timer = null;
    }
    if (off) {
      try { off(); } catch { /* ignore */ }
      off = null;
    }
    pendingSeen.clear();
    known = null;
    titles = null;
  }

  try {
    if (typeof ctx?.on === 'function') {
      const res = ctx.on('session/event', onSessionEvent);
      if (typeof res === 'function') off = res;
      else if (res && typeof res.dispose === 'function') off = () => res.dispose();
    }
  } catch { /* 监听不可用不影响快照刷新 */ }

  if (useTimer && typeof setInterval === 'function') {
    try {
      timer = setInterval(() => { refresh().catch(() => {}); }, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch { timer = null; }
  }
  refresh().catch(() => {});

  return { activeSessionIds, sessionTitles, refresh, dispose, status };
}

// dsh-soul M5 管理台服务层（Host 侧；不依赖 HTTP / UI / 前端）。
// 约定（详见 docs/m5-admin-contract.md）：
//  - 每个公开方法都返回 { ok:true, ... } 或 { ok:false, error, message }；内部异常一律捕获映射，不向 HTTP 抛错。
//  - 客户端不可信：写操作固定以 by='ui' 调 store（store 记录 changed_by='user'），从不读取调用方传入的 by。
//  - 管理台读列表用直连 SQL（store.db.prepare），因为 store.listMemories 只覆盖可见行；审批/拒绝/审计清理等
//    store 没有 API 的部分也在此用 prepared SQL 完成（不改 lib/store/*）。
//  - 已拦截审计只保存「打码预览」，本层绝不假设有全文可还原；放行必须由用户重新提供 content。
import { statSync } from 'node:fs';
import { normalizeScope } from './scope.js';
import { detectInjection, scanSensitive } from './store/checks.js';

import { TAB_KINDS, kindsOfTab, MEMORY_WRITE_KINDS } from './memory-kinds.js';

// 前两个旧键（profile / fact）留作只读入口：库里可能仍有旧行，面板必须还能看见它们，
// 客户端只在计数大于 0 时把它们显示成「（旧）」分类。
// episode 已并入 summary：不再作为独立标签页，只保留在 ADMIN_KINDS 里供旧数据筛选。
export const ADMIN_TABS = Object.freeze(['rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile', 'raw', 'pending', 'blocked']);
// 记忆类型体系（计划书 §3.1.1）：新建与筛选走五个新键，跑面上的分类栏以后只用这五个；
// profile / fact / episode 是旧键，`fact` 迁移完成后只读，三个旧键继续接受读取与按类型筛选，不再提供新建。
// 分类栏顺序即类型体系顺序；`fact` 是旧键，迁移完成前只读，仍然可读、可筛、可编辑字段。
const MEMORY_TABS = TAB_KINDS;
export const ADMIN_CREATABLE_KINDS = MEMORY_WRITE_KINDS;
export const ADMIN_KINDS = Object.freeze(['profile', 'lore', 'fact', 'episode', 'rule', 'preference', 'lesson', 'summary']);
export const ADMIN_STATUSES = Object.freeze(['active', 'archived', 'all', 'stale']);
// 「待确认」分区的查看范围：待确认 / 已批准（只读回看）/ 已拒绝（只读回看）。
export const ADMIN_REVIEW_VIEWS = Object.freeze(['pending', 'approved', 'rejected']);

// 列表排序：默认最近更新；创建时间用于"刚进来的一批"；重要度用于人工巡检。
export const ADMIN_SORTS = Object.freeze(['updated', 'created', 'importance']);

const ORDER_BY_SORT = Object.freeze({
  updated: 'updated_at DESC, id DESC',
  created: 'created_at DESC, id DESC',
  importance: 'importance DESC, updated_at DESC, id DESC'
});

const SESSION_LIST_LIMIT = 50;
const TAB_LABEL = { rule: '协作规范', preference: '用户偏好', lore: '背景资料', lesson: '经验教训', summary: '会话摘要', fact: '事实（旧）', profile: '画像（旧）', episode: '摘要（旧）', raw: '原话', pending: '待确认', blocked: '拦截待处理' };
const ADD_FIELDS = ['kind', 'scope', 'content', 'data', 'keys', 'importance', 'pinned', 'source_session', 'valid_from', 'valid_to', 'sensitiveApproved'];
const PATCH_FIELDS = ['kind', 'scope', 'content', 'keys', 'importance', 'valid_from', 'valid_to', 'data'];
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MAX_BATCH_IDS = 500;
const AUDIT_META_KEY = 'blocked_audit';
const DAY_MS = 24 * 60 * 60 * 1000;

const ERROR_MESSAGES = {
  not_found: '记忆不存在或当前不可访问',
  invalid: '参数不合法',
  forbidden: '当前身份不允许该操作',
  version_conflict: '版本冲突：记录已被修改，请刷新后重试',
  profile_exists: '同 scope 同 keys 的画像已存在',
  duplicate_exact: '与已有记忆内容完全相同',
  not_pending: '只有待确认的记忆可以执行该操作',
  not_in_whitelist: '目标不在允许范围内',
  sensitive: '内容命中敏感信息规则',
  active_sessions_unavailable: '未提供 activeSessionIds，无法判断哪些会话已不存在',
  content_unavailable: '已拦截记录只保存打码预览，无法还原全文',
  not_archived: '只有已归档的记忆可以彻底删除；请先归档再操作',
  internal: '服务内部错误',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function fail(error, message, extra) {
  return { ok: false, error, message: message ?? ERROR_MESSAGES[error] ?? String(error), ...(extra ?? {}) };
}

// 归一化 store 返回值：补 ok/message；非法返回值按 internal 处理。
function ok0(res) {
  if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', 'store 返回了非法结果');
  if (res.ok === true) return res;
  return { ...res, message: res.message ?? ERROR_MESSAGES[res.error] ?? String(res.error ?? '未知错误') };
}

function toId(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function toBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function pageParams(p) {
  let page = Math.floor(Number(p.page));
  if (!Number.isFinite(page) || page < 1) page = 1;
  let pageSize = Math.floor(Number(p.pageSize));
  if (!Number.isFinite(pageSize) || pageSize < 1) pageSize = DEFAULT_PAGE_SIZE;
  pageSize = Math.min(pageSize, MAX_PAGE_SIZE);
  return { page, pageSize };
}

function likePattern(query) {
  const escaped = String(query).replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return `%${escaped}%`;
}

function parseData(raw) {
  if (typeof raw !== 'string' || raw === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function previewText(text, max = 180) {
  const s = typeof text === 'string' ? text : '';
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return `${chars.slice(0, max).join('')}…`;
}

// reason 派生：data.reason 优先（导入包/旧数据可能自带）；否则按 pending 行内容重判
// → 'sensitive_released'（命中敏感规则，人工放行）> 'injection'（命中注入规则）> null。
// 这是「尽力而为」的提示，不是审计事实：规则可能随版本变化。
function deriveReason(row, data, review) {
  if (typeof data.reason === 'string' && data.reason !== '') return data.reason;
  if (review !== 'pending') return null;
  const content = typeof row.content === 'string' ? row.content : '';
  const dataJson = typeof row.data === 'string' ? row.data : '';
  try {
    if (scanSensitive(content, dataJson, row.keys).hit) return 'sensitive_released';
    if (detectInjection(content).hit || (dataJson !== '' && detectInjection(dataJson).hit)) return 'injection';
  } catch { /* 派生失败不阻塞列表 */ }
  return null;
}

// 记忆行 → 管理台条目（不暴露 index_body 等内部检索噪声）。
function mapMemory(row) {
  const data = parseData(row.data);
  const review = typeof row.review === 'string' ? row.review : 'auto';
  let dedupCandidateId = null;
  if (data.dup_candidate_id !== undefined && data.dup_candidate_id !== null) dedupCandidateId = Number(data.dup_candidate_id);
  // 已拒绝条目同样保留「当时为什么需要人工确认」的提示：按待确认口径重判内容；
  // 去重候选（data.dup_candidate_id）在 pending / rejected 时给出 dedup 原因族。
  const reason = deriveReason(row, data, review === 'rejected' ? 'pending' : review)
    || ((review === 'pending' || review === 'rejected') && dedupCandidateId !== null ? 'dedup_duplicate' : null);
  // 注意：store 不持久化 reason 列（只写 data.dup_candidate_id 等去重标记），
  // 因此 pending 行的 reason 由本层按内容重新派生（injection / sensitive_released），其余情况为 null。
  return {
    id: Number(row.id),
    kind: row.kind,
    scope: row.scope,
    content: typeof row.content === 'string' ? row.content : '',
    data,
    keys: typeof row.keys === 'string' ? row.keys : '',
    importance: Number(row.importance ?? 3),
    origin: typeof row.origin === 'string' ? row.origin : 'user',
    review,
    reason,
    dedupCandidateId: Number.isFinite(dedupCandidateId) ? dedupCandidateId : null,
    archived: Number(row.archived) === 1,
    pinned: Number(row.pinned) === 1,
    stale: Number(row.stale) === 1,
    valid_from: row.valid_from ?? null,
    valid_to: row.valid_to ?? null,
    source_session: typeof row.source_session === 'string' ? row.source_session : '',
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    last_accessed_at: row.last_accessed_at ?? null,
    access_count: Number(row.access_count ?? 0),
    version: Number(row.version ?? 0),
  };
}

function mapHistory(row) {
  const out = {
    id: Number(row.id),
    op: row.op,
    changed_by: row.changed_by,
    changed_at: row.changed_at,
    snapshot: null,
  };
  let snap = null;
  try {
    const parsed = JSON.parse(row.snapshot);
    if (isObj(parsed)) snap = parsed;
    else out.snapshotError = 'snapshot_not_object';
  } catch {
    out.snapshotError = 'snapshot_not_json';
  }
  if (snap) {
    out.snapshot = {
      kind: typeof snap.kind === 'string' ? snap.kind : null,
      scope: typeof snap.scope === 'string' ? snap.scope : null,
      content: typeof snap.content === 'string' ? snap.content : null,
      data: parseData(snap.data),
      keys: typeof snap.keys === 'string' ? snap.keys : '',
      importance: Number.isFinite(Number(snap.importance)) ? Number(snap.importance) : null,
      review: typeof snap.review === 'string' ? snap.review : null,
      version: Number.isFinite(Number(snap.version)) ? Number(snap.version) : null,
      stale: Number(snap.stale) === 1,
      archived: Number(snap.archived) === 1,
      pinned: Number(snap.pinned) === 1,
      valid_from: snap.valid_from ?? null,
      valid_to: snap.valid_to ?? null,
      updated_at: snap.updated_at ?? null,
      // D2：改判历史带上「旧类型 → 新类型」，前端读 snapshot.retype 呈现。
      retype: isObj(snap.retype) ? snap.retype : null,
    };
  }
  return out;
}

/**
 * 创建管理台 API。
 * @param {object} deps
 * @param {object} deps.store   createSoulStore() 的返回值（必须带 db 门面）
 * @param {object} [deps.config] 全量配置（缺省取 runtime.config / store.config）
 * @param {object} [deps.llm]   createLlmClient() 返回值，仅用其 status() 的 provider/configured/model/reason
 * @param {object} [deps.runtime] 运行时对象（可选，仅作 config 回退）
 * @param {() => object|null} [deps.describeCoexist] 共存档位/检测结果（M6；缺省或抛错时 snapshot.coexist 为 null）
 * @param {() => string|number|Date} [deps.now] 时钟（缺省 new Date().toISOString()）
 * @param {Iterable<string>|(() => Iterable<string>)} [deps.activeSessionIds] 当前仍存在的会话 id 集合（同步提供），
 *        供 syncDeletedRaw() 判断「DSH 里已不存在的会话」。
 * @returns {Readonly<object>} 冻结的 API 对象
 */
export function createAdminApi({ store, config, llm, runtime, describeCoexist = null, now, activeSessionIds, sessionTitles = null, projects = null, captureSchedule = null, extractNow = null, captureUsage = null, extractState = null, modelCatalog = null, setLlmModel = null, probeLlm = null } = {}) {
  if (!store || typeof store !== 'object' || !store.db || typeof store.db.prepare !== 'function' || typeof store.db.transaction !== 'function') {
    throw new TypeError('createAdminApi: 需要 createSoulStore() 返回的 store（含 db 门面）');
  }
  const db = store.db;
  const cfg = config ?? runtime?.config ?? store.config ?? {};
  for (const name of ['addMemory', 'updateMemory', 'archiveMemory', 'setPinned', 'restoreVersion', 'getMemoryRow', 'listBlockedAudit', 'markStale', 'exportAll', 'importAll', 'listCaptureSessions']) {
    if (typeof store[name] !== 'function') throw new TypeError(`createAdminApi: store.${name} 不存在`);
  }

  function nowStr() {
    if (typeof now === 'function') {
      try {
        const v = now();
        if (typeof v === 'string' && v.trim() !== '') return v;
        if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
        if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
      } catch { /* 回退真实时钟 */ }
    }
    return new Date().toISOString();
  }

  function count(sql, ...params) {
    const row = db.prepare(sql).get(...params);
    return Number(row?.c ?? 0);
  }

  function auditList() {
    const list = store.listBlockedAudit();
    return Array.isArray(list) ? list : [];
  }

  // 已拦截审计 → 仅暴露白名单字段（绝不放行任何未预期的全文/敏感字段）。
  function mapBlocked(list) {
    return list.map((entry, index) => {
      const e = isObj(entry) ? entry : {};
      return {
        index,
        at: typeof e.at === 'string' ? e.at : null,
        kind: typeof e.kind === 'string' ? e.kind : null,
        by: typeof e.by === 'string' ? e.by : null,
        rules: Array.isArray(e.rules) ? e.rules.map((r) => String(r)) : [],
        preview: typeof e.preview === 'string' ? e.preview : '',
      };
    });
  }

  function dbSizeBytes() {
    const p = typeof db.path === 'string' ? db.path : '';
    if (p === '' || p === ':memory:' || p.startsWith('file::memory:')) return null;
    try { return statSync(p).size; } catch { return null; }
  }

  function rawSummary() {
    // N3：会话数只数「有人类发言」的会话（机器会话不进选择列表，另见 machineSessions）；消息数仍按全部未删除原话统计。
    const row = db.prepare(`SELECT COUNT(DISTINCT CASE WHEN session_id IN (SELECT session_id FROM raw_messages WHERE role = 'user') THEN session_id END) AS sessions,
        COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END), 0) AS deleted
      FROM raw_messages`).get() ?? {};
    // N3：机器会话 = 没有任何用户发言的会话（如子代理会话）。这类会话不进选择列表、不参与提炼；
    // 已捕获的原话保留不删，只统计数量（machineSessions / machineMessages）。
    let machineSessions = 0;
    let machineMessages = 0;
    try {
      const m = db.prepare(`SELECT COUNT(DISTINCT r.session_id) AS sessions, COUNT(*) AS messages
          FROM raw_messages r
          WHERE r.deleted = 0 AND NOT EXISTS (SELECT 1 FROM raw_messages u WHERE u.session_id = r.session_id AND u.role = 'user')`).get() ?? {};
      machineSessions = Number(m.sessions ?? 0);
      machineMessages = Number(m.messages ?? 0);
    } catch { /* 旧库/缺表：按 0 计 */ }
    return { sessions: Number(row.sessions ?? 0), activeMessages: Number(row.active ?? 0), deletedMessages: Number(row.deleted ?? 0), machineSessions, machineMessages };
  }

  // O3：原话角色分布（未删除）。诊断用它判断宿主消息角色映射是否变化——例如全库有原话却一条 user 都没有，
  // 说明用户发言可能没被认成 'user'，会被误判成机器会话而不参与提炼。
  function roleStats() {
    const out = { user: 0, assistant: 0, other: 0 };
    try {
      for (const r of db.prepare("SELECT role, COUNT(*) AS c FROM raw_messages WHERE deleted = 0 GROUP BY role").all()) {
        const n = Number(r.c ?? 0);
        if (r.role === 'user') out.user += n;
        else if (r.role === 'assistant') out.assistant += n;
        else out.other += n;
      }
    } catch { /* 旧库/缺表：全 0，不显示警告 */ }
    return out;
  }

  const JOB_STATUSES = ['pending', 'running', 'done', 'failed', 'dropped'];
  function jobCounts(whereClause, params) {
    const out = { done: 0, failed: 0, dropped: 0, pending: 0, running: 0 };
    try {
      const rows = db.prepare(`SELECT status, COUNT(*) AS c FROM jobs ${whereClause} GROUP BY status`).all(...params);
      for (const r of rows) if (JOB_STATUSES.includes(r.status)) out[r.status] = Number(r.c ?? 0);
    } catch { /* jobs 表缺失/为空：按 0 计 */ }
    return out;
  }

  function rawSessionsList() {
    const idSet = new Set();
    try {
      for (const s of store.listCaptureSessions() ?? []) if (typeof s === 'string' && s !== '') idSet.add(s);
    } catch { /* 忽略：退化为只看 raw_messages */ }
    for (const r of db.prepare('SELECT DISTINCT session_id FROM raw_messages').all()) {
      if (typeof r.session_id === 'string' && r.session_id !== '') idSet.add(r.session_id);
    }
    // N3：没有任何用户发言的机器会话（如子代理会话）不进选择会话列表（原话保留，只在 rawSummary 里计数）。
    try {
      const machine = typeof store.listMachineSessions === 'function' ? store.listMachineSessions() : [];
      for (const sid of machine) idSet.delete(sid);
    } catch { /* 判定失败：保持原样，不误删 */ }
    const statsStmt = db.prepare(`SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS live,
        COALESCE(SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END), 0) AS deleted,
        MIN(CASE WHEN deleted = 0 THEN msg_index END) AS firstIndex,
        MAX(CASE WHEN deleted = 0 THEN msg_index END) AS lastIndex,
        MAX(updated_at) AS lastAt
      FROM raw_messages WHERE session_id = ?`);
    const jobStmt = db.prepare('SELECT status, COUNT(*) AS c FROM jobs WHERE session_id = ? GROUP BY status');
    // N2：宿主标题重启后会丢（内存快照为空）。第二级回退——用本插件自己原话库里该会话
    // 第一条「未删除的用户发言」前 30 字当标题；都没有才留 null，由前端回退成短 ID。
    const firstUserStmt = db.prepare(`SELECT text FROM raw_messages
      WHERE session_id = ? AND role = 'user' AND deleted = 0
      ORDER BY msg_index ASC LIMIT 1`);
    // N4：会话所属范围（与 R1 范围继承同源：最近一条未删除、非 global 原话的 scope）；
    // 纯全局会话返回 'global'。客户端据此只列出「当前范围可选」的会话。
    const scopeStmt = db.prepare(`SELECT scope FROM raw_messages
      WHERE session_id = ? AND deleted = 0 AND scope IS NOT NULL AND scope <> 'global'
      ORDER BY msg_index DESC LIMIT 1`);
    const clipTitle = (text) => {
      if (typeof text !== 'string') return null;
      const flat = text.replace(/\s+/g, ' ').trim();
      if (flat === '') return null;
      const chars = [...flat];
      return chars.length > 30 ? chars.slice(0, 30).join('') + '…' : flat;
    };
    // M4：标题来自宿主会话列表（内存快照，不落库）；拿不到就留 null，前端回退成短 ID。
    let titleMap = null;
    try { titleMap = typeof sessionTitles === 'function' ? sessionTitles() : null; } catch { titleMap = null; }
    const sessions = [];
    for (const sessionId of idSet) {
      const c = statsStmt.get(sessionId) ?? {};
      const jobs = { pending: 0, running: 0, done: 0, failed: 0, dropped: 0 };
      for (const r of jobStmt.all(sessionId)) if (JOB_STATUSES.includes(r.status)) jobs[r.status] = Number(r.c ?? 0);
      const meta = titleMap && typeof titleMap.get === 'function' ? titleMap.get(sessionId) : null;
      const hostTitle = meta && typeof meta.title === 'string' && meta.title !== '' ? meta.title : null;
      // N2 三级回退：宿主标题 → 首条用户发言前 30 字 → null（前端再回退短 ID）
      let title = hostTitle;
      if (title === null) {
        try { title = clipTitle(firstUserStmt.get(sessionId)?.text ?? null); } catch { title = null; }
      }
      sessions.push({
        sessionId,
        title,
        scope: (() => { try { const r = scopeStmt.get(sessionId); return typeof r?.scope === 'string' && r.scope !== '' ? r.scope : 'global'; } catch { return 'global'; } })(),
        updatedAt: meta && typeof meta.updatedAt === 'string' && meta.updatedAt !== '' ? meta.updatedAt : null,
        messages: Number(c.live ?? 0),
        deleted: Number(c.deleted ?? 0),
        total: Number(c.total ?? 0),
        firstMsgIndex: c.firstIndex ?? null,
        lastMsgIndex: c.lastIndex ?? null,
        lastAt: c.lastAt ?? null,
        jobs,
      });
    }
    sessions.sort((a, b) => String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? '')) || a.sessionId.localeCompare(b.sessionId));
    return sessions;
  }

  function buildStats(at) {
    const counts = {};
    for (const kind of ADMIN_KINDS) {
      counts[kind] = count("SELECT COUNT(*) AS c FROM memories WHERE kind = ? AND review IN ('auto','approved') AND archived = 0", kind);
    }
    // 旧 episode 已并入「会话摘要」：计数相加，不再单独出现一档。
    counts.summary = (counts.summary || 0) + (counts.episode || 0);
    delete counts.episode;
    const raw = rawSummary();
    counts.raw = raw.activeMessages;
    const nowMs = Date.parse(at);
    const cutoff = new Date((Number.isNaN(nowMs) ? Date.now() : nowMs) - DAY_MS).toISOString();
    let capture = null;
    if (llm && typeof llm.status === 'function') {
      try {
        const s = llm.status() ?? {};
        capture = {
          provider: typeof s.provider === 'string' ? s.provider : null,
          configured: s.configured === true,
          model: typeof s.model === 'string' ? s.model : null,
          reason: typeof s.reason === 'string' ? s.reason : null,
        };
      } catch {
        capture = { provider: null, configured: false, model: null, reason: 'status_failed' };
      }
    }
    return {
      counts,
      pending: count("SELECT COUNT(*) AS c FROM memories WHERE review = 'pending'"),
      blocked: auditList().length,
      stale: count("SELECT COUNT(*) AS c FROM memories WHERE stale = 1 AND archived = 0 AND review IN ('auto','approved')"),
      archived: count("SELECT COUNT(*) AS c FROM memories WHERE archived = 1 AND review IN ('auto','approved')"),
      dbSizeBytes: dbSizeBytes(),
      capture,
      jobs24h: jobCounts('WHERE updated_at >= ?', [cutoff]),
      queue: jobCounts('', []),
      strictReview: cfg?.capture?.strictReview === true,
      generatedAt: at,
    };
  }

  function buildTabs() {
    const tabs = [];
    for (const kind of MEMORY_TABS) {
      const kinds = kindsOfTab(kind);
      tabs.push({ key: kind, label: TAB_LABEL[kind], count: count("SELECT COUNT(*) AS c FROM memories WHERE kind IN (" + kinds.map(() => '?').join(',') + ") AND review IN ('auto','approved') AND archived = 0", ...kinds) });
    }
    tabs.push({ key: 'raw', label: TAB_LABEL.raw, count: rawSummary().activeMessages });
    tabs.push({ key: 'pending', label: TAB_LABEL.pending, count: count("SELECT COUNT(*) AS c FROM memories WHERE review = 'pending'") });
    tabs.push({ key: 'blocked', label: TAB_LABEL.blocked, count: auditList().length });
    return tabs;
  }

  function parseScopeFilter(scopeRaw) {
    if (scopeRaw === undefined || scopeRaw === null || scopeRaw === '' || scopeRaw === 'all') return { value: null };
    if (typeof scopeRaw !== 'string') return { error: 'scope 必须是 all | global | project:<路径>' };
    const v = scopeRaw.trim();
    if (v === 'all') return { value: null };
    if (v === 'global') return { value: 'global' };
    if (!/^project:/i.test(v)) return { error: 'scope 必须是 all | global | project:<路径>' };
    try { return { value: normalizeScope(v) }; } catch { return { error: 'scope 不是合法的 project 路径' }; }
  }

  /** F1：范围多选。scopes 是逗号分隔的范围列表；缺少该参数时回落到单值 scope。 */
  function parseScopesFilter(scopesRaw, scopeRaw) {
    if (scopesRaw === undefined || scopesRaw === null || scopesRaw === '') {
      const single = parseScopeFilter(scopeRaw);
      return single.error ? single : { value: single.value ? [single.value] : null };
    }
    if (typeof scopesRaw !== 'string') return { error: 'scopes 必须是逗号分隔的范围列表' };
    const parts = scopesRaw.split(',').map((x) => x.trim()).filter((x) => x !== '');
    const out = [];
    for (const part of parts) {
      const one = parseScopeFilter(part);
      if (one.error) return one;
      if (one.value && !out.includes(one.value)) out.push(one.value);
    }
    return { value: out.length ? out : null };
  }

  /** 把范围条件写进 WHERE：空 = 全部范围；一个值 = 等值；多个值 = IN。 */
  function pushScopeWhere(where, params, filters) {
    const list = filters.scopes;
    if (!Array.isArray(list) || list.length === 0) return;
    if (list.length === 1) { where.push('scope = ?'); params.push(list[0]); return; }
    where.push('scope IN (' + list.map(() => '?').join(',') + ')');
    for (const v of list) params.push(v);
  }

  function parseKindFilter(kindRaw) {
    if (kindRaw === undefined || kindRaw === null || kindRaw === '' || kindRaw === 'all') return { value: null };
    if (typeof kindRaw !== 'string' || !ADMIN_KINDS.includes(kindRaw)) return { error: `kind 必须是 all | ${ADMIN_KINDS.join(' | ')}` };
    return { value: kindRaw };
  }

  function pageOf(total, page, pageSize) {
    const pages = Math.ceil(total / pageSize);
    return { pages, page: Math.min(page, Math.max(1, pages)) };
  }

  function listMemoryTab(tab, filters, page, pageSize) {
    const kinds = kindsOfTab(tab);
    const where = ['kind IN (' + kinds.map(() => '?').join(',') + ')', "review IN ('auto','approved')"];
    const params = [...kinds];
    if (filters.status === 'active') where.push('archived = 0');
    else if (filters.status === 'archived') where.push('archived = 1');
    else if (filters.status === 'stale') where.push('archived = 0 AND stale = 1');
    pushScopeWhere(where, params, filters);
    if (filters.query) {
      const like = likePattern(filters.query);
      where.push("(content LIKE ? ESCAPE '\\' OR keys LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
    if (filters.session) { where.push('source_session = ?'); params.push(filters.session); }
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = count(`SELECT COUNT(*) AS c FROM memories ${clause}`, ...params);
    const pos = pageOf(total, page, pageSize);
    const sort = ADMIN_SORTS.includes(filters.sort) ? filters.sort : 'updated';
    const rows = db.prepare(`SELECT * FROM memories ${clause} ORDER BY pinned DESC, ${ORDER_BY_SORT[sort]} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (pos.page - 1) * pageSize);
    return { items: rows.map(mapMemory), total, ...pos };
  }

  function listPendingTab(filters, page, pageSize) {
    const view = ADMIN_REVIEW_VIEWS.includes(filters.review) ? filters.review : 'pending';
    const where = [view === 'pending' ? "review = 'pending'" : 'review = ?'];
    const params = view === 'pending' ? [] : [view];
    if (filters.kind) { where.push('kind = ?'); params.push(filters.kind); }
    pushScopeWhere(where, params, filters);
    if (filters.query) {
      const like = likePattern(filters.query);
      where.push("(content LIKE ? ESCAPE '\\' OR keys LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
    if (filters.session) { where.push('source_session = ?'); params.push(filters.session); }
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = count(`SELECT COUNT(*) AS c FROM memories ${clause}`, ...params);
    const pos = pageOf(total, page, pageSize);
    // 待确认按先来先审（created_at 升序）；已处理（只读回看）按最近处理倒序。
    const order = view === 'pending' ? 'created_at ASC, id ASC' : 'updated_at DESC, id DESC';
    const rows = db.prepare(`SELECT * FROM memories ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (pos.page - 1) * pageSize);
    // O2：待确认卡片显示来源——标出来源会话是不是「机器会话（无用户发言）」。
    // 客户端按此标显示「来自机器会话」；否则按会话标题（取不到回退短 ID）+ 时间显示。
    let machineSet = new Set();
    try { machineSet = new Set(typeof store.listMachineSessions === 'function' ? store.listMachineSessions() : []); } catch { machineSet = new Set(); }
    const items = rows.map((row) => {
      const m = mapMemory(row);
      m.sourceMachine = typeof m.source_session === 'string' && m.source_session !== '' && machineSet.has(m.source_session);
      return m;
    });
    return { items, total, ...pos };
  }

  // 全量范围列表：直接从 memories 表去重排序取得，与当前分页/筛选无关（供范围下拉使用）。
  function listScopes() {
    const seen = [];
    for (const r of db.prepare('SELECT DISTINCT scope FROM memories').all()) {
      const s = r && r.scope;
      if (typeof s === 'string' && s !== '' && !seen.includes(s)) seen.push(s);
    }
    seen.sort((a, b) => (a === 'global' ? -1 : b === 'global' ? 1 : (a < b ? -1 : a > b ? 1 : 0)));
    return seen;
  }

  /**
   * G1：项目下拉的数据源 = 宿主本地工作区列表（workspaceRegistry.list()，只读）。
   * 按规范化路径去重（Windows 不区分大小写、统一斜杠与盘符）；显示文件夹名，另带完整路径用于区分同名目录。
   * 宿主列表不可用时返回空数组，由客户端回退到库内 scopes（G2）。
   */
  function projectList() {
    let raw = [];
    try {
      const fn = typeof projects === 'function' ? projects : null;
      const list = fn ? fn() : [];
      if (Array.isArray(list)) raw = list;
    } catch {
      raw = [];
    }
    const out = [];
    const index = new Map();
    for (const item of raw) {
      const p = item && (item.path ?? item.directory ?? item.cwd);
      if (typeof p !== 'string' || p.trim() === '') continue;
      let scope;
      try {
        scope = normalizeScope(p);
      } catch {
        scope = null;
      }
      if (typeof scope !== 'string' || scope.indexOf('project:') !== 0) continue;
      const key = scope.toLowerCase();
      if (index.has(key)) continue;
      // 去重与 scope 用规范化路径；显示用用户原始写法（只统一斜杠与去尾斜杠），避免把 E:\code\App 显示成 e:/code/app
      const orig = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      const full = orig || scope.slice('project:'.length).replace(/[\\/]+$/, '');
      const name = full.split('/').filter(Boolean).pop() || full;
      const entry = {
        scope,
        path: full,
        name,
        title: item.title === undefined || item.title === null ? null : String(item.title),
      };
      index.set(key, entry);
      out.push(entry);
    }
    out.sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : (a.scope < b.scope ? -1 : 1)));
    return out;
  }

  /** G6：提炼排期（来自 wiring.getHealth().capture.schedule）；拿不到时返回 null，界面静默降级。 */
  function scheduleInfo() {
    try {
      const fn = typeof captureSchedule === 'function' ? captureSchedule : null;
      const s = fn ? fn() : null;
      return s && typeof s === 'object' ? s : null;
    } catch {
      return null;
    }
  }

  /** I2/I3：提炼用量（上次批次成功/失败数、今日字符量、待处理任务数）。 */
  /** L1：提炼状态（读 pump 落库的那份记录，未就绪的原因也要能说清楚）。 */
  // M3：状态行不能只看「配置齐不齐」，还要看最近几次调用的真实结果。
  // recent：最近 3 个任务的状态与错误（供前端判断「连续失败 / 最近一次截断或缺密钥 → 线路异常」）。
  // inflight：真正在跑的任务数——只认 10 分钟内认领的 running；超过 10 分钟仍无结果的 running 单列为「疑似卡住」。
  const RECENT_JOBS = 3;
  const LEASE_MS = 10 * 60 * 1000;
  function recentJobs() {
    try {
      return db.prepare('SELECT status, last_error FROM jobs ORDER BY id DESC LIMIT ?').all(RECENT_JOBS).map((r) => ({
        status: String(r.status ?? ''),
        error: r.last_error === null || r.last_error === undefined ? null : String(r.last_error).slice(0, 200),
      }));
    } catch { return []; }
  }
  function inflightCounts() {
    try {
      const baseMs = Date.parse(nowStr());
      const cutoff = new Date((Number.isNaN(baseMs) ? Date.now() : baseMs) - LEASE_MS).toISOString();
      const active = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running' AND claimed_at IS NOT NULL AND claimed_at > ?").get(cutoff);
      const stuck = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running' AND (claimed_at IS NULL OR claimed_at <= ?)").get(cutoff);
      return { active: Number(active?.n) || 0, stuck: Number(stuck?.n) || 0 };
    } catch { return { active: null, stuck: null }; }
  }
  function extractInfo() {
    let status = null;
    try { status = typeof extractState === 'function' ? extractState() : null; } catch { status = null; }
    const llmStatus = llm && typeof llm.status === 'function' ? (() => { try { return llm.status(); } catch { return null; } })() : null;
    return {
      status: status && typeof status === 'object' ? {
        at: typeof status.at === 'string' ? status.at : null,
        ready: status.ready === true,
        reason: typeof status.reason === 'string' ? status.reason : null,
        claimed: Number.isInteger(status.claimed) ? status.claimed : null,
        recent: recentJobs(),
        inflight: inflightCounts(),
        error: status.error && typeof status.error === 'object'
          ? { code: String(status.error.code ?? ''), message: String(status.error.message ?? '').slice(0, 300) }
          : null,
      } : null,
      llm: llmStatus,
    };
  }

  /** I3：用量快照（全部字段可空，面板据此决定是否渲染那一行）。 */
  /** K3：上次批次结果以库里的记录为准（captureUsage 缺这项时读 meta，重启后也对）。 */
  function lastBatchFromDb() {
    try {
      const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('capture.lastBatch');
      if (!row || typeof row.value !== 'string') return null;
      const rec = JSON.parse(row.value);
      return rec && typeof rec === 'object' ? rec : null;
    } catch { return null; }
  }

  function usageInfo() {
    const empty = { todayChars: null, pending: null, lastOk: null, lastFail: null, lastSplit: null };
    try {
      const fn = typeof captureUsage === 'function' ? captureUsage : null;
      const u = fn ? fn() : null;
      if (!u || typeof u !== 'object') return empty;
      const rec = Number.isInteger(u.lastOk) || Number.isInteger(u.lastFail) ? null : lastBatchFromDb();
      return {
        todayChars: Number.isInteger(u.todayChars) ? u.todayChars : null,
        pending: Number.isInteger(u.pending) ? u.pending : null,
        lastOk: Number.isInteger(u.lastOk) ? u.lastOk : (Number.isInteger(rec?.succeeded) ? rec.succeeded : null),
        lastFail: Number.isInteger(u.lastFail) ? u.lastFail : (Number.isInteger(rec?.failed) ? rec.failed : null),
        lastSplit: Number.isInteger(u.lastSplit) ? u.lastSplit : (Number.isInteger(rec?.split) ? rec.split : null),
      };
    } catch {
      return empty;
    }
  }

  /** G6：维护区「立即提炼」——等同一次每日批处理（入队 + 提炼 + 重置计时）。 */
  async function runExtractNow() {
    const fn = typeof extractNow === 'function' ? extractNow : null;
    if (!fn) return fail('unavailable', '提炼未接线：无法立即提炼');
    try {
      const res = await fn();
      if (!res || res.ok !== true) return fail('unavailable', res?.error === 'disposed' ? '插件已停止：无法立即提炼' : '立即提炼失败');
      return { ok: true, batch: { at: res.at ?? null, trigger: res.trigger ?? 'manual', scanned: res.scanned ?? 0, enqueued: res.enqueued ?? 0, processed: res.processed ?? 0 } };
    } catch (err) {
      return fail('internal', err && err.message ? String(err.message) : '立即提炼失败');
    }
  }

  // 行级模式标签（面板「视图筛选」用）：会话级临时切换 > 项目设置（按 scope）> 全局默认 work。
  // 记忆本身不持久化 mode，这里按存储的 mode 设置推导，不写库、不改表结构。
  function modeLookup(modes) {
    const sessions = new Map();
    const projects = new Map();
    const sList = modes && Array.isArray(modes.sessions) ? modes.sessions : [];
    const pList = modes && Array.isArray(modes.projects) ? modes.projects : [];
    for (const s of sList) if (s && typeof s.sessionId === 'string' && typeof s.mode === 'string') sessions.set(s.sessionId, s.mode);
    for (const p of pList) if (p && typeof p.scope === 'string' && typeof p.mode === 'string') projects.set(p.scope, p.mode);
    return { sessions, projects };
  }

  function modeOfRow(item, lookup) {
    if (!item || typeof item !== 'object') return 'work';
    const sid = typeof item.source_session === 'string' && item.source_session
      ? item.source_session
      : (typeof item.session === 'string' ? item.session : '');
    if (sid && lookup.sessions.has(sid)) return lookup.sessions.get(sid);
    if (typeof item.scope === 'string' && lookup.projects.has(item.scope)) return lookup.projects.get(item.scope);
    return 'work';
  }

  // 与审计数组同序（最旧在前）：items[i].index 就是 releaseBlocked 需要的审计下标，两者一一对应。
  function listBlockedTab(filters, page, pageSize) {
    let items = mapBlocked(auditList());
    if (filters.kind) items = items.filter((it) => it.kind === filters.kind);
    if (filters.query) {
      const q = filters.query.toLowerCase();
      items = items.filter((it) => it.preview.toLowerCase().includes(q) || it.rules.some((r) => r.toLowerCase().includes(q)));
    }
    const total = items.length;
    const pos = pageOf(total, page, pageSize);
    const slice = items.slice((pos.page - 1) * pageSize, pos.page * pageSize);
    return { items: slice, total, ...pos };
  }

  function listRawTab(filters, page, pageSize) {
    if (filters.kind && filters.kind !== 'raw') return { items: [], total: 0, pages: 0, page: 1 };
    const where = [];
    const params = [];
    if (filters.status === 'active') where.push('deleted = 0');
    else if (filters.status === 'archived') where.push('deleted = 1');
    if (filters.session) { where.push('session_id = ?'); params.push(filters.session); }
    if (filters.query) { where.push("text LIKE ? ESCAPE '\\'"); params.push(likePattern(filters.query)); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = count(`SELECT COUNT(*) AS c FROM raw_messages ${clause}`, ...params);
    const pos = pageOf(total, page, pageSize);
    // 原话没有重要度，选了重要度就按最近更新处理，避免同一份下拉在不同标签下给出不同顺序。
    const rawOrder = filters.sort === 'created' ? 'created_at DESC, id DESC' : 'updated_at DESC, id DESC';
    const rows = db.prepare(`SELECT id, session_id, msg_index, role, text, deleted, created_at, updated_at FROM raw_messages ${clause} ORDER BY ${rawOrder} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (pos.page - 1) * pageSize);
    const items = rows.map((r) => ({
      id: Number(r.id),
      session: r.session_id,
      msg_index: Number(r.msg_index),
      role: r.role,
      text: typeof r.text === 'string' ? r.text : '',
      preview: previewText(r.text),
      deleted: Number(r.deleted) === 1,
      created_at: r.created_at ?? null,
      updated_at: r.updated_at ?? null,
    }));
    return { items, total, ...pos };
  }

  // ------------------------------------------------------------------ 读

  function snapshot(params = {}) {
    const p = isObj(params) ? params : {};
    const tabRaw = p.tab === undefined || p.tab === null || p.tab === '' ? 'profile' : p.tab;
    if (typeof tabRaw !== 'string' || !ADMIN_TABS.includes(tabRaw)) return fail('invalid', `tab 必须是 ${ADMIN_TABS.join(' | ')}`);
    const tab = tabRaw;

    let status = p.status === undefined || p.status === null || p.status === '' ? null : p.status;
    if (status !== null && (typeof status !== 'string' || !ADMIN_STATUSES.includes(status))) {
      return fail('invalid', `status 必须是 ${ADMIN_STATUSES.join(' | ')}`);
    }
    const includeArchived = toBool(p.includeArchived, false);
    if (status === null) status = includeArchived ? 'all' : 'active';

    const scopeRes = parseScopesFilter(p.scopes, p.scope);
    if (scopeRes.error) return fail('invalid', scopeRes.error);
    const kindRes = parseKindFilter(p.kind);
    if (kindRes.error) return fail('invalid', kindRes.error);

    let query = '';
    if (p.query !== undefined && p.query !== null) {
      if (typeof p.query !== 'string') return fail('invalid', 'query 必须是字符串');
      query = p.query.trim();
    }
    let session = null;
    if (p.session !== undefined && p.session !== null && p.session !== '') {
      if (typeof p.session !== 'string') return fail('invalid', 'session 必须是字符串');
      session = p.session.trim() === '' ? null : p.session;
    }

    const { page, pageSize } = pageParams(p);
    let review = 'pending';
    if (p.review !== undefined && p.review !== null && p.review !== '') {
      if (typeof p.review !== 'string' || !ADMIN_REVIEW_VIEWS.includes(p.review)) {
        return fail('invalid', `review 必须是 ${ADMIN_REVIEW_VIEWS.join(' | ')}`);
      }
      review = p.review;
    }
    let sort = 'updated';
    if (p.sort !== undefined && p.sort !== null && p.sort !== '') {
      if (typeof p.sort !== 'string' || !ADMIN_SORTS.includes(p.sort)) {
        return fail('invalid', `sort 必须是 ${ADMIN_SORTS.join(' | ')}`);
      }
      sort = p.sort;
    }
    const filters = { kind: kindRes.value, scope: scopeRes.value && scopeRes.value.length === 1 ? scopeRes.value[0] : null, scopes: scopeRes.value, query, session, status, review, sort };
    let listed;
    if (MEMORY_TABS.includes(tab)) {
      listed = listMemoryTab(tab, filters, page, pageSize);
    } else if (tab === 'pending') {
      listed = listPendingTab(filters, page, pageSize);
    } else if (tab === 'blocked') {
      listed = listBlockedTab(filters, page, pageSize);
    } else {
      listed = listRawTab(filters, page, pageSize);
    }

    const at = nowStr();
    const modesSnapshot = (() => {
      try { return typeof store.listModeSettings === 'function' ? store.listModeSettings() : { projects: [], sessions: [] }; } catch { return { projects: [], sessions: [] }; }
    })();
    const modeIndex = modeLookup(modesSnapshot);
    const result = {
      ok: true,
      generatedAt: at,
      tab,
      status,
      filters: {
        tab,
        kind: tab === 'pending' || tab === 'blocked' || tab === 'raw' ? filters.kind : tab,
        scope: Array.isArray(filters.scopes) && filters.scopes.length === 1 ? filters.scopes[0] : 'all',
        scopes: Array.isArray(filters.scopes) ? filters.scopes : [],
        query,
        status,
        session,
        includeArchived,
        review,
        page: listed.page,
        pageSize,
      },
      review,
      // 顶层全量 scopes（去重排序）：不随当前筛选或分页变化。
      scopes: listScopes(),
      // G1：项目下拉数据源（宿主工作区，规范化去重）；空数组时客户端回退 scopes（G2）。
      projects: projectList(),
      // G6：提炼排期（mode/hour/minute/nextRunAt/lastBatchAt）；未接线时为 null。
      schedule: scheduleInfo(),
      usage: usageInfo(),
      extract: extractInfo(),
      // M6 共存档位/检测结果：每次快照实时向运行时取（不缓存），取不到或抛错时为 null，界面静默降级。
      coexist: (() => {
        const fn = typeof describeCoexist === 'function' ? describeCoexist : runtime?.describeCoexist;
        if (typeof fn !== 'function') return null;
        try {
          const d = fn();
          return d && typeof d === 'object' ? d : null;
        } catch {
          return null;
        }
      })(),
      stats: buildStats(at),
      tabs: buildTabs(),
      // R1 模式设置：面板只读取设置本身；列表的「视图筛选」在客户端按行上的 mode 过滤（不改变服务端筛选语义）。
      modes: modesSnapshot,
      // 只有记忆类与待确认列表需要行级模式标签；待处理/原话保持原结构（形状测试也依赖这一点）。
      items: (tab === 'pending' || MEMORY_TABS.includes(tab))
        ? listed.items.map((it) => Object.assign({}, it, { mode: modeOfRow(it, modeIndex) }))
        : listed.items,
      total: listed.total,
      page: listed.page,
      pages: listed.pages,
      pageSize,
      raw: rawSummary(),
      // O3：原话角色分布（诊断用）：全库有原话但没有 user → 角色映射异常警告。
      rawRoles: roleStats(),
    };
    // K2：会话列表与页签无关，恒定下发（按 lastAt 倒序，最多 50 条），
    // 否则「修改模式」的选择会话在非原话页签下永远是空的。
    result.sessions = rawSessionsList().slice(0, SESSION_LIST_LIMIT);
    return result;
  }

  function detail(id) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    const row = store.getMemoryRow(memId);
    if (!row) return fail('not_found', '记忆不存在');
    const hist = db.prepare('SELECT id, op, snapshot, changed_by, changed_at FROM memory_history WHERE memory_id = ? ORDER BY id DESC').all(memId);
    return { ok: true, memory: mapMemory(row), history: hist.map(mapHistory) };
  }

  // ------------------------------------------------------------------ 写（普通编辑）

  function update(id, patch, expectedVersion) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    if (!isObj(patch)) return fail('invalid', 'patch 必须是对象');
    const picked = {};
    for (const key of PATCH_FIELDS) if (patch[key] !== undefined) picked[key] = patch[key];
    let expected = expectedVersion;
    if (typeof expected === 'string' && /^\d+$/.test(expected.trim())) expected = Number(expected.trim());
    return ok0(store.updateMemory(memId, picked, expected, 'ui'));
  }

  function archive(id) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    return ok0(store.archiveMemory(memId, true, 'ui'));
  }

  function unarchive(id) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    return ok0(store.archiveMemory(memId, false, 'ui'));
  }

  // 彻底删除（purge）：仅允许 archived = 1 的已归档记忆；其余一律 not_archived，不物理删除任何行。
  // 事务、历史清理、jobs 关联置空与 FTS 触发器同步都在 store.purgeArchivedMemory 内完成。
  function purge(id) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    const out = store.purgeArchivedMemory(memId, 'ui');
    return out && out.ok === true ? out : fail(out && out.error ? out.error : 'internal', out && out.message, out && out.archived === false ? { archived: false } : undefined);
  }

  function pin(id, pinned) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    const flag = toBool(pinned, null);
    if (flag === null) return fail('invalid', 'pinned 必须是布尔值');
    return ok0(store.setPinned(memId, flag, 'ui'));
  }

  // A7：新增通道（面板「新增记忆」）只接收五个新类型。profile/episode/fact 是旧键，只能读、
  // 只能走历史数据通道，不能从这里新建——旧事实必须通过迁移改判，而不是手工补录。
  function add(input) {
    if (!isObj(input)) return fail('invalid', 'input 必须是对象');
    if (!ADMIN_CREATABLE_KINDS.includes(input.kind)) {
      return fail('invalid', `kind 必须是 ${ADMIN_CREATABLE_KINDS.join(' | ')}：新增通道不接受 ${String(input.kind)}`);
    }
    const picked = {};
    for (const key of ADD_FIELDS) if (input[key] !== undefined) picked[key] = input[key];
    return ok0(store.addMemory(picked, 'ui'));
  }

  function restoreVersion(id, historyId) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    const hid = toId(historyId);
    if (hid === null) return fail('not_found', '历史记录不存在');
    if (!store.getMemoryRow(memId)) return fail('not_found', '记忆不存在');
    const hist = db.prepare('SELECT id, memory_id FROM memory_history WHERE id = ?').get(hid);
    if (!hist) return fail('not_found', '历史记录不存在');
    if (Number(hist.memory_id) !== memId) return fail('invalid', '该历史记录不属于目标记忆');
    return ok0(store.restoreVersion(hid, 'ui'));
  }

  // ------------------------------------------------------------------ 审批（pending → approved / rejected）

  // 历史表 v1 的 CHECK 约束只允许 op IN ('add','update','archive','restore','restore_version')，
  // 因此写 op='approve'/'reject' 时临时放开本连接的 CHECK 校验（仅覆盖本连接、同步执行、finally 复位）。
  // changed_by 沿用 store 约定：by='ui' → 'user'（与 store 的 ui→user 映射一致）。
  // 事务如果来自 store 方法为嵌套不受支持，这里全部用直连 SQL 并在单个 db.transaction 内完成。
  function decideReview(id, nextReview, opts = {}) {
    const memId = toId(id);
    if (memId === null) return fail('not_found', '记忆不存在');
    const approving = nextReview === 'approved';
    const confirmSensitive = isObj(opts) && opts.confirmSensitive === true;
    const op = approving ? 'approve' : 'reject';
    const at = nowStr();
    const before = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId);
    if (!before) return fail('not_found', '记忆不存在');
    if (before.review !== 'pending') {
      return fail('not_pending', `只有待确认的记忆可以${approving ? '批准' : '拒绝'}（当前 review=${String(before.review)}）`, { review: before.review });
    }
    const conflictSql = "SELECT id FROM memories WHERE kind = 'profile' AND scope = ? AND keys = ? AND archived = 0 AND id <> ? LIMIT 1";
    if (approving && before.kind === 'profile') {
      const other = db.prepare(conflictSql).get(before.scope, before.keys, memId);
      if (other) {
        return fail('profile_exists', `同 scope 同 keys 已有画像 #${other.id}，未批准；请先归档现有画像或拒绝本条`, { existingId: Number(other.id) });
      }
    }
    db.exec('PRAGMA ignore_check_constraints = ON');
    try {
      return db.transaction(() => {
        const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId);
        if (!cur) return fail('not_found', '记忆不存在');
        if (cur.review !== 'pending') return fail('not_pending', '状态已变化，请刷新后重试', { review: cur.review });
        // 批准前按当前规则复扫敏感内容：命中时默认拒绝，只有管理页在确认弹窗中勾选敏感确认后
        // 才显式传入 confirmSensitive=true 放行。防止旧库/历史导入的敏感 pending 行被无确认批准。
        if (approving) {
          const sens = scanSensitive(cur.content, cur.data, cur.keys);
          if (sens.hit && confirmSensitive !== true) {
            return fail('sensitive', '该待确认记忆包含敏感信息，需显式确认敏感放行后才能批准', { rules: sens.rules });
          }
        }
        if (approving && cur.kind === 'profile') {
          const other = db.prepare(conflictSql).get(cur.scope, cur.keys, memId);
          if (other) {
            return fail('profile_exists', `同 scope 同 keys 已有画像 #${other.id}，未批准；请先归档现有画像或拒绝本条`, { existingId: Number(other.id) });
          }
        }
        const version = Number(cur.version) + 1;
        db.prepare('UPDATE memories SET review = ?, updated_at = ?, version = ? WHERE id = ?').run(nextReview, at, version, memId);
        const after = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId);
        db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
          .run(memId, op, JSON.stringify({ ...after }), 'user', at);
        return {
          ok: true,
          id: memId,
          review: nextReview,
          version,
          updated_at: at,
          ...(approving ? { visible: Number(after.archived) === 0 } : {}),
        };
      });
    } finally {
      db.exec('PRAGMA ignore_check_constraints = OFF');
    }
  }

  function approve(id, opts = {}) { return decideReview(id, 'approved', opts); }
  function reject(id) { return decideReview(id, 'rejected'); }

  function reviewMany(ids, nextReview, opts = {}) {
    if (!Array.isArray(ids)) return fail('invalid', 'ids 必须是数组');
    if (ids.length > MAX_BATCH_IDS) return fail('invalid', `ids 一次最多 ${MAX_BATCH_IDS} 个`);
    const approving = nextReview === 'approved';
    const seen = new Set();
    const results = [];
    let succeeded = 0;
    for (const rawId of ids) {
      const memId = toId(rawId);
      if (memId === null) { results.push({ id: rawId ?? null, ok: false, error: 'not_found', message: '记忆不存在' }); continue; }
      if (seen.has(memId)) continue;
      seen.add(memId);
      let r;
      try { r = decideReview(memId, nextReview, opts); } catch { r = fail('internal', `${approving ? 'approve' : 'reject'} 失败（内部错误）`); }
      if (r.ok) {
        succeeded += 1;
        results.push({ id: memId, ok: true, review: r.review, version: r.version });
      } else {
        results.push({ id: memId, ok: false, error: r.error ?? 'internal', message: r.message, ...(r.existingId !== undefined ? { existingId: r.existingId } : {}), ...(r.rules !== undefined ? { rules: r.rules } : {}) });
      }
    }
    return { ok: true, requested: ids.length, processed: succeeded + results.filter((x) => !x.ok && x.error !== 'not_found').length, [approving ? 'approved' : 'rejected']: succeeded, failed: results.filter((x) => !x.ok).length, results };
  }

  function approveMany(ids, opts = {}) { return reviewMany(ids, 'approved', opts); }
  function rejectMany(ids) { return reviewMany(ids, 'rejected'); }

  // ------------------------------------------------------------------ 过时 / 衰减

  function markStale() { return ok0(store.markStale(nowStr())); }

  function archiveStale() {
    const rows = db.prepare("SELECT id, pinned FROM memories WHERE stale = 1 AND archived = 0 AND review IN ('auto','approved') ORDER BY id ASC").all();
    let archived = 0;
    let skippedPinned = 0;
    const failures = [];
    for (const r of rows) {
      if (Number(r.pinned) === 1) { skippedPinned += 1; continue; }
      let res;
      try { res = ok0(store.archiveMemory(Number(r.id), true, 'ui')); } catch { res = fail('internal', 'archiveMemory 失败（内部错误）'); }
      if (res.ok) archived += 1;
      else failures.push({ id: Number(r.id), error: res.error ?? 'internal', message: res.message });
    }
    return { ok: true, stale: rows.length, archived, skippedPinned, failed: failures.length, failures };
  }

  // ------------------------------------------------------------------ 原话归档区管理

  function rawSessions() {
    const sessions = rawSessionsList();
    return { ok: true, total: sessions.length, sessions, summary: rawSummary() };
  }

  // 软删除：deleted=1（FTS 由 raw_messages 触发器同步）；给出 sessionId 只清该会话，否则清整个原话归档。
  function clearRaw(sessionId) {
    const hasSession = sessionId !== undefined && sessionId !== null && sessionId !== '';
    if (hasSession && typeof sessionId !== 'string') return fail('invalid', 'sessionId 必须是字符串');
    const at = nowStr();
    const info = hasSession
      ? db.prepare('UPDATE raw_messages SET deleted = 1, updated_at = ? WHERE deleted = 0 AND session_id = ?').run(at, sessionId)
      : db.prepare('UPDATE raw_messages SET deleted = 1, updated_at = ? WHERE deleted = 0').run(at);
    return { ok: true, cleared: Number(info.changes ?? 0), sessionId: hasSession ? sessionId : null, scope: hasSession ? 'session' : 'all' };
  }

  // 物理删除所有 deleted=1 的行（FTS 触发器同步清理索引）；不会碰未删除的行。
  function purgeDeletedRaw() {
    const info = db.prepare('DELETE FROM raw_messages WHERE deleted = 1').run();
    return { ok: true, purged: Number(info.changes ?? 0), summary: rawSummary() };
  }

  function resolveActiveSessions() {
    let raw = activeSessionIds;
    if (typeof raw === 'function') {
      try { raw = raw(); } catch { return null; }
    }
    if (raw === undefined || raw === null) return null;
    if (typeof raw.then === 'function') return null; // 只接受同步集合
    if (raw instanceof Set || Array.isArray(raw)) {
      const set = new Set();
      for (const v of raw) if (typeof v === 'string' && v !== '') set.add(v);
      return set;
    }
    return null;
  }

  // 把「已不在 DSH 会话列表里」的会话的原话标记为 deleted=1（仍可 purgeDeletedRaw 物理删除）。
  function syncDeletedRaw() {
    const active = resolveActiveSessions();
    if (!active) return fail('active_sessions_unavailable', '未提供 activeSessionIds（需为同步数组/Set/同步函数），无法判断哪些会话已不存在');
    const liveSessions = db.prepare('SELECT DISTINCT session_id FROM raw_messages WHERE deleted = 0').all()
      .map((r) => r.session_id).filter((s) => typeof s === 'string' && s !== '');
    const staleSessions = liveSessions.filter((s) => !active.has(s));
    if (staleSessions.length === 0) return { ok: true, marked: 0, sessions: [] };
    const at = nowStr();
    let marked = 0;
    db.transaction(() => {
      const stmt = db.prepare('UPDATE raw_messages SET deleted = 1, updated_at = ? WHERE deleted = 0 AND session_id = ?');
      for (const s of staleSessions) marked += Number(stmt.run(at, s).changes ?? 0);
    });
    return { ok: true, marked, sessions: staleSessions, summary: rawSummary() };
  }

  // ------------------------------------------------------------------ 导出 / 导入

  function exportData(opts = {}) {
    const includeSensitive = isObj(opts) && opts.includeSensitive === true;
    const payload = store.exportAll({ includeSensitive });
    if (!isObj(payload)) return fail('internal', '导出失败：store.exportAll 返回空');
    const stamp = nowStr().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      ok: true,
      data: payload,
      filename: `dsh-soul-export-${stamp}.json`,
      includeSensitive,
      counts: {
        memories: Array.isArray(payload.memories) ? payload.memories.length : 0,
        raw: Array.isArray(payload.raw) ? payload.raw.length : 0,
        sensitiveHits: num(payload.sensitiveHits),
        redacted: num(payload.redacted),
      },
    };
  }

  // 原话导入：store.importAll 目前只导入 memories（transfer.js TODO(M5)：raw 导入），
  // 所以导出包里的 raw 由本层用 store.addRawMessage 补导（同 (session_id,msg_index) 幂等 upsert）。
  function importRawRows(rawList) {
    const out = { added: 0, updated: 0, skipped: 0, invalid: 0 };
    if (!Array.isArray(rawList)) return out;
    for (const row of rawList) {
      if (!isObj(row)) { out.invalid += 1; continue; }
      const sessionId = typeof row.session_id === 'string' ? row.session_id : (typeof row.sessionId === 'string' ? row.sessionId : '');
      const msgIndex = row.msg_index !== undefined ? row.msg_index : row.msgIndex;
      const role = row.role;
      const text = row.text;
      if (sessionId.trim() === '' || !Number.isInteger(msgIndex) || msgIndex < 0 || (role !== 'user' && role !== 'assistant') || typeof text !== 'string') {
        out.invalid += 1;
        continue;
      }
      let res;
      try {
        res = store.addRawMessage({ sessionId, msgIndex, role, text, by: 'import', ...(row.scope ? { scope: row.scope } : {}), ...(typeof row.created_at === 'string' ? { createdAt: row.created_at } : {}) });
      } catch { res = null; }
      if (res && res.ok === true) {
        if (res.inserted === false) out.updated += 1;
        else out.added += 1;
      } else {
        if (res === null || res.ok === undefined) out.skipped += 1;
        else out.invalid += 1;
      }
    }
    return out;
  }

  function importData(payload) {
    let p = payload;
    if (typeof p === 'string') {
      try { p = JSON.parse(p); } catch { return fail('invalid', 'payload 不是合法 JSON'); }
    }
    if (!isObj(p)) return fail('invalid', 'payload 必须是导出包对象（含 schemaVersion 与 memories 数组）');
    const res = ok0(store.importAll(p, { by: 'import' }));
    if (!res.ok) return res;
    let raw = { added: 0, updated: 0, skipped: 0, invalid: 0 };
    if (Array.isArray(p.raw) && p.raw.length > 0 && typeof store.addRawMessage === 'function') {
      try { raw = importRawRows(p.raw); } catch { raw = { added: 0, updated: 0, skipped: p.raw.length, invalid: 0, error: '原话导入失败（内部错误）' }; }
    }
    return { ...res, raw };
  }

  // ------------------------------------------------------------------ 已拦截放行（缺口：只有打码预览）

  // 已拦截审计只保存打码预览，无法还原全文。必须由用户重新提供完整 content，才能以敏感放行方式重新入库
  // （store.addMemory 收到 sensitiveApproved=true 时写 review='pending'，仍需人工确认）。成功后才移除对应审计条目。
  function releaseBlocked(index, content, kind, keys) {
    let list;
    try { list = auditList(); } catch { return fail('internal', '读取已拦截审计失败（内部错误）'); }
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return fail('not_found', '已拦截记录不存在（索引可能已变化），请刷新后重试');
    const entry = isObj(list[idx]) ? list[idx] : {};
    if (typeof content !== 'string' || content.trim() === '') {
      return fail('content_unavailable', '已拦截记录只保留打码预览，无法还原全文；请让用户重新输入完整内容后再放行');
    }
    const k = typeof kind === 'string' && kind !== '' ? kind : entry.kind;
    if (entry.kind === 'raw' || k === 'raw') return fail('invalid', '原话拦截记录不能放行为记忆；如确需保留请重新输入后作为记忆添加');
    if (typeof k !== 'string' || !ADMIN_KINDS.includes(k)) return fail('invalid', 'kind 不合法');
    // lore 必填 keys / profile 必填合法 keys：由调用方一并提供（界面在「重新提供全文」时同时收集 keys）。
    const res = ok0(store.addMemory({ kind: k, content, keys, sensitiveApproved: true }, 'ui'));
    if (!res.ok) return res;
    let auditRemoved = false;
    db.transaction(() => {
      const cur = auditList();
      const target = cur[idx];
      if (target && target.at === entry.at && target.kind === entry.kind && target.preview === entry.preview) {
        cur.splice(idx, 1);
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_META_KEY, JSON.stringify(cur));
        auditRemoved = true;
      }
    });
    return { ...res, released: true, auditRemoved };
  }

  // 忽略一条已拦截记录：不再放行，也不再出现在列表里。审计条目整条移除（本就没有全文，删掉不留残片），
  // 与放行一样做「同一条」校验，避免列表变动后误删相邻记录。
  function dismissBlocked(index) {
    let list;
    try { list = auditList(); } catch { return fail('internal', '读取已拦截审计失败（内部错误）'); }
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return fail('not_found', '已拦截记录不存在（索引可能已变化），请刷新后重试');
    const entry = isObj(list[idx]) ? list[idx] : {};
    let removed = false;
    db.transaction(() => {
      const cur = auditList();
      const target = cur[idx];
      if (target && target.at === entry.at && target.kind === entry.kind && target.preview === entry.preview) {
        cur.splice(idx, 1);
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_META_KEY, JSON.stringify(cur));
        removed = true;
      }
    });
    if (!removed) return fail('conflict', '已拦截记录已变化，请刷新后重试');
    return { ok: true, dismissed: true };
  }

  // ------------------------------------------------------------------ R1 模式设置（项目 + 会话级临时切换）

  function modeArgs(fn) {
    try {
      const res = fn();
      if (!isObj(res) || typeof res.ok !== 'boolean') return fail('internal', '模式设置返回了非法结果');
      return res;
    } catch (err) {
      return fail('invalid', err && err.message ? String(err.message) : '模式设置参数不合法');
    }
  }

  function listModes() {
    if (typeof store.listModeSettings !== 'function') return fail('internal', '模式设置不可用');
    const out = store.listModeSettings();
    return { ok: true, projects: Array.isArray(out.projects) ? out.projects : [], sessions: Array.isArray(out.sessions) ? out.sessions : [] };
  }

  function setProjectMode(scope, mode) {
    if (typeof store.setProjectMode !== 'function') return fail('internal', '模式设置不可用');
    return modeArgs(() => store.setProjectMode(scope, mode, 'ui'));
  }

  function clearProjectMode(scope) {
    if (typeof store.clearProjectMode !== 'function') return fail('internal', '模式设置不可用');
    return modeArgs(() => store.clearProjectMode(scope));
  }

  function setSessionMode(sessionId, mode) {
    if (typeof store.setSessionMode !== 'function') return fail('internal', '模式设置不可用');
    return modeArgs(() => store.setSessionMode(sessionId, mode, 'ui'));
  }

  function clearSessionMode(sessionId) {
    if (typeof store.clearSessionMode !== 'function') return fail('internal', '模式设置不可用');
    return modeArgs(() => store.clearSessionMode(sessionId));
  }

  function resolveMode(opts = {}) {
    if (typeof store.resolveMode !== 'function') return fail('internal', '模式设置不可用');
    const o = isObj(opts) ? opts : {};
    const out = {};
    if (typeof o.sessionId === 'string' && o.sessionId.trim() !== '') out.sessionId = o.sessionId;
    if (typeof o.scope === 'string' && o.scope.trim() !== '') out.scope = o.scope;
    return { ok: true, mode: store.resolveMode(out) };
  }

  // ------------------------------------------------------------------ 对外 API（统一兜底，绝不让异常冒到 HTTP）

  const impl = {
    snapshot, detail, update, archive, unarchive, purge, pin, add, approve, reject, approveMany, rejectMany,
    restoreVersion, markStale, archiveStale, rawSessions, clearRaw, purgeDeletedRaw, syncDeletedRaw,
    exportData, importData, releaseBlocked, dismissBlocked,
    listModes, setProjectMode, clearProjectMode, setSessionMode, clearSessionMode, resolveMode,
  };
  const api = {};
  for (const [name, fn] of Object.entries(impl)) {
    api[name] = (...args) => {
      try {
        const res = fn(...args);
        if (isObj(res) && typeof res.ok === 'boolean') return res;
        return fail('internal', `${name} 返回了非法结果`);
      } catch {
        // 内部异常细节（SQL / 路径 / 堆栈等）只进日志侧，不回显给调用方。
        return fail('internal', `${name} 失败（内部错误）`);
      }
    };
  }
  // L2：模型列表（来源 modelController.catalog()，与 DSH 模型页同源，只读）。
  api.modelOptions = async () => {
    if (typeof modelCatalog !== 'function') return fail('unavailable', '宿主未提供模型列表（modelController 不可用）');
    try {
      const cat = await modelCatalog();
      const groups = Array.isArray(cat?.groups) ? cat.groups.map((g) => ({
        provider: String(g?.id ?? ''),
        name: String(g?.name ?? g?.id ?? ''),
        models: Array.isArray(g?.models) ? g.models.map((m) => ({ id: String(m?.id ?? ''), name: String(m?.name ?? m?.id ?? '') })) : [],
      })) : [];
      return {
        ok: true,
        source: 'modelController.catalog()（与 DSH 模型页同源，只读）',
        default: cat?.default && typeof cat.default === 'object' ? { provider: String(cat.default.provider ?? ''), model: String(cat.default.model ?? '') } : null,
        groups,
        failures: Array.isArray(cat?.failures) ? cat.failures.map((f) => ({ id: String(f?.id ?? ''), name: String(f?.name ?? ''), message: String(f?.message ?? '') })) : [],
      };
    } catch (err) {
      return fail('internal', err && err.message ? String(err.message) : '读取模型列表失败');
    }
  };

  // L2：把提炼模型写进 profile（provider/model 为空表示跟随宿主默认）。
  api.setExtractModel = async (payload = {}) => {
    if (typeof setLlmModel !== 'function') return fail('unavailable', '宿主未提供配置写入（configEditor 不可用）');
    const provider = typeof payload.provider === 'string' ? payload.provider.trim() : '';
    const model = typeof payload.model === 'string' ? payload.model.trim() : '';
    if ((provider === '') !== (model === '')) return fail('invalid', 'provider 与 model 必须同时给出或同时留空');
    try {
      const res = await setLlmModel(provider === '' ? null : provider, model === '' ? null : model);
      if (res && res.ok === false) return fail(res.error ?? 'invalid', res.message ?? '写入配置失败');
      return { ok: true, llm: { provider: provider === '' ? null : provider, model: model === '' ? null : model } };
    } catch (err) {
      return fail('internal', err && err.message ? String(err.message) : '写入配置失败');
    }
  };

  // L2：测试提炼线路（一次最小请求）。
  api.testExtractRoute = async () => {
    if (typeof probeLlm !== 'function') return fail('unavailable', '宿主未提供线路测试');
    try {
      const res = await probeLlm();
      return { ok: true, probe: res && typeof res === 'object' ? { ok: res.ok === true, state: res.state ?? null, code: res.code ?? null, message: res.message ?? null, model: res.model ?? null, ms: Number.isFinite(res.ms) ? res.ms : null, text: res.text ?? null } : { ok: false, state: 'unavailable', code: 'PROBE_ERROR', message: '无返回' } };
    } catch (err) {
      return fail('internal', err && err.message ? String(err.message) : '线路测试失败');
    }
  };

  // G6：异步动作单独挂（上面的同步包装器不接受 Promise）。
  api.extractNow = async () => {
    try {
      const res = await runExtractNow();
      if (isObj(res) && typeof res.ok === 'boolean') return res;
      return fail('internal', 'extractNow 返回了非法结果');
    } catch {
      return fail('internal', 'extractNow 失败（内部错误）');
    }
  };
  return Object.freeze(api);
}

export default createAdminApi;

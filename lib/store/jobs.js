// dsh-soul 提炼任务队列（jobs）+ 阶段进展摘要写入（addEpisode，落库 kind='summary'）。
// 依据计划书 §3.8 / §4.2 / §4.3 与 docs/m1-search-contract.md §6。
// 约定：store 需带 store.db、store.config（缺省 Config）、store.clock（缺省 db.now()）。
import { Config } from '../config.js';
import { nowIso } from '../db.js';
import { normalizeScope } from '../scope.js';
import { tokenize, normalizeForSearch } from '../normalize.js';
import { normalizeMode } from '../mode.js';
import { isPlainObject, invalid, forbidden, checkContent, checkData, scanSensitive, detectInjection } from './checks.js';

const BACKOFF_MINUTES = Object.freeze([1, 5, 15, 60]);
const LEASE_MS = 10 * 60 * 1000;
const AUDIT_KEY = 'blocked_audit';
const AUDIT_LIMIT = 50;

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('jobs: store.db 不存在（需为 openDatabase() 返回的 db 门面）');
  }
  return db;
}

function configOf(store) {
  return store?.config ?? Config;
}

function nowOf(store, db) {
  return store.clock !== undefined ? nowIso(store.clock) : db.now();
}

function toId(value) {
  const n = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 纯函数：把按 msgIndex 升序的 [{msgIndex, text}] 按「单条截到 maxMessageChars 码点后的字数」累计，
 * 超过 maxInputChars 切成连续范围 [{from, to}]。单条本身超限则单独成段。空输入返回 []。
 */
export function splitRangeForInput(messages, maxInputChars, maxMessageChars = Config.capture.maxMessageChars) {
  if (!Array.isArray(messages)) throw new TypeError('splitRangeForInput: messages 必须是数组');
  if (!Number.isInteger(maxInputChars) || maxInputChars < 1) throw new RangeError('splitRangeForInput: maxInputChars 必须是正整数');
  const perMsg = Number.isInteger(maxMessageChars) && maxMessageChars >= 1 ? maxMessageChars : Config.capture.maxMessageChars;
  const sorted = [...messages].sort((a, b) => Number(a?.msgIndex) - Number(b?.msgIndex));
  const ranges = [];
  let current = null;
  const flush = () => {
    if (current) ranges.push({ from: current.from, to: current.to });
    current = null;
  };
  for (const message of sorted) {
    const idx = Number(message?.msgIndex);
    if (!Number.isInteger(idx) || idx < 0) throw new TypeError('splitRangeForInput: msgIndex 必须是非负整数');
    const raw = typeof message.text === 'string' ? message.text : '';
    const len = Math.min([...raw].length, perMsg);
    if (len > maxInputChars) {
      flush();
      ranges.push({ from: idx, to: idx });
      continue;
    }
    if (current && current.chars + len > maxInputChars) flush();
    if (!current) current = { from: idx, to: idx, chars: len };
    else {
      current.to = idx;
      current.chars += len;
    }
  }
  flush();
  return ranges;
}

function splitSafe(store, messages, maxInputOverride) {
  const config = configOf(store);
  const maxInput = Number.isInteger(maxInputOverride) && maxInputOverride >= 1 ? maxInputOverride : (config.capture?.maxInputChars ?? Config.capture.maxInputChars);
  return splitRangeForInput(messages, maxInput, config.capture?.maxMessageChars ?? Config.capture.maxMessageChars);
}

function getJob(db, id) {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

// 在已有事务内插入任务；唯一 (session_id, from_msg_index) 冲突时返回已有任务（inserted:false）。
function insertJob(db, sessionId, from, to, ts, mode = 'work', splitDepth = 0) {
  const existing = db.prepare('SELECT * FROM jobs WHERE session_id = ? AND from_msg_index = ?').get(sessionId, from);
  if (existing) return { id: Number(existing.id), inserted: false, from: Number(existing.from_msg_index), to: Number(existing.to_msg_index) };
  const info = db.prepare(`INSERT INTO jobs (session_id, from_msg_index, to_msg_index, mode, split_depth, status, attempts, next_run_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`).run(sessionId, from, to, mode, splitDepth, ts, ts, ts);
  return { id: Number(info.lastInsertRowid), inserted: true, from, to };
}

function enqueueJobImpl(store, input) {
  const db = dbOf(store);
  if (!isPlainObject(input)) return invalid('input 必须是普通对象');
  const { sessionId, from, to } = input;
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return invalid('sessionId 必须是非空字符串');
  if (!Number.isInteger(from) || from < 0) return invalid('from 必须是非负整数');
  if (!Number.isInteger(to) || to < 0) return invalid('to 必须是非负整数');
  if (from > to) return invalid('from 不能大于 to');
  let ts;
  try {
    ts = input.now === undefined ? nowOf(store, db) : nowIso(input.now);
  } catch {
    return invalid('now 不是合法时间');
  }
  let mode;
  try { mode = normalizeMode(input.mode); } catch { return invalid('mode 只允许 work 或 role'); }
  const result = db.transaction(() => insertJob(db, sessionId, from, to, ts, mode));
  return { ok: true, ...result };
}

function enqueueJobsImpl(store, sessionId, ranges, now, mode) {
  const db = dbOf(store);
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return invalid('sessionId 必须是非空字符串');
  if (!Array.isArray(ranges)) return invalid('ranges 必须是数组');
  const parsed = [];
  for (const range of ranges) {
    const from = range?.from;
    const to = range?.to;
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) return invalid('ranges 的每一项必须包含非负整数 from/to');
    if (from > to) return invalid('from 不能大于 to');
    parsed.push({ from, to });
  }
  let ts;
  try {
    ts = now === undefined ? nowOf(store, db) : nowIso(now);
  } catch {
    return invalid('now 不是合法时间');
  }
  let jobMode;
  try { jobMode = normalizeMode(mode); } catch { return invalid('mode 只允许 work 或 role'); }
  const jobs = db.transaction(() => parsed.map((range) => insertJob(db, sessionId, range.from, range.to, ts, jobMode)));
  return { ok: true, inserted: jobs.filter((job) => job.inserted).length, jobs };
}

function claimNextJobImpl(store, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  void config;
  const options = isPlainObject(opts) ? opts : {};
  if (typeof options.workerId !== 'string' || options.workerId.trim() === '') throw new TypeError('claimNextJob: workerId 必须是非空字符串');
  let ts;
  try {
    ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    throw new RangeError('claimNextJob: now 不是合法时间');
  }
  const nowMs = Date.parse(ts);
  return db.transaction(() => {
    // 时间判断全部在 JS 里用 Date.parse 完成（不做时间字符串比较）；
    // 候选状态含 running：只有 claimed_at 超过 10 分钟租约的 running 才可被重新认领（崩溃恢复）。
    const rows = db.prepare("SELECT * FROM jobs WHERE status IN ('pending', 'failed', 'running')").all().map((r) => ({ ...r }));
    const timeOrInf = (value) => {
      const t = typeof value === 'string' ? Date.parse(value) : NaN;
      return Number.isNaN(t) ? Infinity : t;
    };
    rows.sort((a, b) => (timeOrInf(a.next_run_at) - timeOrInf(b.next_run_at)) || (Number(a.id) - Number(b.id)));
    const pick = rows.find((row) => {
      const next = Date.parse(row.next_run_at);
      if (Number.isNaN(next) || next > nowMs) return false;
      if (row.claimed_at === null || row.claimed_at === undefined) return true;
      const claimed = Date.parse(row.claimed_at);
      if (Number.isNaN(claimed)) return true; // 坏数据：视为租约已失效，避免任务永久卡死
      return nowMs - claimed > LEASE_MS;
    });
    if (!pick) return null;
    const updated = db.prepare(`UPDATE jobs SET status = 'running', claimed_at = ?, claimed_by = ?, updated_at = ?
      WHERE id = ? AND status = ? AND claimed_at IS ? RETURNING *`).get(ts, options.workerId, ts, pick.id, pick.status, pick.claimed_at);
    return updated ? { ...updated } : null;
  });
}

// I3：用量字符数（没给就写 NULL，不假装 0）。
function usageOf(options) {
  const pick = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  return { inputChars: pick(options.inputChars), outputChars: pick(options.outputChars) };
}

/** I2：模型输出被截断时把任务范围对半拆开重试。
 *  原任务直接收窄成「前半段」继续排队（保留 id 与覆盖起点，unique(session_id, from_msg_index) 不冲突），
 *  后半段插入为一条新任务；两条都带 split_depth+1，父级被截断的事实留在 last_error 里。 */
function splitJobImpl(store, jobId, opts = {}) {
  const db = dbOf(store);
  const id = toId(jobId);
  if (id === null) return invalid('jobId 必须是正整数');
  const options = isPlainObject(opts) ? opts : {};
  const halves = Array.isArray(options.halves) ? options.halves : [];
  if (halves.length !== 2) return invalid('halves 必须正好两项');
  const ranges = [];
  for (const half of halves) {
    const from = half?.from; const to = half?.to;
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0 || from > to) return invalid('halves 的每一项必须包含非负整数 from/to 且 from<=to');
    ranges.push({ from, to });
  }
  let ts;
  try { ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now); } catch { return invalid('now 不是合法时间'); }
  const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'SPLIT: 输出被截断，已对半拆分';
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!row) return { ok: false, error: 'not_found', message: '任务不存在' };
    if (row.status !== 'running') return { ok: false, error: 'not_running', message: `任务状态为 ${row.status}，只有 running 可拆分` };
    const depth = Number(row.split_depth ?? 0);
    if (ranges[0].from !== Number(row.from_msg_index)) return invalid('halves 的前半段必须与原任务起点一致');
    const first = db.prepare(`UPDATE jobs SET to_msg_index = ?, status = 'pending', attempts = 0, next_run_at = ?, split_depth = ?, last_error = ?, claimed_at = NULL, claimed_by = NULL, updated_at = ?
      WHERE id = ? RETURNING *`).get(ranges[0].to, ts, depth + 1, reason, ts, id);
    const second = insertJob(db, row.session_id, ranges[1].from, ranges[1].to, ts, row.mode, depth + 1);
    return { ok: true, parent: id, depth, jobs: [{ id: Number(first.id), from: Number(first.from_msg_index), to: Number(first.to_msg_index), inserted: false }, second] };
  });
}

function settleJobImpl(store, jobId, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  const id = toId(jobId);
  if (id === null) return { ok: false, error: 'not_found', message: '任务不存在' };
  const options = isPlainObject(opts) ? opts : {};
  if (typeof options.ok !== 'boolean') return invalid('ok 必须是布尔值');
  let ts;
  try {
    ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    return invalid('now 不是合法时间');
  }
  const maxAttempts = Number(config.capture?.maxAttempts ?? Config.capture.maxAttempts);
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!row) return { ok: false, error: 'not_found', message: '任务不存在' };
    if (row.status !== 'running') return { ok: false, error: 'not_running', message: `任务状态为 ${row.status}，只有 running 可结算` };
    if (options.workerId !== undefined && row.claimed_by !== options.workerId) {
      return { ok: false, error: 'not_running', message: `任务由 ${row.claimed_by} 认领，不是 ${options.workerId}` };
    }
    const usage = usageOf(options);
    let updated;
    if (options.ok === true) {
      updated = db.prepare(`UPDATE jobs SET status = 'done', last_error = NULL, input_chars = ?, output_chars = ?, claimed_at = NULL, claimed_by = NULL, updated_at = ?
        WHERE id = ? RETURNING *`).get(usage.inputChars, usage.outputChars, ts, id);
    } else {
      const attempts = Number(row.attempts) + 1;
      const errorText = options.error === undefined || options.error === null ? null : String(options.error);
      if (attempts >= maxAttempts) {
        updated = db.prepare(`UPDATE jobs SET status = 'dropped', attempts = ?, last_error = ?, input_chars = ?, output_chars = ?, claimed_at = NULL, claimed_by = NULL, updated_at = ?
          WHERE id = ? RETURNING *`).get(attempts, errorText, usage.inputChars, usage.outputChars, ts, id);
      } else {
        // 第 attempts 次失败后的退避：attempts=1 → 1 分钟；2 → 5 分钟；3 → 15 分钟；≥4 → 60 分钟。
        const backoffMin = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)];
        const nextRun = new Date(Date.parse(ts) + backoffMin * 60 * 1000).toISOString();
        updated = db.prepare(`UPDATE jobs SET status = 'failed', attempts = ?, last_error = ?, next_run_at = ?, input_chars = ?, output_chars = ?, claimed_at = NULL, claimed_by = NULL, updated_at = ?
          WHERE id = ? RETURNING *`).get(attempts, errorText, nextRun, usage.inputChars, usage.outputChars, ts, id);
      }
    }
    return { ok: true, status: updated.status, job: { ...updated } };
  });
}

/** I3：任务用量统计（按结算时间过滤；字符数为 input/output 两列之和）。 */
function jobStatsImpl(store, opts = {}) {
  const db = dbOf(store);
  const options = isPlainObject(opts) ? opts : {};
  let since = null;
  if (options.since !== undefined && options.since !== null) {
    try { since = nowIso(options.since); } catch { return invalid('since 不是合法时间'); }
  }
  const where = since === null ? '' : 'WHERE updated_at >= ?';
  const args = since === null ? [] : [since];
  const rows = db.prepare(`SELECT status, COUNT(*) AS c, SUM(COALESCE(input_chars,0)) AS i, SUM(COALESCE(output_chars,0)) AS o FROM jobs ${where} GROUP BY status`).all(...args);
  const byStatus = { pending: 0, running: 0, done: 0, failed: 0, dropped: 0 };
  let inputChars = 0; let outputChars = 0;
  for (const row of rows) {
    if (Object.hasOwn(byStatus, row.status)) byStatus[row.status] = Number(row.c);
    if (row.status === 'done') { inputChars += Number(row.i ?? 0); outputChars += Number(row.o ?? 0); }
  }
  return { ok: true, byStatus, inputChars, outputChars };
}

function recoverJobsImpl(store, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  const options = isPlainObject(opts) ? opts : {};
  let ts;
  try {
    ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    return invalid('now 不是合法时间');
  }
  const maxInput = config.capture?.maxInputChars ?? Config.capture.maxInputChars;
  const maxMsg = config.capture?.maxMessageChars ?? Config.capture.maxMessageChars;
  const created = db.transaction(() => {
    const out = [];
    const sessions = db.prepare("SELECT DISTINCT session_id FROM jobs WHERE status = 'done'").all().map((r) => r.session_id);
    for (const sessionId of sessions) {
      const maxRow = db.prepare("SELECT MAX(to_msg_index) AS mx FROM jobs WHERE session_id = ? AND status = 'done'").get(sessionId);
      const maxTo = Number(maxRow?.mx);
      if (!Number.isFinite(maxTo)) continue;
      const raws = db.prepare('SELECT msg_index, text, mode FROM raw_messages WHERE session_id = ? AND deleted = 0 AND msg_index > ? ORDER BY msg_index ASC').all(sessionId, maxTo);
      if (raws.length === 0) continue;
      // covered 含 dropped：永久失败的范围不算「未处理」，不复活（否则每次启动都会重新入队）；failed 仍可重试。
      const covered = db.prepare("SELECT from_msg_index, to_msg_index FROM jobs WHERE session_id = ? AND status IN ('pending', 'running', 'failed', 'done', 'dropped')").all(sessionId)
        .map((r) => ({ from: Number(r.from_msg_index), to: Number(r.to_msg_index) }));
      const uncovered = raws
        .map((r) => ({ msgIndex: Number(r.msg_index), text: r.text, mode: r.mode === 'role' ? 'role' : 'work' }))
        .filter((r) => !covered.some((c) => c.from <= r.msgIndex && r.msgIndex <= c.to));
      if (uncovered.length === 0) continue;
      // 先按 msgIndex 连续性分「连续段」（避免与已被覆盖的中间消息重叠），每段再按输入字数切分。
      const runs = [];
      let run = null;
      let last = null;
      let lastMode = null;
      for (const message of uncovered) {
        if (last !== null && message.msgIndex === last + 1 && message.mode === lastMode) run.push(message);
        else {
          run = [message];
          runs.push(run);
        }
        last = message.msgIndex;
        lastMode = message.mode;
      }
      for (const messages of runs) {
        for (const seg of splitRangeForInput(messages, maxInput, maxMsg)) {
          const result = insertJob(db, sessionId, seg.from, seg.to, ts, messages[0].mode);
          if (result.inserted) out.push(getJob(db, result.id));
        }
      }
    }
    return out;
  });
  // 启动恢复补建的任务同样受 capture.maxPendingJobs 约束：超限时合并相邻 pending。
  mergePendingJobsImpl(store, { now: ts });
  return { ok: true, created: created.length, jobs: created };
}

// ───────────────────── 捕获/提炼所需的读 helper（SQL 只在本目录；capture.js 通过 store 方法读取） ─────────────────────

function toRawRow(r) {
  return { id: Number(r.id), sessionId: r.session_id, msgIndex: Number(r.msg_index), role: r.role, text: r.text, mode: r.mode === 'role' ? 'role' : 'work', createdAt: r.created_at, updatedAt: r.updated_at };
}

/** 按会话 + 序号闭区间 [from, to] 读取未删除原话（升序）。任务执行时用它（带 session 过滤）。 */
function listRawRangeImpl(store, sessionId, from, to) {
  const db = dbOf(store);
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) return [];
  return db.prepare('SELECT id, session_id, msg_index, role, text, mode, created_at, updated_at FROM raw_messages WHERE session_id = ? AND deleted = 0 AND msg_index >= ? AND msg_index <= ? ORDER BY msg_index ASC')
    .all(sessionId, from, to).map(toRawRow);
}

/** 读取 msg_index 严格大于 afterIndex 的未删除原话（升序）。用于计算「尚未入队」的范围。 */
function listRawAfterImpl(store, sessionId, afterIndex = -1) {
  const db = dbOf(store);
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  const after = Number.isInteger(afterIndex) ? afterIndex : -1;
  return db.prepare('SELECT id, session_id, msg_index, role, text, mode, created_at, updated_at FROM raw_messages WHERE session_id = ? AND deleted = 0 AND msg_index > ? ORDER BY msg_index ASC')
    .all(sessionId, after).map(toRawRow);
}

/** 每会话水位：lastCaptured = 所有任务（任何状态）的最大 to；lastAnalysed = done 任务的最大 to。无记录为 null。 */
function getJobWatermarksImpl(store, sessionId) {
  const db = dbOf(store);
  const row = db.prepare("SELECT MAX(to_msg_index) AS captured, MAX(CASE WHEN status = 'done' THEN to_msg_index END) AS analysed FROM jobs WHERE session_id = ?").get(sessionId);
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  return { lastCaptured: num(row?.captured), lastAnalysed: num(row?.analysed) };
}

/** 出现过原话或任务的会话 id 列表（capture.tick 在重启后无需先 observe 也能扫描）。 */
function listCaptureSessionsImpl(store) {
  const db = dbOf(store);
  return db.prepare('SELECT session_id FROM raw_messages WHERE deleted = 0 UNION SELECT session_id FROM jobs').all()
    .map((r) => r.session_id).filter((s) => typeof s === 'string' && s !== '');
}

/** 会话最近一条未删除原话的 updated_at（ISO 字符串）或 null；用于重启后空闲时长回退。 */
function getRawLastActivityImpl(store, sessionId) {
  const db = dbOf(store);
  const row = db.prepare('SELECT MAX(updated_at) AS at FROM raw_messages WHERE session_id = ? AND deleted = 0').get(sessionId);
  return typeof row?.at === 'string' && row.at !== '' ? row.at : null;
}

/**
 * N3：该会话是否出现过用户发言（raw_messages 里有 role='user' 行；含已清空的行，
 * 清空原话不会把一个人机会话误判成「机器会话」）。
 */
function hasUserMessageImpl(store, sessionId) {
  const db = dbOf(store);
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  const row = db.prepare("SELECT 1 AS x FROM raw_messages WHERE session_id = ? AND role = 'user' LIMIT 1").get(sessionId);
  return !!row;
}

/**
 * N3：没有任何用户发言的「机器会话」id 列表（如子代理会话）。
 * 判定口径 = raw_messages 里该会话一条 role='user' 的行都没有。已捕获的原话保留不删，只统计。
 */
function listMachineSessionsImpl(store) {
  const db = dbOf(store);
  return db.prepare("SELECT DISTINCT session_id FROM raw_messages WHERE session_id NOT IN (SELECT session_id FROM raw_messages WHERE role = 'user')").all()
    .map((r) => r.session_id).filter((s) => typeof s === 'string' && s !== '');
}

/**
 * O4a：把「来源是机器会话（无用户发言）」的 pending 任务全部丢弃（status='dropped'，last_error='machine'，reason 即 machine），
 * 不执行；已被认领（running）或已结算的任务不动。可传 sessionId 只处理单个会话。
 * 返回 { ok:true, dropped, ids }（dropped 为本次丢弃条数，ids 为任务 id 列表）。
 */
function dropMachinePendingJobsImpl(store, opts = {}) {
  const db = dbOf(store);
  const options = isPlainObject(opts) ? opts : {};
  let ts;
  try {
    ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    return invalid('now 不是合法时间');
  }
  const onlySession = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : null;
  const machineSql = `SELECT session_id FROM raw_messages GROUP BY session_id HAVING SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) = 0`;
  return db.transaction(() => {
    const rows = onlySession
      ? db.prepare(`SELECT id FROM jobs WHERE status = 'pending' AND session_id = ? AND session_id IN (${machineSql}) ORDER BY id`).all(onlySession)
      : db.prepare(`SELECT id FROM jobs WHERE status = 'pending' AND session_id IN (${machineSql}) ORDER BY id`).all();
    const ids = rows.map((r) => Number(r.id));
    if (ids.length > 0) {
      const upd = db.prepare("UPDATE jobs SET status = 'dropped', last_error = 'machine', claimed_at = NULL, claimed_by = NULL, updated_at = ? WHERE id = ? AND status = 'pending'");
      for (const id of ids) upd.run(ts, id);
    }
    return { ok: true, dropped: ids.length, ids };
  });
}

/**
 * 待处理（pending）任务全局数超过 maxPending 时，合并同一会话内相邻的 pending 任务（next.from == prev.to + 1），
 * 合并后的跨度里未删除原话的截断字数总和不得超过 maxInputChars —— 超过则这一对不合并（计划原文未规定该情形；
 * 选择不合并以保证「每个任务 done 时其范围全部处理过」且不丢消息）。合并 = 保留较早任务并扩大 to，删除较晚的 pending 行。
 * 重复扫描直到 pending <= maxPending 或无对可合。返回 { ok, before, after, merged, merges }。
 */
function mergePendingJobsImpl(store, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  const options = isPlainObject(opts) ? opts : {};
  let ts;
  try {
    ts = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    return invalid('now 不是合法时间');
  }
  const maxPending = Number.isInteger(options.maxPending) && options.maxPending >= 1 ? options.maxPending : (config.capture?.maxPendingJobs ?? Config.capture.maxPendingJobs);
  const maxInput = config.capture?.maxInputChars ?? Config.capture.maxInputChars;
  const maxMsg = config.capture?.maxMessageChars ?? Config.capture.maxMessageChars;
  return db.transaction(() => {
    const countPending = () => Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'").get().n);
    const before = countPending();
    const merges = [];
    if (before <= maxPending) return { ok: true, before, after: before, merged: 0, merges };
    const charsOf = (sessionId, from, to) => {
      const rows = db.prepare('SELECT text FROM raw_messages WHERE session_id = ? AND deleted = 0 AND msg_index >= ? AND msg_index <= ?').all(sessionId, from, to);
      let n = 0;
      for (const r of rows) n += Math.min([...String(r.text ?? '')].length, maxMsg);
      return n;
    };
    for (let guard = 0; guard < 10000; guard += 1) {
      if (countPending() <= maxPending) break;
      const rows = db.prepare("SELECT id, session_id, from_msg_index, to_msg_index, mode FROM jobs WHERE status = 'pending' ORDER BY session_id ASC, from_msg_index ASC, id ASC").all()
        .map((r) => ({ id: Number(r.id), sessionId: r.session_id, from: Number(r.from_msg_index), to: Number(r.to_msg_index), mode: r.mode === 'role' ? 'role' : 'work' }));
      let pairIndex = -1;
      for (let i = 0; i + 1 < rows.length; i += 1) {
        const prev = rows[i];
        const next = rows[i + 1];
        if (prev.sessionId !== next.sessionId) continue;
        if (prev.mode !== next.mode) continue;
        if (next.from !== prev.to + 1) continue;
        const overlap = db.prepare('SELECT 1 AS x FROM jobs WHERE session_id = ? AND id NOT IN (?, ?) AND from_msg_index <= ? AND to_msg_index >= ? LIMIT 1')
          .get(prev.sessionId, prev.id, next.id, next.to, prev.from);
        if (overlap) continue;
        if (charsOf(prev.sessionId, prev.from, next.to) > maxInput) continue;
        pairIndex = i;
        break;
      }
      if (pairIndex < 0) break;
      const prev = rows[pairIndex];
      const next = rows[pairIndex + 1];
      const del = db.prepare("DELETE FROM jobs WHERE id = ? AND status = 'pending'").run(next.id);
      if (Number(del.changes) !== 1) break;
      db.prepare("UPDATE jobs SET to_msg_index = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(next.to, ts, prev.id);
      merges.push({ keptId: prev.id, removedId: next.id, sessionId: prev.sessionId, from: prev.from, to: next.to });
    }
    const after = countPending();
    return { ok: true, before, after, merged: merges.length, merges };
  });
}

// 追加已拦截审计（与 memories.js 相同的 meta.blocked_audit 形态与上限；只存打码预览）。
function appendBlockedAudit(db, entry) {
  db.transaction(() => {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(AUDIT_KEY);
    let list = [];
    if (row) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) list = parsed;
      } catch { list = []; }
    }
    list.push(entry);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_LIMIT)));
  });
}

function writeHistory(db, memoryId, op, changedBy, at) {
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
  db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
    .run(memoryId, op, JSON.stringify({ ...row }), changedBy, at);
}

// §3.8：data 规范化为 {summary, decisions[], open_loops[]}（summary 缺省取 content；多余字段丢弃）。
function normalizeEpisodeData(rawData, content) {
  const checked = checkData(rawData);
  if (!checked.ok) return checked;
  let obj;
  try {
    obj = JSON.parse(checked.value);
  } catch {
    return invalid('data 不是合法的 JSON');
  }
  if (!isPlainObject(obj)) return invalid('data 必须是 JSON 对象');
  let summary;
  if (obj.summary === undefined || obj.summary === null) summary = content;
  else if (typeof obj.summary === 'string') summary = obj.summary;
  else return invalid('data.summary 必须是字符串');
  const stringList = (value, name) => {
    if (value === undefined || value === null) return { ok: true, value: [] };
    if (!Array.isArray(value)) return invalid(`data.${name} 必须是字符串数组`);
    for (const item of value) if (typeof item !== 'string') return invalid(`data.${name} 的每一项必须是字符串`);
    return { ok: true, value: [...value] };
  };
  const decisions = stringList(obj.decisions, 'decisions');
  if (!decisions.ok) return decisions;
  const openLoops = stringList(obj.open_loops, 'open_loops');
  if (!openLoops.ok) return openLoops;
  return { ok: true, value: JSON.stringify({ summary, decisions: decisions.value, open_loops: openLoops.value }) };
}

function addEpisodeImpl(store, input, by) {
  const db = dbOf(store);
  if (by !== 'llm' && by !== 'system') return forbidden("addEpisode 只允许 by='llm' 或 'system'");
  if (!isPlainObject(input)) return invalid('input 必须是普通对象');
  if (input.jobId === undefined || input.jobId === null || input.jobId === '') return invalid('jobId 必填');
  const jobId = toId(input.jobId);
  if (jobId === null) return invalid('jobId 必须是正整数');
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) return { ok: false, error: 'not_found', message: `任务 #${jobId} 不存在` };
  const mode = job.mode === 'role' ? 'role' : 'work';
  if (mode !== 'work') return invalid('会话摘要只允许写入 work 模式');
  const contentRes = checkContent('episode', input.content);
  if (!contentRes.ok) return contentRes;
  const content = contentRes.value;
  const dataRes = normalizeEpisodeData(input.data, content);
  if (!dataRes.ok) return dataRes;
  const dataJson = dataRes.value;
  let scope;
  try {
    // 幂等：已规范化的 'project:<路径>' 不再二次加前缀；其余按 normalizeScope（'global'、工作区路径）。
    const rawScope = input.scope === undefined || input.scope === null ? 'global' : input.scope;
    scope = typeof rawScope === 'string' && rawScope.startsWith('project:') ? normalizeScope(rawScope.slice('project:'.length)) : normalizeScope(rawScope);
  } catch {
    return invalid('scope 必须是字符串（工作区路径）或省略');
  }
  let session = typeof job.session_id === 'string' ? job.session_id : '';
  if (input.sessionId !== undefined && input.sessionId !== null) {
    if (typeof input.sessionId !== 'string') return invalid('sessionId 必须是字符串');
    session = input.sessionId;
  }
  const now = nowOf(store, db);

  const sensitive = scanSensitive(content, dataJson);
  if (sensitive.hit) {
    appendBlockedAudit(db, { at: now, kind: 'episode', by, rules: sensitive.rules, preview: sensitive.preview });
    try {
      if (typeof store.log === 'function') store.log(`[dsh-soul] 敏感信息拦截 kind=episode by=${by} rules=${sensitive.rules.join(',')}`);
    } catch { /* 日志失败不影响业务 */ }
    return { ok: false, error: 'sensitive', rules: sensitive.rules, preview: sensitive.preview };
  }
  const injection = detectInjection(`${content}\n${dataJson}`).hit;
  // F4：严格模式（capture.strictReview=true）下模型（by='llm'）写入的一切内容进待确认；
  // by='system' 不是模型/工具写入，维持 auto（注入命中仍 pending）。
  const strictReview = configOf(store).capture?.strictReview === true;
  const review = injection || (by === 'llm' && strictReview) ? 'pending' : 'auto';
  // 偏差：memories.origin CHECK 没有 'system'，by='system' 时 origin 落 'llm'，changed_by 记 'system'。
  const origin = 'llm';
  const changedBy = by;
  const indexBody = tokenize(content).indexBody;
  const normContent = normalizeForSearch(content);

  return db.transaction(() => {
    const linkedId = job.episode_memory_id === null || job.episode_memory_id === undefined ? null : Number(job.episode_memory_id);
    const existing = linkedId === null ? null : db.prepare('SELECT * FROM memories WHERE id = ?').get(linkedId);
    if (existing) {
      // 同一任务重跑：更新同一条（content/data/index_body/review/stale/updated_at/version+1），历史记 op='update'。
      const id = Number(existing.id);
      const version = Number(existing.version) + 1;
      db.prepare(`UPDATE memories SET content = ?, norm_content = ?, data = ?, index_body = ?, review = ?, stale = 0, updated_at = ?, version = ? WHERE id = ?`)
        .run(content, normContent, dataJson, indexBody, review, now, version, id);
      writeHistory(db, id, 'update', changedBy, now);
      return { ok: true, id, created: false, review };
    }
    const info = db.prepare(`INSERT INTO memories (kind, scope, mode, norm_content, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count, version)
      VALUES ('summary', ?, 'work', ?, ?, ?, ?, '', 3, ?, ?, 0, 0, 0, NULL, NULL, ?, ?, ?, ?, NULL, 0, 1)`)
      .run(scope, normContent, content, dataJson, indexBody, origin, review, session, jobId, now, now);
    const id = Number(info.lastInsertRowid);
    db.prepare('UPDATE jobs SET episode_memory_id = ?, updated_at = ? WHERE id = ?').run(id, now, jobId);
    writeHistory(db, id, 'add', changedBy, now);
    return { ok: true, id, created: true, review };
  });
}

/** 读单条任务行（snake_case 副本）或 null；用于 worker 租约围栏与编排层只读判断。 */
function getJobByIdImpl(store, jobId) {
  const id = Number(jobId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = dbOf(store).prepare('SELECT * FROM jobs WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

/** 把任务队列 / addEpisode 挂到 store 上（幂等）。返回同一 store。 */
export function attachJobs(store) {
  if (!store || typeof store !== 'object') throw new TypeError('attachJobs: 需要 store 对象');
  dbOf(store);
  if (store.__soulJobsAttached === true) return store;
  Object.defineProperty(store, '__soulJobsAttached', { value: true, enumerable: false, configurable: true });
  store.splitRangeForInput = (messages, maxInputChars) => splitSafe(store, messages, maxInputChars);
  store.enqueueJob = (input) => enqueueJobImpl(store, input);
  store.enqueueJobs = (sessionId, ranges, now, mode) => enqueueJobsImpl(store, sessionId, ranges, now, mode);
  store.claimNextJob = (opts = {}) => claimNextJobImpl(store, opts);
  store.settleJob = (jobId, opts = {}) => settleJobImpl(store, jobId, opts);
  store.splitJob = (jobId, opts = {}) => splitJobImpl(store, jobId, opts);
  store.jobStats = (opts = {}) => jobStatsImpl(store, opts);
  store.recoverJobs = (opts = {}) => recoverJobsImpl(store, opts);
  store.addEpisode = (input, by) => addEpisodeImpl(store, input, by);
  // 捕获/提炼所需读 helper 与 pending 合并（M3 新增；capture.js 只通过这些 store 方法访问队列/原话）。
  store.listRawRange = (sessionId, from, to) => listRawRangeImpl(store, sessionId, from, to);
  store.listRawAfter = (sessionId, afterIndex) => listRawAfterImpl(store, sessionId, afterIndex);
  store.getJobWatermarks = (sessionId) => getJobWatermarksImpl(store, sessionId);
  store.listCaptureSessions = () => listCaptureSessionsImpl(store);
  store.getRawLastActivity = (sessionId) => getRawLastActivityImpl(store, sessionId);
  // N3：机器会话判定（没有任何用户发言的会话不捕获、不进选择列表、不参与提炼）。
  store.hasUserMessage = (sessionId) => hasUserMessageImpl(store, sessionId);
  store.listMachineSessions = () => listMachineSessionsImpl(store);
  // O4a：机器会话的 pending 任务作废（reason='machine'，不执行；已认领的不动）。
  store.dropMachinePendingJobs = (opts = {}) => dropMachinePendingJobsImpl(store, opts);
  store.mergePendingJobs = (opts = {}) => mergePendingJobsImpl(store, opts);
  store.getJobById = (jobId) => getJobByIdImpl(store, jobId);
  return store;
}

export default attachJobs;

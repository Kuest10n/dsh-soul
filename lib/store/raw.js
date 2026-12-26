// dsh-soul 原话档案（raw_messages / raw_fts）：写入、检索、分页读取。
// 依据计划书 §3.1 / §4.2（soul_memory_search_raw / soul_memory_read_raw）与 docs/m1-search-contract.md §5。
// 约定：store 需带 store.db；可选 store.config / store.clock（缺省用 db.now()）。
import { Config } from '../config.js';
import { nowIso } from '../db.js';
import { queryTokens, tokenize } from '../normalize.js';
import { normalizeScope } from '../scope.js';
import { normalizeMode, safeMode } from '../mode.js';
import { isPlainObject, scanSensitive } from './checks.js';

const DEFAULT_SEARCH_LIMIT = 5;
const SEARCH_LIMIT_MAX = 100;
const PREVIEW_CHARS = 200;
const AUDIT_KEY = 'blocked_audit';
const AUDIT_LIMIT = 50;

function appendRawBlockedAudit(db, entry) {
  try {
    let list = [];
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(AUDIT_KEY);
    if (row) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) list = parsed;
    }
    list.push(entry);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_LIMIT)));
  } catch { /* 审计写入失败不改变拦截结果 */ }
}

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('raw: store.db 不存在（需为 openDatabase() 返回的 db 门面）');
  }
  return db;
}

function configOf(store) {
  return store?.config ?? Config;
}

function nowOf(store, db) {
  return store.clock !== undefined ? nowIso(store.clock) : db.now();
}

function invalid(message) {
  return { ok: false, error: 'invalid', message };
}

// 原话 scope 严格等值隔离：缺省/非法输入一律退到 'global'（只可能看到 global 行，不会泄漏项目数据）。
function scopeOrGlobal(value) {
  try {
    return normalizeScope(value);
  } catch {
    return 'global';
  }
}

function toId(value) {
  const n = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function quoteToken(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function truncateCodePoints(text, cap) {
  const chars = [...text];
  return chars.length > cap ? chars.slice(0, cap).join('') : text;
}

function previewOf(text) {
  const chars = [...text];
  const truncated = chars.length > PREVIEW_CHARS;
  return { preview: truncated ? chars.slice(0, PREVIEW_CHARS).join('') : text, truncated, length: chars.length };
}

function addRawMessageImpl(store, input) {
  const db = dbOf(store);
  const config = configOf(store);
  if (!isPlainObject(input)) return invalid('input 必须是普通对象');
  const { sessionId, msgIndex, role, text } = input;
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return invalid('sessionId 必须是非空字符串');
  if (!Number.isInteger(msgIndex) || msgIndex < 0) return invalid('msgIndex 必须是非负整数');
  if (role !== 'user' && role !== 'assistant') return invalid("role 必须是 'user' 或 'assistant'");
  if (typeof text !== 'string') return invalid('text 必须是字符串');
  let createdAt;
  try {
    createdAt = input.createdAt === undefined ? nowOf(store, db) : nowIso(input.createdAt);
  } catch {
    return invalid('createdAt 不是合法时间');
  }
  const updatedAt = nowOf(store, db);
  let scope;
  try {
    scope = normalizeScope(input.scope);
  } catch {
    return invalid('scope 必须是工作区路径字符串或 global');
  }
  let mode;
  try { mode = normalizeMode(input.mode); } catch { return invalid('mode 只允许 work 或 role'); }
  const maxChars = Number.isInteger(config.raw?.maxChars) && config.raw.maxChars >= 1 ? config.raw.maxChars : Config.raw.maxChars;
  const body = truncateCodePoints(text, maxChars);
  // 原话档案同样过敏感闸门：命中则整条拒绝落库（不写入 raw_messages/FTS，不更新已存在行），
  // 只记录打码预览与规则；导入与实时捕获共用此入口。
  const sens = scanSensitive(body);
  if (sens.hit) {
    appendRawBlockedAudit(db, {
      at: updatedAt,
      kind: 'raw',
      by: typeof input.by === 'string' && input.by !== '' ? input.by : 'capture',
      rules: sens.rules,
      preview: sens.preview,
    });
    return { ok: false, error: 'sensitive', message: '原话命中敏感规则，已拦截', rules: sens.rules };
  }
  const indexBody = tokenize(body).indexBody;

  return db.transaction(() => {
    const existing = db.prepare('SELECT id, scope, mode FROM raw_messages WHERE session_id = ? AND msg_index = ?').get(sessionId, msgIndex);
    if (existing) {
      // 同 (session_id, msg_index) 重发/编辑：保留原 id 与 created_at，更新 role/text/index_body/deleted/updated_at。
      // 未显式传 scope/mode（undefined/null）时保留原行的 scope/mode，避免重发把项目原话降级为 global 或改错模式。
      const nextScope = input.scope === undefined || input.scope === null ? scopeOrGlobal(existing.scope) : scope;
      const existingMode = safeMode(existing.mode);
      const nextMode = input.mode === undefined || input.mode === null ? existingMode : mode;
      db.prepare('UPDATE raw_messages SET role = ?, text = ?, index_body = ?, deleted = 0, scope = ?, mode = ?, updated_at = ? WHERE id = ?')
        .run(role, body, indexBody, nextScope, nextMode, updatedAt, existing.id);
      return { ok: true, id: Number(existing.id), inserted: false };
    }
    const info = db.prepare(`INSERT INTO raw_messages (session_id, msg_index, role, text, index_body, deleted, created_at, updated_at, scope, mode)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(sessionId, msgIndex, role, body, indexBody, createdAt, updatedAt, scope, mode);
    return { ok: true, id: Number(info.lastInsertRowid), inserted: true };
  });
}

function searchRawImpl(store, query, opts = {}) {
  const db = dbOf(store);
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const options = opts && typeof opts === 'object' ? opts : {};
  let limit = DEFAULT_SEARCH_LIMIT;
  if (options.limit !== undefined && options.limit !== null) {
    const n = Number(options.limit);
    if (Number.isFinite(n)) limit = Math.max(0, Math.min(SEARCH_LIMIT_MAX, Math.floor(n)));
  }
  if (limit === 0) return [];
  // 原话严格按 scope 等值过滤：global 会话只看 global 行，项目会话只看本工作区行。
  const scope = scopeOrGlobal(options.scope);
  // mode 隔离（§3.2）：缺省一律 work，role 原话只在对应当前模式可检索。
  const mode = options.mode === 'role' ? 'role' : 'work';
  const match = tokens.map(quoteToken).join(' OR ');
  // 排序：bm25(raw_fts) 升序（FTS5 的 bm25 越小越相关），同分按 id 降序（新消息优先）；不在 SQL 里比较时间字符串。
  // 性能：先用子查询只让 FTS5 打分并留在 top-K（bm25 + rowid 降序与全局排序一致），
  // 再 JOIN raw_messages 过滤 deleted。常见词在 10 万条原话里会命中上万条，直接对全量命中集打分+排序约 70ms，
  // 先取 top-K 后约 8ms。若 top-K 中混有已删除消息导致不足 limit 条，回退到全量排序补足（正确性不受影响）。
  const topK = Math.min(limit * 8 + 32, 2000);
  let rows = db.prepare(`SELECT r.id AS message_id, r.session_id, r.msg_index, r.role, r.mode, r.text, r.created_at, r.updated_at, s.score AS score
    FROM (SELECT rowid AS rid, bm25(raw_fts) AS score FROM raw_fts
          WHERE raw_fts MATCH ? ORDER BY bm25(raw_fts) ASC, rowid DESC LIMIT ?) s
    JOIN raw_messages r ON r.id = s.rid
    WHERE r.deleted = 0 AND r.scope = ? AND r.mode = ?
    ORDER BY s.score ASC, r.id DESC LIMIT ?`).all(match, topK, scope, mode, limit);
  if (rows.length < limit && topK > limit) {
    rows = db.prepare(`SELECT r.id AS message_id, r.session_id, r.msg_index, r.role, r.mode, r.text, r.created_at, r.updated_at, bm25(raw_fts) AS score
      FROM raw_fts f JOIN raw_messages r ON r.id = f.rowid
      WHERE raw_fts MATCH ? AND r.deleted = 0 AND r.scope = ? AND r.mode = ?
      ORDER BY bm25(raw_fts) ASC, r.id DESC LIMIT ?`).all(match, scope, mode, limit);
  }
  return rows.map((row) => {
    const p = previewOf(row.text);
    return {
      messageId: Number(row.message_id),
      sessionId: row.session_id,
      msgIndex: Number(row.msg_index),
      role: row.role,
      mode: row.mode === 'role' ? 'role' : 'work',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      preview: p.preview,
      truncated: p.truncated,
      length: p.length,
      score: Number(row.score),
    };
  });
}

function readRawImpl(store, messageId, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  const id = toId(messageId);
  if (id === null) return { ok: false, error: 'not_found' };
  const options = opts && typeof opts === 'object' ? opts : {};
  const offset = options.offset === undefined ? 0 : options.offset;
  if (!Number.isInteger(offset) || offset < 0) return invalid('offset 必须是非负整数');
  const defaultMax = Number.isInteger(config.raw?.maxChars) && config.raw.maxChars >= 1 ? config.raw.maxChars : Config.raw.maxChars;
  let maxChars = options.maxChars === undefined ? defaultMax : options.maxChars;
  if (!Number.isInteger(maxChars) || maxChars < 1) return invalid('maxChars 必须是正整数');
  maxChars = Math.min(maxChars, defaultMax);
  const scope = scopeOrGlobal(options.scope);
  const mode = options.mode === 'role' ? 'role' : 'work';
  // 跨 scope 与不存在/已删统一 not_found（防探测，不泄漏长度/文本）。
  const row = db.prepare('SELECT id, session_id, msg_index, role, mode, text, created_at, updated_at FROM raw_messages WHERE id = ? AND deleted = 0 AND scope = ? AND mode = ?').get(id, scope, mode);
  if (!row) return { ok: false, error: 'not_found' };
  const chars = [...row.text];
  const end = Math.min(chars.length, offset + maxChars);
  const start = Math.min(offset, chars.length);
  const chunk = chars.slice(start, end).join('');
  const nextOffset = end < chars.length ? end : null;
  return {
    ok: true,
    messageId: Number(row.id),
    sessionId: row.session_id,
    msgIndex: Number(row.msg_index),
    role: row.role,
    mode: row.mode === 'role' ? 'role' : 'work',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    text: chunk,
    offset,
    length: chars.length,
    truncated: nextOffset !== null,
    nextOffset,
  };
}

function getRawMessageImpl(store, messageId, scope, mode) {
  const db = dbOf(store);
  const id = toId(messageId);
  if (id === null) return null;
  const row = db.prepare('SELECT * FROM raw_messages WHERE id = ? AND scope = ? AND mode = ?').get(id, scopeOrGlobal(scope), mode === 'role' ? 'role' : 'work');
  return row ? { ...row } : null;
}

/** 把原话档案方法挂到 store 上（幂等）。返回同一 store。 */
/**
 * 会话所属项目范围（R1 范围继承）：取该会话最近一条未删除、非 global 原话的 scope。
 * 没有项目原话（纯 global 会话）返回 null，调用方据此拒绝自动写入。
 */
function getSessionProjectScopeImpl(store, sessionId) {
  const db = dbOf(store);
  const id = typeof sessionId === 'string' ? sessionId : '';
  if (id === '') return null;
  const row = db.prepare("SELECT scope FROM raw_messages WHERE session_id = ? AND deleted = 0 AND scope IS NOT NULL AND scope <> 'global' ORDER BY msg_index DESC LIMIT 1").get(id);
  return typeof row?.scope === 'string' && row.scope !== '' && row.scope !== 'global' ? row.scope : null;
}

export function attachRaw(store) {
  if (!store || typeof store !== 'object') throw new TypeError('attachRaw: 需要 store 对象');
  dbOf(store);
  if (store.__soulRawAttached === true) return store;
  Object.defineProperty(store, '__soulRawAttached', { value: true, enumerable: false, configurable: true });
  store.addRawMessage = (input) => addRawMessageImpl(store, input);
  store.searchRaw = (query, opts = {}) => searchRawImpl(store, query, opts);
  store.readRaw = (messageId, opts = {}) => readRawImpl(store, messageId, opts);
  store.getRawMessage = (messageId, scope, mode) => getRawMessageImpl(store, messageId, scope, mode);
  store.getSessionProjectScope = (sessionId) => getSessionProjectScopeImpl(store, sessionId);
  return store;
}

export default attachRaw;

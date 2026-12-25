// dsh-soul 导出 / 导入（M1 骨架；M5 补全）。依据计划书 §4.10。
// M1 已实现并测试：
//  - exportAll({includeSensitive=false})：memories（可见 + 已归档，不含 rejected）与 raw（不含 deleted）；
//    未 includeSensitive 时对命中敏感规则的 content/keys 做打码（maskPreview）、data 置 '{}'，并给出 sensitiveHits / redacted 计数；
//    installationId 仅在 includeSensitive=true 时导出。
//  - importAll(payload,{by:'import'})：memories 以 origin='import'、review='pending' 新增；已存在（内容去重）跳过；不覆盖不删；
//    命中敏感规则的记录整条拒绝（不落 memories / memory_history，只写打码的 blocked_audit 审计并计入 rejected）。
// TODO(M5)：加密导出包、raw 导入、profile 冲突合并、导入进度/分块、导入 raw 的 (session_id,msg_index) 冲突策略、settings 导出。
import { Config } from '../config.js';
import { nowIso } from '../db.js';
import { normalizeScope } from '../scope.js';
import { tokenize, normalizeForSearch } from '../normalize.js';
import { normalizeMode } from '../mode.js';
import { isPlainObject, invalid, forbidden, checkContent, checkData, parseKeys, isValidImportance, scanSensitive, maskPreview, KINDS } from './checks.js';

export const TRANSFER_SCHEMA_VERSION = 1;
const AUDIT_KEY = 'blocked_audit';
const AUDIT_LIMIT = 50;

// 追加已拦截审计（与 lib/store/memories.js 的 meta.blocked_audit 形态一致：JSON 数组，上限 50 条，最旧淘汰）。
// 不自行开事务：调用方 importAllImpl 已在 db.transaction 内（db.transaction 不支持嵌套）。
function appendBlockedAudit(db, entry) {
  let list = [];
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(AUDIT_KEY);
    if (row) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch { list = []; }
  list.push(entry);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_LIMIT)));
}

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('transfer: store.db 不存在（需为 openDatabase() 返回的 db 门面）');
  }
  return db;
}

function nowOf(store, db) {
  return store.clock !== undefined ? nowIso(store.clock) : db.now();
}

function exportAllImpl(store, opts = {}) {
  const db = dbOf(store);
  const options = isPlainObject(opts) ? opts : {};
  const includeSensitive = options.includeSensitive === true;
  let installationId;
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key IN ('installation_id', 'installationId') ORDER BY key LIMIT 1").get();
    if (row && typeof row.value === 'string' && row.value !== '') installationId = row.value;
  } catch { /* meta 表缺失时不带 installationId */ }
  const rows = db.prepare("SELECT * FROM memories WHERE review IN ('auto','pending','approved') ORDER BY id ASC").all().map((r) => ({ ...r }));
  // raw：显式列 + 宿主新增的 scope 列（旧库可能没有 scope，先探测再拼 SELECT，避免 SELECT * 带出 index_body 等内部派生列）。
  let rawColumns = 'session_id, msg_index, role, text, created_at, updated_at';
  try {
    const cols = db.prepare('PRAGMA table_info(raw_messages)').all().map((c) => c.name);
    if (cols.includes('scope')) rawColumns += ', scope';
    if (cols.includes('mode')) rawColumns += ', mode';
  } catch { /* 探测失败时按旧列集导出 */ }
  const rawRows = db.prepare(`SELECT ${rawColumns} FROM raw_messages WHERE deleted = 0 ORDER BY session_id ASC, msg_index ASC`).all().map((r) => ({ ...r }));
  let sensitiveHits = 0;
  let redacted = 0;
  const memories = rows.map((row) => {
    const out = { ...row };
    // 只对真正命中的那一侧脱敏：content 命中只打码 content；data 命中把 data 置 '{}'
    // （data 为 JSON 文本，打码片段不保证仍是合法 JSON）；keys 命中把 keys 打码并清空 index_body。
    // 三个字段分别扫；若仅跨字段拼接后才命中（旧库可能已存有此类行），保守地把 content/data/keys 全部脱敏。
    // 计数按「行」一次（同一行多处命中不重复计数）。
    const combined = scanSensitive(row.content, row.data, row.keys);
    const boundaryHit = combined.rules.includes('split:boundary');
    const contentHit = scanSensitive(row.content).hit;
    const dataHit = typeof row.data === 'string' && row.data !== '' && row.data !== '{}' ? scanSensitive(row.data).hit : false;
    const keysHit = typeof row.keys === 'string' && row.keys !== '' && scanSensitive(row.keys).hit;
    const sourceSessionHit = typeof row.source_session === 'string' && row.source_session !== '' && scanSensitive(row.source_session).hit;
    if (contentHit || dataHit || keysHit || sourceSessionHit || boundaryHit) {
      sensitiveHits += 1;
      if (!includeSensitive) {
        if (contentHit || boundaryHit) {
          out.content = maskPreview(row.content);
          out.index_body = ''; // index_body 是原文派生词元（可能含敏感 ASCII 词/号码），一并清空
        }
        if (dataHit || boundaryHit) out.data = '{}';
        if (keysHit || boundaryHit) {
          out.keys = maskPreview(row.keys);
          out.index_body = ''; // keys 命中同样清空派生索引，避免任何原文词元残留
        }
        if (sourceSessionHit) out.source_session = maskPreview(row.source_session);
        out.sensitiveRedacted = true;
        redacted += 1;
      } else {
        out.sensitiveRedacted = false;
      }
    }
    return out;
  });
  // 原话同样过敏感规则：默认导出只留打码预览（首 2 码点 + '*'），并计入 sensitiveHits / redacted；
  // includeSensitive=true 时原样导出、只计数不脱敏。M1 仅做这一种粗粒度脱敏（不是完整加密导出）。
  let rawRedacted = 0;
  const raw = rawRows.map((row) => {
    const scan = scanSensitive(row.text);
    const sessionHit = typeof row.session_id === 'string' && row.session_id !== '' && scanSensitive(row.session_id).hit;
    if (!scan.hit && !sessionHit) return row;
    sensitiveHits += 1;
    if (includeSensitive) return { ...row, sensitiveRedacted: false };
    rawRedacted += 1;
    redacted += 1;
    return {
      ...row,
      ...(scan.hit ? { text: maskPreview(row.text) } : {}),
      ...(sessionHit ? { session_id: maskPreview(row.session_id) } : {}),
      sensitiveRedacted: true,
    };
  });
  return {
    schemaVersion: TRANSFER_SCHEMA_VERSION,
    ...(includeSensitive && installationId !== undefined ? { installationId } : {}),
    exportedAt: nowOf(store, db),
    memories,
    raw,
    redacted,
    sensitiveHits,
    rawRedacted,
  };
}

function importAllImpl(store, payload, opts = {}) {
  const db = dbOf(store);
  const config = store?.config ?? Config;
  void config;
  const options = isPlainObject(opts) ? opts : {};
  if (options.by !== undefined && options.by !== 'import') return forbidden("importAll 只允许 by='import'");
  if (!isPlainObject(payload)) return invalid('payload 必须是普通对象');
  if (payload.schemaVersion !== TRANSFER_SCHEMA_VERSION) return { ok: false, error: 'unsupported_schema', message: `不支持的 schemaVersion: ${String(payload.schemaVersion)}` };
  if (!Array.isArray(payload.memories)) return invalid('payload.memories 必须是数组');
  const now = nowOf(store, db);
  const invalidItems = [];
  const rejectedItems = [];
  const result = db.transaction(() => {
    // 去重口径：归一化（去首尾空白、压缩连续空白、小写）后的 content 与库内已有记忆相同 → 跳过。
    const norm = (s) => String(s).trim().replace(/\s+/gu, ' ').toLowerCase();
    const existing = db.prepare('SELECT content, mode FROM memories').all();
    const seenKey = (mode, content) => `${mode}\u0000${norm(content)}`;
    const seen = new Set(existing ? existing.map((r) => seenKey(r.mode === 'role' ? 'role' : 'work', r.content)) : []);
    let added = 0;
    let skipped = 0;
    let rejected = 0;
    for (let i = 0; i < payload.memories.length; i += 1) {
      const rec = payload.memories[i];
      if (!isPlainObject(rec)) { invalidItems.push({ index: i, reason: '记录不是对象' }); continue; }
      const kind = rec.kind;
      if (!KINDS.includes(kind)) { invalidItems.push({ index: i, reason: `kind 非法: ${String(kind)}` }); continue; }
      let mode;
      try { mode = normalizeMode(rec.mode); } catch { invalidItems.push({ index: i, reason: 'mode 只允许 work 或 role' }); continue; }
      if (kind === 'episode' && mode !== 'work') { invalidItems.push({ index: i, reason: 'episode 只允许导入 work 模式' }); continue; }
      const contentRes = checkContent(kind, rec.content);
      if (!contentRes.ok) { invalidItems.push({ index: i, reason: contentRes.message }); continue; }
      const dataRes = checkData(rec.data);
      if (!dataRes.ok) { invalidItems.push({ index: i, reason: dataRes.message }); continue; }
      let scope;
      try {
        const rawScope = rec.scope === undefined || rec.scope === null ? 'global' : rec.scope;
        scope = typeof rawScope === 'string' && rawScope.startsWith('project:') ? normalizeScope(rawScope.slice('project:'.length)) : normalizeScope(rawScope);
      } catch { invalidItems.push({ index: i, reason: 'scope 非法' }); continue; }
      let keys = '';
      if (kind === 'profile' || kind === 'lore') {
        const parsed = parseKeys(kind, rec.keys);
        if (!parsed.ok) { invalidItems.push({ index: i, reason: parsed.message }); continue; }
        keys = parsed.value;
      }
      // 导入前敏感复扫：content + data JSON + keys 一起扫；命中整条拒绝（不插入 memories / memory_history），
      // 只落一条打码审计（by='import'），错误信息绝不包含敏感原文。
      const sens = scanSensitive(contentRes.value, dataRes.value, keys);
      if (sens.hit) {
        rejected += 1;
        rejectedItems.push({ index: i, reason: '敏感信息被拦截', rules: sens.rules });
        appendBlockedAudit(db, { at: now, kind, by: 'import', rules: sens.rules, preview: sens.preview });
        continue;
      }
      const content = contentRes.value;
      const key = seenKey(mode, content);
      if (seen.has(key)) { skipped += 1; continue; }
      // F3：profile 同 (scope, keys) 已有活跃行时计入 skipped，不让整批导入因唯一索引回滚。
      if (kind === 'profile') {
        const conflict = db.prepare("SELECT id FROM memories WHERE kind = 'profile' AND mode = ? AND scope = ? AND keys = ? AND archived = 0 LIMIT 1").get(mode, scope, keys);
        if (conflict) { skipped += 1; continue; }
      }
      const importance = rec.importance === undefined ? 3 : rec.importance;
      if (!isValidImportance(importance)) { invalidItems.push({ index: i, reason: 'importance 非法' }); continue; }
      seen.add(key); // 只有通过全部校验、真正要插入的记录才占位，避免非法记录误伤后续合法重复项
      // 导入的一律 review='pending'、origin='import'、archived=0、pinned=0、stale=0；不继承来源状态。
      const info = db.prepare(`INSERT INTO memories (kind, scope, mode, norm_content, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', 'pending', 0, 0, 0, NULL, NULL, '', NULL, ?, ?, NULL, 0, 1)`)
        .run(kind, scope, mode, normalizeForSearch(content), content, dataRes.value, tokenize(content).indexBody, keys, importance, now, now);
      const id = Number(info.lastInsertRowid);
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'add', JSON.stringify({ ...row }), 'import', now);
      added += 1;
    }
    return { added, skipped, rejected, invalidItems, rejectedItems };
  });
  const out = { ok: true, added: result.added, skipped: result.skipped, pending: result.added, invalid: result.invalidItems.length, rejected: result.rejected };
  const errors = [...result.invalidItems, ...result.rejectedItems].sort((a, b) => a.index - b.index);
  if (errors.length > 0) out.errors = errors;
  return out;
}

/** 把导出/导入挂到 store 上（幂等）。返回同一 store。 */
export function attachTransfer(store) {
  if (!store || typeof store !== 'object') throw new TypeError('attachTransfer: 需要 store 对象');
  dbOf(store);
  if (store.__soulTransferAttached === true) return store;
  Object.defineProperty(store, '__soulTransferAttached', { value: true, enumerable: false, configurable: true });
  store.exportAll = (opts = {}) => exportAllImpl(store, opts);
  store.importAll = (payload, opts = {}) => importAllImpl(store, payload, opts);
  return store;
}

export default attachTransfer;
